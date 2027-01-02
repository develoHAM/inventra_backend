import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { ConfigService } from '@nestjs/config';
import { Env } from './config/env.schema';
import { ValidationPipe } from '@nestjs/common';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  const config = app.get(ConfigService<Env, true>);

  const port = config.get('PORT', { infer: true });

  // Whose X-Forwarded-For to believe: decides request.ip, which the rate
  // limits count by. 0: nobody's, the connection's own address.
  app.set('trust proxy', config.get('TRUST_PROXY', { infer: true }) ?? 0);

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  await app.listen(port);
  console.log(`🚀 Inventra API running on http://localhost:${port}`);
}
bootstrap();
