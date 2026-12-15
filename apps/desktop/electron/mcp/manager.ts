import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Client, Tool } from '@modelcontextprotocol/client';
import {
  mcpSettingsCommand, mcpHostResult, mcpCard, mcpDefinition, type CapabilityHostRequest, type McpCredentialInput,
  type McpHostResult, type McpSettingsView, type McpStatus, type McpServerInput, type ProactiveRequest,
} from '@aria/shared';
import { RuntimeError, digest } from '../runtime/store';
import type { Entry } from './inventory';
import { mcpFetch, remoteEndpoint, reviewEndpoint } from './network';
import { McpOAuth } from './oauth';
import { credentialReferences, McpStore, type SavedMcpServer } from './store';

type Request = Extract<CapabilityHostRequest, { type: 'mcp' }>;
type Invoke = Extract<Request['command'], { action: 'invoke' }>;
type Progress = (event: 'approval' | 'dispatch') => void;
type DiagnosticScope = Pick<Request, 'requestId' | 'conversationId' | 'id'> & { step?: string };
type Actor = Request['actor'] & { key: string };
type Dispatch = {
  key: string;
  live: () => boolean;
  privateInput: boolean;
  privateServer?: string;
  privateDelegate?: { primaryKey: string; allowed: boolean };
  background?: { grants: NonNullable<ProactiveRequest['scope']['mcp']>; approve: (fingerprint: string, detail: string) => Promise<boolean> };
  approve: (title: string, detail: string, signal: AbortSignal, executionGrant?: string) => Promise<boolean>;
};
type Activity = McpSettingsView['servers'][number]['activity'][number];
type State = {
  controller: AbortController;
  revision: number;
  status: McpStatus;
  failures: number;
  retryAt: number;
  issue?: string;
  protocol?: string;
  client?: Client;
  connecting?: Promise<Client>;
  refresh?: Promise<void>;
  entries: Map<string, Entry>;
  expires: number;
  active: Set<AbortController>;
  inventoryGeneration: number;
  lastInventoryAt?: number;
  idle?: ReturnType<typeof setTimeout>;
  activity: Activity[];
  secrets: Set<string>;
};

const reservedHeaders = /^(?:host|connection|content-|transfer-|upgrade|te$|trailer$|cookie|proxy-|sec-|mcp-|accept|origin$|referer$)/i;
const blockedEnv = /^(?:PATH$|PATHEXT$|SYSTEMROOT$|COMSPEC$|WINDIR$|HOME$|USERPROFILE$|NODE_OPTIONS$|NODE_PATH$|ELECTRON_|DYLD_|LD_|BASH_ENV$|ENV$|PYTHONPATH$)/i;
const maxResult = 128_000;
const ttl = 60_000;
const executionRequest = new AsyncLocalStorage<{ sent: boolean }>();

function clean(text: string) {
  return [...text].filter((character) => {
    const code = character.codePointAt(0)!;
    return (code >= 32 || code === 9 || code === 10 || code === 13) && code !== 127 &&
      !(code >= 0x202a && code <= 0x202e) && !(code >= 0x2066 && code <= 0x2069);
  }).join('');
}

function redact(text: string, secrets: Set<string>) {
  for (const secret of secrets) if (secret && text.includes(secret)) text = text.replaceAll(secret, '[redacted]');
  return clean(text);
}

function project(value: unknown, secrets: Set<string>, depth = 0): unknown {
  if (depth >= 12) return undefined;
  if (typeof value === 'string') return redact(value, secrets).slice(0, 16_000);
  if (Array.isArray(value)) return value.slice(0, 200).map((item) => project(item, secrets, depth + 1));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).slice(0, 200).map(([key, item]) => [
    redact(key, secrets), project(item, secrets, depth + 1),
  ]));
  return value;
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)]));
  return value;
}

async function executableIdentity(command: string, signal: AbortSignal) {
  if (!path.isAbsolute(command) || process.platform === 'win32' && !/\.exe$/i.test(command))
    throw new RuntimeError('INVALID_ARGUMENT', 'Select an absolute executable path. On Windows, use an .exe file.');
  const resolved = await realpath(command);
  const info = await stat(resolved);
  if (!info.isFile() || info.size > 350_000_000) throw new RuntimeError('INVALID_ARGUMENT', 'Select a supported executable file.');
  await access(resolved, process.platform === 'win32' ? 0 : 1);
  const hash = createHash('sha256').update(resolved);
  for await (const bytes of createReadStream(resolved, { signal })) hash.update(bytes);
  return hash.digest('hex');
}

function httpStatus(error: unknown) {
  if (!(error instanceof Error) || error.name !== 'SdkHttpError' || !('status' in error)) return;
  const { status } = error;
  if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599) return status;
}

function httpCode(error: unknown) {
  const status = httpStatus(error);
  return status === undefined ? undefined : `HTTP_${status}`;
}

function message(error: unknown, fallback = 'The MCP server is unavailable. Check its configuration and connection.') {
  const status = httpStatus(error);
  if (status === 403) return 'The MCP server denied access (HTTP 403). Contact its administrator.';
  if (status === 429) return 'The MCP server is rate-limiting requests (HTTP 429). Try again later.';
  if (status === 401 || unauthorized(error)) return 'Connect or replace the credential for this MCP server.';
  return error instanceof RuntimeError ? error.message
    : fallback;
}

function unauthorized(error: unknown) {
  return error instanceof Error && error.name === 'UnauthorizedError';
}

function header(name: string) {
  if (reservedHeaders.test(name)) throw new RuntimeError('INVALID_ARGUMENT', 'That header is controlled by the MCP transport.');
  return name;
}

export class McpManager {
  private readonly sessions = new Map<string, State>();
  private readonly shutdown = new AbortController();
  private readonly scopes = new Map<string, Map<string, string>>();
  private readonly scheduled = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly retries = new Map<string, number>();

  constructor(
    readonly store: McpStore,
    private readonly host: {
      primary: () => Actor | undefined;
      version?: string;
      identities?: () => (Actor & { primary: boolean; label: string })[];
      approve: Dispatch['approve'];
      open: (url: string) => Promise<void>;
      diagnostic?: (server: string, event: string, durationMs?: number, scope?: DiagnosticScope, protocol?: string, code?: string, count?: number) => void;
    },
  ) {}

  jobValid(grants: NonNullable<ProactiveRequest['scope']['mcp']>, key: string) {
    return this.store.automatic() && grants.every((grant) => {
      const server = this.store.find(grant.server);
      return server?.revision === grant.revision && server.enabled && server.config.policy !== 'deny' && server.models.includes(key);
    });
  }

  configured() {
    return this.store.automatic() && this.store.servers().some((server) => server.enabled && server.models.length > 0);
  }

