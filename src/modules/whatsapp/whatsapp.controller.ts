import { Body, ConflictException, Controller, Get, HttpCode, NotFoundException, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { ZodPipe } from '../../common/zod.js';
import { WhatsAppSessionService, type WhatsAppSessionView } from './whatsapp-session.service.js';
import { whatsappSocketEnabled } from './whatsapp-socket.js';
import { whatsappSessionSchema, whatsappConversationsSchema, whatsappThreadSchema, whatsappSendSchema, whatsappOutboxItemSchema, type WhatsAppSessionResponse, type WhatsAppSendRequest, type WhatsAppOutboxItem } from './whatsapp.schema.js';
import { WhatsAppConversationsService } from './whatsapp-conversations.service.js';
import { WhatsAppOutboxService, type WhatsAppOutboxRow } from './whatsapp-outbox.service.js';
import { recordAudit } from '../platform/audit.service.js';
import { DB, type Db } from '../../db/db.js';
import { Inject } from '@nestjs/common';
import { PermissionsGuard, RequiresPermission } from '../../common/permissions.guard.js';
import { PERMISSIONS } from '../../common/permissions.js';

/**
 * The console's view of the WhatsApp link, and the two things it may ask for.
 *
 * The api does not own the socket, so nothing here touches it: pairing and unlinking are requests written
 * on the row, and the worker answers them. That is why all three routes answer with the same shape - what
 * the row means right now - rather than with a promise about what will happen next. A console that asked
 * for a pairing and was told "ok" would have nothing to draw; one that is told WAITING_FOR_SCAN knows to
 * start polling for the code.
 *
 * The state is derived on every read, never stored, so a link that has stopped beating reads DISCONNECTED
 * on its own, without anything having to notice and write it down.
 */
@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(RolesGuard, PermissionsGuard)
@Roles('PLATFORM_ADMIN')
@Controller('v1/admin/whatsapp')
export class AdminWhatsAppController {
  constructor(
    private readonly sessions: WhatsAppSessionService,
    private readonly conversations: WhatsAppConversationsService,
    private readonly outbox: WhatsAppOutboxService,
    @Inject(DB) private readonly db: Db,
  ) {}

  @ZodApi({
    summary: 'The WhatsApp link as the row and the clock say it is, with the code when there is one',
    response: whatsappSessionSchema,
  })
  @Get('session')
  async session(): Promise<WhatsAppSessionResponse> {
    return shape(await this.sessions.state());
  }

  @ZodApi({
    summary: 'Ask the worker to start pairing; answers with the state the request leaves behind',
    response: whatsappSessionSchema,
  })
  // 200, not the 201 a POST defaults to: nothing is created that a client could then GET. The answer is
  // the current state, and the request is only a message to the worker.
  @HttpCode(200)
  @Post('pair')
  async pair(): Promise<WhatsAppSessionResponse> {
    return shape(await this.sessions.requestPair());
  }

  @ZodApi({
    summary: 'Ask the worker to unlink; answers with the state until the socket has actually logged out',
    response: whatsappSessionSchema,
  })
  @HttpCode(200)
  @Post('unlink')
  async unlink(): Promise<WhatsAppSessionResponse> {
    return shape(await this.sessions.requestUnlink());
  }

  @ZodApi({
    summary: 'The conversations on the line that is paired now, newest first, or one campaign\'s',
    query: z.object({
      limit: z.coerce.number().int().min(1).max(200).optional(),
      /** Narrow to the people invited to one campaign. The link is the phone: a thread has no campaign row. */
      campaignId: z.string().uuid().optional(),
    }),
    response: whatsappConversationsSchema,
  })
  @RequiresPermission(PERMISSIONS.CONVERSATIONS_READ)
  @Get('conversations')
  async list(@Query() query: { limit?: number; campaignId?: string }) {
    // The line is the one paired now, read here rather than passed in: the console must stop showing the test
    // line's conversations the day the real one is paired, without anyone changing a request.
    const line = await this.conversations.defaultLine();
    if (!line) return { line: null, items: [] };
    return { line, items: await this.conversations.list(line, query.limit ?? 100, query.campaignId) };
  }

  @ZodApi({
    summary: 'One conversation on the paired line, oldest message first',
    query: z.object({ limit: z.coerce.number().int().min(1).max(500).optional() }),
    response: whatsappThreadSchema,
  })
  @RequiresPermission(PERMISSIONS.CONVERSATIONS_READ)
  @Get('conversations/:jid/messages')
  async thread(@Param('jid') jid: string, @Query() query: { limit?: number }) {
    const line = await this.conversations.defaultLine();
    if (!line) return { line: null, conversationJid: jid, items: [] };
    return { line, conversationJid: jid, items: await this.conversations.messages(line, jid, query.limit ?? 200) };
  }

  /**
   * Send one message on the paired line, and answer with the row that will carry it.
   *
   * This is the half the console was missing: reading without answering makes the screen a viewer of other
   * people's messages, and the route exists so the platform can reply as itself.
   *
   * It does not send. The api does not own the socket, so it writes a request and the worker answers it - the
   * same seam as `pair` and `unlink`, with a status so the console can tell a queued message from a sent one.
   * 202 rather than 201: nothing here is the message, and a console that read a 201 as "delivered" would tell a
   * person their words arrived when they are still sitting in a row.
   *
   * Two refusals are worth their own answers rather than a silent row nobody will read: no socket in this
   * deployment, and a conversation that has no messages on this line. The second is deliberate - this route
   * answers a conversation, and a mistyped jid would otherwise be a message to a stranger from the platform's
   * own number.
   *
   * History is not backfilled here, on purpose. The socket asks WhatsApp only for live messages, so the list
   * starts at the day the number was paired. Turning on the library's history sync would import a person's
   * older conversations in one go on a line that is still somebody's own number; that is a decision about the
   * number, not an improvement to this route, and it needs the number to change first.
   */
  @ZodApi({
    summary: 'Ask the worker to send one message on the paired line; answers with the row that carries it',
    body: whatsappSendSchema,
    response: whatsappOutboxItemSchema,
  })
  @RequiresPermission(PERMISSIONS.CONVERSATIONS_WRITE)
  @HttpCode(202)
  @Post('conversations/:jid/messages')
  async send(
    @Param('jid') jid: string,
    @Body(new ZodPipe(whatsappSendSchema)) body: WhatsAppSendRequest,
    @Req() req: { user?: { id?: string } },
  ): Promise<WhatsAppOutboxItem> {
    if (!whatsappSocketEnabled()) {
      throw new ConflictException('whatsapp.socket_disabled');
    }
    const line = await this.conversations.defaultLine();
    if (!line) throw new ConflictException('whatsapp.not_linked');
    if (!(await this.conversations.hasConversation(line, jid))) {
      throw new NotFoundException('whatsapp.conversation_unknown');
    }
    const { row, inserted } = await this.outbox.enqueue({
      lineNumber: line,
      conversationJid: jid,
      body: body.body,
      idempotencyKey: body.idempotencyKey,
    });
    // The audit row is written for the request that created the message, not for a retry of it: a second
    // request with the same key sent nothing, and a trail that recorded it would say the platform spoke twice.
    // The message's own text is not copied here - it lives in whatsapp_messages, and an audit table that
    // carried conversations would be a second place to read them from.
    if (inserted) {
      await recordAudit(this.db, {
        scope: 'PLATFORM',
        actorUserId: req.user?.id ?? null,
        action: 'WHATSAPP_MESSAGE_SENT',
        subjectKind: 'WHATSAPP_OUTBOX',
        subjectId: row.id,
        to: { status: row.status },
        metadata: { conversationJid: jid, lineNumber: line, characters: body.body.length },
      });
    }
    return outboxItem(row);
  }
}

/**
 * The view as the wire carries it: every date an ISO string, so the shape the schema promises and the
 * shape a console receives are the same shape. Nest would serialise the dates anyway; doing it here means
 * the type on the handler is the type on the response rather than a promise about the serialiser.
 */
function shape(view: WhatsAppSessionView): WhatsAppSessionResponse {
  return {
    state: view.state,
    qr: view.qr ? { imageDataUrl: view.qr.imageDataUrl, expiresAt: view.qr.expiresAt.toISOString() } : null,
    linked: view.linked ? { phoneNumber: view.linked.phoneNumber, linkedAt: view.linked.linkedAt.toISOString() } : null,
    socketEnabled: whatsappSocketEnabled(),
    pairRequestedAt: view.pairRequestedAt ? view.pairRequestedAt.toISOString() : null,
    unlinkRequestedAt: view.unlinkRequestedAt ? view.unlinkRequestedAt.toISOString() : null,
    updatedAt: view.updatedAt.toISOString(),
  };
}

/** The outbox row as the wire carries it: dates as ISO strings, so the type on the handler is the type sent. */
function outboxItem(row: WhatsAppOutboxRow): WhatsAppOutboxItem {
  return {
    id: row.id,
    conversationJid: row.conversationJid,
    body: row.body,
    status: row.status,
    providerMessageId: row.providerMessageId,
    error: row.error,
    requestedAt: row.requestedAt.toISOString(),
    sentAt: row.sentAt ? row.sentAt.toISOString() : null,
  };
}
