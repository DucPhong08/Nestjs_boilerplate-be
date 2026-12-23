import { ConsoleLogger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { json, type NextFunction, type Request, type Response } from 'express';
import { AppModule } from './app.module';
import type { AppConfig } from './config/configuration';
import { isProd } from './config/env';

const SWAGGER_PATH = 'api';

// HSTS để nơi kết thúc TLS đặt: app không biết tên miền có chạy hoàn toàn bằng HTTPS không
function securityHeaders(_: Request, res: Response, next: NextFunction): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
}

function setupSwagger(app: NestExpressApplication): void {
  const config = new DocumentBuilder()
    .setTitle('API Documentation')
    .setDescription('API Documentation')
    .setVersion('2.0')
    .addBearerAuth()
    .build();
  const document = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup(SWAGGER_PATH, app, document, {
    swaggerOptions: { defaultModelsExpandDepth: -1 },
  });
}

export async function bootstrap(): Promise<void> {
  const logger = new ConsoleLogger({
    json: isProd(),
    logLevels: isProd()
      ? ['error', 'warn', 'log']
      : ['error', 'warn', 'log', 'debug', 'verbose'],
  });

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bufferLogs: true,
    logger,
  });

  const appCfg = app.get(ConfigService).getOrThrow<AppConfig>('app');

  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(securityHeaders);
  app.enableShutdownHooks();
  // Chỉ route import nhận nhiều dòng; body được đọc trước guard nên route khác giữ mức thấp
  app.use('/:resource/import', json({ limit: '5mb' }));
  app.useBodyParser('json', { limit: '100kb' });
  app.enableCors({ origin: appCfg.corsOrigins, credentials: true });

  if (!isProd()) setupSwagger(app);

  await app.listen(appCfg.port, appCfg.host);
}

if (require.main === module) {
  void bootstrap();
}
