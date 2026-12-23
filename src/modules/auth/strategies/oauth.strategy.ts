import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
  mixin,
  type Type,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuthGuard, PassportStrategy } from '@nestjs/passport';
import {
  type Profile as FacebookProfile,
  Strategy as FacebookPassportStrategy,
} from 'passport-facebook';
import {
  type Profile as GoogleProfile,
  Strategy as GooglePassportStrategy,
} from 'passport-google-oauth20';
import { Observable } from 'rxjs';
import { AuthProvider } from '@/common/constants';
import { AppError } from '@/common/errors/app.error';
import type { OAuthProfile } from '../auth.types';

function toOAuthProfile(
  provider: AuthProvider,
  profile: GoogleProfile | FacebookProfile,
): OAuthProfile {
  return {
    provider,
    providerId: profile.id,
    email: profile.emails?.[0]?.value ?? '',
    firstName: profile.name?.givenName ?? '',
    lastName: profile.name?.familyName ?? '',
    avatar: profile.photos?.[0]?.value,
  };
}

@Injectable()
export class GoogleStrategy extends PassportStrategy(
  GooglePassportStrategy,
  'google',
) {
  constructor(config: ConfigService) {
    super({
      clientID: config.get<string>('oauth.google.clientId') ?? '',
      clientSecret: config.get<string>('oauth.google.clientSecret') ?? '',
      callbackURL: config.get<string>('oauth.google.callbackUrl') ?? '',
      scope: ['email', 'profile'],
    });
  }

  validate(
    _accessToken: string,
    _refreshToken: string,
    profile: GoogleProfile,
  ): OAuthProfile {
    return {
      ...toOAuthProfile(AuthProvider.GOOGLE, profile),
      emailVerified: profile.emails?.[0]?.verified === true,
    };
  }
}

@Injectable()
export class FacebookStrategy extends PassportStrategy(
  FacebookPassportStrategy,
  'facebook',
) {
  constructor(config: ConfigService) {
    super({
      clientID: config.get<string>('oauth.facebook.clientId') ?? '',
      clientSecret: config.get<string>('oauth.facebook.clientSecret') ?? '',
      callbackURL: config.get<string>('oauth.facebook.callbackUrl') ?? '',
      scope: ['email'],
      profileFields: ['emails', 'name', 'photos'],
    });
  }

  validate(
    _accessToken: string,
    _refreshToken: string,
    profile: FacebookProfile,
  ): OAuthProfile {
    return toOAuthProfile(AuthProvider.FACEBOOK, profile);
  }
}

export function OAuthGuard(provider: 'google' | 'facebook'): Type<CanActivate> {
  @Injectable()
  class DynamicOAuthGuard extends AuthGuard(provider) {
    constructor(private readonly config: ConfigService) {
      super({ session: false });
    }

    canActivate(
      context: ExecutionContext,
    ): boolean | Promise<boolean> | Observable<boolean> {
      const clientId = this.config.get<string>(`oauth.${provider}.clientId`);
      if (!clientId) {
        throw AppError.badRequest('OAUTH_NOT_CONFIGURED');
      }
      return super.canActivate(context);
    }
  }

  return mixin(DynamicOAuthGuard);
}
