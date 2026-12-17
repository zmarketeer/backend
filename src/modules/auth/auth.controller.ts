import { Body, Controller, Get, HttpCode, Patch, Post, Query, Req, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { ZodPipe } from '../../common/zod.js';
import { AuthService, changePasswordSchema, currentUserSchema, forgotPasswordSchema, resetAcceptedSchema, resetCheckSchema, resetDoneSchema, resetPasswordSchema, influencerSignupResponseSchema, influencerSignupSchema, loginSchema, refreshSchema, signupSchema, signupResponseSchema, switchBrandSchema, tokenPairSchema, updateMeSchema } from './auth.service.js';
import { Public } from './jwt-auth.guard.js';

@ApiTags('auth')
@Controller('v1/auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @ZodApi({ summary: 'Create an organization, its brand and the first owner', body: signupSchema, response: signupResponseSchema })
  @Public() @Post('signup')
  signup(@Body(new ZodPipe(signupSchema)) body: any) {
    return this.auth.signup(body);
  }

  @ZodApi({
    summary: 'An influencer creates her own account, pending platform approval',
    body: influencerSignupSchema,
    response: influencerSignupResponseSchema,
  })
  @Public() @Post('influencer-signup')
  influencerSignup(@Body(new ZodPipe(influencerSignupSchema)) body: any) {
    return this.auth.signupInfluencer(body);
  }

  @ZodApi({ summary: 'Exchange email and password for an access and refresh token', body: loginSchema, response: tokenPairSchema, status: 200 })
  @Public() @Post('login') @HttpCode(200)
  login(@Body(new ZodPipe(loginSchema)) body: any) {
    return this.auth.login(body.email, body.password);
  }

  @ZodApi({
    summary: 'Ask for a login code; the answer is the same whether or not the address has an account',
    body: z.object({ email: z.string().email() }),
    response: z.object({ accepted: z.boolean(), channel: z.string().nullable(), expiresInMinutes: z.number().int() }),
    status: 202,
  })
  @Public() @Post('login-code') @HttpCode(202)
  requestLoginCode(@Body(new ZodPipe(z.object({ email: z.string().email() }))) body: { email: string }) {
    return this.auth.requestLoginCode(body.email);
  }

  @ZodApi({
    summary: 'Exchange a login code for an access and refresh token',
    body: z.object({ email: z.string().email(), code: z.string().min(4).max(8) }),
    response: tokenPairSchema,
    status: 200,
  })
  @Public() @Post('login-code/verify') @HttpCode(200)
  verifyLoginCode(@Body(new ZodPipe(z.object({ email: z.string().email(), code: z.string().min(4).max(8) }))) body: { email: string; code: string }) {
    return this.auth.verifyLoginCode(body.email, body.code);
  }

  @ZodApi({ summary: 'Exchange a refresh token for a new token pair', body: refreshSchema, response: tokenPairSchema, status: 200 })
  @Public() @Post('refresh') @HttpCode(200)
  refresh(@Body(new ZodPipe(refreshSchema)) body: any) {
    return this.auth.refresh(body.refreshToken);
  }

  @ZodApi({
    summary: 'Ask for a password reset link; the answer is the same whether or not the address has an account',
    body: forgotPasswordSchema,
    response: resetAcceptedSchema,
    status: 202,
  })
  @Public() @Post('forgot-password') @HttpCode(202)
  async forgotPassword(@Body(new ZodPipe(forgotPasswordSchema)) body: any) {
    const { resetMinutes } = await this.auth.forgotPassword(body.email);
    return { status: 'accepted', resetMinutes };
  }

  @ZodApi({
    summary: 'Whether a reset link can still be spent, without spending it: 200 valid, 410 expired, used or unknown',
    query: z.object({ token: z.string().min(1) }),
    response: resetCheckSchema,
    status: 200,
  })
  @Public() @Get('reset-password/check')
  async checkReset(@Query('token') token: string, @Res({ passthrough: true }) res: any) {
    const result = await this.auth.checkResetToken(typeof token === 'string' ? token : '');
    res.status(result.status === 'valid' ? 200 : 410);
    return result;
  }

  @ZodApi({
    summary: 'Set a new password with a reset link; the link works once and every session of the account ends',
    body: resetPasswordSchema,
    response: resetDoneSchema,
    status: 200,
  })
  @Public() @Post('reset-password') @HttpCode(200)
  resetPassword(@Body(new ZodPipe(resetPasswordSchema)) body: any) {
    return this.auth.resetPassword(body.token, body.newPassword);
  }

  @ZodApi({ summary: 'The signed-in user', response: currentUserSchema })
  @ApiBearerAuth() @Get('me')
  me(@Req() req: any) {
    return this.auth.profile(req.user.id);
  }

  @ZodApi({ summary: 'Change your own name or mobile', body: updateMeSchema, response: currentUserSchema })
  @ApiBearerAuth() @Patch('me')
  updateMe(@Req() req: any, @Body(new ZodPipe(updateMeSchema)) body: any) {
    return this.auth.updateOwnProfile(req.user.id, body);
  }

  @ZodApi({
    summary: 'Change your own password; every other session of this account ends',
    body: changePasswordSchema,
    response: tokenPairSchema,
  })
  @ApiBearerAuth() @Patch('password')
  changePassword(@Req() req: any, @Body(new ZodPipe(changePasswordSchema)) body: any) {
    return this.auth.changePassword(req.user.id, body.currentPassword, body.newPassword);
  }
}

/**
 * Moving a session between the brands a person belongs to.
 *
 * Its own controller because it is not an auth event: the person is already signed in, and what they
 * are asking for is a session that names the brand they are working in. The route is public for the
 * same reason refresh is: the refresh token is the session, and requiring a live access token would
 * refuse the switch exactly when the token names the wrong brand.
 */
@ApiTags('auth')
@Controller('v1/brand/session')
export class BrandSessionController {
  constructor(private readonly auth: AuthService) {}

  @ZodApi({
    summary: 'Move this session to another brand the person belongs to, rotating both tokens',
    body: switchBrandSchema,
    response: tokenPairSchema,
    status: 200,
  })
  @Public() @Post('switch') @HttpCode(200)
  switchBrand(@Body(new ZodPipe(switchBrandSchema)) body: any) {
    return this.auth.switchBrand(body.refreshToken, body.brandId, body.branchId);
  }
}
