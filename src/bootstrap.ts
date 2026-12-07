import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import type { INestApplication } from '@nestjs/common';
import { applyZodApi } from './common/openapi.js';
import { AppModule } from './app.module.js';
import { LOCAL_PREFIX, localDir, localRead, localWrite, verifyLocalToken } from './modules/storage/local-storage.js';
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
  // The filesystem upload driver. Mounted as middleware rather than a controller because a route
  // whose body is a receipt's raw bytes declares no JSON body, no query and no response schema, and
  // the OpenAPI document requires all three of every operation.
  if (localDir()) {
    app.use(LOCAL_PREFIX, (req: any, res: any) => {
      const url = new URL(req.url, 'http://local');
      const key = decodeURIComponent(url.pathname.replace(/^\//, ''));
      const expiresAt = Number(url.searchParams.get('expires'));
      const given = url.searchParams.get('token') ?? '';
      const method = req.method === 'PUT' ? 'PUT' : req.method === 'GET' ? 'GET' : null;
      if (!method || !verifyLocalToken(method, key, expiresAt, given)) {
        res.status(403).json({ message: 'Invalid or expired token' });
        return;
      }
      if (method === 'GET') {
        localRead(key)
          .then((bytes) => {
            res.setHeader('Content-Type', 'application/octet-stream');
            res.status(200).end(bytes);
          })
          .catch(() => res.status(404).json({ message: 'Not found' }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        if (body.length === 0) {
          res.status(400).json({ message: 'Empty upload' });
          return;
        }
        localWrite(key, body)
          .then(() => res.status(200).json({ key }))
          .catch(() => res.status(500).json({ message: 'Could not store the upload' }));
      });
    });
  }
  app.enableCors();
  setupSwagger(app);
  return app;
}
