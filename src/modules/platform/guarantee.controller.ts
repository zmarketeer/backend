import { Body, Controller, Get, Put, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { ZodPipe } from '../../common/zod.js';
import { guaranteePeriodSchema, setGuaranteePeriodSchema } from './guarantee.schema.js';
import { GuaranteeService } from './guarantee.service.js';

/**
 * How long money waits after its campaign ends before an influencer can ask for it. Admin only: she never
 * reads the setting, only the release time on her own lines.
 */
@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles('PLATFORM_ADMIN')
@Controller('v1/admin/guarantee-period')
export class AdminGuaranteeController {
  constructor(private readonly guarantee: GuaranteeService) {}

  @ZodApi({
    summary: 'The guarantee period in force, with when it last changed and who changed it',
    response: guaranteePeriodSchema,
  })
  @Get()
  read() {
    return this.guarantee.read();
  }

  @ZodApi({
    summary: 'Change the guarantee period: applies from now on and never rewrites a line already released',
    body: setGuaranteePeriodSchema,
    response: guaranteePeriodSchema,
  })
  @Put()
  set(@Body(new ZodPipe(setGuaranteePeriodSchema)) body: z.infer<typeof setGuaranteePeriodSchema>, @Req() req: any) {
    return this.guarantee.set(body.hours, req.user.id);
  }
}
