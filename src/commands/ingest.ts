import { randomUUID } from 'node:crypto';

import { CliError, kindOfStatus } from '../errors.js';
import { backoffMs, reason, send, type RequestOptions } from '../http.js';
import type { Out } from '../out.js';
import { VERSION } from '../version.js';
import { client, keyLine, type Context } from './agent.js';

export const DEPLOYS_PATH = '/v1/deploys';

export interface Target {
  readonly host: string;
  readonly key: string;
  readonly env: Record<string, string | undefined>;
  readonly sleep?: (ms: number) => Promise<void>;
}

const ATTEMPTS = 3;

/** One JSON call on a key. A 429 is waited out as its Retry-After says, twice at most. */
export async function call(target: Target, method: RequestOptions['method'], path: string, body?: unknown): Promise<Record<string, unknown>> {
  for (let attempt = 0; ; attempt += 1) {
    let reply;
    try {
      reply = await send({
        method,
        url: `${target.host}${path}`,
        key: target.key,
        ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
        timeoutMs: 10_000,
        env: target.env,
      });
    } catch (error) {
      throw new CliError(`Could not reach ${target.host}: ${reason(error)}`, 'network');
    }

    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(reply.text) as Record<string, unknown>;
    } catch {
      // A proxy or error page answered.
    }
    if (reply.status >= 200 && reply.status < 300) return payload;
    if (reply.status === 429 && attempt < ATTEMPTS - 1) {
      await (target.sleep ?? pause)(backoffMs(attempt, reply.header('retry-after')));
      continue;
    }

    const code = String(payload['error'] ?? '');
    const field = typeof payload['field'] === 'string' ? `${payload['field']}: ` : '';
    throw new CliError(
      typeof payload['message'] === 'string' ? `${field}${payload['message']}` : `${target.host}${path} answered ${reply.status}${code === '' ? '' : ` ${code}`}.`,
      kindOfStatus(reply.status, code),
      reply.status === 404 && path === DEPLOYS_PATH ? 'This server does not take deploy markers yet.' : undefined,
    );
  }
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function deploy(
  target: Target,
  fields: { release: string; environment: string; url?: string; name?: string; startedAt?: string; finishedAt?: string },
  out: Out,
): Promise<number> {
  if (target.key === '') throw new CliError('Missing a key.', 'auth', 'Pass --key or set TASALIO_CLI_KEY, or run tasalio login.');
  if (fields.release === '') throw new CliError('Missing a release.', 'usage', 'Pass --release or set TASALIO_RELEASE.');

  const body = {
    release: fields.release,
    environment: fields.environment,
    ...(fields.url === undefined ? {} : { url: fields.url }),
    ...(fields.name === undefined ? {} : { name: fields.name }),
    started_at: fields.startedAt ?? new Date().toISOString(),
    ...(fields.finishedAt === undefined ? {} : { finished_at: fields.finishedAt }),
  };
  const answer = await call(target, 'POST', DEPLOYS_PATH, body);
  out.emit({ type: 'deploy', ...body, answer });
  out.say(`Deploy of ${fields.release} to ${fields.environment} recorded.`);

  return 0;
}

export async function testError(target: Target, ctx: Context, environment: string, release: string): Promise<number> {
  let key = target.key;
  if (key === '') {
    const keys = await (await client(ctx)).call('get_project_keys', projectArg(ctx));
    key = keyLine(keys.text, 'TASALIO_KEY')?.value ?? '';
    if (key === '') throw new CliError('No public key to send with.', 'auth', 'Pass --key or set TASALIO_KEY.');
  }

  const marker = `tasalio-test-${randomUUID().slice(0, 8)}`;
  const message = `This is a test error from the Tasalio CLI (${marker})`;
  const answer = await call({ ...target, key }, 'POST', '/v1/errors', {
    sent_at: new Date().toISOString(),
    errors: [
      {
        timestamp: new Date().toISOString(),
        level: 'error',
        environment,
        ...(release === '' ? {} : { release }),
        exceptions: [{ type: 'TasalioTestError', value: message, stack: [] }],
        tags: { tasalio_test: marker },
        context: { $lib: 'tasalio-cli', $lib_version: VERSION },
      },
    ],
  });
  ctx.out.say(`Sent "${message}".`);
  if (Number(answer['received'] ?? 1) === 0) {
    ctx.out.emit({ type: 'test-error', marker, sent: true, answer, arrived: false });
    throw new CliError(`The server took the request but stored nothing: ${JSON.stringify(answer)}`);
  }

  const signedIn = (ctx.env.TASALIO_TOKEN ?? '') !== '' || (await client(ctx).then(() => true, () => false));
  if (!signedIn) {
    ctx.out.emit({ type: 'test-error', marker, sent: true, answer, arrived: null });
    ctx.out.say('Not signed in, so not waiting to see it arrive. Run tasalio login to check end to end.');

    return 0;
  }

  const mcp = await client(ctx);
  const deadline = Date.now() + Number(ctx.flags.get('timeout') ?? 60) * 1000;
  const sleep = ctx.sleep ?? pause;
  ctx.out.say('Waiting for it to arrive…');
  for (;;) {
    const found = await mcp.call('list_issues', projectArg(ctx, { search: marker, status: 'open' }));
    if (!found.isError && found.text.includes(marker)) {
      ctx.out.emit({ type: 'test-error', marker, sent: true, answer, arrived: true });
      ctx.out.say('It arrived:');
      ctx.out.say(found.text);

      return 0;
    }
    if (Date.now() > deadline) break;
    await sleep(3000);
  }
  ctx.out.emit({ type: 'test-error', marker, sent: true, answer, arrived: false });
  throw new CliError(`Sent, but ${marker} did not show up in list_issues in time.`, 'failed', 'Check get_setup_status, and that this key belongs to the project you are signed in to.');
}

function projectArg(ctx: Context, args: Record<string, unknown> = {}): Record<string, unknown> {
  const project = ctx.flags.get('project');

  return typeof project === 'string' && project !== '' ? { project, ...args } : args;
}
