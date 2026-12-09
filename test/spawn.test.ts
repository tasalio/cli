import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';

import { browserCommand } from '../src/commands/agent.js';
import { invocation } from '../src/spawn.js';

describe('the command line a spawn uses', () => {
  let bin: string;
  const cmd = (line: string) => [process.env['ComSpec'] ?? 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], { windowsVerbatimArguments: true }];

  beforeEach(async () => {
    bin = await mkdtemp(join(tmpdir(), 'tasalio-bin-'));
    for (const name of ['code.cmd', 'vercel.cmd', 'netlify.cmd', 'claude.exe', 'nightly.bat', 'both.exe', 'both.cmd', 'sh-shim']) await writeFile(join(bin, name), '');
  });

  it('on Windows runs a .cmd shim through cmd.exe, quoted for it and for the shim', () => {
    expect(invocation(['code', '--add-mcp', '{"url":"https://x/mcp?a=1&b=2"}'], bin, 'win32')).toEqual(
      cmd(`${join(bin, 'code.cmd')} --add-mcp ^^^"{\\^^^"url\\^^^":\\^^^"https://x/mcp^^^?a=1^^^&b=2\\^^^"}^^^"`),
    );
    expect(invocation(['code', 'a b', '', 'C:\\dir\\', '100%', 'say "hi"\\'], bin, 'win32')).toEqual(
      cmd(`${join(bin, 'code.cmd')} ^^^"a^^^ b^^^" ^^^"^^^" C:\\dir\\ ^^^"100^^^%^^^" ^^^"say^^^ \\^^^"hi\\^^^"\\\\^^^"`),
    );
  });

  it('on Windows puts a key into Vercel and Netlify through their shims', () => {
    expect(invocation(['vercel', 'env', 'add', 'TASALIO_CLI_KEY', 'production'], bin, 'win32')).toEqual(cmd(`${join(bin, 'vercel.cmd')} env add TASALIO_CLI_KEY production`));
    expect(invocation(['netlify', 'env:set', 'TASALIO_CLI_KEY', 'tsl_sk_cli_secret', '--secret'], bin, 'win32')).toEqual(
      cmd(`${join(bin, 'netlify.cmd')} env:set TASALIO_CLI_KEY tsl_sk_cli_secret --secret`),
    );
  });

  it('on Windows runs a cron job that is a batch file, named with or without its extension or by its path', () => {
    const line = cmd(`${join(bin, 'nightly.bat')} --full ^^^"two^^^ words^^^"`);

    expect(invocation(['nightly', '--full', 'two words'], bin, 'win32')).toEqual(line);
    expect(invocation(['nightly.bat', '--full', 'two words'], bin, 'win32')).toEqual(line);
    expect(invocation([join(bin, 'nightly'), '--full', 'two words'], '', 'win32')).toEqual(line);
  });

  it('on Windows runs an .exe as it is, before a .cmd of the same name, and leaves an unknown command to the system', () => {
    expect(invocation(['claude', 'plugin', 'install', 'tasalio@tasalio'], bin, 'win32')).toEqual([join(bin, 'claude.exe'), ['plugin', 'install', 'tasalio@tasalio'], {}]);
    expect(invocation(['both', 'a b'], bin, 'win32')).toEqual([join(bin, 'both.exe'), ['a b'], {}]);
    expect(invocation(['sh-shim'], bin, 'win32')).toEqual(['sh-shim', [], {}]);
    expect(invocation(['codex', 'plugin'], bin, 'win32')).toEqual(['codex', ['plugin'], {}]);
  });

  it('elsewhere hands the line to the system unchanged', () => {
    expect(invocation(['code', 'a b', 'x&y'], bin, 'linux')).toEqual(['code', ['a b', 'x&y'], {}]);
    expect(invocation(['./nightly.sh'], bin, 'darwin')).toEqual(['./nightly.sh', [], {}]);
  });

  it('opens the sign-in address whole on every platform', () => {
    const url = 'https://tasalio.com/oauth/authorize?client_id=a&state=b';

    expect(browserCommand(url, 'darwin')).toEqual(['open', url]);
    expect(browserCommand(url, 'linux')).toEqual(['xdg-open', url]);
    expect(invocation(browserCommand(url, 'win32'), bin, 'win32')).toEqual(['rundll32', ['url.dll,FileProtocolHandler', url], {}]);
  });
});
