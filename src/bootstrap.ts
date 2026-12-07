import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import type { INestApplication } from '@nestjs/common';
import { applyZodApi } from './common/openapi.js';
import { AppModule } from './app.module.js';
import type { Db } from './db/db.js';

/** The document the app serves at /openapi.json and `pnpm openapi` writes to disk. */
export function buildDocument(app: INestApplication) {
  return applyZodApi(
    app,
    SwaggerModule.createDocument(
      app,
      new DocumentBuilder().setTitle('ZMarketeer API').setVersion('0.1.0').addBearerAuth().build(),
    ),
  );
}

export function setupSwagger(app: INestApplication) {
  const doc = buildDocument(app);
  SwaggerModule.setup('docs', app, doc, { jsonDocumentUrl: 'openapi.json' });
  return doc;
}

export async function createApp(db: Db) {
  const app = await NestFactory.create(AppModule.forRoot(db), { logger: ['error', 'warn', 'log'] });
  app.enableCors();
  setupSwagger(app);
  return app;
}
