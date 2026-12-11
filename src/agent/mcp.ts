import { CliError, kindOfStatus } from '../errors.js';
import { bounded } from './net.js';
import { OAuthError, refresh } from './oauth.js';
import { load, locked, save, type Session } from './store.js';

export const DEFAULT_MCP_URL = 'https://mcp.tasalio.com/mcp';
const PROTOCOL_VERSION = '2025-06-18';
const EARLY_MS = 60_000;

export interface Tool {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly inputSchema?: { properties?: Record<string, { description?: string; type?: string }>; required?: string[] };
  readonly annotations?: { readOnlyHint?: boolean };
}

export interface ToolResult {
  readonly text: string;
  readonly isError: boolean;
}

type Fetch = typeof fetch;

export class McpClient {
  private id = 0;

  constructor(
    private readonly url: string,
    private session: Session | null,
    private readonly fetcher: Fetch = bounded(),
    private readonly credentials?: string,
    private readonly token?: string,
  ) {}

  static async signedIn(url: string, fetcher: Fetch = bounded(), credentials?: string, token = ''): Promise<McpClient> {
    if (token !== '') return new McpClient(url, null, fetcher, credentials, token);

    const { session } = await load(url, credentials);
    if (session === undefined) throw new CliError(`Not signed in to ${url}.`, 'auth', 'Run: tasalio login (or set TASALIO_TOKEN)');

    return new McpClient(url, session, fetcher, credentials);
  }

  private async fresh(force = false): Promise<void> {
    if (this.session === null || (!force && this.session.expiresAt - EARLY_MS > Date.now())) return;

    const used = this.session;
    // A refresh token is single-use: a second process refreshing with it revokes the whole grant.
    await locked(async () => {
      const remembered = await load(this.url, this.credentials);
      const stored = remembered.session;
      if (stored !== undefined && stored.accessToken !== used.accessToken && stored.expiresAt - EARLY_MS > Date.now()) {
        this.session = stored;

        return;
      }
      this.session = await refresh(stored ?? used, this.url, this.fetcher);
      await save(this.url, { ...remembered, clientId: this.session.clientId, session: this.session }, this.credentials);
    }, this.credentials);
  }

  async request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    await this.fresh();

    const send = (): Promise<Response> =>
      this.fetcher(this.url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.token ?? this.session?.accessToken ?? ''}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': PROTOCOL_VERSION,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++this.id, method, params }),
      });

    let response = await send();
    if (response.status === 401 && this.session !== null) {
      try {
        await this.fresh(true);
      } catch (error) {
        throw error instanceof OAuthError ? new CliError(error.message, 'auth', 'Run: tasalio login') : error;
      }
      response = await send();
    }
    if (response.status === 401) {
      throw new CliError(
        this.token === undefined ? 'The server refused this session.' : 'The server refused TASALIO_TOKEN.',
        'auth',
        this.token === undefined ? 'Run: tasalio login' : 'Mint a new agent token, or unset TASALIO_TOKEN and run tasalio login.',
      );
    }

    type Envelope = { result?: T; error?: { message?: string } };
    const text = await response.text();
    let body: Envelope;
    try {
      body = JSON.parse(text) as Envelope;
    } catch {
      throw new CliError(`${this.url} answered ${response.status} with something that is not JSON.`, kindOfStatus(response.status));
    }
    if (body.error !== undefined) throw new CliError(body.error.message ?? 'The server returned an error.', kindOfStatus(response.status));
    if (!response.ok || body.result === undefined) throw new CliError(`${this.url} answered ${response.status}.`, kindOfStatus(response.status));

    return body.result;
  }

  async tools(): Promise<Tool[]> {
    const result = await this.request<{ tools?: Tool[] }>('tools/list');

    return result.tools ?? [];
  }

  async call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const result = await this.request<{ content?: { type: string; text?: string }[]; isError?: boolean }>('tools/call', {
      name,
      arguments: args,
    });

    return {
      text: (result.content ?? [])
        .filter((part) => part.type === 'text')
        .map((part) => part.text ?? '')
        .join('\n'),
      isError: result.isError === true,
    };
  }

  async resource(uri: string): Promise<string> {
    const result = await this.request<{ contents?: { text?: string }[] }>('resources/read', { uri });

    return (result.contents ?? []).map((part) => part.text ?? '').join('\n');
  }
}
