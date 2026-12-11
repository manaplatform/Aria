import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { OAuthClientProvider } from '@modelcontextprotocol/client';
import { RuntimeError } from '../runtime/store';
import { remoteEndpoint } from './network';

type Tokens = NonNullable<Awaited<ReturnType<OAuthClientProvider['tokens']>>>;
type Registration = NonNullable<Awaited<ReturnType<OAuthClientProvider['clientInformation']>>>;
type Discovery = NonNullable<Awaited<ReturnType<NonNullable<OAuthClientProvider['discoveryState']>>>>;
type SavedOAuth = { tokens?: Tokens; registration?: Registration; issuer?: string; redirect?: string };

export class McpOAuth implements OAuthClientProvider {
  readonly sdkLogger = {};
  private readonly allowedPosts = new Set<string>();
  private readonly allowedAuthorization = new Set<string>();
  private verifier?: string;
  private expectedState?: string;
  private discovery?: Discovery;
  private authorizeUrl?: URL;
  private redirect?: string;
  private callback?: Promise<URLSearchParams>;

  constructor(
    private readonly endpoint: URL,
    private data: SavedOAuth,
    private readonly interactive: boolean,
    private readonly signal: AbortSignal,
    private readonly save: (value: string, expires?: number) => Promise<void>,
  ) {}

  get redirectUrl() { return this.redirect ?? this.data.redirect; }
  get clientMetadata() {
    return {
      client_name: 'Aria', application_type: 'native' as const,
      redirect_uris: this.redirectUrl ? [this.redirectUrl] : [],
      token_endpoint_auth_method: 'none' as const,
      grant_types: ['authorization_code', 'refresh_token'],
    };
  }

  state() { return this.expectedState = randomUUID(); }
  saveCodeVerifier(value: string) { this.verifier = value; }
  codeVerifier() {
    if (!this.verifier) throw new RuntimeError('PERMISSION_DENIED', 'The MCP sign-in attempt expired.');
    return this.verifier;
  }
  clientInformation(ctx?: { issuer?: string }) {
    return (!ctx?.issuer || ctx.issuer === this.data.issuer) && this.redirectUrl === this.data.redirect
      ? this.data.registration : undefined;
  }
  saveClientInformation(value: Registration, ctx?: { issuer?: string }) {
    this.data = { registration: value, issuer: ctx?.issuer, redirect: this.redirectUrl };
  }
  tokens(ctx?: { issuer?: string }) {
    return !ctx?.issuer || ctx.issuer === this.data.issuer ? this.data.tokens : undefined;
  }
  async saveTokens(value: Tokens, ctx?: { issuer?: string }) {
    this.signal.throwIfAborted();
    this.data = { ...this.data, tokens: value, issuer: ctx?.issuer ?? this.data.issuer, redirect: this.redirectUrl };
    await this.save(JSON.stringify(this.data), value.expires_in ? Date.now() + value.expires_in * 1000 : undefined);
  }
  async invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery') {
    if (scope === 'verifier' || scope === 'all') this.verifier = undefined;
    if (scope === 'discovery' || scope === 'all') this.discovery = undefined;
    if (scope === 'client' || scope === 'all') this.data.registration = undefined;
    if (scope === 'tokens' || scope === 'all') {
      this.data.tokens = undefined;
      this.signal.throwIfAborted();
      await this.save(JSON.stringify(this.data));
    }
  }
  saveDiscoveryState(value: Discovery) { this.discovery = value; }
  discoveryState() { return this.discovery; }

  async validateResourceURL(_server: string | URL, resource?: string) {
    if (resource && remoteEndpoint(resource).href !== this.endpoint.href)
      throw new RuntimeError('PERMISSION_DENIED', 'OAuth metadata specifies a different MCP resource.');
    return this.endpoint;
  }

  accept(url: URL, method: string, headers: Headers) {
    if (url.protocol !== 'https:') return false;
    return method === 'GET' && !headers.has('authorization') || method === 'POST' && this.allowedPosts.has(url.href);
  }

  async observe(url: URL, response: Response) {
    if (!url.pathname.includes('/.well-known/')) return;
    const data: unknown = await response.clone().json().catch(() => undefined);
    if (!data || typeof data !== 'object' || !('issuer' in data) || typeof data.issuer !== 'string') return;
    const issuer = remoteEndpoint(data.issuer);
    if (issuer.origin !== url.origin || issuer.protocol !== 'https:') return;
    for (const key of ['token_endpoint', 'registration_endpoint', 'authorization_endpoint'] as const) {
      const value = (data as Record<string, unknown>)[key];
      if (typeof value !== 'string') continue;
      const target = remoteEndpoint(value);
      if (target.origin !== issuer.origin) continue;
      (key === 'authorization_endpoint' ? this.allowedAuthorization : this.allowedPosts).add(target.href);
    }
  }

  redirectToAuthorization(url: URL) {
    if (!this.interactive || !this.callback)
      throw new RuntimeError('PERMISSION_DENIED', 'Connect this MCP account from Settings to sign in.');
    const target = new URL(url);
    target.search = '';
    if (!this.allowedAuthorization.has(target.href) || url.searchParams.get('state') !== this.expectedState ||
        url.searchParams.get('redirect_uri') !== this.redirectUrl || url.searchParams.get('code_challenge_method') !== 'S256')
      throw new RuntimeError('PERMISSION_DENIED', 'The MCP sign-in destination could not be verified.');
    this.authorizeUrl = url;
  }

  async listen(signal = this.signal) {
    const path = '/aria-mcp/' + randomUUID();
    const server = createServer();
    let cleanup = () => { server.close(); };
    this.callback = new Promise<URLSearchParams>((resolve, reject) => {
      const cancel = () => {
        cleanup();
        reject(new RuntimeError('CANCELLED', 'The MCP sign-in attempt ended.'));
      };
      cleanup = () => {
        signal.removeEventListener('abort', cancel);
        server.closeAllConnections();
        server.close();
      };
      signal.addEventListener('abort', cancel, { once: true });
      server.on('error', reject);
      server.on('request', (request, response) => {
        const target = new URL(request.url ?? '/', 'http://127.0.0.1');
        if (request.method !== 'GET' || target.pathname !== path || request.headers.host !== new URL(this.redirect!).host ||
            !this.expectedState || target.searchParams.get('state') !== this.expectedState) {
          response.writeHead(400).end('Invalid Aria sign-in request.');
          return;
        }
        this.expectedState = undefined;
        response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        response.end('You can return to Aria.', cleanup);
        resolve(target.searchParams);
      });
    });
    void this.callback.catch(() => undefined);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        if (!address || typeof address === 'string' || signal.aborted) {
          cleanup();
          reject(new RuntimeError('CANCELLED', 'The MCP sign-in attempt ended.'));
          return;
        }
        this.redirect = `http://127.0.0.1:${address.port}${path}`;
        resolve();
      });
    });
    return cleanup;
  }

  async finish(open: (url: string) => Promise<void>, exchange: (params: URLSearchParams) => Promise<void>) {
    if (!this.authorizeUrl || !this.callback) return false;
    await open(this.authorizeUrl.href);
    const params = await this.callback;
    this.signal.throwIfAborted();
    if (params.has('error') || !params.has('code'))
      throw new RuntimeError('PERMISSION_DENIED', 'The MCP authorization server did not grant access.');
    await exchange(params);
    return true;
  }
}
