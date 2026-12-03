import { readFile } from 'node:fs/promises';

export interface DotEnv {
  readonly values: Record<string, string>;
  readonly warnings: string[];
  readonly found: boolean;
}

export async function loadDotEnv(path: string): Promise<DotEnv> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    return { values: {}, warnings: [], found: false };
  }

  const values: Record<string, string> = {};
  const warnings: string[] = [];

  raw.split(/\r?\n/).forEach((line, index) => {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) return;

    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(trimmed);
    if (match === null) {
      // Named with the line number, because "malformed .env" and nothing else is a file people
      // then read from the top, three times.
      warnings.push(`${path}:${index + 1} is not NAME=value and was ignored.`);

      return;
    }

    const name = match[1]!;
    if (!name.startsWith('TASALIO_')) return;

    values[name] = unquote(match[2] ?? '');
  });

  return { values, warnings, found: true };
}

function unquote(value: string): string {
  const trimmed = value.trim();

  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length > 1) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length > 1)
  ) {
    return trimmed.slice(1, -1);
  }

  const comment = trimmed.indexOf(' #');

  return (comment === -1 ? trimmed : trimmed.slice(0, comment)).trim();
}
