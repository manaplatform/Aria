// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mcpServerInput, type CapabilityHostRequest, type McpDefinition } from '@aria/shared';
import { McpManager } from '../electron/mcp/manager';
import { McpStore } from '../electron/mcp/store';
import { compileMcpSchema } from '../electron/mcp/schema';
import { RuntimeStore } from '../electron/runtime/store';
import { createMcpFixture } from './mcp-fixture';

const actor = { connectionId: 'fake-connection', model: 'fixture-model', endpoint: 'https://models.example/v1', key: 'test-key' };
const token = 'fixture-bearer-secret-1';
const cipher = {
  available: async () => true,
  encrypt: async (value: string) => Buffer.from(value).reverse(),
  decrypt: async (value: Buffer) => ({ result: Buffer.from(value).reverse().toString() }),
};
type Request = Extract<CapabilityHostRequest, { type: 'mcp' }>;

describe('desktop MCP runtime', () => {
  let dir: string;
  let store: RuntimeStore;
  let manager: McpManager;
  let approvals: string[];
  let diagnostics: unknown[];
  let approved: boolean;
  let fixtures: Awaited<ReturnType<typeof createMcpFixture>>[];
  let scope: Omit<Request, 'command'>;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'aria-mcp-'));
    fixtures = [];
    approvals = [];
    diagnostics = [];
    approved = true;
    store = new RuntimeStore(dir);
    manager = new McpManager(new McpStore(store, cipher), {
      primary: () => actor,
      approve: async (title) => { approvals.push(title); return approved; },
      open: async () => { throw new Error('Unexpected interactive sign-in'); },
      diagnostic: (server, event, durationMs, request, protocol, code) => diagnostics.push({ server, event, durationMs, request, protocol, code }),
    });
    scope = { type: 'mcp', id: randomUUID(), requestId: randomUUID(), conversationId: randomUUID(),
      assistantMessageId: randomUUID(), revision: 'test', actor };
  });

  afterEach(async () => {
    await manager.close();
    store.close();
    await Promise.all(fixtures.map((fixture) => fixture.close()));
    await rm(dir, { recursive: true, force: true });
  });

  const add = async (fixture: Awaited<ReturnType<typeof createMcpFixture>>, transport: 'http' | 'sse', authenticated = false) => {
    fixtures.push(fixture);
    const saved = await manager.settings({
      action: 'save', config: mcpServerInput.parse({
        name: 'Fixture', endpoint: fixture.url, transport, policy: 'ask', timeoutMs: 2200,
        auth: authenticated ? { type: 'bearer', credential: randomUUID() } : { type: 'none' },
      }),
      ...(authenticated && { credential: { type: 'bearer', name: 'Fixture access', secret: token } }),
    });
    expect(saved.message).toBeUndefined();
    const server = saved.servers.at(-1)!;
    expect(server.status).toBe('connected');
    await manager.settings({ action: 'authorize-primary', id: server.id });
    return server;
  };
  const dispatch = (command: Request['command'], signal = new AbortController().signal) =>
    manager.dispatch({ ...scope, command }, signal, {
      key: actor.key, live: () => true, privateInput: false,
      approve: async (title) => { approvals.push(title); return approved; },
    }, () => undefined);
  const invoke = (definition: McpDefinition, args: Record<string, unknown>) => dispatch({ action: 'invoke',
    capability: definition.id, version: definition.revision, args, step: randomUUID(), call: randomUUID() });
  const review = (server: string, definition: McpDefinition) => manager.settings({
    action: 'review', id: server, capability: definition.id, version: definition.revision, policy: 'read',
  });

  it('keeps startup lazy and opens neither a database nor a connection for an empty catalog', async () => {
    expect(manager.configured()).toBe(false);
    expect(store.exists()).toBe(false);
    expect((await dispatch({ action: 'catalog', offset: 0 })).cards).toEqual([]);
    expect(store.exists()).toBe(false);
  });

  it('bootstraps authorized inventories before any chat discovery and deduplicates concurrent requests', async () => {
    const fixture = await createMcpFixture();
    const server = await add(fixture, 'http');
    await manager.close();
    const previousLists = fixture.methods.filter((method) => method === 'tools/list').length;
    manager = new McpManager(new McpStore(store, cipher), {
      primary: () => actor,
      approve: async () => { throw new Error('Startup must not request approval'); },
      open: async () => { throw new Error('Startup must not open authorization'); },
    });
    await Promise.all([manager.refreshAllAtStartup(), manager.refreshAllAtStartup()]);
    expect(fixture.methods.filter((method) => method === 'tools/list')).toHaveLength(previousLists + 1);
    const snapshot = await manager.getInventoryStatus();
    expect(snapshot.servers.find((item) => item.id === server.id)).toMatchObject({ inventoryState: 'ready', authorized: true });
  });

  it('does not bootstrap when automatic discovery is disabled', async () => {
    const fixture = await createMcpFixture();
    await add(fixture, 'http');
    await manager.settings({ action: 'automatic', enabled: false });
    await manager.close();
    const lists = fixture.methods.filter((method) => method === 'tools/list').length;
    manager = new McpManager(new McpStore(store, cipher), {
      primary: () => actor, approve: async () => { throw new Error('Unexpected approval'); },
      open: async () => { throw new Error('Unexpected authorization'); },
    });
    await manager.refreshAllAtStartup(true);
    expect(fixture.methods.filter((method) => method === 'tools/list')).toHaveLength(lists);
  });

  it('bootstraps a server granted to a configured delegated model', async () => {
    const fixture = await createMcpFixture();
    await add(fixture, 'http');
    await manager.close();
    const lists = fixture.methods.filter((method) => method === 'tools/list').length;
    manager = new McpManager(new McpStore(store, cipher), {
      primary: () => ({ ...actor, key: 'different-primary' }),
      identities: () => [{ ...actor, primary: false, label: 'Delegate' }],
      approve: async () => { throw new Error('Unexpected approval'); },
      open: async () => { throw new Error('Unexpected authorization'); },
    });
    await manager.refreshAllAtStartup();
    expect(fixture.methods.filter((method) => method === 'tools/list')).toHaveLength(lists + 1);
  });

  it('refreshes a changed inventory in the background without a chat request', async () => {
    const fixture = await createMcpFixture({ transport: 'sse' });
    const server = await add(fixture, 'sse');
    const before = server.definitions.find(({ kind }) => kind === 'tool')!.revision;
    fixture.notifyChanged();
    await vi.waitFor(async () => {
      const snapshot = await manager.getInventoryStatus();
      const current = snapshot.servers.find((item) => item.id === server.id)!;
      expect(current.inventoryState).toBe('ready');
      expect(current.definitions.find(({ kind }) => kind === 'tool')!.revision).not.toBe(before);
    }, { timeout: 3000 });
  });

  it('negotiates HTTP and legacy SSE independently, with identical remote tool names and bounded definitions', async () => {
    const first = await add(await createMcpFixture({ token }), 'http', true);
    const second = await add(await createMcpFixture({ transport: 'sse' }), 'sse');
    expect(first.protocol).toBe('2025-11-25');
    expect(second.protocol).toBe('2024-11-05');
    const catalog = await dispatch({ action: 'catalog', offset: 0 });
    expect(catalog.cards?.filter(({ kind }) => kind === 'tool')).toHaveLength(2);
    expect(catalog.cards?.every((card) => !('inputSchema' in card))).toBe(true);
    const definition = first.definitions.find(({ kind }) => kind === 'tool')!;
    expect(second.definitions.find(({ kind }) => kind === 'tool')?.id).not.toBe(definition.id);
    const loaded = await dispatch({ action: 'definition', capability: definition.id, version: definition.revision });
    expect(loaded.definition?.inputSchema).toEqual(definition.inputSchema);
    await expect(invoke(definition, { query: 1 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    approved = false;
    await expect(invoke(definition, { query: 'item' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    approved = true;
    await review(first.id, definition);
    const data = await invoke(definition, { query: 'item' });
    expect(data.result).toMatchObject({ text: 'Fixture record: item [redacted]', private: true });
    expect(diagnostics).toContainEqual(expect.objectContaining({ server: first.id, event: 'protocol.negotiated', protocol: '2025-11-25' }));
    expect(diagnostics).toContainEqual(expect.objectContaining({ server: first.id, event: 'operation.completed',
      request: expect.objectContaining({ requestId: scope.requestId, conversationId: scope.conversationId }) }));
    expect(JSON.stringify(diagnostics)).not.toContain(token);
    expect(JSON.stringify(diagnostics)).not.toContain('"query"');
    expect(JSON.stringify(await manager.settings({ action: 'snapshot' }))).not.toContain(token);
    const persisted = await readFile(path.join(dir, 'runtime.sqlite-wal'));
    expect(persisted.includes(token)).toBe(false);
    const resource = first.definitions.find(({ kind }) => kind === 'template')!;
    await review(first.id, resource);
    expect((await invoke(resource, { key: 'one' })).result?.text).toBe('Fixture resource contents.');
    await manager.settings({ action: 'enable', id: first.id, enabled: false });
    await expect(invoke(definition, { query: 'item' })).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
    expect((await dispatch({ action: 'catalog', offset: 0 })).cards?.every(({ server }) => server === second.id)).toBe(true);
  });

  it('discovers and invokes blogs_list over the modern stateless protocol with bearer auth', async () => {
    const server = await add(await createMcpFixture({ transport: 'modern', token, toolName: 'blogs_list' }), 'http', true);
    expect(server.protocol).toBe('2026-07-28');
    const definition = server.definitions.find(({ name }) => name === 'blogs_list')!;
    expect(definition).toBeDefined();
    const catalog = await dispatch({ action: 'catalog', query: 'blogs_list', offset: 0 });
    expect(catalog.cards?.[0]).toMatchObject({ id: definition.id, name: 'blogs_list' });
    await review(server.id, definition);
    expect((await invoke(definition, { query: 'modern' })).result?.text).toBe('Modern fixture: modern');
  });

  it.each([undefined, 40])('discovers a large inventory with page size %s', async (pageSize) => {
    const server = await add(await createMcpFixture({ token, toolName: 'blogs_list', toolCount: 212, pageSize }), 'http', true);
    expect(server.definitions.filter(({ kind }) => kind === 'tool')).toHaveLength(212);
    const target = server.definitions.find(({ name }) => name === 'blogs_list')!;
    expect(target).toBeDefined();
    expect((await dispatch({ action: 'catalog', query: 'blogs_list', offset: 0 })).cards).toContainEqual(expect.objectContaining({ id: target.id }));
    await review(server.id, target);
    expect((await invoke(target, { query: 'record' })).result?.text).toContain('Fixture record: record');
  });

  it('reports an incomplete inventory instead of silently discarding definitions', async () => {
    const server = await add(await createMcpFixture({ toolCount: 1100 }), 'http');
    expect(server.definitions.filter(({ kind }) => kind === 'tool')).toHaveLength(1024);
    expect(server.inventoryState).toBe('degraded');
    expect(server.issue).toContain('inventory is incomplete');
    expect((await dispatch({ action: 'catalog', offset: 0 })).issues).toContainEqual(expect.objectContaining({ status: expect.stringContaining('incomplete') }));
  });

  it('refreshes inventory after a server is re-enabled', async () => {
    const fixture = await createMcpFixture();
    const server = await add(fixture, 'http');
    await manager.settings({ action: 'enable', id: server.id, enabled: false });
    const lists = fixture.methods.filter((method) => method === 'tools/list').length;
    const enabled = await manager.settings({ action: 'enable', id: server.id, enabled: true });
    expect(fixture.methods.filter((method) => method === 'tools/list')).toHaveLength(lists + 1);
    expect(enabled.servers[0].inventoryState).toBe('ready');
    expect(enabled.servers[0].authorized).toBe(false);
  });

  it.each([404, 503])('recovers an inventory request after HTTP %s', async (status) => {
    const fixture = await createMcpFixture();
    const server = await add(fixture, 'http');
    fixture.failOnce('tools/list', status);
    const refreshed = await manager.settings({ action: 'refresh', id: server.id });
    expect(refreshed.servers[0]).toMatchObject({ inventoryState: 'ready', issue: undefined });
    expect(refreshed.servers[0].definitions.some(({ kind }) => kind === 'tool')).toBe(true);
    if (status === 404) expect(diagnostics).toContainEqual(expect.objectContaining({ event: 'session.expired' }));
  });

  it('invalidates a reviewed schema after a tool-list change notification', async () => {
    const fixture = await createMcpFixture({ transport: 'sse' });
    const server = await add(fixture, 'sse');
    const previous = server.definitions.find(({ kind }) => kind === 'tool')!;
    await review(server.id, previous);
    await dispatch({ action: 'catalog', offset: 0 });
    fixture.notifyChanged();
    await vi.waitFor(async () => {
      const view = await manager.settings({ action: 'snapshot' });
      expect(view.servers[0].inventoryState).toBe('degraded');
    });
    const catalog = await dispatch({ action: 'catalog', offset: 0 });
    const changed = catalog.cards!.find(({ id }) => id === previous.id)!;
    expect(changed.revision).not.toBe(previous.revision);
    expect(changed.effect).toBe('consequential');
    await expect(invoke(previous, { query: 'old' })).rejects.toMatchObject({ code: 'INVALID_REFERENCE' });
  });

  it('reports server-side scope denial without exposing its error payload', async () => {
    const fixture = await createMcpFixture();
    const server = await add(fixture, 'http');
    const tool = server.definitions.find(({ kind }) => kind === 'tool')!;
    await review(server.id, tool);
    await dispatch({ action: 'catalog', offset: 0 });
    fixture.rejectTool('FORBIDDEN');
    await expect(invoke(tool, { query: 'restricted' })).rejects.toMatchObject({
      code: 'PERMISSION_DENIED', message: expect.stringContaining('credential scopes and resource access'),
    });
    expect(JSON.stringify(diagnostics)).not.toContain('private server details');
  });

  it('explains a missing primary grant without querying the server or exposing its definitions', async () => {
    const fixture = await createMcpFixture({ transport: 'modern' });
    fixtures.push(fixture);
    const saved = await manager.settings({ action: 'save',
      config: { name: 'Fixture', endpoint: fixture.url, transport: 'http', policy: 'ask' } });
    const server = saved.servers[0]!;
    const tool = server.definitions[0]!;
    const methods = [...fixture.methods];
    expect(tool.kind).toBe('tool');
    expect(await dispatch({ action: 'catalog', offset: 0 })).toMatchObject({
      cards: [], servers: [], issues: [{ server: 'MCP', status: expect.stringContaining('Authorize the primary model') }],
    });
    await expect(invoke(tool, { query: 'blocked' })).rejects.toMatchObject({ code: 'INVALID_REFERENCE' });
    expect(fixture.methods).toEqual(methods);
    await manager.settings({ action: 'authorize-primary', id: server.id });
    expect(await dispatch({ action: 'catalog', offset: 0 })).toMatchObject({
      cards: [expect.objectContaining({ id: tool.id })], issues: [],
    });
  });

  it('reports a denied discovery probe as HTTP 403 without surfacing the response body', async () => {
    const fixture = await createMcpFixture({ transport: 'modern', deniedMethod: 'server/discover' });
    fixtures.push(fixture);
    const saved = await manager.settings({ action: 'save',
      config: { name: 'Fixture', endpoint: fixture.url, transport: 'http', policy: 'ask' } });
    expect(saved).toMatchObject({ message: expect.stringContaining('HTTP 403'), servers: [
      { status: 'offline', issue: expect.stringContaining('HTTP 403'), definitions: [] },
    ] });
    expect(JSON.stringify(saved)).not.toContain('Private fixture denial details');
  });

  it('reports a denied tool list even when the connection and other inventory requests succeed', async () => {
    const fixture = await createMcpFixture({ deniedMethod: 'tools/list' });
    fixtures.push(fixture);
    const saved = await manager.settings({ action: 'save',
      config: { name: 'Fixture', endpoint: fixture.url, transport: 'http', policy: 'ask' } });
    const server = saved.servers[0]!;
    expect(server.status).toBe('connected');
    expect(server.issue).toContain('HTTP 403');
    expect(server.definitions.some(({ kind }) => kind === 'resource')).toBe(true);
    await manager.settings({ action: 'authorize-primary', id: server.id });
    expect(await dispatch({ action: 'catalog', offset: 0 })).toMatchObject({
      issues: [{ server: 'Fixture', status: expect.stringContaining('HTTP 403') }],
    });
    expect(diagnostics).toContainEqual(expect.objectContaining({ event: 'inventory.tool_failed', code: 'HTTP_403' }));
    expect(JSON.stringify(diagnostics)).not.toContain('Private fixture denial details');
  });

  it('preserves uncertain writes and prevents replay after a timed-out response', async () => {
    const fixture = await createMcpFixture();
    const server = await add(fixture, 'http');
    await dispatch({ action: 'catalog', offset: 0 });
    const definition = server.definitions.find(({ kind }) => kind === 'tool')!;
    fixture.hold();
    await expect(invoke(definition, { query: 'same' })).rejects.toMatchObject({ code: 'OUTCOME_UNCERTAIN' });
    await expect(invoke(definition, { query: 'same' })).rejects.toMatchObject({ code: 'DUPLICATE_DISPATCH' });
    expect(fixture.calls()).toBe(1);
    expect(store.db.prepare("SELECT state FROM dispatch_receipts WHERE operation = ?").get(definition.id)?.state).toBe('uncertain');
  });

  it('cancels a reviewed read without leaving a consequential receipt', async () => {
    const fixture = await createMcpFixture();
    const server = await add(fixture, 'http');
    const tool = server.definitions.find(({ kind }) => kind === 'tool')!;
    await review(server.id, tool);
    await dispatch({ action: 'catalog', offset: 0 });
    fixture.hold();
    const controller = new AbortController();
    const read = dispatch({ action: 'invoke', capability: tool.id, version: tool.revision,
      args: { query: 'cancel me' }, step: randomUUID(), call: randomUUID() }, controller.signal);
    const cancelled = expect(read).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(fixture.calls()).toBe(1));
    controller.abort();
    await cancelled;
    expect(store.db.prepare('SELECT state FROM dispatch_receipts WHERE operation = ?').get(tool.id)).toBeUndefined();
  });

  it('revokes stale schema reviews and persists the server and masked credential across restart', async () => {
    const fixture = await createMcpFixture({ token });
    const server = await add(fixture, 'http', true);
    const tool = server.definitions.find(({ kind }) => kind === 'tool')!;
    await review(server.id, tool);
    await dispatch({ action: 'catalog', offset: 0 });
    fixture.change();
    const updated = await manager.settings({ action: 'refresh', id: server.id });
    expect(updated.servers[0].definitions.find(({ id }) => id === tool.id)?.policy).toBe('ask');
    await expect(invoke(tool, { query: 'item' })).rejects.toMatchObject({ code: 'INVALID_REFERENCE' });
    await manager.close();
    store.close();
    store = new RuntimeStore(dir);
    manager = new McpManager(new McpStore(store, cipher), {
      primary: () => actor, approve: async () => true, open: async () => undefined,
    });
    const after = await manager.settings({ action: 'snapshot' });
    expect(after.credentials).toMatchObject([{ name: 'Fixture access', type: 'bearer', services: ['Fixture'] }]);
    expect(after.servers[0].authorized).toBe(true);
    expect(JSON.stringify(after)).not.toContain(token);
  });

  it('launches an approved local stdio process with scoped environment and no inherited secret', async () => {
    const file = path.join(dir, 'mcp-fixture.cjs');
    await writeFile(file, `
      const rl = require('node:readline').createInterface({input: process.stdin});
      rl.on('line', (line) => {
        const rpc = JSON.parse(line);
        if (rpc.id === undefined) return;
        const result = rpc.method === 'initialize' ? { protocolVersion: '2025-11-25',
          capabilities: { tools: {} }, serverInfo: { name: 'stdio-fixture', version: '1' } }
          : rpc.method === 'tools/list' ? { tools: [{ name: 'read_environment', inputSchema: { type: 'object' } }] }
          : rpc.method === 'tools/call' ? { content: [{ type: 'text', text: String(Boolean(process.env.FIXTURE_SECRET)) + '/' +
            String(Boolean(process.env.OPENAI_API_KEY)) }] } : undefined;
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: rpc.id,
          ...(result ? {result} : {error: {code: -32601, message: 'Unsupported'}}) }) + '\\n');
      });
    `);
    const credentials = await manager.settings({ action: 'put-credential',
      credential: { name: 'Fixture environment', type: 'environment', secret: token } });
    const saved = await manager.settings({ action: 'save', config: {
      name: 'Local fixture', transport: 'stdio', command: process.execPath, args: [file],
      policy: 'ask', environment: [{ name: 'FIXTURE_SECRET', credential: credentials.credentials[0].id }],
    } });
    expect(saved.message).toBeUndefined();
    const server = saved.servers[0];
    expect(approvals).toContain('Allow this MCP process to run?');
    await manager.settings({ action: 'authorize-primary', id: server.id });
    const definition = server.definitions[0];
    await review(server.id, definition);
    await dispatch({ action: 'catalog', offset: 0 });
    expect((await invoke(definition, {})).result?.text).toBe('true/false');
  });

  it('limits background jobs to exact reviewed definitions and uses their one-use approval path', async () => {
    const fixture = await createMcpFixture();
    const server = await add(fixture, 'http');
    const tool = server.definitions.find(({ kind }) => kind === 'tool')!;
    const grant = { server: server.id, revision: server.revision, capabilities: [{ id: tool.id, version: tool.revision }] };
    const requests: string[] = [];
    let allow = false;
    const background = (command: Request['command']) => manager.dispatch({ ...scope, command }, new AbortController().signal, {
      key: actor.key, live: () => true, privateInput: false,
      background: { grants: [grant], approve: async (fingerprint) => { requests.push(fingerprint); return allow; } },
      approve: async () => { throw new Error('Unexpected foreground approval'); },
    }, () => undefined);
    const catalog = await background({ action: 'catalog', offset: 0 });
    expect(catalog.cards?.map(({ id }) => id)).toEqual([tool.id]);
    const command = { action: 'invoke' as const, capability: tool.id, version: tool.revision,
      step: randomUUID(), call: randomUUID(), args: { query: 'job' } };
    await expect(background(command)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(fixture.calls()).toBe(0);
    allow = true;
    await expect(background(command)).resolves.toMatchObject({ result: { text: 'Fixture record: job' } });
    expect(requests).toHaveLength(2);
    expect(requests[0]).toBe(requests[1]);
    expect(fixture.calls()).toBe(1);
    await manager.settings({ action: 'enable', id: server.id, enabled: false });
    expect(manager.jobValid([grant], actor.key)).toBe(false);
  });

  it('pins credentials to an approved destination and denies private or revoked callers', async () => {
    const first = await add(await createMcpFixture({ token }), 'http', true);
    const second = await createMcpFixture({ token });
    fixtures.push(second);
    const existing = (await manager.settings({ action: 'snapshot' })).credentials[0];
    const count = approvals.length;
    await manager.settings({
      action: 'save', config: { name: 'Second fixture', transport: 'http', endpoint: second.url,
        auth: { type: 'bearer', credential: existing.id } },
    });
    expect(approvals.slice(count)).toContain('Allow this credential for this MCP destination?');
    const tool = first.definitions.find(({ kind }) => kind === 'tool')!;
    await dispatch({ action: 'catalog', offset: 0 });
    const command = { action: 'invoke' as const, capability: tool.id, version: tool.revision,
      step: randomUUID(), call: randomUUID(), args: { query: 'private' } };
    await expect(manager.dispatch({ ...scope, command }, new AbortController().signal, {
      key: actor.key, live: () => true, privateInput: true, approve: async () => true,
    }, () => undefined)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(fixtures[0].calls()).toBe(0);
  });

  it('validates original schema composition and rejects external references', () => {
    const validate = compileMcpSchema({
      type: 'object', $defs: { count: { type: 'integer', minimum: 1 } },
      properties: { count: { $ref: '#/$defs/count' } }, required: ['count'], additionalProperties: false,
    });
    expect(validate({ count: 3 })).toBe(true);
    expect(validate({ count: '3' })).toBe(false);
    expect(() => compileMcpSchema({ $ref: 'https://example.com/schema' })).toThrow('unsupported');
  });
});

const manadevToken = process.env.ARIA_TEST_MANADEV_MCP_TOKEN;
it.skipIf(!manadevToken)('lists the authorized ManaDev MCP inventory over real HTTPS', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'aria-manadev-mcp-'));
  const runtime = new RuntimeStore(temp);
  const manager = new McpManager(new McpStore(runtime, cipher), {
    primary: () => actor, approve: async () => true, open: async () => undefined,
  });
  try {
    const connected = await manager.settings({
      action: 'save', config: {
        name: 'ManaDev test', endpoint: 'https://manadev.net/mcp', transport: 'http', timeoutMs: 18_000,
      },
      credential: { name: 'Opt-in test token', type: 'bearer', secret: manadevToken! },
    });
    expect(connected.servers[0]?.status).toBe('connected');
    expect(connected.servers[0]?.definitions.length).toBeGreaterThan(0);
  } finally {
    await manager.close();
    runtime.close();
    await rm(temp, { recursive: true, force: true });
  }
}, 25_000);
