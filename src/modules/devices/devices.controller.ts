import { Body, Controller, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { ZodPipe } from '../../common/zod.js';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import { DevicesService, registerDeviceSchema, registerWebDeviceSchema, unregisterDeviceSchema } from './devices.service.js';

const deviceSchema = z.object({
  id: z.string().uuid(),
  platform: z.enum(['IOS', 'ANDROID', 'WEB']),
  registeredAt: z.coerce.date(),
  lastSeenAt: z.coerce.date(),
});

/**
 * The app's own registrations. Any signed-in user may register a device, because the person who
 * reads the journal is the person whose phone it is, whatever their role.
 */
@ApiTags('devices')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('v1/devices')
export class DevicesController {
  constructor(private readonly devices: DevicesService) {}

  @Post()
  @ZodApi({
    summary: 'Register this device to receive OS notifications',
    body: registerDeviceSchema,
    response: deviceSchema,
  })
  register(
    @Req() req: { user: { id: string } },
    @Body(new ZodPipe(registerDeviceSchema)) body: z.infer<typeof registerDeviceSchema>,
  ) {
    return this.devices.register(req.user.id, body);
  }

  @Post('web')
  @ZodApi({
    summary: 'Register this browser subscription to receive web push',
    body: registerWebDeviceSchema,
    response: deviceSchema,
  })
  registerWeb(
    @Req() req: { user: { id: string } },
    @Body(new ZodPipe(registerWebDeviceSchema)) body: z.infer<typeof registerWebDeviceSchema>,
  ) {
    return this.devices.registerWeb(req.user.id, body);
  }

  @Post('unregister')
  @ZodApi({
    summary: 'Stop sending notifications to this device',
    body: unregisterDeviceSchema,
    response: z.object({ revoked: z.boolean() }),
  })
  unregister(
    @Req() req: { user: { id: string } },
    @Body(new ZodPipe(unregisterDeviceSchema)) body: z.infer<typeof unregisterDeviceSchema>,
  ) {
    return this.devices.unregister(req.user.id, body.token);
  }
}
