import { BadRequestException, Body, Controller, Get, Inject, Optional, Param, ParseUUIDPipe, Patch, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { ZodPipe } from '../../common/zod.js';
import { ALL_PERMISSIONS, type Permission } from '../../common/permissions.js';
import { PASSWORD_MIN_LENGTH } from '../../common/password.js';
import { schema } from '../../db/db.js';
import { journalRowSchema, toJournalRow } from '../notifications/journal.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { AdminOpsService } from './admin-ops.service.js';
import { WorkerQueuesService } from './worker-queues.service.js';
import { PushService } from '../push/push.service.js';
import { MailService } from '../../mail/mail.service.js';
import { loadConfig } from '../../config.js';
import { NotificationPreferencesService } from '../notifications/notification-preferences.service.js';
import { pageQuerySchema } from './admin.service.js';


/**
 * A worker as the console draws it.
 *
 * `state` is a single value today - `SCHEDULED`, from the plan - and it is a string rather than a boolean because
 * the honest answer for a queue nobody consumes is a different word, not a false. `lastRunSource` names where the
 * time came from, so a screen can say "not recorded" instead of drawing an empty clock as if it were unknown.
 * `WORKER_RUN` is the run's own row, written by the handler on every run including one that found nothing to
 * do; the other two sources are what a run left behind, kept for the runs that predate the row.
 */

/**
 * The period the money report covers: instants, not days, for the reason the audit trail uses instants - a day
 * boundary guessed in a zone nobody stated is how a payment lands on the wrong side of a month.
 */
const moneyReportQuery = z.object({
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
});

const moneyReportSchema = z.object({
  from: z.string(),
  to: z.string(),
  /**
   * Which derivation the fee figure uses. Today it is the fee actually charged on approved receipts; a commission
   * derived any other way is a decision that has not been made, and the card that holds it is named beside it.
   */
  commissionBasis: z.enum(['RECEIPT_FEE']),
  commissionUndecidedIn: z.string(),
  items: z.array(
    z.object({
      currency: z.string(),
      gmv: z.number().int(),
      settlements: z.number().int(),
      collected: z.number().int(),
      fees: z.number().int(),
      receipts: z.number().int(),
    }),
  ),
});

const queueCountsSchema = z.object({
  waiting: z.number().int(),
  active: z.number().int(),
  delayed: z.number().int(),
  completed: z.number().int(),
  failed: z.number().int(),
  paused: z.boolean(),
});

const workersSchema = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      queue: z.string(),
      everyMs: z.number().int(),
      state: z.enum(['SCHEDULED', 'PAUSED']),
      conditionalOn: z.string().nullable(),
      lastRunAt: z.string().nullable(),
      lastRunSource: z.enum(['WORKER_RUN', 'AUDIT_INVITATION_EXPIRED', 'METRIC_SNAPSHOTS', 'NOT_RECORDED']),
      /**
       * What the queue holds, or null when it could not be read.
       *
       * Null rather than zeros, and `countsSource` says why: a row of zeros is a reading that says the queue is
       * empty, and a card drawn from one would claim a fact nobody established.
       */
      counts: queueCountsSchema.nullable(),
      /**
       * The share of the last `window` finished runs that succeeded. One population, named: the window is the
       * runs Redis retains, not a capped numerator over an uncapped denominator.
       */
      successRate: z
        .object({
          completed: z.number().int(),
          failed: z.number().int(),
          rate: z.number().nullable(),
          window: z.number().int(),
          /** The retention cap the window is computed over: window == cap means the population was cut, not exhausted. */
          cap: z.number().int(),
        })
        .nullable(),
      countsSource: z.enum(['QUEUE', 'UNREADABLE']),
    }),
  ),
});

const workerRunsQuery = z.object({ limit: z.coerce.number().int().min(1).max(50).default(10) });

const workerRunsSchema = z.object({
  worker: z.string(),
  /** Null when the queue could not be read - an empty list would say "this worker has not run", which is a claim. */
  runs: z
    .array(
      z.object({
        jobId: z.string(),
        status: z.enum(['COMPLETED', 'FAILED']),
        startedAt: z.string().nullable(),
        finishedAt: z.string().nullable(),
        durationMs: z.number().int().nullable(),
        summary: z.unknown(),
        failure: z.string().nullable(),
        attempts: z.number().int(),
      }),
    )
    .nullable(),
  runsSource: z.enum(['QUEUE', 'UNREADABLE']),
  /** Named in the answer so a screen says it rather than drawing an empty block as if the worker were silent. */
  logsNotStored: z.string(),
});

