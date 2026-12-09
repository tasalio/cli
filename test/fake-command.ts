import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** A stand-in command in `bin` that logs its arguments as JSON: a shell script, or on Windows the `.cmd` shim npm writes. */
export async function fakeCommand(bin: string, name: string, log: string): Promise<void> {
  const script = join(bin, `${name}.mjs`);
  await writeFile(script, `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(log)}, JSON.stringify(['${name}', ...process.argv.slice(2)]) + '\\n');\n`);
  if (process.platform === 'win32') {
    await writeFile(join(bin, `${name}.cmd`), `@ECHO off\r\n"${process.execPath}" "%~dp0${name}.mjs" %*\r\n`);
  } else {
    await writeFile(join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
    await chmod(join(bin, name), 0o755);
  }
}

export async function calls(log: string): Promise<string[][]> {
  return (await readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as string[]);
}
