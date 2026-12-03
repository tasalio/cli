import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { describe, expect, it } from 'vitest';

import { checkIn, withHeartbeat, type Signal } from '../src/heartbeat.js';

interface Step {
  do: string;
  args?: unknown[];
  steps?: Step[];
  returns?: unknown;
  throws?: string;
}
interface Scenario {
  name: string;
  capability: string;
  respond?: { status: number; body?: unknown; headers?: Record<string, string>; endpoint?: string }[];
  steps: Step[];
  expect: { sent?: Record<string, unknown>[]; logged?: string[] };
}

const manifest = JSON.parse(readFileSync(new URL('../tasalio-spec.json', import.meta.url), 'utf8')) as {
  capabilities: string[];
  skipped: Record<string, string>;
};
const files = ['heartbeats', 'scenarios', 'consent', 'config', 'hostile', 'otlp', 'replay', 'responses', 'sampling', 'stacks', 'traits'];
const scenarios = files.flatMap((file) => {
  const parsed = JSON.parse(readFileSync(new URL(`../spec/fixtures/${file}.json`, import.meta.url), 'utf8')) as {
    scenarios?: Scenario[];
  };

  return parsed.scenarios ?? [];
});
const mine = scenarios.filter((s) => manifest.capabilities.includes(s.capability) && !(s.name in manifest.skipped));

async function ingest(respond: Scenario['respond'] = []) {
  const items: Record<string, unknown>[] = [];
  const queue = [...respond];
  const server: Server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      const url = new URL(request.url ?? '/', 'http://x');
      const [, , , token, signal = ''] = url.pathname.split('/');
      items.push({ checkIn: { token, signal, rid: url.searchParams.get('rid') ?? '', body } });
      const at = queue.findIndex((r) => r.endpoint === undefined || url.pathname.startsWith(r.endpoint));
      const reply = at === -1 ? { status: 200, body: { ok: true } } : queue.splice(at, 1)[0]!;
      response.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers }).end(JSON.stringify(reply.body ?? {}));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    host: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    items,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function perform(steps: Step[], host: string, logged: string[]): Promise<unknown> {
  const options = { host, warn: () => logged.push('warn') };
  for (const step of steps) {
    if (step.do === 'value') return step.args?.[0];
    if (step.do === 'throw') throw new Error(String(step.args?.[0]));
    // Every ping is awaited when it is made, so there is nothing queued to flush.
    if (step.do === 'flush') continue;

    let call: Promise<unknown>;
    if (step.do === 'withHeartbeat') {
      call = withHeartbeat(String(step.args![0]), () => perform(step.steps ?? [], host, logged), options);
    } else if (step.do === 'checkIn') {
      call = checkIn(String(step.args![0]), step.args![1] as Signal, options);
    } else {
      throw new Error(`unknown step ${step.do}`);
    }

    if (step.throws !== undefined) {
      await expect(call).rejects.toThrow(step.throws);
    } else {
      const value = await call;
      if ('returns' in step) expect(value).toEqual(step.returns);
    }
  }

  return undefined;
}

function matches(item: unknown, want: unknown): boolean {
  if (want === 'any') return item !== undefined && item !== null && item !== '';
  if (want !== null && typeof want === 'object' && 'contains' in want) {
    return typeof item === 'string' && item.includes(String((want as { contains: unknown }).contains));
  }
  if (want !== null && typeof want === 'object') {
    return Object.entries(want).every(([key, value]) => matches((item as Record<string, unknown> | undefined)?.[key], value));
  }

  return item === want;
}

describe('spec fixtures', () => {
  it('runs at least one case', () => {
    expect(mine.length).toBeGreaterThan(0);
  });

  for (const scenario of mine) {
    it(scenario.name, async () => {
      const server = await ingest(scenario.respond);
      const logged: string[] = [];
      try {
        await perform(scenario.steps, server.host, logged);
      } finally {
        await server.close();
      }

      const remembered = new Map<string, unknown>();
      for (const entry of scenario.expect.sent ?? []) {
        const { capture, same, ...shape } = entry as {
          capture?: Record<string, string>;
          same?: Record<string, string>;
        } & Record<string, unknown>;
        const found = server.items.find((item) => matches(item, shape));
        expect(found, JSON.stringify(entry)).toBeDefined();
        const fields = (found as { checkIn: Record<string, unknown> }).checkIn;
        for (const [field, label] of Object.entries(capture ?? {})) {
          expect(fields[field]).toBeTruthy();
          remembered.set(label, fields[field]);
        }
        for (const [field, label] of Object.entries(same ?? {})) expect(fields[field]).toBe(remembered.get(label));
      }
      for (const level of scenario.expect.logged ?? []) expect(logged).toContain(level);
    });
  }
});
