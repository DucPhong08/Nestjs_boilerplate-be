import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { AppError } from '@/common/errors/app.error';
import type { IAuthUser } from '@/common/interfaces/auth-user.interface';
import type { AuthConfig } from '@/config/configuration';
import type { JwtPayload } from '../auth.types';
import { SessionService } from '../services/session.service';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor(
    configService: ConfigService,
    private readonly sessionService: SessionService,
  ) {
    const auth = configService.get<AuthConfig>('auth');
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: auth?.jwtSecret ?? 'dev-access-secret',
      issuer: auth?.jwtIssuer ?? 'hoc-tap-auth',
      audience: auth?.jwtAudience ?? 'hoc-tap-client',
    });
  }

  async validate(payload: JwtPayload): Promise<IAuthUser> {
    if (!payload || payload.type !== 'access') {
      throw AppError.unauthorized('error-invalid-token-type');
    }
    if (!payload.sub || !payload.sessionId) {
      throw AppError.unauthorized('error-invalid-token-payload');
    }

    const session = await this.sessionService.validate(payload.sessionId);
    if (!session || session.user.id !== payload.sub) {
      throw AppError.unauthorized('error-session-revoked');
    }

    return {
      id: session.user.id,
      email: session.user.email,
      role: session.user.role,
      sessionId: session.id,
    };
  }
}
