export interface Out {
  readonly json: boolean;
  say(line: string): void;
  warn(line: string): void;
  emit(record: Record<string, unknown>): void;
}

export function output(json: boolean, stdout: (line: string) => void, stderr: (line: string) => void, quiet = false): Out {
  return {
    json,
    say: (line) => {
      if (!json && !quiet) stdout(line);
    },
    warn: stderr,
    emit: (record) => {
      if (json) stdout(JSON.stringify(record));
    },
  };
}
