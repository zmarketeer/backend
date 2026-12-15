import { Controller, Get, HttpCode, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { ZodApi } from '../../common/openapi.js';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { WhatsAppSessionService, type WhatsAppSessionView } from './whatsapp-session.service.js';
import { whatsappSocketEnabled } from './whatsapp-socket.js';
import { whatsappSessionSchema, type WhatsAppSessionResponse } from './whatsapp.schema.js';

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
@UseGuards(RolesGuard)
@Roles('PLATFORM_ADMIN')
@Controller('v1/admin/whatsapp')
export class AdminWhatsAppController {
  constructor(private readonly sessions: WhatsAppSessionService) {}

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
