import { INestApplication, Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { config } from './config';

/**
 * CORS_ORIGIN aceita origens exatas e coringa `*` dentro do host, ex.:
 * `https://mimo-shake-frontend-*-tiagopalmeiras-projects.vercel.app` (previews da Vercel).
 * O `*` casa apenas letras, números e hífen — nunca ponto, barra ou dois-pontos.
 */
export function corsMatchers(origins: string[]): (string | RegExp)[] {
  return origins.map((o) => {
    const clean = o.replace(/\/+$/, '');
    if (!clean.includes('*')) return clean;
    const pattern = clean
      .split('*')
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('[a-z0-9-]+');
    return new RegExp(`^${pattern}$`, 'i');
  });
}

/** Cria e configura a aplicação (usado pelo main e pelos testes). */
export async function createApp(options: { logger?: false } = {}): Promise<INestApplication> {
  const cfg = config();
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bodyParser: false,
    ...(options.logger === false ? { logger: false } : {}),
  });
  app.set('trust proxy', 1); // Render fica atrás de proxy: IP real para o rate limit
  app.disable('x-powered-by');
  app.useBodyParser('json', { limit: '1mb' });
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  app.use(cookieParser());
  if (cfg.corsOrigins.length === 0) {
    Logger.warn('CORS_ORIGIN não definido: requisições de navegador de outras origens serão bloqueadas.', 'Bootstrap');
  }
  app.enableCors({
    origin: cfg.corsOrigins.length ? corsMatchers(cfg.corsOrigins) : false,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    maxAge: 600,
  });
  app.enableShutdownHooks();
  return app;
}
