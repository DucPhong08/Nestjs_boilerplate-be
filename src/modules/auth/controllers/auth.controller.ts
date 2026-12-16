import { Body, Controller, Get, Post, Req, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { Authorize, Public, ReqUser } from '@/common/decorators';
import { Role } from '@/common/constants';
import type { AuthUser } from '@/common/interfaces/auth-user';
import type {
  AuthResult,
  OAuthProfile,
  RequestMeta,
  TokenPair,
  UserProfile,
} from '../auth.types';
import { LoginDto, RefreshTokenDto, RegisterDto } from '../dto/auth.dto';
import { AuthService } from '../services/auth.service';
import { OAuthGuard } from '../strategies/oauth.strategy';

const metaOf = (req: Pick<Request, 'ip' | 'headers'>): RequestMeta => ({
  ipAddress: req.ip,
  userAgent: req.headers['user-agent'],
});

const GoogleGuard = OAuthGuard('google');
const FacebookGuard = OAuthGuard('facebook');

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('register')
  register(@Body() dto: RegisterDto, @Req() req: Request): Promise<AuthResult> {
    return this.authService.register(dto, metaOf(req));
  }

  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('login')
  login(@Body() dto: LoginDto, @Req() req: Request): Promise<AuthResult> {
    return this.authService.login(dto, metaOf(req));
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('refresh')
  refresh(
    @Body() dto: RefreshTokenDto,
    @Req() req: Request,
  ): Promise<TokenPair> {
    return this.authService.refresh(dto.refreshToken, metaOf(req));
  }

  @Post('logout')
  @Authorize(Role.USER, Role.ADMIN)
  logout(
    @ReqUser() user: AuthUser,
    @Req() req: Request,
  ): Promise<{ success: boolean }> {
    return this.authService.logout(user.sessionId, user.id, metaOf(req));
  }

  @Post('logout-all')
  @Authorize(Role.USER, Role.ADMIN)
  logoutAll(
    @ReqUser() user: AuthUser,
    @Req() req: Request,
  ): Promise<{ success: boolean; revokedCount: number }> {
    return this.authService.logoutAll(user.id, undefined, metaOf(req));
  }

  @Get('me')
  @Authorize(Role.USER, Role.ADMIN)
  me(@ReqUser('id') userId: string): Promise<UserProfile> {
    return this.authService.me(userId);
  }

  @Public()
  @Get('google')
  @UseGuards(GoogleGuard)
  googleAuth(): void {}

  @Public()
  @Get('google/callback')
  @UseGuards(GoogleGuard)
  googleCallback(
    @Req() req: Omit<Request, 'user'> & { user: OAuthProfile },
  ): Promise<AuthResult> {
    return this.authService.loginOAuth(req.user, metaOf(req));
  }

  @Public()
  @Get('facebook')
  @UseGuards(FacebookGuard)
  facebookAuth(): void {}

  @Public()
  @Get('facebook/callback')
  @UseGuards(FacebookGuard)
  facebookCallback(
    @Req() req: Omit<Request, 'user'> & { user: OAuthProfile },
  ): Promise<AuthResult> {
    return this.authService.loginOAuth(req.user, metaOf(req));
  }
}
