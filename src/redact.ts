import { REDACT } from './redact-patterns.js';

type Check = (match: string, groups: readonly string[], at: number, text: string) => boolean;

/** The contract's `checks`, which it gives in words. */
const CHECKS: Record<string, Check> = {
  credential: (_match, groups) => {
    const value = groups[1] ?? '';

    return /[0-9._~+/=-]/.test(value) || (/[A-Z]/.test(value.slice(1)) && /[a-z]/.test(value));
  },
  luhn: (match, _groups, at, text) => {
    if (/\d\.$/.test(text.slice(0, at)) || /^\.\d/.test(text.slice(at + match.length))) return false;
    const digits = match.replace(/\D/g, '');
    let sum = 0;
    for (let i = 0; i < digits.length; i += 1) {
      const digit = Number(digits[digits.length - 1 - i]);
      sum += i % 2 === 0 ? digit : digit * 2 - (digit > 4 ? 9 : 0);
    }

    return digits.length >= 13 && digits.length <= 19 && sum % 10 === 0;
  },
  iban_mod97: (match) => {
    const iban = match.replace(/ /g, '');
    if (iban.length < 15 || iban.length > 34) return false;
    let rest = 0;
    for (const char of iban.slice(4) + iban.slice(0, 4)) rest = (rest * (char > '9' ? 100 : 10) + parseInt(char, 36)) % 97;

    return rest === 1;
  },
};

/**
 * A pattern that opens with a run it keeps, `([class]*`, only ever matches from where that run begins. Saying so
 * stops a backtracking engine from starting again at each character of the run: cubic on a line of repeated key names.
 */
function anchored(pattern: string): string {
  const run = /^\((\[(?:[^\]\\]|\\.)+\])\*/.exec(pattern);

  return run === null ? pattern : `(?<!${run[1]})${pattern}`;
}

const RULES = REDACT.patterns.map((entry) => ({
  find: new RegExp(anchored(entry.pattern), `g${entry.flags}`),
  replace: entry.replace,
  check: 'check' in entry ? CHECKS[entry.check] : undefined,
}));

/** One string after every value pattern of the spec's contract, in its order (SPEC section 19.3). */
export function redact(text: string): string {
  if (Buffer.byteLength(text) < REDACT.minBytes) return text;

  for (const { find, replace, check } of RULES) {
    text = text.replace(find, (match: string, ...rest: unknown[]) => {
      const at = rest.findIndex((part) => typeof part === 'number');
      const groups = rest.slice(0, at) as string[];
      if (check !== undefined && !check(match, groups, rest[at] as number, rest[at + 1] as string)) return match;

      return replace.replace('$1', groups[0] ?? '');
    });
  }

  return text;
}
