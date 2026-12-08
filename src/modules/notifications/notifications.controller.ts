import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import { ZodApi } from '../../common/openapi.js';
import { ZodPipe } from '../../common/zod.js';
import { schema } from '../../db/db.js';
import { NotificationsService } from './notifications.service.js';

const rowSchema = z.object({
  id: z.string().uuid(),
  category: z.string(),
  title: z.string(),
  body: z.string(),
  bodyParams: z.record(z.string(), z.union([z.string(), z.number()])),
  subject: z.object({
    entityType: z.string(),
    entityId: z.string().uuid().nullable(),
    names: z.record(z.string(), z.string()).default({}),
  }),
  actor: z
    .object({
      kind: z.string().nullable(),
      id: z.string().uuid().nullable(),
      displayName: z.string().nullable(),
      initials: z.string().nullable(),
    })
    .nullable(),
  read: z.boolean(),
  readAt: z.coerce.date().nullable(),
  status: z.string(),
  statusLabel: z.string().nullable(),
  deadlineAt: z.coerce.date().nullable(),
  amount: z.number().int().nullable(),
  currency: z.string().nullable(),
  urgent: z.boolean(),
  action: z.object({ label: z.string(), kind: z.string(), target: z.string() }),
  icon: z.string(),
  createdAt: z.coerce.date(),
});

const listSchema = z.object({
  rows: z.array(rowSchema),
  unread: z.number().int(),
  counts: z.array(z.object({ category: z.string(), total: z.number().int(), unread: z.number().int() })),
});

const listQuery = z.object({
  category: z.enum(schema.notificationCategory.enumValues).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  search: z.string().trim().min(1).max(120).optional(),
  unread: z.coerce.boolean().optional(),
});

/**
 * The in-platform journal, shared by the portal and the app because the rows are addressed to a
 * person, not to a surface. سجل النشاط in the admin console is a different stream: it is a record
 * that does not expire, this is a stream that does. They are never merged into one list.
 */
@ApiTags('notifications')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('v1/notifications')
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Get()
  @ZodApi({ summary: 'The journal page: rows, unread total, per-category counts', query: listQuery, response: listSchema })
  async list(@Req() req: { user: { id: string } }, @Query(new ZodPipe(listQuery)) q: z.infer<typeof listQuery>) {
    const { rows, unread, counts } = await this.notifications.list(req.user.id, {
      category: q.category,
      from: q.from,
      to: q.to,
      search: q.search,
      unreadOnly: q.unread,
    });
    return {
      rows: rows.map((r) => ({
        id: r.id,
        category: r.category,
        title: r.title,
        body: r.body,
        bodyParams: r.bodyParams,
        subject: { entityType: r.subjectType, entityId: r.subjectId, names: r.subjectNames },
        actor: r.actorKind
          ? { kind: r.actorKind, id: r.actorId, displayName: r.actorName, initials: r.actorInitials }
          : null,
        read: r.readAt !== null,
        readAt: r.readAt,
        status: r.status,
        statusLabel: r.statusLabel,
        deadlineAt: r.deadlineAt,
        amount: r.amount,
        currency: r.currency,
        urgent: r.urgent,
        action: { label: r.actionLabel, kind: r.actionKind, target: r.actionTarget },
        icon: r.icon,
        createdAt: r.createdAt,
      })),
      unread,
      counts,
    };
  }

  @Post(':id/read')
  @ZodApi({
    summary: 'Set one row read or unread',
    body: z.object({ read: z.boolean().default(true) }),
    response: z.object({ id: z.string().uuid(), read: z.boolean(), readAt: z.coerce.date().nullable() }),
  })
  read(
    @Req() req: { user: { id: string } },
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(z.object({ read: z.boolean().default(true) }))) body: { read: boolean },
  ) {
    return this.notifications.setRead(req.user.id, id, body.read);
  }

  @Post('read-all')
  @ZodApi({
    summary: 'Mark every unread row read, optionally inside one category',
    body: z.object({ category: z.enum(schema.notificationCategory.enumValues).optional() }),
    response: z.object({ changed: z.number().int() }),
  })
  readAll(
    @Req() req: { user: { id: string } },
    @Body(new ZodPipe(z.object({ category: z.enum(schema.notificationCategory.enumValues).optional() })))
    body: { category?: (typeof schema.notificationCategory.enumValues)[number] },
  ) {
    return this.notifications.setAllRead(req.user.id, body.category);
  }
}
