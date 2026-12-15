import { Global, Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import type { StringValue } from 'ms';
import { WS_AUTH_VERIFIER } from '@/common/interfaces/ws-auth.interface';
import type { AuthConfig } from '@/config/configuration';
import { RepositoryProvider } from '@/infra/repositories/common/repository';
import { UsersModule } from '../users/users.module';
import { AuthController } from './controllers/auth.controller';
import { SessionEntity } from './entities/session.entity';
import { SessionMikroRepository } from './repositories/session-mikro.repository';
import { AuthService } from './services/auth.service';
import { SessionService } from './services/session.service';
import { JwtStrategy } from './strategies/jwt.strategy';
import { FacebookStrategy, GoogleStrategy } from './strategies/oauth.strategy';

@Global()
@Module({
  imports: [
    UsersModule,
    PassportModule.register({ defaultStrategy: 'jwt', session: false }),
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const auth = config.get<AuthConfig>('auth');
        return {
          secret: auth?.jwtSecret ?? 'dev-access-secret',
          signOptions: {
            expiresIn: (auth?.jwtExpiresIn ?? '15m') as StringValue,
            issuer: auth?.jwtIssuer ?? 'hoc-tap-auth',
            audience: auth?.jwtAudience ?? 'hoc-tap-client',
          },
          verifyOptions: {
            issuer: auth?.jwtIssuer ?? 'hoc-tap-auth',
            audience: auth?.jwtAudience ?? 'hoc-tap-client',
          },
        };
      },
    }),
  ],
  controllers: [AuthController],
  providers: [
    RepositoryProvider(SessionEntity, SessionMikroRepository),
    SessionService,
    { provide: WS_AUTH_VERIFIER, useExisting: SessionService },
    AuthService,
    JwtStrategy,
    {
      provide: GoogleStrategy,
      useFactory: (config: ConfigService) =>
        config.get<string>('oauth.google.clientId')
          ? new GoogleStrategy(config)
          : null,
      inject: [ConfigService],
    },
    {
      provide: FacebookStrategy,
      useFactory: (config: ConfigService) =>
        config.get<string>('oauth.facebook.clientId')
          ? new FacebookStrategy(config)
          : null,
      inject: [ConfigService],
    },
  ],
  exports: [
    AuthService,
    SessionService,
    WS_AUTH_VERIFIER,
    JwtStrategy,
    PassportModule,
  ],
})
export class AuthModule {}
