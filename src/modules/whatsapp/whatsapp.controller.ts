import { Controller, Get, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { WhatsAppSessionService, type WhatsAppSessionView } from './whatsapp-session.service.js';
import { whatsappSocketEnabled } from './whatsapp-socket.js';
import { whatsappSessionSchema, whatsappConversationsSchema, whatsappThreadSchema, type WhatsAppSessionResponse } from './whatsapp.schema.js';
import { WhatsAppConversationsService } from './whatsapp-conversations.service.js';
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
    summary: 'The conversations on the line that is paired now, newest first',
    query: z.object({ limit: z.coerce.number().int().min(1).max(200).optional() }),
    response: whatsappConversationsSchema,
  })
  @RequiresPermission(PERMISSIONS.CONVERSATIONS_READ)
  @Get('conversations')
  async list(@Query() query: { limit?: number }) {
    // The line is the one paired now, read here rather than passed in: the console must stop showing the test
    // line's conversations the day the real one is paired, without anyone changing a request.
    const line = await this.conversations.defaultLine();
    if (!line) return { line: null, items: [] };
    return { line, items: await this.conversations.list(line, query.limit ?? 100) };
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
