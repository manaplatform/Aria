import { test, expect } from '@playwright/test';
import { _electron as electron } from 'playwright';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { automationDraftSchema, defaultProactiveLimits, defaultProactiveSettings } from '@aria/shared';
import os from 'node:os';
import path from 'node:path';
import { createProviderFixture } from '../../../tests/provider-fixture';
import { createMcpFixture } from './mcp-fixture';

test('adds a bearer MCP server in Settings and combines its tool with native calculation in chat', async () => {
  const token = 'built-electron-mcp-fixture-token';
  const directory = await mkdtemp(path.join(os.tmpdir(), 'aria-mcp-electron-'));
  const provider = await createProviderFixture();
  const mcp = await createMcpFixture({ token });
  const ungrantedPrompt = 'Can you look up a record with the MCP fixture?';
  let missingGrant = false;
  provider.queueTool(ungrantedPrompt, 'find_capabilities', { namespace: 'mcp', query: 'fixture lookup' });
  provider.onToolResult(ungrantedPrompt, (raw) => {
    const result = raw as { items?: unknown[]; mcpIssues?: { status: string }[] };
    missingGrant = result.items?.length === 0 &&
      Boolean(result.mcpIssues?.some(({ status }) => status.includes('Authorize the primary model')));
    provider.finalReply(ungrantedPrompt, 'Authorize the primary model in MCP Servers.');
    return undefined;
  });
  const prompt = 'Find a record on the MCP fixture and calculate two plus two.';
  let capability = '';
  provider.queueTool(prompt, 'find_capabilities', { namespace: 'mcp', query: 'fixture lookup' });
  provider.onToolResult(prompt, (raw) => {
    const result = raw as {
      items?: { id: string; kind?: string }[];
      loaded?: { id: string; name: string }[];
      data?: { structured?: { value: string }; result?: number; value?: number };
      text?: string;
    };
    const tool = result.items?.find(({ kind }) => kind === 'tool');
    if (tool) {
      capability = tool.id;
      return { name: 'find_capabilities', input: { namespace: 'calc', ids: ['calc.evaluate'], query: 'calculation' } };
    }
    if (result.items?.some(({ id }) => id === 'calc.evaluate'))
      return { name: 'load_capabilities', input: { ids: [capability, 'calc.evaluate'] } };
    const mcpName = result.loaded?.find(({ id }) => id === capability)?.name;
    if (mcpName) return { name: mcpName, input: { query: 'example' } };
    if (result.data?.structured?.value === 'example' || result.text?.includes('Fixture record: example'))
      return { name: 'calc_evaluate', input: { expression: '2+2' } };
    if (result.data?.result === 4 || result.data?.value === 4 || result.text?.includes('4'))
      provider.finalReply(prompt, 'The fixture record is example and the calculation is 4.');
    return undefined;
  });
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.VITE_DEV_SERVER_URL;
  const executablePath = process.env.ARIA_TEST_PACKAGED_APP;
  const app = await electron.launch({
    ...(executablePath && { executablePath }),
    args: executablePath ? [] : [path.resolve(__dirname, '..')],
    env: { ...env, ARIA_TEST_DATA_DIR: directory, OPENAI_API_KEY: 'fixture-model-key',
      OPENAI_MODEL: 'fixture-model', OPENAI_BASE_URL: provider.baseUrl },
  });
  try {
    await app.evaluate(({ dialog, safeStorage }) => {
      dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
      safeStorage.isAsyncEncryptionAvailable = async () => true;
      safeStorage.encryptStringAsync = async (text) => Buffer.from(Buffer.from(text).toString('base64'));
      safeStorage.decryptStringAsync = async (value) => ({ result: Buffer.from(value.toString(), 'base64').toString(), shouldReEncrypt: false });
      safeStorage.getSelectedStorageBackend = () => 'gnome_libsecret';
    });
    const page = await app.firstWindow();
    await expect.poll(() => page.evaluate(() => window.aria!.chatStatus()), { timeout: 20000 }).toMatchObject({ state: 'ready' });
    if (!(await page.evaluate(() => window.aria!.chatStatus())).configured)
      await page.evaluate(() => window.aria!.importRegistryEnvironment());
    await expect.poll(() => page.evaluate(() => window.aria!.chatStatus())).toMatchObject({ configured: true });
    expect(mcp.methods).toHaveLength(0);
    await page.getByRole('button', { name: 'Open settings', exact: true }).click();
    const navigation = page.getByRole('navigation', { name: 'Settings categories' });
    await navigation.getByRole('button', { name: 'MCP Servers', exact: true }).click();
    await page.getByRole('button', { name: 'Add server', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Add MCP server' });
    await dialog.getByRole('button', { name: 'Save and connect' }).click();
    await expect(dialog.getByRole('alert')).toHaveText('Enter a Server URL.');
    expect(mcp.methods).toHaveLength(0);
    await dialog.getByLabel('Server name').fill('Test MCP');
    await dialog.getByLabel('Server URL').fill(mcp.url);
    await dialog.getByLabel('Authentication').selectOption('bearer');
    await dialog.getByLabel('New token').fill(token);
    await dialog.getByRole('button', { name: 'Test connection', exact: true }).click();
    await expect.poll(() => mcp.methods.filter((method) => method === 'tools/list').length).toBe(1);
    await dialog.getByRole('button', { name: 'Save and connect' }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText('1 connected · 1 tools discovered')).toBeVisible();
    await expect(page.getByText('Authorize the primary model to use this server in chat.')).toBeVisible();
    const methods = [...mcp.methods];
    await page.evaluate(() => { location.hash = '/chat'; });
    await page.getByRole('textbox', { name: 'Message Aria' }).fill(ungrantedPrompt);
    await page.getByRole('button', { name: 'Send message' }).click();
    await expect(page.locator('.from-assistant .markdown').last()).toContainText('Authorize the primary model in MCP Servers.');
    expect(missingGrant).toBe(true);
    expect(mcp.methods).toEqual(methods);
    await page.getByRole('button', { name: 'Open settings', exact: true }).click();
    await navigation.getByRole('button', { name: 'MCP Servers', exact: true }).click();
    await page.getByRole('button', { name: 'Authorize primary model' }).click();
    await expect(page.getByRole('button', { name: 'Revoke primary access' })).toBeVisible();
    await page.getByText('Tools, resources and prompts (4)', { exact: true }).click();
    await page.getByText('fixture_lookup · tool · Requires approval', { exact: true }).click();
    await page.getByLabel('Permission for fixture_lookup').selectOption('read');
    await expect(page.getByText('fixture_lookup · tool · Reviewed read', { exact: true })).toBeVisible();
    await navigation.getByRole('button', { name: 'Credentials & Tokens', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Test MCP credential' })).toBeVisible();
    await expect(page.getByText(token, { exact: false })).toHaveCount(0);
    await page.evaluate(() => { location.hash = '/chat'; });
    await page.getByRole('textbox', { name: 'Message Aria' }).fill(prompt);
    await page.getByRole('button', { name: 'Send message' }).click();
    await expect(page.locator('.from-assistant .markdown').last()).toContainText('The fixture record is example and the calculation is 4.');
    expect(mcp.calls()).toBe(1);
    expect(JSON.stringify(provider.received)).not.toContain(token);
    await page.getByRole('button', { name: 'Open settings', exact: true }).click();
    await navigation.getByRole('button', { name: 'About Aria', exact: true }).click();
    const version = await app.evaluate(({ app: electronApp }) => electronApp.getVersion());
    // Electron reads the workspace manifest for unpackaged launches. Packaging supplies the root version.
    const manifest = path.resolve(__dirname, executablePath ? '../../..' : '..', 'package.json');
    const expectedVersion = JSON.parse(await readFile(manifest, 'utf8')).version;
    expect(version).toBe(expectedVersion);
    await expect(page.getByText(`Version ${version}`, { exact: false })).toBeVisible();
  } finally {
    await app.close();
    await provider.close();
    await mcp.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('connects and refreshes an MCP OAuth account with native PKCE and an exact loopback callback', async () => {
  const { createMcpOAuthFixture } = await import('./mcp-oauth-fixture');
  const fixture = await createMcpOAuthFixture();
  const directory = await mkdtemp(path.join(os.tmpdir(), 'aria-mcp-oauth-'));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.VITE_DEV_SERVER_URL;
  const executablePath = process.env.ARIA_TEST_PACKAGED_APP;
  const app = await electron.launch({
    ...(executablePath && { executablePath }),
    args: executablePath ? [] : [path.resolve(__dirname, '..')],
    env: { ...env, ARIA_TEST_DATA_DIR: directory, NODE_EXTRA_CA_CERTS: fixture.ca },
  });
  try {
    await app.evaluate(({ dialog, safeStorage, shell }) => {
      dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
      safeStorage.isAsyncEncryptionAvailable = async () => true;
      safeStorage.encryptStringAsync = async (value) => Buffer.from(Buffer.from(value).toString('base64'));
      safeStorage.decryptStringAsync = async (value) => ({ result: Buffer.from(value.toString(), 'base64').toString(), shouldReEncrypt: false });
      safeStorage.getSelectedStorageBackend = () => 'gnome_libsecret';
      shell.openExternal = async (url) => {
        const response = await fetch(url);
        if (!response.ok) throw new Error('OAuth fixture could not reach the callback.');
      };
    });
    const page = await app.firstWindow();
    const saved = await page.evaluate((endpoint) => window.aria!.mcpSettings({
      action: 'save', config: { name: 'OAuth fixture', endpoint, transport: 'http', auth: { type: 'oauth' } },
    }), fixture.url);
    expect(saved.message).toBeUndefined();
    expect(saved.servers[0]).toMatchObject({ status: 'connected', protocol: '2025-11-25' });
    expect(saved.credentials).toMatchObject([{ type: 'oauth', services: ['OAuth fixture'] }]);
    expect(fixture.grants).toEqual(['authorization_code']);
    fixture.expire();
    const refreshed = await page.evaluate((id) => window.aria!.mcpSettings({ action: 'connect', id }), saved.servers[0].id);
    expect(refreshed.servers[0].status).toBe('connected');
    expect(fixture.grants).toEqual(['authorization_code', 'refresh_token']);
    expect(JSON.stringify(refreshed)).not.toContain('fixture-oauth-access-token');
    expect(JSON.stringify(refreshed)).not.toContain('fixture-refresh-token');
  } finally {
    await app.close();
    await fixture.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('runs an MCP write through the exact authorized delegate and requests foreground approval', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'aria-mcp-delegate-'));
  const provider = await createProviderFixture();
  const mcp = await createMcpFixture();
  const prompt = 'Have the configured delegate use the MCP fixture.';
  const assignment = 'Call the approved MCP fixture operation with query delegate.';
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.VITE_DEV_SERVER_URL;
  const app = await electron.launch({
    args: [path.resolve(__dirname, '..')],
    env: { ...env, ARIA_TEST_DATA_DIR: directory, OPENAI_API_KEY: 'fixture-model-key',
      OPENAI_MODEL: 'fixture-model', OPENAI_BASE_URL: provider.baseUrl },
  });
  try {
    await app.evaluate(({ dialog }) => {
      const reviewed: string[] = [];
      Object.assign(globalThis, { reviewedMcpOperations: reviewed });
      dialog.showMessageBox = async (...args: unknown[]) => {
        const options = args.at(-1) as { message?: string; detail?: string };
        if (options.message === 'Allow this MCP operation?') reviewed.push(options.detail ?? '');
        return { response: 1, checkboxChecked: false };
      };
    });
    const page = await app.firstWindow();
    await expect.poll(() => page.evaluate(() => window.aria!.chatStatus()), { timeout: 20_000 }).toMatchObject({ state: 'ready' });
    if (!(await page.evaluate(() => window.aria!.chatStatus())).configured)
      await page.evaluate(() => window.aria!.importRegistryEnvironment());
    const reference = await page.evaluate(async () => {
      const { connections: [saved], primary, live, systemPrompt, preference, revision,
        crossConnection, crossConnectionAttachments } = await window.aria!.registrySettings();
      const { id, name, baseUrl, models, webSearch } = saved;
      const enabled = new Map(models.map((model) => [model.id, model]));
      enabled.set('gpt-6-luna', { id: 'gpt-6-luna', enabled: true, delegate: true, declared: [] });
      await window.aria!.saveRegistry({ primary, live, systemPrompt, preference, revision, crossConnection,
        crossConnectionAttachments, connections: [{ id, name, baseUrl, webSearch, models: [...enabled.values()] }] });
      return id + ':gpt-6-luna';
    });
    await expect.poll(() => page.evaluate(() => window.aria!.chatStatus()), { timeout: 20_000 }).toMatchObject({ state: 'ready', configured: true });
    const result = await page.evaluate((endpoint) => window.aria!.mcpSettings({
      action: 'save', config: { name: 'Delegate fixture', endpoint, transport: 'http', policy: 'ask', publicResults: true },
    }), mcp.url);
    expect(result.servers[0].status).toBe('connected');
    const tool = result.servers[0].definitions.find(({ kind }) => kind === 'tool')!;
    const delegate = result.models.find(({ model }) => model === 'gpt-6-luna')!;
    await page.evaluate(({ id, actor }) => window.aria!.mcpSettings({ action: 'model-access', id, actor, allowed: true }), {
      id: result.servers[0].id, actor: { connectionId: delegate.connectionId, model: delegate.model, endpoint: delegate.endpoint },
    });

    provider.queueTool(prompt, 'find_capabilities', { namespace: 'models', query: 'chat', ids: ['models.chat'], modelQuery: 'gpt-6-luna' });
    provider.onToolResult(prompt, (value) => {
      const data = value as { items?: { id: string }[]; loaded?: unknown; text?: string };
      if (data.items?.some(({ id }) => id === 'models.chat')) return { name: 'load_capabilities', input: { ids: ['models.chat'] } };
      if (data.loaded) return { name: 'models_chat', input: { modelRef: reference, instructions: assignment, useMcp: true } };
      if (data.text?.includes('The delegate received the fixture result.'))
        provider.finalReply(prompt, 'The delegated MCP operation completed.');
      return undefined;
    });
    provider.queueTool(assignment, 'find_capabilities', { query: 'fixture_lookup' });
    provider.onToolResult(assignment, (value) => {
      const data = value as { items?: { id: string }[]; loaded?: { name: string }[]; text?: string };
      if (data.items?.some(({ id }) => id === tool.id)) return { name: 'load_capabilities', input: { ids: [tool.id] } };
      if (data.loaded?.[0]) return { name: data.loaded[0].name, input: { query: 'delegate' } };
      if (data.text?.includes('Fixture record: delegate')) provider.finalReply(assignment, 'The delegate received the fixture result.');
      return undefined;
    });

    await page.getByRole('textbox', { name: 'Message Aria' }).fill(prompt);
    await page.getByRole('button', { name: 'Send message' }).click();
    await expect(page.locator('.from-assistant .markdown').last()).toContainText('The delegated MCP operation completed.');
    expect(mcp.calls()).toBe(1);
    expect(provider.received.some(({ body }) => body.model === 'gpt-6-luna')).toBe(true);
    const reviewed = await app.evaluate(() => (globalThis as unknown as { reviewedMcpOperations: string[] }).reviewedMcpOperations);
    expect(reviewed).toHaveLength(1);
    expect(reviewed[0]).toContain('gpt-6-luna');
    expect(reviewed[0]).toContain('"query": "delegate"');
  } finally {
    await app.close();
    await provider.close();
    await mcp.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('runs a reviewed MCP read from an automation after the renderer closes', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'aria-mcp-automation-'));
  const ca = path.resolve(__dirname, '../../../tests/fixtures/proactive/provider-fixture-cert.pem');
  const provider = await createProviderFixture({
    tls: { key: await readFile(path.join(path.dirname(ca), 'provider-fixture-key.pem')), cert: await readFile(ca) }, priced: true,
  });
  const mcp = await createMcpFixture();
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.VITE_DEV_SERVER_URL;
  const executablePath = process.env.ARIA_TEST_PACKAGED_APP;
  const app = await electron.launch({
    ...(executablePath && { executablePath }),
    args: executablePath ? [] : [path.resolve(__dirname, '..')],
    env: { ...env, ARIA_TEST_DATA_DIR: directory, NODE_EXTRA_CA_CERTS: ca, OPENAI_API_KEY: 'fixture-model-key',
      OPENAI_MODEL: 'fixture-model', OPENAI_BASE_URL: provider.baseUrl, ARIA_SYSTEM_PROMPT: '' },
  });
  try {
    await app.evaluate(({ dialog, safeStorage }) => {
      dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
      safeStorage.isAsyncEncryptionAvailable = async () => true;
      safeStorage.encryptStringAsync = async (value) => Buffer.from(Buffer.from(value).toString('base64'));
      safeStorage.decryptStringAsync = async (value) => ({ result: Buffer.from(value.toString(), 'base64').toString(), shouldReEncrypt: false });
      safeStorage.getSelectedStorageBackend = () => 'gnome_libsecret';
    });
    const page = await app.firstWindow();
    await expect.poll(() => page.evaluate(() => window.aria!.chatStatus()), { timeout: 20_000 }).toMatchObject({ state: 'ready' });
    if (!(await page.evaluate(() => window.aria!.chatStatus())).configured)
      await page.evaluate(() => window.aria!.importRegistryEnvironment());
    await expect.poll(() => page.evaluate(() => window.aria!.chatStatus())).toMatchObject({ configured: true });
    const saved = await page.evaluate((endpoint) => window.aria!.mcpSettings({
      action: 'save', config: { name: 'Background fixture', endpoint, transport: 'http', policy: 'read-only' },
    }), mcp.url);
    const server = saved.servers[0];
    const tool = server.definitions.find(({ kind }) => kind === 'tool')!;
    await page.evaluate(async ({ id, capability, version }) => {
      await window.aria!.mcpSettings({ action: 'authorize-primary', id });
      await window.aria!.mcpSettings({ action: 'review', id, capability, version, policy: 'read' });
    }, { id: server.id, capability: tool.id, version: tool.revision });
    provider.queueTool('', 'find_capabilities', { namespace: 'mcp', query: 'fixture lookup' });
    provider.onToolResult('', (raw) => {
      const result = raw as { items?: { id: string }[]; loaded?: { name: string }[]; text?: string };
      if (result.items?.some(({ id }) => id === tool.id)) return { name: 'load_capabilities', input: { ids: [tool.id] } };
      if (result.loaded?.[0]) return { name: result.loaded[0].name, input: { query: 'background' } };
      if (result.text?.includes('Fixture record: background')) provider.finalReply('', 'Reviewed MCP report is complete.');
      return undefined;
    });
    await page.evaluate((command) => window.aria!.proactive(command), {
      action: 'settings' as const, commandId: randomUUID(), revision: 1, value: { ...defaultProactiveSettings, background: true },
    });
    const record = await page.evaluate((command) => window.aria!.proactive(command), {
      action: 'automation_create' as const, commandId: randomUUID(),
      automation: automationDraftSchema.parse({
        title: 'Reviewed MCP fixture', instruction: 'Read the approved record.', action: 'Read the MCP fixture.',
        trigger: { kind: 'once', at: new Date(Date.now() + 5500).toISOString(), zone: 'UTC' },
        scope: { publicSearch: false, publicOrigins: [], memory: false,
          mcp: [{ server: server.id, revision: server.revision, capabilities: [{ id: tool.id, version: tool.revision }] }] },
        maxAttempts: 1,
        limits: { ...defaultProactiveLimits, iterations: 8, inputTokens: 160_000, outputTokens: 24_576 },
      }),
    });
    expect(record.kind).toBe('accepted');
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    await expect.poll(() => app.windows().length).toBe(0);
    const readJob = () => app.evaluate(({ app }) => {
      const { DatabaseSync } = process.getBuiltinModule('node:sqlite')!;
      const path = process.getBuiltinModule('node:path')!;
      const db = new DatabaseSync(path.join(app.getPath('userData'), 'runtime.sqlite'), { readOnly: true });
      try { return db.prepare('SELECT state, reason FROM proactive_jobs ORDER BY created DESC LIMIT 1').get(); }
      finally { db.close(); }
    });
    await expect.poll(async () => {
      const job = await readJob();
      return job?.state === 'failed' || job?.state === 'blocked' ? job : job?.state;
    }, { timeout: 15_000 }).toBe('completed');
    expect(mcp.calls()).toBe(1);
    expect(provider.received.some(({ body }) => body.messages.some(({ role, content }) =>
      role === 'system' && content.includes('scheduled Aria system event')))).toBe(true);
  } finally {
    await app.close();
    await provider.close();
    await mcp.close();
    await rm(directory, { recursive: true, force: true });
  }
});
