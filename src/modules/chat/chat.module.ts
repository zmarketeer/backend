import { Global, Module } from '@nestjs/common';
import { AdminChatController, BrandChatController, InfluencerChatController, RealtimeController } from './chat.controller.js';
import { ChatRealtimeService } from './chat.realtime.js';
import { ChatService } from './chat.service.js';

@Global()
@Module({
  controllers: [AdminChatController, BrandChatController, InfluencerChatController, RealtimeController],
  providers: [ChatService, ChatRealtimeService],
  exports: [ChatService, ChatRealtimeService],
})
export class ChatModule {}
