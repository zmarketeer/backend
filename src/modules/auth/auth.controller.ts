import { Body, Controller, Get, HttpCode, Patch, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { ZodApi } from '../../common/openapi.js';
import { ZodPipe } from '../../common/zod.js';
import { AuthService, changePasswordSchema, currentUserSchema, influencerSignupResponseSchema, influencerSignupSchema, loginSchema, refreshSchema, signupSchema, signupResponseSchema, tokenPairSchema, updateMeSchema } from './auth.service.js';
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

  @ZodApi({ summary: 'Exchange a refresh token for a new token pair', body: refreshSchema, response: tokenPairSchema, status: 200 })
  @Public() @Post('refresh') @HttpCode(200)
  refresh(@Body(new ZodPipe(refreshSchema)) body: any) {
    return this.auth.refresh(body.refreshToken);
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
