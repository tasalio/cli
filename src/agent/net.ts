import { CliError } from '../errors.js';
import { reason } from '../http.js';
import { seconds } from '../upload.js';

export const REQUEST_TIMEOUT_MS = 30_000;

export class NetworkError extends CliError {
  constructor(message: string) {
    super(message, 'network');
  }
}

type Fetch = typeof fetch;

export function bounded(fetcher: Fetch = fetch, timeoutMs = REQUEST_TIMEOUT_MS): Fetch {
  return async (input, init) => {
    const host = hostOf(input);

    try {
      const response = await fetcher(input, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      // The body arrives under the same signal, so it is read here, inside the same deadline and
      // the same wording, and handed on as a response that is already complete.
      const body = await response.arrayBuffer();

      return new Response([204, 205, 304].includes(response.status) ? null : body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    } catch (error) {
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw new NetworkError(`${host} did not answer within ${seconds(timeoutMs)}. Check the network, and that ${host} is the server you meant.`);
      }

      throw new NetworkError(`Could not reach ${host}: ${reason(error)}. Check the network, and that ${host} is the server you meant.`);
    }
  };
}

function hostOf(input: Parameters<Fetch>[0]): string {
  try {
    return new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url).host;
  } catch {
    return 'the server';
  }
}
