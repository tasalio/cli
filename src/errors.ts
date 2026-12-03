export const EXIT = { ok: 0, failed: 1, usage: 2, person: 3, auth: 4, permission: 5, rateLimited: 6, network: 7 } as const;

export type Kind = keyof typeof EXIT;

export class CliError extends Error {
  constructor(
    message: string,
    readonly kind: Kind = 'failed',
    readonly hint?: string,
  ) {
    super(message);
  }
}

export function kindOfStatus(status: number, code = ''): Kind {
  if (status === 401 || code === 'invalid_api_key' || code === 'missing_api_key') return 'auth';
  if (status === 403 || code.endsWith('_scope_required')) return 'permission';
  if (status === 429) return 'rateLimited';
  if (status === 0) return 'network';

  return 'failed';
}
