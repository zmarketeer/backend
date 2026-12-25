import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import { ZodApi } from '../../common/openapi.js';
import { ZodPipe } from '../../common/zod.js';
import { schema } from '../../db/db.js';
import { NotificationsService } from './notifications.service.js';
import { journalRowSchema, toJournalRow } from './journal.js';

const listSchema = z.object({
  rows: z.array(journalRowSchema),
  /** The page inside the kept window, and how many rows the window holds in total. */
  page: z.number().int(),
  pageSize: z.number().int(),
  total: z.number().int(),
  unread: z.number().int(),
  /**
   * Every number here is over the same scope as the list - period, search and category filter - and over
   * all matching rows rather than the page. `byCategory` is what the chips draw, `unread` is the unread
   * inside that same scope, and `total` is how many rows matched.
   */
  counts: z.object({
    total: z.number().int(),
    unread: z.number().int(),
    byCategory: z.record(z.string(), z.number().int()),
  }),
});

const listQuery = z.object({
  category: z.enum(schema.notificationCategory.enumValues).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  search: z.string().trim().min(1).max(120).optional(),
  unread: z.coerce.boolean().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(100),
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
    const { rows, unread, counts, total, page, pageSize } = await this.notifications.list(req.user.id, {
      category: q.category,
      from: q.from,
      to: q.to,
      search: q.search,
      unreadOnly: q.unread,
      page: q.page,
      pageSize: q.pageSize,
    });
    return { rows: rows.map(toJournalRow), page, pageSize, total, unread, counts };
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

  @Post('test')
  @ZodApi({
    summary: "Send a test notification to the caller's own devices",
    response: z.object({ notifications: z.number().int() }),
  })
  sendTest(@Req() req: { user: { id: string } }) {
    return this.notifications.sendTest(req.user.id);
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
