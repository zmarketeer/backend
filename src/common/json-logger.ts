import type { LoggerService } from '@nestjs/common';
import { hostname } from 'node:os';

/**
 * Logs as JSON lines, with the service named inside each one.
 *
 * Why: the platform ships its container stdout to New Relic through Coolify's log drain, and that drain is a
 * Fluent Bit pipeline that sets `coolify.server_name` and renames a `COOLIFY_APP_NAME` field it expects on the
 * record. Nothing puts a service name on the record, so every row arrives with Service Name, Hostname and
 * Labels.Name empty and an error cannot be traced to the api or the worker. The drain cannot invent a name, but
 * the application can state one: a JSON line carrying `service.name` is a field New Relic's log entity synthesis
 * reads directly, and `host.name` names the container it came from.
 *
 * The keys are the dotted ones New Relic uses, not ours: `service.name`, `host.name`, `log.level`, `timestamp`.
 * A log line is for the log store first and for a person second.
 */
export class JsonLogger implements LoggerService {
  constructor(private readonly service: string) {}

  log(message: unknown, context?: string) {
    this.write('INFO', message, context);
  }

  warn(message: unknown, context?: string) {
    this.write('WARN', message, context);
  }

  error(message: unknown, stack?: string, context?: string) {
    this.write('ERROR', message, context, stack);
  }

  debug(message: unknown, context?: string) {
    this.write('DEBUG', message, context);
  }

  verbose(message: unknown, context?: string) {
    this.write('VERBOSE', message, context);
  }

  fatal(message: unknown, context?: string) {
    this.write('FATAL', message, context);
  }

  /** The line itself. Public so a spec can read what would be written without capturing stdout. */
  line(level: string, message: unknown, context?: string, stack?: string, detail?: Record<string, unknown>): Record<string, unknown> {
    return {
      'service.name': this.service,
      'host.name': hostname(),
      'log.level': level,
      timestamp: new Date().toISOString(),
      ...(context ? { 'log.logger': context } : {}),
      ...(detail ?? {}),
      message: typeof message === 'string' ? message : safeJson(message),
      ...(stack ? { 'error.stack': stack } : {}),
    };
  }

  private write(level: string, message: unknown, context?: string, stack?: string) {
    // One line per record: a newline inside the message would split one event into two rows in the log store.
    process.stdout.write(`${JSON.stringify(this.line(level, message, context, stack))}\n`);
  }
}

/**
 * The service's own name, from `LOG_SERVICE_NAME` when the deployment sets one and from the binary otherwise.
 * Two containers run the same image, so the name has to say which one spoke.
 */
export function serviceName(fallback: string): string {
  const configured = process.env.LOG_SERVICE_NAME?.trim();
  return configured && configured.length > 0 ? configured : fallback;
}

/**
 * One JSON line from code that is not a Nest logger: the WhatsApp socket, a shutdown hook, a script.
 *
 * Everything the api and the worker log through Nest already carries `service.name`; these few programs and
 * callbacks write to stdout themselves, and until now their lines were JSON without a name - which is exactly the
 * case the drain could not attribute. The keys are the same dotted ones, so a line from the socket groups with the
 * rest of the worker's output instead of looking like a third service.
 *
 * The service name is the caller's decision, and it must be the process's own: `serviceName('zmarketeer-worker')`
 * inside the worker, `serviceName('zmarketeer-api')` inside the api. A standalone program - a migration, a seed, a
 * script - names itself, because there is no process for it to belong to and `host.name` already says which
 * container ran it.
 */
export function writeLine(service: string, level: string, message: string, detail: Record<string, unknown> = {}): void {
  process.stdout.write(`${JSON.stringify(new JsonLogger(service).line(level, message, undefined, undefined, detail))}\n`);
}

function safeJson(value: unknown): string {
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}
