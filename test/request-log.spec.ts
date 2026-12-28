import { EventEmitter } from 'node:events';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { RequestLogMiddleware } from '../src/common/request-log.middleware.js';
import { describeRefusal } from '../src/common/refusal.interceptor.js';
import { createTestApp, type TestCtx } from './helpers.js';

/**
 * A request that leaves nothing behind is a request nobody can investigate.
 *
 * On 27 December two `POST /v1/brand/session/switch` calls failed in production and no trace of either existed in
 * the API's output. The tail held startup lines and not one request, so "it never arrived" and "it arrived and
 * failed" read the same. This is the line that ends that.
 *
 * The second half of every case here is what the line must NOT contain: a log store keeps a person's data far
 * longer than a session, so a request log that records a body, a header or a filled URL would be a worse problem
 * than the silence it replaces.
 */

function capture(run: () => void): Record<string, unknown>[] {
  const lines: Record<string, unknown>[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: any) => {
    lines.push(JSON.parse(String(chunk)));
    return true;
  });
  try {
    run();
  } finally {
    spy.mockRestore();
  }
  return lines;
}

/** A response that finishes when told to, the way Express' does. */
function fakeResponse(statusCode = 200) {
  const res = new EventEmitter() as EventEmitter & { statusCode: number; headers: Record<string, string>; writableEnded: boolean; setHeader: (k: string, v: string) => void };
  res.statusCode = statusCode;
  res.headers = {};
  res.writableEnded = false;
  res.setHeader = (key: string, value: string) => {
    res.headers[key] = value;
  };
  return res;
}

const run = (req: any, res: any) => {
  const middleware = new RequestLogMiddleware();
  middleware.use(req, res, () => {});
  return res;
};

