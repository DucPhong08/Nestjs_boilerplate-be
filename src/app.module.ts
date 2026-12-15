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
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';
import { RolesGuard } from './common/guards/roles.guard';
import { RoutePolicyScanner } from './common/guards/route-policy.scanner';
import { TimeoutInterceptor } from './common/interceptors/timeout.interceptor';
import { TransformInterceptor } from './common/interceptors/transform.interceptor';
import { RequestLoggingMiddleware } from './common/middleware/request-logging.middleware';
import { createValidationPipe } from './common/pipes/app-validation.pipe';
import configuration from './config/configuration';
import {
  MikroOrmDatabaseModule,
  MultiOrmMiddleware,
} from './database/mikro-orm.module';
import { CacheModule } from './infra/cache/cache.module';
import { MonitoringModule } from './infra/monitoring/monitoring.module';
import { WebsocketModule } from './infra/websocket/websocket.module';
import { AuditLogsModule } from './modules/audit-logs/audit-logs.module';
import { AuthModule } from './modules/auth/auth.module';
import { SettingsModule } from './modules/settings/settings.module';
import { UsersModule } from './modules/users/users.module';

const hasRedis = Boolean(process.env.REDIS_HOST);

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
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
        watch: true,
      },
      resolvers: [
        new QueryResolver(['lang', 'l']),
        new HeaderResolver(['x-custom-lang']),
        AcceptLanguageResolver,
      ],
    }),
    MikroOrmDatabaseModule,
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
    { provide: APP_PIPE, useFactory: createValidationPipe },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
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
    consumer.apply(MultiOrmMiddleware, RequestLoggingMiddleware).forRoutes({
      path: '{*path}',
      method: RequestMethod.ALL,
    });
  }
}
