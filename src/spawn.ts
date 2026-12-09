import { statSync } from 'node:fs';
import { delimiter, resolve } from 'node:path';

/** The file a command stands for. Windows looks in the working directory before PATH, and for `.exe`, `.cmd` and `.bat`. */
export function find(command: string, path: string, platform: NodeJS.Platform = process.platform): string | undefined {
  const windows = platform === 'win32';
  const names = !windows || /\.(exe|cmd|bat)$/i.test(command) ? [command] : ['.exe', '.cmd', '.bat'].map((extension) => command + extension);
  const onPath = path.split(delimiter).filter((dir) => dir !== '');
  const dirs = (windows ? /[\\/]/ : /\//).test(command) ? ['.'] : windows ? ['.', ...onPath] : onPath;

  return dirs.flatMap((dir) => names.map((name) => resolve(dir, name))).find((file) => statSync(file, { throwIfNoEntry: false })?.isFile());
}

const CMD_SPECIAL = /([()\][%!^"`<>&|;, *?])/g;
const CMD_PLAIN = /^[\w#$*+\-./:?@\\]+$/;

/**
 * What to spawn for a command line. Only Windows needs more than the line itself: a tool installed
 * through npm is a `.cmd` shim there, which Node does not start, so it runs through cmd.exe. An
 * argument cmd.exe reads as it is goes bare, so a script's `%1` is the plain word. Any other is
 * quoted for the program that reads it last, then every character cmd.exe acts on gets a caret,
 * twice over: cmd.exe reads the line, and reads it again where the script hands its arguments on.
 */
export function invocation(
  run: readonly string[],
  path: string = process.env['PATH'] ?? '',
  platform: NodeJS.Platform = process.platform,
): [file: string, args: string[], options: { windowsVerbatimArguments?: true }] {
  const file = (platform === 'win32' ? find(run[0]!, path, platform) : undefined) ?? run[0]!;
  if (!/\.(cmd|bat)$/i.test(file) || platform !== 'win32') return [file, run.slice(1), {}];

  const args = run.slice(1).map((arg) =>
    CMD_PLAIN.test(arg)
      ? arg
      : `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`.replace(CMD_SPECIAL, '^$1').replace(CMD_SPECIAL, '^$1'),
  );

  return [process.env['ComSpec'] ?? 'cmd.exe', ['/d', '/s', '/c', `"${[file.replace(CMD_SPECIAL, '^$1'), ...args].join(' ')}"`], { windowsVerbatimArguments: true }];
}
