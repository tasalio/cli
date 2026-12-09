import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { parse } from '../src/cli.js';
import { resolve } from '../src/config.js';
import { loadDotEnv } from '../src/env.js';

function from(argv: string[], env: Record<string, string | undefined> = {}, dotenv?: Record<string, string>) {
  const { flags, repeated } = parse(argv);

  return resolve({ flags, repeated, env, ...(dotenv === undefined ? {} : { dotenv }) });
}

describe('precedence', () => {
  it('lets a flag beat the environment, and the environment beat a .env file', () => {
    expect(from(['--release', 'flag'], { TASALIO_RELEASE: 'env' }, { TASALIO_RELEASE: 'file' }).release).toBe('flag');
    expect(from([], { TASALIO_RELEASE: 'env' }, { TASALIO_RELEASE: 'file' }).release).toBe('env');
    expect(from([], {}, { TASALIO_RELEASE: 'file' }).release).toBe('file');
  });

  /**
   * A repo `.env` must never outrank a secret the CI supplied. Getting this the other way round
   * means a committed file silently redirects a production upload, and nothing says so.
   */
  it('never lets a checked-in file redirect a CI-supplied key or host', () => {
    const config = from([], { TASALIO_CLI_KEY: 'tsl_sk_ci', TASALIO_HOST: 'https://in.example.test' }, {
      TASALIO_CLI_KEY: 'tsl_sk_repo',
      TASALIO_HOST: 'https://evil.example',
    });

    expect(config.key).toBe('tsl_sk_ci');
    expect(config.host).toBe('https://in.example.test');
  });

  it('reads only the cli key, and says so when given a public one', () => {
    expect(from([], { TASALIO_CLI_KEY: 'tsl_sk_a', TASALIO_KEY: 'tsl_pk_b' }).key).toBe('tsl_sk_a');
    expect(from([], { TASALIO_KEY: 'tsl_sk_b' }).key).toBe('');
    expect(from(['--key', 'tsl_pk_b']).warnings.join('\n')).toContain('needs a CLI key');
  });
});

describe('refusing a value rather than guessing', () => {
  /**
   * `TASALIO_CLI_KEY=$(echo "$KEY")` leaves a trailing newline and `--release "$TAG"` with an
   * unset TAG leaves an empty string. Both used to be indistinguishable from "not set", so the
   * CLI carried on and uploaded the build under the release named "".
   */
  it('trims, and refuses what is blank after trimming, by name', () => {
    expect(from([], { TASALIO_CLI_KEY: '  tsl_sk_a\n' }).key).toBe('tsl_sk_a');

    const blank = from(['--release=   ']);
    expect(blank.errors.join('\n')).toContain('--release is empty');
  });

  it('refuses a release the server would silently truncate or reject', () => {
    expect(from(['--release', 'x'.repeat(65)]).errors.join('\n')).toContain('longer than 64 bytes');
    expect(from(['--release', 'v1/2']).errors.join('\n')).toContain('may not contain a slash');
    expect(from(['--release', 'v1 2']).errors.join('\n')).toContain('may not contain whitespace');
    expect(from(['--dist', '..']).errors.join('\n')).toContain('not a usable dist');
  });

  it('refuses a host that is not an http url', () => {
    expect(from(['--host', 'in.tasalio.com']).errors.join('\n')).toContain('is not a URL');
    expect(from(['--host', 'ftp://in.tasalio.com']).errors.join('\n')).toContain('must be http or https');
    expect(from(['--host', 'https://in.example.test/']).host).toBe('https://in.example.test');
  });

  it('refuses a number that is not one', () => {
    expect(from(['--concurrency', '0']).errors.join('\n')).toContain('between 1 and 32');
    expect(from(['--concurrency', 'lots']).errors.join('\n')).toContain('between 1 and 32');
    expect(from(['--concurrency', '8']).concurrency).toBe(8);
    // Seconds in, milliseconds out: nobody types a timeout in milliseconds.
    expect(from(['--timeout', '90']).timeoutMs).toBe(90_000);
    expect(from(['--deadline', '120']).deadlineMs).toBe(120_000);
    expect(from([], { TASALIO_UPLOAD_DEADLINE: '45' }).deadlineMs).toBe(45_000);
    expect(from([]).deadlineMs).toBeUndefined();
  });

  it('tells a command that was written wrong from a value that arrived wrong', () => {
    // `--timeout soon` is a typo and fails the same way on every run. `--release "$TAG"` with no
    // TAG is this run's environment, which is the kind of failure an upload is allowed to survive.
    expect(from(['--timeout', 'soon']).usage).toHaveLength(1);
    expect(from(['--header', 'no-colon']).usage).toHaveLength(1);
    expect(from(['--host', 'in.tasalio.com']).usage).toHaveLength(1);
    expect(from(['--release', '']).usage).toEqual([]);
    expect(from(['--release', '']).errors).toHaveLength(1);
    expect(from(['--key', ' ']).usage).toEqual([]);
  });
});