const workerPauseSchema = z.object({ paused: z.boolean() });

const staffActiveSchema = z.object({ isActive: z.boolean() });

/**
 * A password set for a staff account from the console.
 *
 * The account is created with a password nobody holds, so the console needs a way to give a new hire one; the
 * reset flow was the only route and it needs an email this platform has no approved path to send. The floor is
 * the same one signup and the reset link use, imported rather than typed again.
 */
const staffPasswordSchema = z.object({ password: z.string().min(PASSWORD_MIN_LENGTH) });

/**
 * A staff account as the console creates it: who they are, what they may do, and whether they are active.
 *
 * `role` is one column and nothing checks a permission list, so it takes exactly the values the column takes.
 * There is no invite field: the console offered a choice between inviting and setting a password, and this
 * platform has no approved outbound email path, so it drops the choice rather than drawing a control that
 * does nothing. The account is created unreachable and its owner sets a password through the reset flow.
 */
const staffCreateSchema = z.object({
  fullName: z.string().trim().min(1).max(120),
  email: z.string().trim().email(),
  role: z.enum(['PLATFORM_ADMIN', 'ORG_OWNER', 'BRAND_MANAGER', 'BRANCH_STAFF', 'INFLUENCER']),
  isActive: z.boolean(),
});

/**
 * What a person may reach.
 *
 * The codes come from `ALL_PERMISSIONS`, so an invented one is refused here rather than stored and silently
 * ignored by every guard that never asks for it.
 */
const userPermissionsSchema = z.object({
  permissions: z.array(z.enum(ALL_PERMISSIONS as [Permission, ...Permission[]])).max(64),
});

const adminNotificationQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  search: z.string().trim().min(1).max(120).optional(),
  unread: z.coerce.boolean().optional(),
  category: z.union([z.string(), z.array(z.string())]).optional(),
  categories: z.union([z.string(), z.array(z.string())]).optional(),
});

function notificationCategories(
  single?: string | string[],
  list?: string | string[],
): (typeof schema.notificationCategory.enumValues)[number][] | undefined {
  const raw = [...(Array.isArray(single) ? single : single ? [single] : []), ...(Array.isArray(list) ? list : list ? [list] : [])]
    .flatMap((value) => value.split(','))
    .map((value) => value.trim())
    .filter(Boolean);
  if (raw.length === 0) return undefined;
  const allowed = schema.notificationCategory.enumValues;
  const unknown = raw.filter((value) => !allowed.includes(value as never));
  if (unknown.length) throw new BadRequestException(`Unknown notification category: ${unknown.join(', ')}`);
  return [...new Set(raw)] as (typeof schema.notificationCategory.enumValues)[number][];
}

const adminNotificationPage = z.object({
  rows: z.array(journalRowSchema),
  page: z.number().int(),
  pageSize: z.number().int(),
  total: z.number().int(),
  unread: z.number().int(),
  counts: z.object({
    total: z.number().int(),
    unread: z.number().int(),
    byCategory: z.record(z.string(), z.number().int()),
  }),
});

const pushDeliveryRow = z.object({
  id: z.string().uuid(),
  createdAt: z.coerce.date(),
  status: z.string(),
  platform: z.string(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  providerMessageId: z.string().nullable(),
  notificationId: z.string().uuid().nullable(),
  notificationTitle: z.string().nullable(),
  notificationCategory: z.string().nullable(),
  userEmail: z.string().nullable(),
  tokenTail: z.string().nullable(),
});

const pushDeliveryQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
  status: z.enum(['SENT', 'FAILED', 'SKIPPED']).optional(),
});

@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles('PLATFORM_ADMIN')
@Controller('v1/admin')
export class AdminOpsController {
  constructor(
    private readonly ops: AdminOpsService,
    private readonly notifications: NotificationsService,
    private readonly notificationPreferencesService: NotificationPreferencesService,
    private readonly queues: WorkerQueuesService,
    @Optional() @Inject(PushService) private readonly push?: PushService,
    @Optional() @Inject(MailService) private readonly mail?: MailService,
  ) {}

