import { CallHandler, ExecutionContext, HttpException, Injectable, type NestInterceptor } from '@nestjs/common';
import { catchError, throwError, type Observable } from 'rxjs';

/**
 * What a refused request was refused for, put where the request log can read it.
 *
 * The request log records the method, the route, the status and the duration, and never the body - which is
 * right, because a body is a person's data. The cost of that rule showed up on 2026-12-28: a draft save answered
 * `400 {code: DEADLINE_IN_PAST}` and the only way to name the rule was to reproduce the call against the service.
 * The next person reading that log will not have the service in front of them.
 *
 * So the refusal's own code and the fields it names are recorded, and nothing else: no message text (it can carry
 * a value), no body, no headers. A code is a fact about our own code path, not about the person who hit it.
 *
 * This sits beside the exception rather than replacing it: the error is rethrown untouched, so the response and
 * the error handling are exactly what they were.
 */
@Injectable()
export class RefusalInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const res = context.switchToHttp().getResponse();
    return next.handle().pipe(
      catchError((error: unknown) => {
        const refusal = describeRefusal(error);
        if (refusal && res && typeof res === 'object') {
          res.locals = res.locals ?? {};
          res.locals.refusal = refusal;
        }
        return throwError(() => error);
      }),
    );
  }
}

export interface Refusal {
  code?: string;
  fields?: string[];
}

/**
 * The code and the field paths a thrown error carries, or null when it carries neither.
 *
 * `issues[].path` is the shape the validation pipe returns, so a field refusal reads the same whether it came
 * from a schema or from a rule that needed the stored row.
 */
export function describeRefusal(error: unknown): Refusal | null {
  if (!(error instanceof HttpException)) return null;
  const body = error.getResponse();
  if (!body || typeof body !== 'object') return null;
  const { code, issues } = body as { code?: unknown; issues?: unknown };
  const named = typeof code === 'string' && code.length > 0 ? code : undefined;
  const fields = Array.isArray(issues)
    ? [
        ...new Set(
          issues
            .map((issue) => (issue as { path?: unknown[] })?.path)
            .filter((path): path is unknown[] => Array.isArray(path) && path.length > 0)
            .map((path) => path.map(String).join('.')),
        ),
      ]
    : [];
  if (!named && fields.length === 0) return null;
  return { ...(named ? { code: named } : {}), ...(fields.length > 0 ? { fields } : {}) };
}
