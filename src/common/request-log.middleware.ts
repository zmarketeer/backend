import { Injectable, type NestMiddleware } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { serviceName, writeLine } from './json-logger.js';

/**
 * One line per request, so a failed call leaves something behind.
 *
 * Why: on 27 December two `POST /v1/brand/session/switch` calls failed in production and left no trace anywhere -
 * not in the portal, not in the action that called it, not in the API. A container tail of 276 lines held startup
 * output and not one request, which makes "the request never arrived" and "the request arrived and failed"
 * indistinguishable. A check that reports nothing is not a check that passed.
 *
 * What a line carries, and what it must never carry:
 *
 * - method, the matched route pattern, the status, the duration in milliseconds, a request id, and the subject's
 *   id and role when the call was authenticated.
 * - NOT the filled URL, the query string, headers, cookies, bodies or tokens. The route pattern is what identifies
 *   the endpoint (`/v1/admin/campaigns/:id`), and it is the same string for every call to it, so an id, a phone
 *   number or a signed link in a path can never reach the log store. A request log that records bodies or tokens
 *   would be a worse problem than the silence it replaces.
 *
 * The request id is taken from `x-request-id` when a caller supplies one and echoed back on the response, so a
 * person reporting a failed action can quote a value that finds the line.
 *
 * Health probes are logged like everything else. A log that skips the one route every monitor hits cannot answer
 * the question this exists for: was anything arriving at all.
 */
@Injectable()
export class RequestLogMiddleware implements NestMiddleware {
  use(req: any, res: any, next: () => void) {
    const startedAt = process.hrtime.bigint();
    const headerId = typeof req.headers?.['x-request-id'] === 'string' ? req.headers['x-request-id'].trim() : '';
    const requestId = headerId.length > 0 && headerId.length <= 100 ? headerId : randomUUID();
    res.setHeader?.('x-request-id', requestId);

    let written = false;
    const write = (status: number, aborted: boolean) => {
      // `finish` and `close` both fire on a completed response; the first one to arrive writes the line.
      if (written) return;
      written = true;
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
      const level = aborted || status >= 500 ? 'ERROR' : status >= 400 ? 'WARN' : 'INFO';
      const user = req.user ?? {};
      // A refusal's own code and the fields it names, when the error carried them (RefusalInterceptor puts them
      // here). Never the message: a message can quote a value, a code cannot. Only on a 4xx, so a 200 that
      // happens to leave a stale value behind cannot claim to have refused something.
      const refusal = status >= 400 && status < 500 ? (res.locals?.refusal as { code?: string; fields?: string[] } | undefined) : undefined;
      writeLine(serviceName('zmarketeer-api'), level, 'http.request', {
        'http.request.method': req.method ?? null,
        // The pattern, never the filled path. An unmatched request has no pattern, and the first two segments are
        // enough to see which door was knocked on without carrying whatever came after them.
        'http.route': routePatternOf(req),
        'http.response.status_code': status,
        durationMs: Math.round(durationMs * 1000) / 1000,
        requestId,
        ...(typeof user.id === 'string' ? { 'enduser.id': user.id } : {}),
        ...(typeof user.role === 'string' ? { 'enduser.role': user.role } : {}),
        ...(aborted ? { aborted: true } : {}),
        ...(refusal?.code ? { 'refusal.code': refusal.code } : {}),
        ...(refusal?.fields?.length ? { 'refusal.fields': refusal.fields } : {}),
      });
    };

    res.on?.('finish', () => write(Number(res.statusCode) || 0, false));
    // A client that hangs up before the response ends never fires `finish`, and that is exactly the request someone
    // will ask about later.
    res.on?.('close', () => write(Number(res.statusCode) || 0, !res.writableEnded));

    next();
  }
}

/**
 * The route the request matched, as the router declared it.
 *
 * Express fills `req.route` when a route matches, so by the time the response ends the pattern is available. The
 * router's mount path is part of the answer (`/v1/admin/campaigns/:id`, not `/:id`).
 */
function routePatternOf(req: any): string {
  const path = req.route?.path;
  if (typeof path === 'string' && path.length > 0) {
    const base = typeof req.baseUrl === 'string' ? req.baseUrl : '';
    const route = path === '/' ? '' : path;
    return `${base}${route}` || '/';
  }
  const url = typeof req.originalUrl === 'string' ? req.originalUrl : typeof req.url === 'string' ? req.url : '';
  const pathOnly = url.split('?')[0];
  const segments = pathOnly.split('/').filter(Boolean).slice(0, 2);
  return segments.length ? `/${segments.join('/')}/*` : '/';
}
