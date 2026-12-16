import * as path from 'node:path';
import {
  ClassSerializerInterceptor,
  MiddlewareConsumer,
  Module,
  NestModule,
  RequestMethod,
} from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import {
  APP_FILTER,
  APP_GUARD,
  APP_INTERCEPTOR,
  APP_PIPE,
  DiscoveryModule,
  Reflector,
} from '@nestjs/core';
import { BullModule } from '@nestjs/bull';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import {
  AcceptLanguageResolver,
  HeaderResolver,
  I18nModule,
  QueryResolver,
} from 'nestjs-i18n';
import { AppExceptionFilter } from './common/filters/exception.filter';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';
import { RolesGuard } from './common/guards/roles.guard';
import { RoutePolicyScanner } from './common/guards/route-policy.scanner';
import { TimeoutInterceptor } from './common/interceptors/timeout.interceptor';
import { TransformInterceptor } from './common/interceptors/transform.interceptor';
import { LoggingMiddleware } from './common/middleware/logging.middleware';
import { validationPipe } from './common/pipes/validation.pipe';
import configuration from './config/configuration';
import { hasRedisConfigured, isProd } from './config/env';
import { DatabaseModule } from './infra/repositories/database.module';
import { CacheModule } from './infra/cache/redis-cache.service';
import { MonitoringModule } from './infra/monitoring/monitoring.controller';
import { WebsocketModule } from './infra/websocket/websocket.gateway';
import { AuditLogsModule } from './modules/audit-logs/audit-logs.module';
import { AuthModule } from './modules/auth/auth.module';
import { SettingsModule } from './modules/settings/settings.module';
import { UsersModule } from './modules/users/users.module';

const hasRedis = hasRedisConfigured();

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      ignoreEnvFile:
        process.env.NODE_ENV === 'test' || Boolean(process.env.JEST_WORKER_ID),
      load: [configuration],
    }),
    ...(hasRedis
      ? [
          BullModule.forRootAsync({
            imports: [ConfigModule],
            inject: [ConfigService],
            useFactory: (config: ConfigService) => ({
              redis: {
                host: config.get<string>('cache.redis.host', 'localhost'),
                port: config.get<number>('cache.redis.port', 6379),
                password:
                  config.get<string>('cache.redis.password') || undefined,
                db: config.get<number>('cache.redis.db', 0),
                maxRetriesPerRequest: null,
              },
            }),
          }),
        ]
      : []),
    I18nModule.forRoot({
      fallbackLanguage: 'vi',
      loaderOptions: {
        path: path.join(__dirname, '/common/i18n/'),
        watch:
          !isProd() &&
          process.env.NODE_ENV !== 'test' &&
          !process.env.JEST_WORKER_ID,
      },
      resolvers: [
        new QueryResolver(['lang', 'l']),
        new HeaderResolver(['x-custom-lang']),
        AcceptLanguageResolver,
      ],
    }),
    DatabaseModule.forRoot(),
    DiscoveryModule,
    CacheModule,
    MonitoringModule,
    WebsocketModule,
    ScheduleModule.forRoot(),
    AuthModule,
    UsersModule,
    SettingsModule,
    AuditLogsModule,
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 120 }]),
  ],
  providers: [
    RoutePolicyScanner,
    { provide: APP_PIPE, useFactory: validationPipe },
    { provide: APP_FILTER, useClass: AppExceptionFilter },
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    {
      provide: APP_INTERCEPTOR,
      inject: [ConfigService, Reflector],
      useFactory: (config: ConfigService, reflector: Reflector) =>
        new TimeoutInterceptor(
          config.get<number>('app.timeout') ?? 15_000,
          reflector,
        ),
    },
    { provide: APP_INTERCEPTOR, useClass: ClassSerializerInterceptor },
    { provide: APP_INTERCEPTOR, useClass: TransformInterceptor },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(LoggingMiddleware).forRoutes({
      path: '{*path}',
      method: RequestMethod.ALL,
    });
  }
}