  @ZodApi({
    summary: 'Platform counters, the same numbers the console tiles read',
    response: z.object({
      organizations: z.number().int(),
      brands: z.number().int(),
      active_branches: z.number().int(),
      influencers: z.number().int(),
      verified_influencers: z.number().int(),
      licensed_influencers: z.number().int(),
      active_campaigns: z.number().int(),
      invitations: z.number().int(),
      pending_coverages: z.number().int(),
      pending_influencers: z.number().int(),
      pending_verifications: z.number().int(),
      // «إجمالي الإنفاق الشهري», per currency: the platform has EGP and SAR clients and adding them together
      // would be a number that is not money. Ordered largest first, so "the primary one" is the first entry
      // rather than a separate field that could disagree with the list. A third currency is a third entry.
      monthlySpend: z.array(z.object({ currency: z.string().length(3), amount: z.number().int(), paid: z.number().int() })),
    }),
  })
  @Get('stats')
  stats() {
    return this.ops.stats();
  }

  @ZodApi({
    summary: 'GMV, what brands paid and the fees charged over a period, per currency',
    query: moneyReportQuery,
    response: moneyReportSchema,
  })
  @Get('reports/money')
  money(@Query(new ZodPipe(moneyReportQuery)) query: z.infer<typeof moneyReportQuery>) {
    const to = query.to ? new Date(query.to) : new Date();
    const from = query.from ? new Date(query.from) : new Date(to.getTime() - 30 * 86_400_000);
    return this.ops.moneyReport(from, to);
  }

  @ZodApi({
    summary: 'The workers this deployment schedules, with what the platform actually records about each',
    response: workersSchema,
  })
  @Get('workers')
  async workers() {
    const plan = await this.ops.workers();
    const items = await Promise.all(
      plan.items.map(async (worker) => {
        const [counts, successRate] = await Promise.all([this.queues.counts(worker.queue), this.queues.recentRate(worker.queue)]);
        return {
          ...worker,
          // The plan says SCHEDULED because that is what the worker process registers on boot. A queue an admin
          // paused is the one thing the queue itself can tell us that the plan cannot, so it wins when it says so.
          state: counts?.paused ? ('PAUSED' as const) : worker.state,
          counts,
          successRate,
          countsSource: counts ? ('QUEUE' as const) : ('UNREADABLE' as const),
        };
      }),
    );
    return { items };
  }

  @ZodApi({
    summary: "One worker's recent runs, with the summary each handler returned and why a failed one failed",
    query: workerRunsQuery,
    response: workerRunsSchema,
  })
  @Get('workers/:id/runs')
  async workerRuns(@Param('id') id: string, @Query(new ZodPipe(workerRunsQuery)) query: z.infer<typeof workerRunsQuery>) {
    const runs = await this.queues.runs(id, query.limit);
    return {
      worker: id,
      runs,
      runsSource: runs ? ('QUEUE' as const) : ('UNREADABLE' as const),
      // Said here, in the answer, because the alternative is a screen that draws an empty log block and lets a
      // reader conclude the worker has been silent. The truth is that stdout goes to the drain and this process
      // cannot read it back; what the queue records is the run and its summary, which is what `runs` carries.
      logsNotStored:
        'سجلّ العملية نفسه يذهب إلى مصفاة السجلات ولا يمكن قراءته من هنا. ما تحمله هذه القائمة هو ما سجّله الطابور: وقت كل تشغيل، ومدّته، وملخّص ما فعله، وسبب الفشل إن فشل.',
    };
  }

  @ZodApi({
    summary: 'Pause or resume one queue, refusing when the queue cannot be reached',
    body: workerPauseSchema,
    response: z.object({ id: z.string(), paused: z.boolean(), state: z.enum(['SCHEDULED', 'PAUSED']) }),
  })
  @Patch('workers/:id')
  async pauseWorker(@Req() req: any, @Param('id') id: string, @Body(new ZodPipe(workerPauseSchema)) body: z.infer<typeof workerPauseSchema>) {
    const result = await this.queues.setPaused(id, body.paused);
    this.queues.note(body.paused ? 'WORKER_PAUSED' : 'WORKER_RESUMED', id, req.user?.id ?? null);
    return { id, paused: result.paused, state: result.paused ? ('PAUSED' as const) : ('SCHEDULED' as const) };
  }

