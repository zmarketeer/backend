import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { serviceName, writeLine } from '../src/common/json-logger.js';
import { redactLogDetail } from '../src/modules/whatsapp/whatsapp-redaction.js';

/**
 * Every line this platform writes carries the service that wrote it.
 *
 * The drain ships container stdout to New Relic, and a line without a service name is a line nobody can attribute
 * - which was the whole of #622 for the api and the worker. Those two go through Nest's logger and were covered
 * there. This file covers the rest: the socket, the shutdown hook, the migration notices, and the standalone
 * programs. They write to stdout themselves, so nothing forced them to carry a name until `writeLine` existed.
 *
 * The second test is the guard that keeps it that way: a new `console.log` in src is a line that would arrive
 * unattributed, and a test that reads the tree catches it in the commit that adds it rather than in a log store
 * months later.
 */
function capture(run: () => void): string[] {
  const lines: string[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: any) => {
    lines.push(String(chunk));
    return true;
  });
  try {
    run();
  } finally {
    spy.mockRestore();
  }
  return lines;
}

describe('the JSON line every non-Nest writer emits', () => {
  it('writes one JSON object per line, with the dotted keys New Relic reads and the detail merged in', () => {
    const [line] = capture(() => writeLine('zmarketeer-worker', 'INFO', 'whatsapp.closed', { statusCode: 428, cycleEnded: false }));
    expect(line!.endsWith('\n')).toBe(true);
    const parsed = JSON.parse(line!);
    expect(parsed).toMatchObject({
      'service.name': 'zmarketeer-worker',
      'log.level': 'INFO',
      message: 'whatsapp.closed',
      statusCode: 428,
      cycleEnded: false,
    });
    expect(typeof parsed['host.name']).toBe('string');
    expect(parsed['host.name'].length).toBeGreaterThan(0);
    expect(typeof parsed.timestamp).toBe('string');
    // One line, so a reader of the drain sees one event rather than a record split across rows.
    expect(line!.trimEnd().split('\n')).toHaveLength(1);
  });

  it('keeps the deployment’s own name when LOG_SERVICE_NAME is set, and the program’s otherwise', () => {
    const before = process.env.LOG_SERVICE_NAME;
    try {
      delete process.env.LOG_SERVICE_NAME;
      expect(serviceName('zmarketeer-api')).toBe('zmarketeer-api');
      expect(serviceName('zmarketeer-worker')).toBe('zmarketeer-worker');
      process.env.LOG_SERVICE_NAME = 'zmarketeer-api-blue';
      expect(serviceName('zmarketeer-api')).toBe('zmarketeer-api-blue');
      process.env.LOG_SERVICE_NAME = '   ';
      expect(serviceName('zmarketeer-api')).toBe('zmarketeer-api');
    } finally {
      if (before === undefined) delete process.env.LOG_SERVICE_NAME;
      else process.env.LOG_SERVICE_NAME = before;
    }
  });

  it('reduces the person on the other end of a WhatsApp line, in the number AND in the jid beside it', () => {
    // The jid is the number again in the common form, so masking the phone field alone would be cosmetic.
    const redacted = redactLogDetail({
      phoneNumber: '201000001234',
      lineNumber: '+201000005678',
      conversationJid: '201000001234@s.whatsapp.net',
      senderJid: '201000009999:12@s.whatsapp.net',
      remoteJid: '120363000000000000@g.us',
      // The library's own field for the paired number, which it prints in full on linking.
      myPN: '201000001234:59@s.whatsapp.net',
      // The same number again, nested: found by reading the live container output rather than by reading our code.
      node: { username: '201000001234', passive: true },
      rows: 3,
    });
    expect(redacted).toEqual({
      phoneNumber: '••••1234',
      lineNumber: '••••5678',
      conversationJid: '••••1234@s.whatsapp.net',
      // The device suffix is kept: two devices of one number are two lines in the log, and the tail still tells
      // them apart without naming the person.
      senderJid: '••••9999:12@s.whatsapp.net',
      // Not phone-shaped, so it is already not a number and masking it would destroy the identifier.
      remoteJid: '120363000000000000@g.us',
      // The library's own field for the paired number, printed in full by its logger until this reduction.
      myPN: '••••1234:59@s.whatsapp.net',
      // And the same number nested under the account object, which is how the library logs its handshake.
      node: { username: '••••1234', passive: true },
      rows: 3,
    });
  });

  it('leaves no console write in src, because a console line is a line with no service name', () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const path = join(dir, entry);
        if (statSync(path).isDirectory()) {
          walk(path);
          continue;
        }
        if (!path.endsWith('.ts') || path.endsWith('.spec.ts')) continue;
        const text = readFileSync(path, 'utf8');
        text.split('\n').forEach((line, index) => {
          if (/console\.(log|error|warn|info)\s*\(/.test(line)) offenders.push(`${path}:${index + 1}`);
        });
      }
    };
    walk('src');
    expect(offenders).toEqual([]);
  });
});
