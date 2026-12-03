const SPECIAL = /[.+^${}()|[\]\\]/g;

export function compile(pattern: string): RegExp {
  let source = '';

  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i]!;

    if (char === '*') {
      const double = pattern[i + 1] === '*';
      if (double) {
        i += 1;
        // `a/**/b` must also match `a/b`: the separator after `**` is part of what it consumes.
        if (pattern[i + 1] === '/') {
          i += 1;
          source += '(?:.*/)?';
          continue;
        }
        source += '.*';
        continue;
      }
      source += '[^/]*';
      continue;
    }

    if (char === '?') {
      source += '[^/]';
      continue;
    }

    if (char === '[') {
      const end = pattern.indexOf(']', i + 1);
      if (end === -1) {
        source += '\\[';
        continue;
      }
      const body = pattern.slice(i + 1, end);
      source += `[${body.startsWith('!') ? `^${body.slice(1)}` : body}]`;
      i = end;
      continue;
    }

    if (char === '{') {
      const end = pattern.indexOf('}', i + 1);
      if (end === -1) {
        source += '\\{';
        continue;
      }
      const options = pattern.slice(i + 1, end).split(',');
      source += `(?:${options.map((option) => compile(option).source.slice(1, -1)).join('|')})`;
      i = end;
      continue;
    }

    source += char.replace(SPECIAL, '\\$&');
  }

  return new RegExp(`^${source}$`);
}

export function matches(path: string, patterns: readonly string[]): boolean {
  if (patterns.length === 0) return false;

  const target = path.split('\\').join('/');
  const base = target.slice(target.lastIndexOf('/') + 1);

  return patterns.some((pattern) => {
    const expression = compiled(pattern);

    if (expression.test(target)) return true;
    if (!pattern.includes('/') && expression.test(base)) return true;

    // A directory pattern covers everything under it: `--ignore vendor` should not need
    // `vendor/**` as well, which is the first thing anyone gets wrong.
    return compiled(pattern.endsWith('/') ? `${pattern}**` : `${pattern}/**`).test(target);
  });
}

const cache = new Map<string, RegExp>();

function compiled(pattern: string): RegExp {
  const found = cache.get(pattern);
  if (found !== undefined) return found;

  const expression = compile(pattern);
  cache.set(pattern, expression);

  return expression;
}
