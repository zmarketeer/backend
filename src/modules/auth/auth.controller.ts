import { Body, Controller, Get, HttpCode, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodPipe } from '../../common/zod.js';
import { AuthService, loginSchema, signupSchema } from './auth.service.js';
import { Public } from './jwt-auth.guard.js';

@ApiTags('auth')
@Controller('v1/auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public() @Post('signup')
  signup(@Body(new ZodPipe(signupSchema)) body: any) {
    return this.auth.signup(body);
  }

  @Public() @Post('login') @HttpCode(200)
  login(@Body(new ZodPipe(loginSchema)) body: any) {
    return this.auth.login(body.email, body.password);
  }

  @Public() @Post('refresh') @HttpCode(200)
  refresh(@Body(new ZodPipe(z.object({ refreshToken: z.string().min(1) }))) body: any) {
    return this.auth.refresh(body.refreshToken);
  }

  @ApiBearerAuth() @Get('me')
  me(@Req() req: any) {
    return req.user;
  }
}