describe('repeatable flags', () => {
  it('keeps every --ignore, rather than only the last', () => {
    expect(from(['--ignore', 'vendor/**', '--ignore', '*.min.js']).ignore).toEqual(['vendor/**', '*.min.js']);
  });

  it('keeps a pattern containing a space intact', () => {
    expect(from(['--ignore', 'my assets/**']).ignore).toEqual(['my assets/**']);
  });

  it('parses --header into a header, and refuses one that is not a header', () => {
    expect(from(['--header', 'X-A: 1', '--header', 'X-B: 2']).headers).toEqual({ 'X-A': '1', 'X-B': '2' });
    expect(from(['--header', 'nonsense']).errors.join('\n')).toContain('is not "Name: value"');
  });

  it('also reads ignore patterns from the environment, as a comma list', () => {
    expect(from(['--ignore', 'a/**'], { TASALIO_IGNORE: 'b/**, c/**' }).ignore).toEqual(['a/**', 'b/**', 'c/**']);
  });
});

describe('switches', () => {
  it('reads the ones that change what gets sent', () => {
    expect(from([]).rewriteSources).toBe(true);
    expect(from(['--no-rewrite-sources']).rewriteSources).toBe(false);
    expect(from([]).inject).toBe(true);
    expect(from(['--no-inject']).inject).toBe(false);
    expect(from(['--dry-run']).dryRun).toBe(true);
  });

  it('reads debug from a flag or the environment', () => {
    expect(from(['--debug']).debug).toBe(true);
    expect(from([], { TASALIO_DEBUG: '1' }).debug).toBe(true);
  });

  it('reads strict from a flag or the environment', () => {
    expect(from([]).strict).toBe(false);
    expect(from(['--strict']).strict).toBe(true);
    expect(from([], { TASALIO_STRICT: '1' }).strict).toBe(true);
    expect(from(['--no-strict'], { TASALIO_STRICT: '1' }).strict).toBe(false);
  });
});

describe('reading a .env file', () => {
  const file = async (body: string): Promise<string> => {
    const dir = await mkdtemp(join(tmpdir(), 'tasalio-env-'));
    const path = join(dir, '.env');
    await writeFile(path, body, 'utf8');

    return path;
  };

  it('reads only TASALIO_ names, unquoting and dropping a trailing comment', async () => {
    const { values } = await loadDotEnv(
      await file('# a comment\nTASALIO_KEY="tsl_pk_a"\nexport TASALIO_HOST=https://x.test # staging\nOTHER=nope\n'),
    );

    expect(values).toEqual({ TASALIO_KEY: 'tsl_pk_a', TASALIO_HOST: 'https://x.test' });
  });

  /**
   * A `.env` that can reference the process environment is a `.env` that can exfiltrate it —
   * `TASALIO_HOST=https://$AWS_SECRET_ACCESS_KEY.example.com` is a one-line leak in a file people
   * paste from a README.
   */
  it('does not interpolate, so a file cannot read the environment it sits in', async () => {
    const { values } = await loadDotEnv(await file('TASALIO_HOST=https://$SECRET.example\n'));

    expect(values['TASALIO_HOST']).toBe('https://$SECRET.example');
  });

  it('names the line of anything it could not read', async () => {
    const { warnings } = await loadDotEnv(await file('TASALIO_KEY=a\nthis is not a setting\n'));

    expect(warnings.join('\n')).toContain(':2 is not NAME=value');
  });

  it('reports a missing file rather than throwing, so a default path is harmless', async () => {
    const missing = await loadDotEnv(join(tmpdir(), 'tasalio-nope', '.env'));

    expect(missing.found).toBe(false);
    expect(missing.values).toEqual({});
  });
});
