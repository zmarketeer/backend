import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { ZodPipe } from '../../common/zod.js';
import { BrandRoles, BrandWorkspaceGuard, MARKETING_ROLES } from '../brands/brand-workspace.guard.js';
import {
  attachmentKeyQuerySchema,
  attachmentTicketSchema,
  attachmentUrlSchema,
  ChatService,
  conversationPageSchema,
  conversationQuerySchema,
  messagePageSchema,
  messageQuerySchema,
  messageSchema,
  presignAttachmentSchema,
  realtimeTokenSchema,
  sendMessageSchema,
} from './chat.service.js';

/**
 * Three doors to one model. The paths differ because the guards differ: an influencer is her own
 * identity, a brand works inside the brand the header names, and the platform is a role. What each
 * door returns is the same row, so a surface never has to translate between three shapes.
 */

const readSchema = z.object({ conversationId: z.string().uuid(), lastReadAt: z.coerce.date() });

const viewerOf = (req: any) => ({ userId: req.user.id, role: req.user.role, brandId: req.brand?.brandId });

@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles('PLATFORM_ADMIN')
@Controller('v1/admin/conversations')
export class AdminChatController {
  constructor(private readonly chat: ChatService) {}

  @ZodApi({
    summary: 'Every thread the platform can read, newest activity first',
    query: conversationQuerySchema,
    response: conversationPageSchema,
  })
  @Get()
  list(@Req() req: any, @Query(new ZodPipe(conversationQuerySchema)) query: z.infer<typeof conversationQuerySchema>) {
    return this.chat.list(viewerOf(req), query);
  }

  @ZodApi({ summary: 'The platform thread with one influencer, opened if it does not exist', response: conversationPageSchema.shape.items.element })
  @Post('with/influencer/:influencerId')
  withInfluencer(@Req() req: any, @Param('influencerId', ParseUUIDPipe) influencerId: string) {
    return this.chat.openAdminInfluencer(viewerOf(req), influencerId);
  }

  @ZodApi({ summary: 'The platform thread with one brand, opened if it does not exist', response: conversationPageSchema.shape.items.element })
  @Post('with/brand/:brandId')
  withBrand(@Req() req: any, @Param('brandId', ParseUUIDPipe) brandId: string) {
    return this.chat.openAdminBrand(viewerOf(req), brandId);
  }

  @ZodApi({ summary: 'One page of a thread', query: messageQuerySchema, response: messagePageSchema })
  @Get(':id/messages')
  messages(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Query(new ZodPipe(messageQuerySchema)) query: z.infer<typeof messageQuerySchema>,
  ) {
    return this.chat.messages(viewerOf(req), id, query);
  }

  @ZodApi({ summary: 'Say something in a thread the platform is a side of', body: sendMessageSchema, response: messageSchema })
  @Post(':id/messages')
  send(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(sendMessageSchema)) body: z.infer<typeof sendMessageSchema>) {
    return this.chat.send(viewerOf(req), id, body);
  }

  /**
   * Attachments arrive in two steps: this door mints an upload inside the thread, and the message
   * that follows names the key. The key is minted here rather than by the caller, so a file can only
   * ever be attached to the conversation it was uploaded for.
   */
  @ZodApi({ summary: 'Where to upload one attachment for a message in this thread', body: presignAttachmentSchema, response: attachmentTicketSchema })
  @Post(':id/attachments/presign')
  presignAttachment(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(presignAttachmentSchema)) body: z.infer<typeof presignAttachmentSchema>,
  ) {
    return this.chat.presignAttachment(viewerOf(req), id, body);
  }

  @ZodApi({ summary: 'A short-lived link to one attachment of a thread', query: attachmentKeyQuerySchema, response: attachmentUrlSchema })
  @Get(':id/attachments')
  attachment(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Query(new ZodPipe(attachmentKeyQuerySchema)) query: z.infer<typeof attachmentKeyQuerySchema>,
  ) {
    return this.chat.attachmentUrl(viewerOf(req), id, query.key);
  }

  @ZodApi({ summary: 'Move this reader’s mark to now', response: readSchema })
  @Post(':id/read')
  read(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.chat.markRead(viewerOf(req), id);
  }
}

@ApiTags('brand')
@ApiBearerAuth()
@ApiHeader({ name: 'X-Brand-Id', required: false, description: 'Optional restatement of the brand the session is signed in to; the token decides' })
@UseGuards(BrandWorkspaceGuard)
@Controller('v1/brand/conversations')
export class BrandChatController {
  constructor(private readonly chat: ChatService) {}

  @ZodApi({
    summary: 'This brand’s threads: with the platform, and with influencers',
    query: conversationQuerySchema,
    response: conversationPageSchema,
  })
  @Get()
  @BrandRoles(...MARKETING_ROLES)
  list(@Req() req: any, @Query(new ZodPipe(conversationQuerySchema)) query: z.infer<typeof conversationQuerySchema>) {
    return this.chat.list(viewerOf(req), query);
  }

  // Declared before `with/:influencerId`, because a literal path segment has to be matched before the
  // one that takes a uuid: otherwise "platform" is read as an id and answers 400.
  @ZodApi({ summary: 'This brand’s thread with the platform, opened if it does not exist', response: conversationPageSchema.shape.items.element })
  @Post('with/platform')
  @BrandRoles(...MARKETING_ROLES)
  support(@Req() req: any) {
    return this.chat.openBrandSupport(viewerOf(req));
  }

  @ZodApi({ summary: 'This brand’s thread with one influencer, opened if it does not exist', response: conversationPageSchema.shape.items.element })
  @Post('with/:influencerId')
  @BrandRoles(...MARKETING_ROLES)
  withInfluencer(@Req() req: any, @Param('influencerId', ParseUUIDPipe) influencerId: string) {
    return this.chat.openBrandInfluencer(viewerOf(req), influencerId);
  }