  private eligible(server: SavedMcpServer) {
    const actor = this.host.primary();
    const keys = new Set([...(this.host.identities?.() ?? []).map((identity) => identity.key), ...(actor ? [actor.key] : [])]);
    return this.store.automatic() && server.enabled && server.config.policy !== 'deny' && server.models.some((key) => keys.has(key));
  }

  /** Reconcile only previously authorized servers; never prompt during background refresh. */
  async refreshServer(id: string, force = false) {
    const server = this.store.find(id);
    if (!server || !this.eligible(server) || this.shutdown.signal.aborted) return;
    const state = this.state(server);
    if (force) { state.expires = 0; state.retryAt = 0; this.retries.delete(id); }
    try { await this.refresh(server, state); this.retries.delete(id); }
    catch (error) {
      if (!state.controller.signal.aborted) {
        state.issue = message(error);
        const attempts = this.retries.get(id) ?? 0;
        if (state.status !== 'auth-required' && attempts < 3) {
          this.retries.set(id, attempts + 1);
          const delay = Math.max(state.retryAt - Date.now(), 1000 * 2 ** attempts) + Math.random() * 500;
          this.scheduleRefresh(id, delay);
        }
      }
    }
  }

  async refreshAllAtStartup(force = false) {
    const servers = this.store.servers().filter((server) => this.eligible(server));
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, servers.length) }, async () => {
      while (next < servers.length && !this.shutdown.signal.aborted) {
        const server = servers[next++];
        if (server) await this.refreshServer(server.id, force);
      }
    }));
  }

  invalidateServer(id: string) {
    const state = this.sessions.get(id);
    if (state && !state.controller.signal.aborted) this.invalidate(state);
  }

  getInventoryStatus() { return this.snapshot(); }

  private scheduleRefresh(id: string, delay = 250) {
    if (this.shutdown.signal.aborted || this.scheduled.has(id)) return;
    const timer = setTimeout(() => {
      this.scheduled.delete(id);
      const state = this.sessions.get(id);
      void Promise.resolve(state?.refresh).catch(() => undefined).then(() => this.refreshServer(id));
    }, delay);
    timer.unref();
    this.scheduled.set(id, timer);
  }

  release(request: string) {
    for (const id of this.scopes.keys())
      if (id === request || id.startsWith(request + '/')) this.scopes.delete(id);
  }

  private record(server: SavedMcpServer, state: State, event: string, started?: number, request?: Request, code?: string, count?: number) {
    const durationMs = started === undefined ? undefined : Date.now() - started;
    state.activity.unshift({ at: Date.now(), event, durationMs });
    state.activity.length = Math.min(30, state.activity.length);
    const scope = request && {
      requestId: request.requestId, conversationId: request.conversationId, id: request.id,
      step: request.command.action === 'invoke' ? request.command.step : undefined,
    };
    this.host.diagnostic?.(server.id, event, durationMs, scope,
      state.protocol && /^20\d\d-\d\d-\d\d$/.test(state.protocol) ? state.protocol : undefined, code, count);
  }

  private state(server: SavedMcpServer) {
    const existing = this.sessions.get(server.id);
    if (existing?.revision === server.revision && !existing.controller.signal.aborted) return existing;
    const state: State = {
      revision: server.revision, controller: new AbortController(), status: 'idle', failures: 0,
      retryAt: 0, entries: new Map(), expires: 0, active: new Set(), inventoryGeneration: 0,
      activity: existing?.activity ?? [], secrets: new Set(),
    };
    this.sessions.set(server.id, state);
    return state;
  }

  private invalidate(state: State) {
    state.expires = 0;
    state.inventoryGeneration++;
    state.active.forEach((controller) => controller.abort());
  }

  private async closeState(state?: State) {
    if (!state) return;
    state.controller.abort();
    this.invalidate(state);
    clearTimeout(state.idle);
    state.entries.clear();
    if (state.client) await state.client.close().catch(() => undefined);
    state.secrets.clear();
  }

  private fence(id: string) { void this.closeState(this.sessions.get(id)); }

  async close() {
    this.shutdown.abort();
    for (const timer of this.scheduled.values()) clearTimeout(timer);
    this.scheduled.clear();
    this.retries.clear();
    await Promise.allSettled([...this.sessions.values()].map((state) => this.closeState(state)));
    this.sessions.clear();
    this.scopes.clear();
  }

  private async buildConfig(config: McpServerInput, signal: AbortSignal, previous?: SavedMcpServer) {
    if (config.transport === 'stdio') {
      if (!config.command || config.endpoint || config.auth.type !== 'none')
        throw new RuntimeError('INVALID_ARGUMENT', 'Choose a local executable and use environment credential references.');
      if (config.environment.some(({ name }) => blockedEnv.test(name)) ||
          new Set(config.environment.map(({ name }) => name.toUpperCase())).size !== config.environment.length)
        throw new RuntimeError('INVALID_ARGUMENT', 'The local environment contains duplicate or restricted variable names.');
      const executable = await executableIdentity(config.command, signal);
      const unchanged = previous?.executable === executable && previous.config.command === config.command &&
        JSON.stringify(previous.config.args) === JSON.stringify(config.args) &&
        JSON.stringify(previous.config.environment) === JSON.stringify(config.environment);
      if (!unchanged && !await this.host.approve('Allow this MCP process to run?',
        clean([config.command, ...config.args].join('\n')) + '\nProtocol detection can start the process once before the connection. It runs with your account permissions.', signal))
        throw new RuntimeError('PERMISSION_DENIED', 'Local MCP process launch was declined.');
      signal.throwIfAborted();
      return { executable };
    }
    if (!config.endpoint?.trim())
      throw new RuntimeError('INVALID_ARGUMENT', 'Enter a Server URL for this MCP transport.');
    if (config.command || config.args.length || config.environment.length)
      throw new RuntimeError('INVALID_ARGUMENT', 'Remove the executable, arguments, and environment from this HTTP MCP configuration.');
    if (config.auth.type === 'api-key') header(config.auth.header);
    if (config.auth.type === 'headers') {
      if (new Set(config.auth.headers.map(({ name }) => name.toLowerCase())).size !== config.auth.headers.length)
        throw new RuntimeError('INVALID_ARGUMENT', 'Custom header names must be unique.');
      config.auth.headers.forEach(({ name }) => header(name));
    }
    const endpoint = remoteEndpoint(config.endpoint);
    const address = await reviewEndpoint(endpoint, config.auth.type !== 'none', signal);
    if (address && (previous?.address !== address || previous.config.endpoint !== endpoint.href) &&
        !await this.host.approve('Allow this local MCP endpoint?', `${endpoint.href}\nNetwork address: ${address}`, signal))
      throw new RuntimeError('PERMISSION_DENIED', 'Local MCP endpoint access was declined.');
    signal.throwIfAborted();
    config.endpoint = endpoint.href;
    return { address };
  }

  private credentialTarget(server: SavedMcpServer) {
    return server.config.transport === 'stdio'
      ? 'stdio:' + digest(JSON.stringify([server.executable, server.config.args]))
      : remoteEndpoint(server.config.endpoint!).origin;
  }

  private async verifyReferences(server: SavedMcpServer, signal: AbortSignal, inline?: string) {
    const { config } = server;
    const destination = this.credentialTarget(server);
    const auth = config.auth;
    const expected = new Map(config.environment.map(({ credential }) => [credential, 'environment']));
    if (auth.type === 'bearer' || auth.type === 'api-key') expected.set(auth.credential, auth.type);
    if (auth.type === 'headers') for (const item of auth.headers) expected.set(item.credential, 'header');
    const metadata = this.store.metadata();
    const verified = new Set<string>();
    for (const [id, type] of expected) {
      if (id !== inline) {
        const credential = metadata.find((item) => item.id === id);
        if (credential?.type !== type || credential.expiresAt && credential.expiresAt <= Date.now())
          throw new RuntimeError('PERMISSION_DENIED', 'Select a valid credential of the matching type.');
        if (!this.store.credentialTarget(id, destination) && !await this.host.approve(
          'Allow this credential for this MCP destination?',
          clean(`${credential.name}\n${config.transport === 'stdio' ? config.command : destination}`), signal,
        )) throw new RuntimeError('PERMISSION_DENIED', 'Credential access for this destination was declined.');
      }
      signal.throwIfAborted();
      verified.add(id);
    }
    return [...verified].map((id) => ({ id, destination }));
  }

  private async connect(server: SavedMcpServer, state: State, interactive = false, draftSecrets?: Map<string, string>) {
    if (state.client) return state.client;
    if (state.connecting) return state.connecting;
    if (!interactive && state.retryAt > Date.now())
      throw new RuntimeError('CAPABILITY_UNAVAILABLE', state.issue ?? 'MCP reconnection is waiting.');
    const started = Date.now();
    const lifetime = AbortSignal.any([this.shutdown.signal, state.controller.signal]);
    const deadline = AbortSignal.any([lifetime, AbortSignal.timeout(interactive ? 120_000 : server.config.timeoutMs)]);
    state.status = 'connecting';
    this.record(server, state, state.failures ? 'connection.reconnecting' : 'connection.connecting');
    this.record(server, state, 'connection.started');
    const setup = async () => {
      const { config } = server;
      const { Client, SSEClientTransport, StreamableHTTPClientTransport, UnauthorizedError } =
        await import('@modelcontextprotocol/client');
      const secret = async (id: string) => {
        if (!draftSecrets?.has(id) && !this.store.credentialTarget(id, this.credentialTarget(server)))
          throw new RuntimeError('PERMISSION_DENIED', 'Review this credential’s destination in MCP Settings.');
        const value = draftSecrets?.get(id) ?? await this.store.credential(id);
        state.secrets.add(value);
        return value;
      };
      const makeClient = () => {
        const client = new Client({ name: 'Aria', version: this.host.version ?? '0.0.0' }, {
          capabilities: {}, logger: {},
          versionNegotiation: config.transport === 'sse' ? { mode: 'legacy' }
            : { mode: 'auto', probe: { timeoutMs: Math.min(1500, config.timeoutMs) } },
        });
        const changed = () => { this.invalidate(state); this.scheduleRefresh(server.id); };
        client.setNotificationHandler('notifications/tools/list_changed', changed);
        client.setNotificationHandler('notifications/resources/list_changed', changed);
        client.setNotificationHandler('notifications/prompts/list_changed', changed);
        client.onerror = (error) => this.record(server, state, 'connection.error', undefined, undefined, httpCode(error));
        client.onclose = () => {
          if (state.client !== client) return;
          state.client = undefined;
          state.status = 'offline';
          this.invalidate(state);
          state.retryAt = Date.now() + 1000;
          this.record(server, state, 'connection.closed');
          if (!state.controller.signal.aborted) this.scheduleRefresh(server.id, 1200);
        };
        return client;
      };
      let client = makeClient();
      try {
        if (config.transport === 'stdio') {
          const command = await realpath(config.command!);
          if (await executableIdentity(command, deadline) !== server.executable)
            throw new RuntimeError('PERMISSION_DENIED', 'The local MCP executable changed. Review the launch again in Settings.');
          const env = Object.fromEntries(await Promise.all(config.environment.map(async ({ name, credential }) => [name, await secret(credential)])));
          deadline.throwIfAborted();
          const { StdioClientTransport } = await import('@modelcontextprotocol/client/stdio');
          await client.connect(new StdioClientTransport({
            command, args: config.args, env, cwd: path.dirname(command), stderr: 'ignore', maxBufferSize: 2_000_000,
          }), { signal: deadline, timeout: config.timeoutMs });
        } else {
          const endpoint = remoteEndpoint(config.endpoint!);
          const headers: Record<string, string> = {};
          const auth = config.auth;
          if (auth.type === 'bearer') headers.authorization = 'Bearer ' + await secret(auth.credential);
          if (auth.type === 'api-key') headers[header(auth.header)] = await secret(auth.credential);
          if (auth.type === 'headers') for (const item of auth.headers) headers[header(item.name)] = await secret(item.credential);
          let oauth: McpOAuth | undefined;
          let closeCallback: (() => void) | undefined;
          if (auth.type === 'oauth') {
            const saved = draftSecrets ? undefined : await this.store.oauth(server.id);
            const data = saved ? JSON.parse(saved) : {};
            if (data.tokens?.access_token) state.secrets.add(data.tokens.access_token);
            if (data.tokens?.refresh_token) state.secrets.add(data.tokens.refresh_token);
            if (data.registration?.client_secret) state.secrets.add(data.registration.client_secret);
            oauth = new McpOAuth(endpoint, data, interactive && !draftSecrets, lifetime, async (value, expires) => {
              const current = this.store.find(server.id);
              if (current?.revision !== server.revision || lifetime.aborted)
                throw new RuntimeError('CANCELLED', 'The MCP authorization attempt was replaced.');
              const saved = JSON.parse(value);
              if (saved.tokens?.access_token) state.secrets.add(saved.tokens.access_token);
              if (saved.tokens?.refresh_token) state.secrets.add(saved.tokens.refresh_token);
              if (saved.registration?.client_secret) state.secrets.add(saved.registration.client_secret);
              const sealed = await this.store.seal(value);
              lifetime.throwIfAborted();
              if (this.store.find(server.id)?.revision !== server.revision)
                throw new RuntimeError('CANCELLED', 'The MCP authorization attempt was replaced.');
              this.store.saveOauth(server.id, sealed, expires);
            });
            if (interactive && !draftSecrets && !data.tokens) closeCallback = await oauth.listen(deadline);
          }
          const makeTransport = () => {
            const fetch = mcpFetch(endpoint, server.address, lifetime, oauth);
            const options = {
              requestInit: { headers }, authProvider: oauth, redirectPolicy: 'same-origin' as const,
              fetch: (url: string | URL, init?: RequestInit) => {
                const dispatch = executionRequest.getStore();
                if (dispatch && typeof init?.body === 'string') {
                  const value = JSON.parse(init.body);
                  if (value.method === 'tools/call') {
                    if (dispatch.sent) throw new RuntimeError('OUTCOME_UNCERTAIN', 'Aria blocked a repeated MCP write request.');
                    dispatch.sent = true;
                  }
                }
                return fetch(url, init);
              },
            };
            return config.transport === 'sse' ? new SSEClientTransport(endpoint, options)
              : new StreamableHTTPClientTransport(endpoint, { ...options, reconnectionOptions: { maxReconnectionDelay: 8000, initialReconnectionDelay: 1000, reconnectionDelayGrowFactor: 2, maxRetries: 3 } });
          };
          const transport = makeTransport();
          try {
            await client.connect(transport, { signal: deadline, timeout: config.timeoutMs });
          } catch (error) {
            if (!(error instanceof UnauthorizedError) || !oauth || !closeCallback ||
                !await oauth.finish(this.host.open, (params) => transport.finishAuth(params))) throw error;
            await client.close();
            client = makeClient();
            await client.connect(makeTransport(), { signal: deadline, timeout: config.timeoutMs });
          } finally {
            closeCallback?.();
          }
        }
        lifetime.throwIfAborted();
        state.client = client;
        state.status = 'connected';
        state.protocol = client.getNegotiatedProtocolVersion();
        state.failures = 0;
        state.retryAt = 0;
        state.issue = undefined;
        this.record(server, state, 'protocol.negotiated');
        this.record(server, state, 'connection.initialized', started);
        if (config.auth.type !== 'none' || config.environment.length) this.record(server, state, 'authentication.ready');
        this.record(server, state, 'connection.ready', started);
        const capabilities = client.getServerCapabilities();
        const notifications = {
          toolsListChanged: capabilities?.tools?.listChanged === true,
          promptsListChanged: capabilities?.prompts?.listChanged === true,
          resourcesListChanged: capabilities?.resources?.listChanged === true,
        };
        if (client.getProtocolEra() === 'modern' && Object.values(notifications).some(Boolean)) {
          void client.listen(notifications, { signal: lifetime, timeout: config.timeoutMs }).catch(() => {
            if (!lifetime.aborted) this.record(server, state, 'inventory.subscription_unavailable');
          });
        }
        this.touch(server, state);
        return client;
      } catch (error) {
        await client.close().catch(() => undefined);
        state.status = error instanceof UnauthorizedError || httpStatus(error) === 401 ||
          config.auth.type === 'oauth' && error instanceof RuntimeError && error.code === 'PERMISSION_DENIED'
          ? 'auth-required' : 'offline';
        state.issue = message(error);
        state.retryAt = Date.now() + Math.min(30_000, 1000 * 2 ** Math.min(5, state.failures++));
        if (state.status === 'auth-required') this.record(server, state, 'authentication.required');
        this.record(server, state, 'connection.failed', started, undefined, httpCode(error));
        throw new RuntimeError('CAPABILITY_UNAVAILABLE', state.issue);
      }
    };
    state.connecting = setup().finally(() => { state.connecting = undefined; });
    return state.connecting;
  }

  private touch(server: SavedMcpServer, state: State) {
    clearTimeout(state.idle);
    state.idle = setTimeout(() => {
      if (state.active.size || state.refresh || state.connecting) return this.touch(server, state);
      void this.closeState(state).then(() => {
        if (this.sessions.get(server.id) === state) state.status = 'idle';
      });
    }, 120_000);
    state.idle.unref();
  }

  private refresh(server: SavedMcpServer, state: State, interactive = false, secrets?: Map<string, string>) {
    if (state.expires > Date.now() && state.client && !interactive) return Promise.resolve();
    if (state.refresh) return state.refresh;
    const generation = state.inventoryGeneration;
    const started = Date.now();
    state.refresh = this.connect(server, state, interactive, secrets).then(async (client) => {
      const signal = AbortSignal.any([state.controller.signal, AbortSignal.timeout(server.config.timeoutMs)]);
      const { inventory } = await import('./inventory');
      this.record(server, state, 'inventory.requested');
      let outcome = await inventory(client, server, signal);
      const retryable = outcome.failures.length > 0 && outcome.failures.every(({ error }) => {
        const status = httpStatus(error);
        return status === 404 || status === 408 || (status !== undefined && status >= 500);
      });
      if (retryable && !signal.aborted) {
        if (outcome.failures.some(({ error }) => httpStatus(error) === 404) && !state.active.size && state.client === client) {
          state.client = undefined;
          await client.close().catch(() => undefined);
          this.record(server, state, 'session.expired');
          const replacement = await this.connect(server, state);
          outcome = await inventory(replacement, server, signal);
        } else if (!outcome.failures.some(({ error }) => httpStatus(error) === 404)) {
          outcome = await inventory(client, server, signal);
        }
      }
      const { entries, skipped, failures, partial, unavailable } = outcome;
      signal.throwIfAborted();
      if (generation !== state.inventoryGeneration)
        throw new RuntimeError('CAPABILITY_UNAVAILABLE', 'MCP inventory changed during discovery. Refresh again.');
      for (const { kind, error } of failures)
        this.record(server, state, `inventory.${kind}_failed`, undefined, undefined, httpCode(error));
      const failure = failures.find(({ kind }) => kind === 'tool') ?? failures[0];
      const issue = failure ? message(failure.error, 'MCP inventory could not be loaded. Refresh it in MCP Servers.')
        : partial ? 'MCP inventory is incomplete because the server exceeded discovery limits. Narrow its authorized scope.'
        : skipped ? 'Some MCP definitions could not be loaded. Check the server inventory and schemas.' : undefined;
      state.issue = issue;
      if (unavailable && issue) {
        this.record(server, state, 'inventory.failed', started);
        throw new RuntimeError('CAPABILITY_UNAVAILABLE', issue);
      }
      const previous = state.entries;
      state.entries = new Map([...entries].filter(([, entry]) => {
        const wire = JSON.stringify(entry.definition);
        return ![...state.secrets].some((secret) => secret && wire.includes(JSON.stringify(secret).slice(1, -1)));
      }).map(([id, entry]) => {
        const cached = previous.get(id);
        return [id, cached?.definition.revision === entry.definition.revision ? cached : entry];
      }));
      state.expires = Date.now() + ttl;
      if (!issue) state.lastInventoryAt = Date.now();
      this.touch(server, state);
      const toolCount = [...state.entries.values()].filter(({ definition }) => definition.kind === 'tool').length;
      this.record(server, state, 'tool.registered', undefined, undefined, undefined, toolCount);
      this.record(server, state, skipped || partial ? 'inventory.partial' : 'inventory.loaded', started, undefined, undefined, toolCount);
    }).finally(() => { state.refresh = undefined; });
    return state.refresh;
  }

  private definition(server: SavedMcpServer, entry: Entry) {
    const policy = this.store.review(server.id, entry.definition.id, entry.definition.revision);
    return { ...entry.definition, policy, effect: policy === 'read' ? 'read' as const : 'consequential' as const,
      programmatic: policy === 'read' && server.config.publicResults };
  }

  private async snapshot(message?: string): Promise<McpSettingsView> {
    const actor = this.host.primary();
    const identities = this.host.identities?.() ?? [];
    const servers = this.store.servers();
    return {
      models: identities.map(({ connectionId, endpoint, model, primary, label }) =>
        ({ connectionId, endpoint, model, primary, label })),
      modelGrants: Object.fromEntries(servers.map((server) => [server.id,
        identities.filter((item) => server.models.includes(item.key)).map((item) => item.connectionId + '/' + item.model)])),
      automatic: this.store.automatic(), secureStorage: await this.store.available(),
      credentials: this.store.metadata(), message,
      servers: servers.map((server) => {
        const state = this.sessions.get(server.id);
        return {
          ...server.config, id: server.id, enabled: server.enabled, revision: server.revision,
          authorized: Boolean(actor && server.models.includes(actor.key)),
          status: server.enabled ? state?.status ?? 'idle' : 'disabled',
          protocol: state?.protocol, issue: state?.issue, activity: state?.activity ?? [],
          inventoryState: !server.enabled || !state?.client ? 'disconnected' : state.refresh ? 'discovering'
            : state.issue || state.expires <= Date.now() ? 'degraded' : 'ready',
          lastInventoryAt: state?.lastInventoryAt,
          definitions: state && !state.controller.signal.aborted
            ? [...state.entries.values()].map((entry) => this.definition(server, entry)) : [],
        };
      }),
    };
  }

  private credentialConfig(config: McpServerInput, credential: McpCredentialInput, id: string): McpServerInput {
    if (credential.type === 'bearer') return { ...config, auth: { type: 'bearer', credential: id } };
    if (credential.type === 'api-key' && config.auth.type === 'api-key')
      return { ...config, auth: { ...config.auth, credential: id } };
    throw new RuntimeError('INVALID_ARGUMENT', 'Choose a matching bearer or API key authentication method.');
  }

  private requireServer(id: string) {
    const server = this.store.find(id);
    if (!server) throw new RuntimeError('INVALID_REFERENCE', 'This MCP server was removed.');
    return server;
  }

  private replace(server: SavedMcpServer, patch: Partial<SavedMcpServer>, clearModels = true) {
    this.fence(server.id);
    const updated = { ...server, ...patch, revision: server.revision + 1, models: clearModels ? [] : patch.models ?? server.models };
    this.store.runtime.transaction(() => {
      this.store.save(updated);
      this.store.revokeReviews(server.id);
    });
    return updated;
  }

  async settings(raw: unknown, signal: AbortSignal = this.shutdown.signal): Promise<McpSettingsView> {
    const input = mcpSettingsCommand.parse(raw);
    if (input.action === 'snapshot') return this.snapshot();
    if (input.action === 'automatic') {
      this.store.setAutomatic(input.enabled);
      if (!input.enabled) {
        this.scopes.clear();
        for (const timer of this.scheduled.values()) clearTimeout(timer);
        this.scheduled.clear();
        await Promise.allSettled([...this.sessions.values()].map((state) => this.closeState(state)));
      }
      return this.snapshot();
    }
    if (input.action === 'save' || input.action === 'test-config') {
      const previous = input.action === 'save' && input.id ? this.requireServer(input.id) : undefined;
      if (input.action === 'save' && previous && input.revision !== previous.revision)
        throw new RuntimeError('INVALID_ARGUMENT', 'This MCP configuration changed. Reopen the editor.');
      const id = (input.action === 'save' && previous?.id) || randomUUID();
      const credentialId = randomUUID();
      const config = input.credential ? this.credentialConfig(input.config, input.credential, credentialId) : input.config;
      const verified = await this.buildConfig(config, AbortSignal.any([signal, AbortSignal.timeout(30_000)]), previous);
      const server: SavedMcpServer = { id, revision: (previous?.revision ?? 0) + 1, enabled: true, config, models: [], ...verified };
      const targets = await this.verifyReferences(server, signal, input.credential ? credentialId : undefined);
      if (input.action === 'test-config') {
        const state = this.state(server);
        const draft = new Map<string, string>();
        for (const target of targets) draft.set(target.id,
          input.credential && target.id === credentialId ? input.credential.secret : await this.store.credential(target.id));
        try {
          await this.refresh(server, state, false, draft);
          return this.snapshot(state.issue ?? 'Connected to the test server.');
        } catch (error) { return this.snapshot(message(error)); }
        finally { await this.closeState(state); this.sessions.delete(server.id); }
      }
      const sealed = input.credential && await this.store.seal(input.credential.secret);
      signal.throwIfAborted();
      if (previous && previous.revision !== this.requireServer(id).revision)
        throw new RuntimeError('INVALID_ARGUMENT', 'This MCP configuration changed. Reopen the editor.');
      if (!previous && this.store.servers().length >= 16)
        throw new RuntimeError('INVALID_ARGUMENT', 'Remove an MCP server before adding another.');
      this.fence(id);
      this.store.runtime.transaction(() => {
        if (input.credential && sealed) this.store.putCredential(input.credential, sealed, credentialId);
        targets.forEach(({ id, destination }) => this.store.bindCredential(id, destination));
        this.store.save(server);
        this.store.revokeReviews(id);
        this.store.deleteOauth(id);
      });
      try { await this.refresh(server, this.state(server), true); }
      catch (error) { return this.snapshot(message(error)); }
      return this.snapshot();
    }
    if (input.action === 'import') {
      if (this.store.servers().length + input.configurations.length > 16)
        throw new RuntimeError('INVALID_ARGUMENT', 'There is room for up to 16 MCP servers.');
      for (const config of input.configurations) if (config.endpoint) remoteEndpoint(config.endpoint);
      this.store.runtime.transaction(() => {
        for (const config of input.configurations) this.store.save({
          id: randomUUID(), revision: 1, enabled: false, config, models: [],
        });
      });
      return this.snapshot('Imported disabled servers. Edit and review each configuration before enabling it.');
    }
    if (input.action === 'put-credential') {
      const sealed = await this.store.seal(input.credential.secret);
      signal.throwIfAborted();
      if (input.id) {
        const existing = this.store.metadata().find((credential) => credential.id === input.id);
        if (!existing || existing.type !== input.credential.type)
          throw new RuntimeError('INVALID_ARGUMENT', 'Choose an existing credential of the same type.');
      }
      const id = this.store.putCredential(input.credential, sealed, input.id);
      for (const server of this.store.servers().filter(({ config }) => credentialReferences(config).has(id)))
        this.replace(server, {});
      return this.snapshot();
    }
    if (input.action === 'remove-credential') {
      const existing = this.store.metadata().find(({ id }) => id === input.id);
      if (existing?.type === 'oauth') {
        this.replace(this.requireServer(input.id), {});
        this.store.deleteOauth(input.id);
      } else {
        for (const server of this.store.servers().filter(({ config }) => credentialReferences(config).has(input.id)))
          this.replace(server, {});
        this.store.deleteCredential(input.id);
      }
      return this.snapshot();
    }
    const server = this.requireServer(input.id);
    if (input.action === 'remove') {
      this.fence(server.id);
      this.store.remove(server.id);
      this.sessions.delete(server.id);
    }
    if (input.action === 'enable') {
      const verified = input.enabled ? await this.buildConfig(server.config, signal, server) : {};
      const targets = input.enabled ? await this.verifyReferences({ ...server, ...verified }, signal) : [];
      if (this.requireServer(server.id).revision !== server.revision) throw new RuntimeError('CANCELLED', 'The MCP configuration changed.');
      targets.forEach(({ id, destination }) => this.store.bindCredential(id, destination));
      const updated = this.replace(server, { ...verified, enabled: input.enabled });
      if (input.enabled) {
        try { await this.refresh(updated, this.state(updated)); }
        catch (error) { return this.snapshot(message(error)); }
      }
    }
    if (input.action === 'authorize-primary' || input.action === 'revoke-primary' || input.action === 'model-access') {
      const identity = () => input.action === 'model-access' ? this.host.identities?.().find((item) =>
        item.connectionId === input.actor.connectionId && item.model === input.actor.model && item.endpoint === input.actor.endpoint)
        : this.host.primary();
      const actor = identity();
      if (!actor || !server.enabled) throw new RuntimeError('PERMISSION_DENIED', 'Enable the MCP server and configure this model first.');
      if (input.action === 'authorize-primary' || input.action === 'model-access' && input.allowed) {
        if (!await this.host.approve('Allow this model to use the MCP server?', clean(`${actor.model}\n${server.config.name}\n${server.config.publicResults ? 'Public results' : 'Private results scoped to this model'}`), signal))
          throw new RuntimeError('PERMISSION_DENIED', 'MCP model access was declined.');
        if (identity()?.key !== actor.key || this.requireServer(server.id).revision !== server.revision)
          throw new RuntimeError('CANCELLED', 'The MCP configuration or active model changed.');
        this.store.save({ ...server, models: [...new Set([...server.models, actor.key])].slice(-16) });
      } else {
        this.replace(server, { models: server.models.filter((key) => key !== actor.key) }, false);
      }
    }
    if (input.action === 'connect' || input.action === 'refresh') {
      if (!server.enabled) throw new RuntimeError('PERMISSION_DENIED', 'Enable this MCP server first.');
      if (input.action === 'connect') {
        this.fence(server.id);
        if (this.sessions.get(server.id)?.status === 'auth-required' && server.config.auth.type === 'oauth') {
          this.store.deleteOauth(server.id);
          this.replace(server, {});
          return this.settings({ action: 'refresh', id: server.id }, signal);
        }
      }
      const state = this.state(server);
      state.expires = 0;
      try { await this.refresh(server, state, true); }
      catch (error) { return this.snapshot(message(error)); }
    }
    if (input.action === 'review' || input.action === 'test-tool') {
      const state = this.state(server);
      await this.refresh(server, state);
      const entry = state.entries.get(input.capability);
      if (!entry || entry.definition.revision !== input.version)
        throw new RuntimeError('INVALID_REFERENCE', 'The MCP definition changed. Refresh the inventory.');
      if (input.action === 'review') {
        if (input.policy === 'read' && !await this.host.approve('Treat this MCP operation as read-only?',
          clean(`${server.config.name} / ${entry.definition.name}\nConfirm from a trusted source that it does not change external state.`), signal))
          throw new RuntimeError('PERMISSION_DENIED', 'The MCP tool review was declined.');
        if (!server.enabled || this.requireServer(server.id).revision !== server.revision || state.entries.get(input.capability) !== entry)
          throw new RuntimeError('CANCELLED', 'The MCP definition changed.');
        this.store.setReview(server.id, input.capability, input.version, input.policy);
        this.record(server, state, 'permission.reviewed');
        state.active.forEach((controller) => controller.abort());
      } else {
        const requestId = randomUUID();
        const actor = this.host.primary();
        if (!actor || !server.models.includes(actor.key))
          throw new RuntimeError('PERMISSION_DENIED', 'Authorize the active model before testing this operation.');
        const request: Request = {
          type: 'mcp', id: randomUUID(), requestId, conversationId: requestId, assistantMessageId: requestId, revision: 'settings', actor,
          command: { action: 'invoke', capability: input.capability, version: input.version, args: input.args, step: requestId, call: requestId },
        };
        const result = await this.invoke(server, state, request, request.command as Invoke, signal, {
          key: actor.key, privateInput: false, live: () => this.host.primary()?.key === actor.key,
          approve: this.host.approve,
        }, () => undefined);
        return this.snapshot(result.result?.text.slice(0, 4000));
      }
    }
    return this.snapshot();
  }

  async dispatch(request: Request, signal: AbortSignal, host: Dispatch, progress: Progress): Promise<McpHostResult> {
    if (!this.store.automatic() || !host.live())
      throw new RuntimeError('PERMISSION_DENIED', 'MCP discovery is disabled or this execution is no longer active.');
    const command = request.command;
    const configured = this.store.servers();
    const servers = configured.filter((server) =>
      server.enabled && server.config.policy !== 'deny' && server.models.includes(host.key) &&
      (!request.voiceSessionId || server.config.publicResults) &&
      (!host.privateDelegate || server.config.publicResults ||
        host.privateDelegate.allowed && server.models.includes(host.privateDelegate.primaryKey)) &&
      (!host.privateServer || server.id === host.privateServer) &&
      (!host.background || host.background.grants.some((grant) => grant.server === server.id && grant.revision === server.revision)));
    const jobAllows = (server: SavedMcpServer, card: Entry['definition']) => !host.background ||
      host.background.grants.some((grant) => grant.server === server.id && grant.revision === server.revision &&
        grant.capabilities.some((capability) => capability.id === card.id && capability.version === card.revision));
    const scopeId = [request.requestId, request.delegate ?? 'primary', host.key].join('/');
    if (command.action === 'catalog') {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(4200)]);
      const known = this.scopes.get(scopeId) ?? new Map<string, string>();
      if (this.scopes.size >= 96 && !this.scopes.has(scopeId)) this.scopes.delete(this.scopes.keys().next().value!);
      this.scopes.set(scopeId, known);
      const cards: McpHostResult['cards'] = [];
      const issues: McpHostResult['issues'] = [];
      if (!request.delegate && !request.voiceSessionId && !host.background && !host.privateInput && !host.privateServer &&
          configured.some((server) => server.enabled && server.config.policy !== 'deny' && !server.models.includes(host.key)))
        issues.push({ server: 'MCP', status: 'Authorize the primary model in Settings → Capabilities → MCP Servers.' });
      await Promise.all(servers.map(async (server) => {
        const state = this.state(server);
        try {
          await wait(this.refresh(server, state), deadline);
          signal.throwIfAborted();
          if (!host.live()) return;
          for (const entry of state.entries.values()) {
            const definition = this.definition(server, entry);
            if (jobAllows(server, entry.definition) && definition.policy !== 'deny' &&
                (definition.effect === 'read' || server.config.policy === 'ask')) cards.push(mcpCard.strip().parse(definition));
          }
          if (state.issue) issues.push({ server: server.config.name, status: state.issue });
        } catch {
          issues.push({ server: server.config.name, status: state.issue ?? 'MCP inventory is unavailable. Check MCP Servers in Settings.' });
        }
      }));
      signal.throwIfAborted();
      const searched = command.ids?.length ? cards.filter(({ id }) => command.ids?.includes(id)) : cards;
      const words = command.query?.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
      const score = (card: typeof cards[number]) => {
        const text = `${card.name} ${card.serverName} ${card.description}`.toLowerCase();
        return words.filter((word) => text.includes(word)).length;
      };
      searched.sort((a, b) => score(b) - score(a) || a.id.localeCompare(b.id));
      const selected = searched.slice(command.offset, command.offset + 128);
      for (const card of selected) known.set(card.id, card.revision);
      return mcpHostResult.parse({
        cards: selected, issues,
        servers: servers.map(({ id, config }) => ({
          id, name: config.name, description: config.description,
          status: this.sessions.get(id)?.status ?? 'idle', protocol: this.sessions.get(id)?.protocol,
        })),
        ...(searched.length > command.offset + 128 && { nextOffset: command.offset + 128 }),
      });
    }
    const seen = this.scopes.get(scopeId)?.get(command.capability);
    if (seen !== command.version) throw new RuntimeError('INVALID_REFERENCE', 'Discover the current MCP definition before using it.');
    for (const server of servers) {
      const state = this.sessions.get(server.id);
      if (!state?.entries.has(command.capability)) continue;
      await wait(this.refresh(server, state), signal);
      const entry = state.entries.get(command.capability);
      if (!entry || entry.definition.revision !== command.version)
        throw new RuntimeError('INVALID_REFERENCE', 'The MCP tool changed. Discover its current definition.');
      const definition = this.definition(server, entry);
      if (!jobAllows(server, entry.definition) || definition.policy === 'deny' || definition.effect === 'consequential' && server.config.policy !== 'ask')
        throw new RuntimeError('PERMISSION_DENIED', 'The MCP server policy blocks this operation.');
      if (command.action === 'definition') {
        const { validateDefinition } = await import('./inventory');
        try { validateDefinition(entry); }
        catch (error) { this.record(server, state, 'schema.rejected', undefined, request); throw error; }
        signal.throwIfAborted();
        return { definition: mcpDefinition.strip().parse(definition) };
      }
      return this.invoke(server, state, request, command, signal, host, progress);
    }
    throw new RuntimeError('CAPABILITY_UNAVAILABLE', 'The MCP tool is unavailable. Check the server connection and model grant.');
  }

  private async invoke(server: SavedMcpServer, state: State, request: Request, command: Invoke, parent: AbortSignal, host: Dispatch, progress: Progress) {
    const entry = state.entries.get(command.capability);
    const deadline = AbortSignal.timeout(server.config.timeoutMs);
    const controller = new AbortController();
    const signal = AbortSignal.any([parent, deadline, controller.signal, state.controller.signal]);
    const started = Date.now();
    const logicalTurn = request.voiceSessionId ? `${request.assistantMessageId}/${request.requestId}` : request.assistantMessageId;
    let reserved = false;
    const fingerprint = digest(JSON.stringify(['mcp', server.id, command.capability, stable(command.args)]));
    const approvalFingerprint = digest(JSON.stringify([fingerprint, command.version, server.revision, host.key]));
    const effect = entry && this.definition(server, entry).effect;
    const inventoryGeneration = state.inventoryGeneration;
    const revalidate = (beforeDispatch = true) => {
      signal.throwIfAborted();
      const current = this.store.find(server.id);
      if (!entry || current?.revision !== server.revision || !current.enabled || !current.models.includes(host.key) || !host.live() ||
          state.entries.get(command.capability) !== entry || state.inventoryGeneration !== inventoryGeneration ||
          beforeDispatch && state.expires <= Date.now() ||
          this.definition(server, entry).effect !== effect || this.definition(server, entry).policy === 'deny')
        throw new RuntimeError('PERMISSION_DENIED', 'The MCP operation was revoked before dispatch.');
    };
    revalidate();
    if (host.privateInput || host.privateServer && host.privateServer !== server.id) throw new RuntimeError('PERMISSION_DENIED', 'Private conversation content cannot be sent to this MCP server.');
    if ((server.config.auth.type !== 'none' || server.config.environment.length) && !await this.store.available())
      throw new RuntimeError('PERMISSION_DENIED', 'Unlock your OS credential store to use this MCP server.');
    revalidate();
    if (command.program && (effect !== 'read' || !server.config.publicResults))
      throw new RuntimeError('PERMISSION_DENIED', 'This MCP operation requires a direct call.');
    const [{ matchesSchema }, { validateDefinition }] = await Promise.all([import('./schema'), import('./inventory')]);
    revalidate();
    if (!entry || Buffer.byteLength(JSON.stringify(command.args)) > 48_000 || !matchesSchema(validateDefinition(entry), command.args)) {
      this.record(server, state, 'schema.rejected', started, request);
      throw new RuntimeError('INVALID_ARGUMENT', 'The arguments do not match the MCP input schema.');
    }
    if (state.active.size >= server.config.concurrency)
      throw new RuntimeError('CAPABILITY_UNAVAILABLE', 'This MCP server is busy. Wait for an active operation to finish.');
    const runtime = this.store.runtime;
    state.active.add(controller);
    try {
      if (effect !== 'read') {
        if (server.config.policy !== 'ask') throw new RuntimeError('PERMISSION_DENIED', 'Only reviewed reads are allowed for this MCP server.');
        progress('approval');
        const details = clean(`${server.config.name} / ${entry.definition.name}\n${request.actor.model}\n${JSON.stringify(command.args, null, 2)}`);
        const allowed = host.background ? await host.background.approve(approvalFingerprint, details)
          : await host.approve('Allow this MCP operation?', details, signal, request.voiceSessionId || request.delegate || request.revision === 'settings'
            ? undefined : digest(JSON.stringify([server.revision, command.version, host.key, fingerprint])));
        this.record(server, state, allowed ? 'permission.approved' : 'permission.declined', started, request);
        if (!allowed) throw new RuntimeError('PERMISSION_DENIED', 'The MCP operation was declined.');
        revalidate();
        if (!runtime.reserveDispatch(request.conversationId, logicalTurn, request.requestId, fingerprint, undefined, {
          id: command.capability, stepId: command.step, callId: command.call, revision: request.revision,
        })) throw new RuntimeError('DUPLICATE_DISPATCH', 'Review the earlier MCP dispatch before retrying.');
        reserved = true;
      }
      const client = state.client;
      if (!client) throw new RuntimeError('CAPABILITY_UNAVAILABLE', 'The MCP connection was interrupted.');
      revalidate();
      progress('dispatch');
      const options = { signal, timeout: server.config.timeoutMs };
      const kind = entry.definition.kind;
      let value;
      if (kind === 'tool') {
        this.record(server, state, 'tool.invoked', started, request);
        const toolDefinition = {
          name: entry.remoteName, inputSchema: entry.definition.inputSchema, outputSchema: entry.definition.outputSchema,
        } as Tool;
        const call = () => client.callTool({ name: entry.remoteName, arguments: command.args }, { ...options, toolDefinition });
        value = effect === 'read' ? await call() : await executionRequest.run({ sent: false }, call);
        if ('isError' in value && value.isError) {
          const content = value.content.find((block) => block.type === 'text');
          let code: unknown;
          if (content?.type === 'text') {
            try { code = JSON.parse(content.text).code; } catch { /* Untrusted error content is not exposed. */ }
          }
          if (code === 'FORBIDDEN' || code === 'UNAUTHORIZED')
            throw new RuntimeError('PERMISSION_DENIED', 'The MCP server denied this operation. Check the credential scopes and resource access.');
          if (code === 'APPROVAL_REQUIRED')
            throw new RuntimeError('PERMISSION_DENIED', 'The MCP server requires its own approval for this operation. Review it with the server administrator.');
          throw new RuntimeError('EXECUTION_FAILED', 'The MCP server reported a tool error. Check the server and operation permissions.');
        }
        if (entry.output && (!('structuredContent' in value) || !matchesSchema(entry.output, value.structuredContent)))
          throw new RuntimeError('INVALID_TOOL_OUTPUT', 'The MCP result does not match its output schema.');
      } else if (kind === 'prompt') {
        value = await client.getPrompt({ name: entry.remoteName, arguments: command.args as Record<string, string> }, options);
      } else {
        const uri = kind === 'template'
          ? new (await import('@modelcontextprotocol/client')).UriTemplate(entry.remoteName).expand(command.args as Record<string, string>)
          : entry.remoteName;
        if (uri.length > 4096) throw new RuntimeError('INVALID_ARGUMENT', 'The MCP resource reference is too large.');
        value = await client.readResource({ uri }, options);
      }
      revalidate(false);
      if (Buffer.byteLength(JSON.stringify(value)) > maxResult)
        throw new RuntimeError('INVALID_TOOL_OUTPUT', 'The MCP result exceeds the output size limit.');
      const textBlocks = 'content' in value && Array.isArray(value.content)
        ? value.content.flatMap((block) => block.type === 'text' ? [block.text] : [])
        : 'contents' in value && Array.isArray(value.contents)
          ? value.contents.flatMap((block) => typeof block.text === 'string' ? [block.text] : [])
          : 'messages' in value && Array.isArray(value.messages)
            ? value.messages.flatMap((block) => block.content.type === 'text' ? [block.content.text] : [])
            : [];
      const structured = 'structuredContent' in value ? project(value.structuredContent, state.secrets) : undefined;
      const text = redact(textBlocks.join('\n') || (structured === undefined ? 'The MCP server completed the request.' : JSON.stringify(structured)), state.secrets).slice(0, 16_000);
      if (reserved) runtime.settleDispatch(request.conversationId, logicalTurn, request.requestId, fingerprint, 'completed');
      this.record(server, state, 'operation.completed', started, request);
      if (entry.definition.kind === 'tool') this.record(server, state, 'tool.completed', started, request);
      this.touch(server, state);
      return { result: {
        server: server.config.name, serverId: server.id, text, structured, private: !server.config.publicResults,
        ...(server.config.publicResults && server.config.endpoint?.startsWith('https:') && !server.address
          ? { source: new URL(server.config.endpoint).origin } : {}),
      } };
    } catch (error) {
      if (reserved) runtime.settleDispatch(request.conversationId, logicalTurn, request.requestId, fingerprint, 'uncertain');
      this.record(server, state, reserved ? 'operation.uncertain' : signal.aborted ? 'operation.cancelled' : 'operation.failed', started, request);
      if (entry?.definition.kind === 'tool') this.record(server, state, 'tool.failed', started, request, httpCode(error));
      if (reserved) throw new RuntimeError('OUTCOME_UNCERTAIN', 'The MCP operation may have taken effect. Review the server before retrying.');
      if (!signal.aborted && !(error instanceof RuntimeError)) {
        const client = state.client;
        state.client = undefined;
        state.status = unauthorized(error) ? 'auth-required' : 'offline';
        state.issue = message(error);
        state.retryAt = Date.now() + Math.min(30_000, 1000 * 2 ** Math.min(5, state.failures++));
        this.invalidate(state);
        void client?.close().catch(() => undefined);
      }
      if (deadline.aborted) throw new RuntimeError('TIMEOUT', 'The MCP operation timed out.');
      signal.throwIfAborted();
      if (error instanceof RuntimeError) throw error;
      throw new RuntimeError('EXECUTION_FAILED', 'The MCP server could not complete the operation.');
    } finally {
      state.active.delete(controller);
    }
  }
}

async function wait<T>(operation: Promise<T>, signal: AbortSignal) {
  signal.throwIfAborted();
  let stop: () => void;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      stop = () => reject(signal.reason);
      signal.addEventListener('abort', stop, { once: true });
    })]);
  } finally {
    signal.removeEventListener('abort', stop!);
  }
}
