import { type LogLevel } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { json } from 'express';
import { AppModule } from './app.module';
import type { AppConfig } from './config/configuration';
import { isProd } from './config/env';

const SWAGGER_PATH = 'api';

export async function bootstrap(): Promise<void> {
  const logger: LogLevel[] = isProd()
    ? ['error', 'warn']
    : ['error', 'warn', 'log', 'debug', 'verbose'];

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bufferLogs: true,
    logger,
  });

  const appCfg = app.get(ConfigService).getOrThrow<AppConfig>('app');

  app.set('trust proxy', 1);
  app.enableShutdownHooks();
  // Chỉ route import nhận nhiều dòng; body được đọc trước guard nên route khác giữ mức thấp
  app.use('/:resource/import', json({ limit: '5mb' }));
  app.useBodyParser('json', { limit: '100kb' });
  app.enableCors({ origin: appCfg.corsOrigins, credentials: true });

  const swaggerConfig = new DocumentBuilder()
    .setTitle('API Documentation')
    .setDescription('API Documentation')
    .setVersion('2.0')
    .addBearerAuth()
    .build();
  const document = SwaggerModule.createDocument(app, swaggerConfig);
  SwaggerModule.setup(SWAGGER_PATH, app, document, {
    swaggerOptions: { defaultModelsExpandDepth: -1 },
  });

  await app.listen(appCfg.port, appCfg.host);
}

if (require.main === module) {
  void bootstrap();
}
