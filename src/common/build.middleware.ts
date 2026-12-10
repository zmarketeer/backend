import { Injectable, type NestMiddleware } from '@nestjs/common';
import { buildCommit } from './build.js';

/**
 * Stamps every response with the commit the process was built from. Middleware in the module rather
 * than in the bootstrap so the test app, which is assembled from the module, exercises the same path
 * production serves.
 */
@Injectable()
export class BuildIdentityMiddleware implements NestMiddleware {
  use(_req: unknown, res: { setHeader: (name: string, value: string) => void }, next: () => void) {
    res.setHeader('X-Build-Commit', buildCommit());
    next();
  }
}
