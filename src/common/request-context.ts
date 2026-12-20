import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The facts about the request that is being served, for the writers that have no request of their own.
 *
 * `recordAudit` is called from services, inside transactions, from scheduled jobs and from the sweeper -
 * none of which have a `req`. Threading a request through forty call sites to record one header would
 * change every signature and still miss the jobs; a store set by one middleware is the smaller change and
 * the one that cannot be forgotten at a call site.
 *
 * The ip is captured, not derived: it is a fact about the connection, and if it is not recorded when the
 * request is served there is nothing later to reconstruct it from.
 */
export type RequestContext = { ip: string | null };

const store = new AsyncLocalStorage<RequestContext>();

/** Runs the rest of the request inside a context carrying the client's address. */
export function runWithRequestContext(context: RequestContext, next: () => void): void {
  store.run(context, next);
}

/** The client's address for the request being served, or null outside a request. */
export function currentClientIp(): string | null {
  return store.getStore()?.ip ?? null;
}

/**
 * The address the request came from.
 *
 * The API sits behind Cloudflare and then Coolify's proxy, so the socket's peer is a proxy and never the
 * person. `cf-connecting-ip` is Cloudflare's own answer and is the one to trust when it is there; the first
 * hop of `x-forwarded-for` is the fallback for a request that reached us without Cloudflare. Both are
 * headers, so this is only as good as the edge in front of it - which is why the value is stored as a
 * recorded fact and not used to make a decision anywhere.
 */
export function clientIpFrom(headers: Record<string, unknown>, socketAddress: string | null): string | null {
  const cf = header(headers, 'cf-connecting-ip');
  if (cf) return clean(cf);
  const forwarded = header(headers, 'x-forwarded-for');
  if (forwarded) return clean(forwarded.split(',')[0]);
  return clean(socketAddress);
}

function header(headers: Record<string, unknown>, name: string): string | null {
  const value = headers?.[name] ?? headers?.[name.toLowerCase()];
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (Array.isArray(value) && typeof value[0] === 'string' && value[0].trim()) return value[0].trim();
  return null;
}

/** A stored address, or null. Trimmed and length-capped so a header cannot become a paragraph in the trail. */
function clean(value: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim().slice(0, 64);
  return trimmed.length > 0 ? trimmed : null;
}