  @ZodApi({
    summary: 'Ask one worker to run now: one job on its queue, which its consumer picks up',
    response: z.object({ id: z.string(), jobId: z.string(), queuedAt: z.string() }),
  })
  @Post('workers/:id/run')
  async runWorker(@Req() req: any, @Param('id') id: string) {
    const { jobId } = await this.queues.runNow(id);
    this.queues.note('WORKER_RUN_REQUESTED', id, req.user?.id ?? null);
    return { id, jobId, queuedAt: new Date().toISOString() };
  }

  @ZodApi({
    summary: 'The three counts the reports screen opens with: completed campaigns, invitations sent and accepted',
    response: z.object({
      completedCampaigns: z.number().int(),
      invitations: z.object({ sent: z.number().int(), accepted: z.number().int() }),
    }),
  })
  @Get('reports/summary')
  reportsSummary() {
    return this.ops.reportsSummary();
  }

  @ZodApi({
    summary: 'One page of platform staff, with the total',
    query: pageQuerySchema,
    response: z.object({
      items: z.array(
        z.object({
          id: z.string().uuid(),
          fullName: z.string(),
          email: z.string(),
          role: z.string(),
          isActive: z.boolean(),
          /**
           * What this account may reach, which the query already selected and this shape was dropping.
           *
           * Declared as plain strings rather than the closed enum on purpose: the write validates against
           * `ALL_PERMISSIONS`, so anything a client can store is a real code, but a row written by an older build or
           * by hand must not fail this read. A read that refuses one row hides every other account on the page, and
           * the screen that needs this field is the one deciding whether a save would revoke something.
           */
          permissions: z.array(z.string()),
          createdAt: z.coerce.date(),
          lastSessionAt: z.coerce.date().nullable(),
        }),
      ),
      page: z.number().int(),
      pageSize: z.number().int(),
      total: z.number().int(),
    }),
  })
  @Get('staff')
  staff(@Query(new ZodPipe(pageQuerySchema)) query: z.infer<typeof pageQuerySchema>) {
    return this.ops.staff(query);
  }

  @ZodApi({
    summary: 'Add a staff account. No invite is sent: the account signs in through the password-reset flow',
    body: staffCreateSchema,
    response: z.object({
      id: z.string().uuid(),
      fullName: z.string(),
      email: z.string(),
      role: z.string(),
      isActive: z.boolean(),
      createdAt: z.coerce.date(),
      lastSessionAt: z.coerce.date().nullable(),
    }),
  })
  @Post('staff')
  createStaff(@Body(new ZodPipe(staffCreateSchema)) body: z.infer<typeof staffCreateSchema>) {
    return this.ops.createStaff(body);
  }

