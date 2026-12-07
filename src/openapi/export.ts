import 'reflect-metadata';
import { writeFileSync } from 'node:fs';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../app.module.js';
import { setupSwagger } from '../bootstrap.js';

process.env.JWT_SECRET ??= 'openapi-export-secret-123';
process.env.DATABASE_URL ??= 'postgres://unused';

async function main() {
  const app = await NestFactory.create(AppModule.forRoot({} as any), { logger: false });
  writeFileSync('openapi.json', JSON.stringify(setupSwagger(app), null, 2));
  await app.close();
}
main();
