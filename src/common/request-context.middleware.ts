import { Injectable, type NestMiddleware } from '@nestjs/common';
import { clientIpFrom, runWithRequestContext } from './request-context.js';

/** Puts the caller's address in the request context every audit writer reads. */
@Injectable()
export class RequestContextMiddleware implements NestMiddleware {
  use(req: any, _res: any, next: () => void) {
    const { ip, source } = clientIpFrom(req.headers ?? {}, req.socket?.remoteAddress ?? null);
    runWithRequestContext({ ip, ipSource: source }, next);
  }
}
