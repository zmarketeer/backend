import { Logger, type INestApplication } from '@nestjs/common';
import { JsonLogger, serviceName } from './common/json-logger.js';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { applyZodApi } from './common/openapi.js';
import { AppModule } from './app.module.js';
import { LOCAL_PREFIX, localDir, localRead, localWrite, verifyLocalToken } from './modules/storage/local-storage.js';
import { UPLOAD_BODY_CEILING_BYTES } from './modules/storage/storage.service.js';
import type { Db } from './db/db.js';

const localStorageLogger = new Logger('LocalStorageMiddleware');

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
  // JSON lines with the service named inside them: the log drain cannot tell the api from the worker, so the
  // line has to. See src/common/json-logger.ts for why the keys are New Relic's.
  const app = await NestFactory.create(AppModule.forRoot(db), { logger: new JsonLogger(serviceName('zmarketeer-api')) });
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
          .catch((err: NodeJS.ErrnoException) => {
            if (err?.code === 'ENOENT') {
              res.status(404).json({ message: 'Not found' });
              return;
            }
            localStorageLogger.error(`Failed to read local object ${key}: ${err?.message ?? String(err)}`);
            res.status(500).json({ message: 'Could not read object' });
          });
        return;
      }
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let aborted = false;
      req.on('data', (chunk: Buffer) => {
        if (aborted) return;
        totalBytes += chunk.length;
        if (totalBytes > UPLOAD_BODY_CEILING_BYTES) {
          aborted = true;
          res.status(413).json({ message: 'Upload exceeds maximum allowed size' });
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('error', (err: Error) => {
        if (aborted) return;
        aborted = true;
        localStorageLogger.warn(`Local upload stream error for ${key}: ${err.message}`);
        if (!res.headersSent) res.status(400).json({ message: 'Upload stream interrupted' });
      });
      req.on('end', () => {
        if (aborted) return;
        const body = Buffer.concat(chunks);
        if (body.length === 0) {
          res.status(400).json({ message: 'Empty upload' });
          return;
        }
        localWrite(key, body)
          .then(() => res.status(200).json({ key }))
          .catch((err: Error) => {
            localStorageLogger.error(`Failed to store local upload ${key}: ${err.message}`);
            res.status(500).json({ message: 'Could not store the upload' });
          });
      });
    });
  }
  app.enableCors();
  setupSwagger(app);
  return app;
}
