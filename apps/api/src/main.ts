import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { SwaggerModule } from '@nestjs/swagger';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module';
import { buildOpenApi, configureApp } from './bootstrap';
import { assertPiiKey } from './common/pii';
import { assertSecurityConfig } from './common/security';

async function main() {
  assertPiiKey(); // fail fast in production without PII_ENCRYPTION_KEY
  assertSecurityConfig(); // ...or with a guessable JWT secret or open CORS
  const app = await NestFactory.create(AppModule.register({ queue: true }), { rawBody: true, bufferLogs: true });
  app.useLogger(app.get(Logger));
  app.enableShutdownHooks();
  configureApp(app);
  // Interactive API docs are off in production unless asked for (API_DOCS_ENABLED=true).
  if (process.env.API_DOCS_ENABLED ? process.env.API_DOCS_ENABLED === 'true' : process.env.NODE_ENV !== 'production') {
    SwaggerModule.setup('api/docs', app, buildOpenApi(app));
  }
  await app.listen(Number(process.env.API_PORT ?? 4000));
}
main();