describe('the request log line', () => {
  it('writes method, route pattern, status, duration and the service name', () => {
    const req = { method: 'POST', originalUrl: '/v1/brand/campaigns/8f14e45f-ceea-467a-9f5b-1f2d3e4a5b6c/payments?token=secret', route: { path: '/:id/payments' }, baseUrl: '/v1/brand/campaigns', headers: {} };
    const res = fakeResponse(201);
    const lines = capture(() => {
      run(req, res);
      res.writableEnded = true;
      res.emit('finish');
    });
    expect(lines).toHaveLength(1);
    const line = lines[0]!;
    // The service name is the process's own and the host is the container: both are read from the runtime, so what
    // this case can pin is that they are there and not empty. The line shape is what is under test here.
    expect(typeof line['service.name']).toBe('string');
    expect((line['service.name'] as string).length).toBeGreaterThan(0);
    expect((line['host.name'] as string).length).toBeGreaterThan(0);
    expect(line).toMatchObject({
      'log.level': 'INFO',
      message: 'http.request',
      'http.request.method': 'POST',
      'http.route': '/v1/brand/campaigns/:id/payments',
      'http.response.status_code': 201,
    });
    expect(typeof line.durationMs).toBe('number');
    expect(typeof line.requestId).toBe('string');
    // The filled URL, the id in it and the token in the query never reach the line.
    const text = JSON.stringify(line);
    expect(text).not.toContain('8f14e45f');
    expect(text).not.toContain('secret');
    expect(text).not.toContain('?');
  });

  it('never records headers, cookies or bodies, even when the request carries them', () => {
    const req = {
      method: 'POST',
      originalUrl: '/v1/auth/login',
      route: { path: '/login' },
      baseUrl: '/v1/auth',
      headers: { authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.payload.signature', cookie: 'session=abc123', 'x-request-id': 'abc-123' },
      body: { email: 'someone@example.com', password: 'hunter2' },
      user: { id: '11111111-1111-4111-8111-111111111111', role: 'BRAND_OWNER' },
    };
    const res = fakeResponse(200);
    const lines = capture(() => {
      run(req, res);
      res.writableEnded = true;
      res.emit('finish');
    });
    const line = lines[0]!;
    const text = JSON.stringify(line);
    for (const secret of ['eyJhbGciOiJIUzI1NiJ9', 'abc123', 'hunter2', 'someone@example.com']) expect(text).not.toContain(secret);
    // What it does carry: who called, by id and role, and the id the caller supplied.
    expect(line).toMatchObject({ 'enduser.id': '11111111-1111-4111-8111-111111111111', 'enduser.role': 'BRAND_OWNER', requestId: 'abc-123' });
  });

  it('says what a 4xx was refused for, without recording the message or the body', () => {
    const req = { method: 'PATCH', originalUrl: '/v1/brand/campaigns/8f14e45f-ceea-467a-9f5b-1f2d3e4a5b6c', route: { path: '/:id' }, baseUrl: '/v1/brand/campaigns', headers: {} };
    const res = fakeResponse(400);
    (res as any).locals = { refusal: { code: 'DEADLINE_IN_PAST', fields: ['invitationDeadline'] } };
    const lines = capture(() => {
      run(req, res);
      res.writableEnded = true;
      res.emit('finish');
    });
    expect(lines[0]).toMatchObject({ 'refusal.code': 'DEADLINE_IN_PAST', 'refusal.fields': ['invitationDeadline'] });
  });

  it('does not attach a refusal to a response that succeeded', () => {
    const req = { method: 'GET', originalUrl: '/health', route: { path: '/health' }, baseUrl: '', headers: {} };
    const res = fakeResponse(200);
    (res as any).locals = { refusal: { code: 'DEADLINE_IN_PAST' } };
    const lines = capture(() => {
      run(req, res);
      res.writableEnded = true;
      res.emit('finish');
    });
    expect(lines[0]?.['refusal.code']).toBeUndefined();
  });

  it('reads the code and the field paths off a thrown refusal, and nothing off an error that has neither', () => {
    const refusal = describeRefusal(new BadRequestException({ message: 'Validation failed', code: 'DEADLINE_IN_PAST', issues: [{ path: ['invitationDeadline'], message: 'x' }] }));
    expect(refusal).toEqual({ code: 'DEADLINE_IN_PAST', fields: ['invitationDeadline'] });

    // A plain message carries no code, so there is nothing worth a log field.
    expect(describeRefusal(new BadRequestException('nope'))).toBeNull();
    // An error that is not an HTTP refusal is not a refusal.
    expect(describeRefusal(new Error('boom'))).toBeNull();
  });

  it('echoes the request id back so the person reporting the failure can quote it', () => {
    const req = { method: 'GET', originalUrl: '/health', route: { path: '/health' }, baseUrl: '', headers: { 'x-request-id': 'given-id' } };
    const res = fakeResponse(200);
    capture(() => {
      run(req, res);
      res.writableEnded = true;
      res.emit('finish');
    });
    expect(res.headers['x-request-id']).toBe('given-id');
  });

  it('makes an id up when the caller sent none, so every line has one', () => {
    const req = { method: 'GET', originalUrl: '/health', route: { path: '/health' }, baseUrl: '', headers: {} };
    const res = fakeResponse(200);
    const lines = capture(() => {
      run(req, res);
      res.writableEnded = true;
      res.emit('finish');
    });
    expect(lines[0]!.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('raises the level with the status, so a failure is findable without a query on a number', () => {
    const cases: [number, string][] = [
      [200, 'INFO'],
      [404, 'WARN'],
      [500, 'ERROR'],
    ];
    for (const [status, level] of cases) {
      const req = { method: 'GET', originalUrl: '/v1/x', route: { path: '/x' }, baseUrl: '/v1', headers: {} };
      const res = fakeResponse(status);
      const lines = capture(() => {
        run(req, res);
        res.writableEnded = true;
        res.emit('finish');
      });
      expect(lines[0]!['log.level']).toBe(level);
    }
  });

  it('writes one line for a request whose client hung up, and says it was aborted', () => {
    const req = { method: 'POST', originalUrl: '/v1/brand/campaigns', route: { path: '/' }, baseUrl: '/v1/brand/campaigns', headers: {} };
    const res = fakeResponse(0);
    const lines = capture(() => {
      run(req, res);
      // No finish: the client disconnected, which is the request someone will ask about later.
      res.emit('close');
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ aborted: true, 'http.route': '/v1/brand/campaigns' });
  });

  it('writes once even though finish and close both fire on a normal response', () => {
    const req = { method: 'GET', originalUrl: '/health', route: { path: '/health' }, baseUrl: '', headers: {} };
    const res = fakeResponse(200);
    const lines = capture(() => {
      run(req, res);
      res.writableEnded = true;
      res.emit('finish');
      res.emit('close');
    });
    expect(lines).toHaveLength(1);
  });

  it('names only the first two segments of a request that matched no route, never the whole path', () => {
    const req = { method: 'GET', originalUrl: '/v1/brand/uploads/download/some-signed-key.pdf?token=abc', headers: {} };
    const res = fakeResponse(404);
    const lines = capture(() => {
      run(req, res);
      res.writableEnded = true;
      res.emit('finish');
    });
    expect(lines[0]!['http.route']).toBe('/v1/brand/*');
    expect(JSON.stringify(lines[0])).not.toContain('some-signed-key');
    expect(JSON.stringify(lines[0])).not.toContain('token');
  });
});

/**
 * The middleware is only worth anything if the application actually runs it.
 *
 * A unit test that fakes `req.route` proves the shape of a line; it does not prove the line is written when a real
 * request arrives, and it cannot show that the router's pattern is what gets recorded.
 */
describe('the request log on a running application', () => {
  let ctx: TestCtx;
  beforeAll(async () => {
    ctx = await createTestApp();
  }, 180_000);
  afterAll(async () => {
    await ctx.close();
  });

  it('writes a line for a real request, with the route the router matched', async () => {
    const lines: Record<string, unknown>[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: any) => {
      try {
        const parsed = JSON.parse(String(chunk));
        if (parsed?.message === 'http.request') lines.push(parsed);
      } catch {
        // Other writers on stdout are not this test's business.
      }
      return true;
    });
    try {
      const res = await request(ctx.http()).get('/health');
      expect(res.status).toBe(200);
    } finally {
      spy.mockRestore();
    }
    const line = lines.find((l) => l['http.route'] === '/health');
    expect(line, `no /health line among ${JSON.stringify(lines)}`).toBeTruthy();
    expect(line).toMatchObject({ 'http.request.method': 'GET', 'http.response.status_code': 200, 'log.level': 'INFO' });
    expect(res_has_id(line)).toBe(true);
  });
});

/** The line carries a request id, which is what a person quotes when they report a failure. */
function res_has_id(line: Record<string, unknown> | undefined): boolean {
  return typeof line?.requestId === 'string' && (line.requestId as string).length > 0;
}
