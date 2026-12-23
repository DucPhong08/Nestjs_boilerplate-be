import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import type { AuthUser } from '@/common/interfaces/auth-user';
import { jwtOptions } from '../auth.config';
import type { JwtPayload } from '../auth.types';
import { SessionService } from '../services/session.service';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor(
    configService: ConfigService,
    private readonly sessionService: SessionService,
  ) {
    const { secret, signOptions } = jwtOptions(configService);
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: secret,
      issuer: signOptions.issuer,
      audience: signOptions.audience,
    });
  }

  validate(payload: JwtPayload): Promise<AuthUser> {
    return this.sessionService.toAuthUser(payload);
  }
}
