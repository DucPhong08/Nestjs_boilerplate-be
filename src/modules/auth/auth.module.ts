import { Global, Module, type Provider } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { WS_AUTH_VERIFIER } from '@/infra/websocket/websocket.gateway';
import { RepositoryProvider } from '@/infra/repositories/common/repository';
import { UsersModule } from '../users/users.module';
import { jwtOptions } from './auth.config';
import { AuthController } from './controllers/auth.controller';
import { SessionEntity } from './entities/session.entity';
import { SessionRepository } from './repositories/session.repository';
import { AuthService } from './services/auth.service';
import { SessionService } from './services/session.service';
import { JwtStrategy } from './strategies/jwt.strategy';
import { FacebookStrategy, GoogleStrategy } from './strategies/oauth.strategy';

function optionalStrategy<T>(
  StrategyClass: new (config: ConfigService) => T,
  provider: 'google' | 'facebook',
): Provider {
  return {
    provide: StrategyClass,
    useFactory: (config: ConfigService) =>
      config.get<string>(`oauth.${provider}.clientId`)
        ? new StrategyClass(config)
        : null,
    inject: [ConfigService],
  };
}

@Global()
@Module({
  imports: [
    UsersModule,
    PassportModule.register({ defaultStrategy: 'jwt', session: false }),
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => jwtOptions(config),
    }),
  ],
  controllers: [AuthController],
  providers: [
    ...RepositoryProvider(SessionEntity, SessionRepository),
    SessionService,
    { provide: WS_AUTH_VERIFIER, useExisting: SessionService },
    AuthService,
    JwtStrategy,
    optionalStrategy(GoogleStrategy, 'google'),
    optionalStrategy(FacebookStrategy, 'facebook'),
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
