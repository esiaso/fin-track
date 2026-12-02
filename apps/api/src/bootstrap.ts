import { INestApplication, ValidationPipe } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule, OpenAPIObject } from '@nestjs/swagger';
import { NextFunction, Request, Response } from 'express';
import { NestExpressApplication } from '@nestjs/platform-express';
import { httpDuration } from './health/metrics';
import { RateLimitOptions, rateLimit, rateLimitOptionsFromEnv, securityHeaders } from './common/security';

export function configureApp(app: INestApplication, opts: { rateLimit?: RateLimitOptions } = {}): void {
  const express = (app as NestExpressApplication).getHttpAdapter().getInstance();
  express.disable('x-powered-by');
  // Behind a load balancer, TRUST_PROXY (e.g. 1, or the proxy's subnet) makes req.ip the client address.
  if (process.env.TRUST_PROXY) express.set('trust proxy', /^\d+$/.test(process.env.TRUST_PROXY) ? Number(process.env.TRUST_PROXY) : process.env.TRUST_PROXY);
  app.use(securityHeaders());
  app.use(rateLimit(opts.rateLimit ?? rateLimitOptionsFromEnv()));
  app.setGlobalPrefix('api/v1', { exclude: ['health/live', 'health/ready', 'metrics'] });
  // statement files are posted as JSON text; allow up to 8 MB (raw body is kept for webhook signatures).
  // application/*+json too: CliniTrack's SynergyOne messages arrive as application/fhir+json.
  (app as NestExpressApplication).useBodyParser('json', { limit: '8mb', type: ['application/json', 'application/*+json'] });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.enableCors({ origin: (process.env.CORS_ORIGINS ?? 'http://localhost:3000').split(','), credentials: true });
  app.use((req: Request, res: Response, next: NextFunction) => {
    const end = httpDuration.startTimer();
    res.on('finish', () => end({ method: req.method, route: req.route?.path ?? 'unmatched', status: String(res.statusCode) }));
    next();
  });
}

export function buildOpenApi(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle('FinTrack API')
    .setDescription('Financial system of record for multi-facility hospitals (SynergyOne Track family).')
    .setVersion('1.0.0')
    .addBearerAuth()
    .build();
  return SwaggerModule.createDocument(app, config);
}