  @ZodApi({ summary: 'One page of a thread', query: messageQuerySchema, response: messagePageSchema })
  @Get(':id/messages')
  @BrandRoles(...MARKETING_ROLES)
  messages(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Query(new ZodPipe(messageQuerySchema)) query: z.infer<typeof messageQuerySchema>,
  ) {
    return this.chat.messages(viewerOf(req), id, query);
  }

  @ZodApi({ summary: 'Say something in one of this brand’s threads', body: sendMessageSchema, response: messageSchema })
  @Post(':id/messages')
  @BrandRoles(...MARKETING_ROLES)
  send(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(sendMessageSchema)) body: z.infer<typeof sendMessageSchema>) {
    return this.chat.send(viewerOf(req), id, body);
  }

  /**
   * Attachments arrive in two steps: this door mints an upload inside the thread, and the message
   * that follows names the key. The key is minted here rather than by the caller, so a file can only
   * ever be attached to the conversation it was uploaded for.
   */
  @ZodApi({ summary: 'Where to upload one attachment for a message in this thread', body: presignAttachmentSchema, response: attachmentTicketSchema })
  @Post(':id/attachments/presign')
  @BrandRoles(...MARKETING_ROLES)
  presignAttachment(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(presignAttachmentSchema)) body: z.infer<typeof presignAttachmentSchema>,
  ) {
    return this.chat.presignAttachment(viewerOf(req), id, body);
  }

  @ZodApi({ summary: 'A short-lived link to one attachment of a thread', query: attachmentKeyQuerySchema, response: attachmentUrlSchema })
  @Get(':id/attachments')
  @BrandRoles(...MARKETING_ROLES)
  attachment(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Query(new ZodPipe(attachmentKeyQuerySchema)) query: z.infer<typeof attachmentKeyQuerySchema>,
  ) {
    return this.chat.attachmentUrl(viewerOf(req), id, query.key);
  }

  @ZodApi({ summary: 'Move this reader’s mark to now', response: readSchema })
  @Post(':id/read')
  @BrandRoles(...MARKETING_ROLES)
  read(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.chat.markRead(viewerOf(req), id);
  }
}

@ApiTags('influencer')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles('INFLUENCER')
@Controller('v1/influencer/conversations')
export class InfluencerChatController {
  constructor(private readonly chat: ChatService) {}

  @ZodApi({ summary: 'Her threads: with the platform, and with brands', query: conversationQuerySchema, response: conversationPageSchema })
  @Get()
  list(@Req() req: any, @Query(new ZodPipe(conversationQuerySchema)) query: z.infer<typeof conversationQuerySchema>) {
    return this.chat.list(viewerOf(req), query);
  }

  @ZodApi({ summary: 'Her thread with the platform, opened if it does not exist', response: conversationPageSchema.shape.items.element })
  @Post('support')
  support(@Req() req: any) {
    return this.chat.openSupport(viewerOf(req));
  }

  @ZodApi({ summary: 'One page of a thread', query: messageQuerySchema, response: messagePageSchema })
  @Get(':id/messages')
  messages(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Query(new ZodPipe(messageQuerySchema)) query: z.infer<typeof messageQuerySchema>,
  ) {
    return this.chat.messages(viewerOf(req), id, query);
  }

  @ZodApi({ summary: 'Reply in one of her threads', body: sendMessageSchema, response: messageSchema })
  @Post(':id/messages')
  send(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(sendMessageSchema)) body: z.infer<typeof sendMessageSchema>) {
    return this.chat.send(viewerOf(req), id, body);
  }

  /**
   * Attachments arrive in two steps: this door mints an upload inside the thread, and the message
   * that follows names the key. The key is minted here rather than by the caller, so a file can only
   * ever be attached to the conversation it was uploaded for.
   */
  @ZodApi({ summary: 'Where to upload one attachment for a message in this thread', body: presignAttachmentSchema, response: attachmentTicketSchema })
  @Post(':id/attachments/presign')
  presignAttachment(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(presignAttachmentSchema)) body: z.infer<typeof presignAttachmentSchema>,
  ) {
    return this.chat.presignAttachment(viewerOf(req), id, body);
  }

  @ZodApi({ summary: 'A short-lived link to one attachment of a thread', query: attachmentKeyQuerySchema, response: attachmentUrlSchema })
  @Get(':id/attachments')
  attachment(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Query(new ZodPipe(attachmentKeyQuerySchema)) query: z.infer<typeof attachmentKeyQuerySchema>,
  ) {
    return this.chat.attachmentUrl(viewerOf(req), id, query.key);
  }

  @ZodApi({ summary: 'Move her mark to now', response: readSchema })
  @Post(':id/read')
  read(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.chat.markRead(viewerOf(req), id);
  }
}

/**
 * The socket's front door. The token names the channels this caller may subscribe to and is minted
 * from the threads they can actually read, so it is the same rule as every route above rather than a
 * second one that could drift from them.
 */
@ApiTags('chat')
@ApiBearerAuth()
@Controller('v1/realtime')
export class RealtimeController {
  constructor(private readonly chat: ChatService) {}

  @ZodApi({ summary: 'A Centrifugo connection token for the channels this caller may read', response: realtimeTokenSchema })
  @Get('token')
  async token(@Req() req: any) {
    // The host comes from the request, not a second configured value: a browser that reached this route at
    // api.oktomart.com is told to open its socket at api.oktomart.com, which the API forwards.
    return this.chat.realtimeDoor(viewerOf(req), {
      proto: req.headers['x-forwarded-proto'],
      host: req.headers['x-forwarded-host'] ?? req.headers.host,
    });
  }
}