  @ZodApi({
    summary: 'Suspend or restore a platform admin account, refusing self-lockout and the last active admin',
    body: staffActiveSchema,
    response: z.object({ id: z.string().uuid(), isActive: z.boolean() }),
  })
  @Patch('staff/:id')
  updateStaff(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(staffActiveSchema)) body: z.infer<typeof staffActiveSchema>,
  ) {
    return body.isActive ? this.ops.restoreStaff(id, req.user.id) : this.ops.suspendStaff(id, req.user.id);
  }

  @ZodApi({
    summary: "Set a staff member's password, ending every session that account already had",
    body: staffPasswordSchema,
    response: z.object({ id: z.string().uuid(), passwordSetAt: z.coerce.date() }),
  })
  @Patch('staff/:id/password')
  setStaffPassword(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(staffPasswordSchema)) body: z.infer<typeof staffPasswordSchema>,
  ) {
    return this.ops.setStaffPassword(id, body.password, req.user.id);
  }

  @ZodApi({
    summary: 'The notification matrix: every event and channel pair with the answer that applies',
    response: z.object({
      events: z.array(z.object({ code: z.string(), category: z.string(), labelAr: z.string(), declaredOnly: z.boolean() })),
      channels: z.array(z.string()),
      /**
       * Which channels this deployment can deliver on, and why not when it cannot.
       *
       * The switch and the sender are different facts: a column can be on with nothing behind it, and the
       * preferences alone cannot say so.
       */
      channelsWired: z.array(
        z.object({ channel: z.string(), wired: z.boolean(), note: z.string().nullable() }),
      ),
      preferences: z.array(
        z.object({ eventCode: z.string(), channel: z.string(), enabled: z.boolean(), isDefault: z.boolean(), labelAr: z.string(), declaredOnly: z.boolean() }),
      ),
    }),
  })
  @Get('notification-preferences')
  async notificationPreferences() {
    // Which columns of the matrix this deployment can actually deliver on. A switch with nothing behind it is
    // invisible in the preferences themselves, so the read says it - the same rule as an unreadable queue being
    // reported as unread rather than as zero.
    const wired = this.notificationPreferencesService.channelsWired({
      push: this.push?.enabled === true,
      email: Boolean(this.mail && loadConfig().SMTP_FROM),
    });
    return {
      ...this.notificationPreferencesService.catalogue(),
      channelsWired: wired,
      preferences: await this.notificationPreferencesService.all(),
    };
  }

  @ZodApi({
    summary: 'Turn one notification switch on or off, with an audit row carrying the change',
    body: z.object({ eventCode: z.string(), channel: z.string(), enabled: z.boolean() }),
    response: z.object({ eventCode: z.string(), channel: z.string(), enabled: z.boolean(), isDefault: z.boolean() }),
  })
  @Put('notification-preferences')
  setNotificationPreference(@Req() req: any, @Body(new ZodPipe(z.object({ eventCode: z.string(), channel: z.string(), enabled: z.boolean() }))) body: { eventCode: string; channel: string; enabled: boolean }) {
    return this.notificationPreferencesService.set({ ...body, actorUserId: req.user.id });
  }

  @ZodApi({
    summary: 'Every permission the platform defines, with how far it reaches, so a screen lists what exists rather than what it remembers',
    response: z.object({
      /**
       * `scope` travels with the code because the code alone cannot be shown truthfully: `campaigns.view` reads one
       * branch and `campaigns.manage` moves the brand, and a screen grouping them by name would put the two in the
       * same column. The scope is the server's own table rather than something a client should keep a copy of.
       */
      permissions: z.array(z.object({ code: z.string(), scope: z.enum(['BRAND', 'BRANCH']) })),
    }),
  })
  @Get('permissions')
  permissions() {
    return this.ops.permissionCatalogue();
  }

  @ZodApi({
    summary: 'Set what one account may reach, replacing the list, with an audit row carrying the change',
    body: userPermissionsSchema,
    response: z.object({ id: z.string().uuid(), permissions: z.array(z.string()) }),
  })
  @Put('users/:id/permissions')
  setUserPermissions(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(userPermissionsSchema)) body: z.infer<typeof userPermissionsSchema>,
  ) {
    return this.ops.setPermissions(id, body.permissions as Permission[], req.user.id);
  }

  @ZodApi({
    summary: 'Recent push attempts: what left, what the provider answered, and for whom',
    query: pushDeliveryQuery,
    response: z.object({ items: z.array(pushDeliveryRow), total: z.number().int(), page: z.number().int(), pageSize: z.number().int() }),
  })
  @Get('push-deliveries')
  pushDeliveries(@Query(new ZodPipe(pushDeliveryQuery)) query: z.infer<typeof pushDeliveryQuery>) {
    return this.ops.pushDeliveries(query);
  }

  @ZodApi({
    summary: 'The devices one account has registered for push, and a sentence when it has none',
    response: z.object({
      userId: z.string().uuid(),
      devices: z.array(
        z.object({
          id: z.string().uuid(),
          platform: z.string(),
          registeredAt: z.coerce.date(),
          lastSeenAt: z.coerce.date().nullable(),
        }),
      ),
      note: z.string().nullable(),
    }),
  })
  @Get('users/:id/devices')
  userDevices(@Param('id', ParseUUIDPipe) id: string) {
    return this.ops.userDevices(id);
  }

  @ZodApi({
    summary: 'The notification centre page: rows, the whole-window category counts, the unread total',
    query: adminNotificationQuery,
    response: adminNotificationPage,
  })
  @Get('notifications')
  async notificationFeed(@Req() req: any, @Query(new ZodPipe(adminNotificationQuery)) q: z.infer<typeof adminNotificationQuery>) {
    const { rows, unread, counts, total, page, pageSize } = await this.notifications.list(req.user.id, {
      categories: notificationCategories(q.category, q.categories),
      from: q.from,
      to: q.to,
      search: q.search,
      unreadOnly: q.unread,
      page: q.page,
      pageSize: q.pageSize,
    });
    return { rows: rows.map(toJournalRow), page, pageSize, total, unread, counts };
  }
}
