import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { emptyRegistryPolicy, type RuntimeRegistry, type ExecutionStep } from '@aria/shared';
import WebSocket from 'ws';
import {
  createProviderFixture,
  fixtureConnectionId,
  fixtureRef,
} from '../../../tests/provider-fixture';
import { readChatEvents } from '../../desktop/electron/chat-protocol';

const require = createRequire(import.meta.url);
const { createApi } = require('../dist/main.js') as typeof import('../src/main');
const { ModelRegistry } =
  require('../dist/providers/model-registry.service.js') as typeof import('../src/providers/model-registry.service');
let fixture: Awaited<ReturnType<typeof createProviderFixture>>;
let app: INestApplication;
let registry: InstanceType<typeof ModelRegistry>;
let url: string;
let dispatchDirectory: string;
const token = 'Bearer multimodal-session';
const headers = { Authorization: token };
const jsonHeaders = { ...headers, 'Content-Type': 'application/json' };
const models = [
  'fixture-model',
  'test-model',
  'gpt-image-2.6-flare',
  'tts-1',
  'gpt-realtime-2.1-mini',
  'gpt-transcribe',
  'gpt-live-1',
];
const secondId = '10000000-0000-4000-8000-000000000002';

function config(): RuntimeRegistry {
  return {
    ...emptyRegistryPolicy,
    revision: 'fixture-configuration',
    primary: fixtureRef('fixture-model'),
    live: { model: fixtureRef('gpt-live-1'), voice: 'marin' },
    connections: [
      {
        id: fixtureConnectionId,
        name: 'Fixture',
        baseUrl: fixture.baseUrl,
        apiKey: 'test-only-key',
        webSearch: false,
        verified: [],
        models: models.map((id) => ({ id, enabled: true, delegate: true, declared: [] })),
      },
    ],
  };
}

beforeAll(async () => {
  dispatchDirectory = await mkdtemp(join(tmpdir(), 'aria-dispatch-test-'));
  vi.stubEnv('ARIA_DISPATCH_DIRECTORY', dispatchDirectory);
  fixture = await createProviderFixture();
  vi.stubEnv('ARIA_INTERNAL_TOKEN', 'multimodal-session');
  app = await createApi();
  registry = app.get(ModelRegistry);
  await app.listen(0, '127.0.0.1');
  url = `http://127.0.0.1:${app.getHttpServer().address().port}`;
});
beforeEach(() => registry.install(config()));
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await app?.close();
  await fixture?.close();
  if (dispatchDirectory) await rm(dispatchDirectory, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function discovery(apiKey: string, provider = 'openai') {
  return fetch(`${url}/providers/models`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ provider, baseUrl: fixture.baseUrl, apiKey }),
  });
}
it('discovers account IDs, exact capability metadata, and unknown models without exposing credentials', async () => {
  expect((await fetch(`${url}/providers/models`, { method: 'POST' })).status).toBe(401);
  expect((await discovery('key', 'unsupported')).status).toBe(400);
  const models = await (await discovery('draft-key')).json();
  expect(models).toContainEqual(
    expect.objectContaining({
      id: 'gpt-image-2.6-flare',
      capabilities: ['image', 'image-edit'],
      source: 'provider',
    }),
  );
  expect(models).toContainEqual({ id: 'unknown-model', capabilities: [], source: 'unknown' });
  expect(JSON.stringify(models)).not.toContain('draft-key');
  const failure = await discovery('rejected-key');
  expect(failure.status).toBe(502);
  expect(await failure.text()).not.toContain('secret-');
});
it('rejects a selected primary whose discovered metadata lacks required chat or tool operations', async () => {
  vi.spyOn(registry['providers'], 'discover').mockResolvedValueOnce([
    { id: 'fixture-model', capabilities: ['chat'], source: 'provider' },
  ]);
  await expect(registry.resolve(AbortSignal.timeout(5000))).rejects.toThrow(
    /tool calling is unverified/i,
  );
});
it('registers enabled documented image specialists without requiring chat or function-calling capabilities', async () => {
  vi.spyOn(registry['providers'], 'discover').mockResolvedValueOnce([
    { id: 'fixture-model', capabilities: ['chat', 'tools'], source: 'provider' },
    {
      id: 'gpt-image-2.6-flare',
      capabilities: ['image', 'image-edit'],
      transport: 'inline-png',
      source: 'documentation',
    },
  ]);

  const resolved = await registry.resolve(AbortSignal.timeout(5000));
  const specialist = resolved.models.get(fixtureRef('gpt-image-2.6-flare'));
  expect(specialist).toMatchObject({
    delegate: true,
    primaryEligible: false,
    capabilities: ['image', 'image-edit'],
  });
});
it('verifies a discovered compatible model by streaming a forced synthetic tool call', async () => {
  const response = await fetch(`${url}/providers/verify`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({
      provider: 'openai',
      baseUrl: fixture.baseUrl,
      apiKey: 'key',
      model: 'unknown-model',
    }),
  });
  expect(await response.json()).toEqual({ verified: true });
  expect(fixture.received.at(-1)?.body.tool_choice).toMatchObject({
    function: { name: 'verify_connection' },
  });
});

type Attachment = { id: string; name: string; mimeType: string; bytes: Buffer };
const file = (name: string, mimeType: string, bytes: Buffer): Attachment => ({
  id: randomUUID(),
  name,
  mimeType,
  bytes,
});
function step(
  id: string,
  model: string,
  capability: ExecutionStep['capability'],
  output: ExecutionStep['output'],
  overrides: Partial<ExecutionStep> = {},
): ExecutionStep {
  return {
    id,
    target: { kind: 'model', model: fixtureRef(model) },
    capability,
    output,
    instructions: 'Complete this part of the request.',
    inputs: [],
    dependsOn: [],
    summary: 'Use the compatible operation',
    ...overrides,
  };
}
async function submit(
  content: string,
  steps?: ExecutionStep[],
  attachments: Attachment[] = [],
  signal?: AbortSignal,
) {
  const requestId = randomUUID();
  if (attachments.length) {
    const form = new FormData();
    for (const attachment of attachments)
      form.append(
        'files',
        new Blob([new Uint8Array(attachment.bytes)], { type: attachment.mimeType }),
        attachment.id,
      );
    form.set(
      'metadata',
      JSON.stringify(attachments.map(({ bytes, ...item }) => ({ ...item, size: bytes.length }))),
    );
    expect(
      (await fetch(`${url}/chat/${requestId}/attachments`, { method: 'POST', headers, body: form }))
        .status,
    ).toBe(201);
  }
  if (steps) fixture.queueOperations(content, { steps }, 'Preparing your request.');
  const response = await fetch(`${url}/chat/stream`, {
    method: 'POST',
    headers: jsonHeaders,
    signal,
    body: JSON.stringify({
      requestId,
      conversationId: 'chat',
      assistantMessageId: requestId,
      messages: [{ role: 'user', content }],
      attachmentIds: attachments.map((attachment) => attachment.id),
    }),
  });
  return { requestId, response };
}
async function read(content: string, steps?: ExecutionStep[], attachments?: Attachment[]) {
  const { requestId, response } = await submit(content, steps, attachments);
  const events = [];
  for await (const event of readChatEvents(response.body!)) events.push(event);
  const assets = events.flatMap((event) => (event.type === 'artifact' ? [event.artifact] : []));
  const bytes = await Promise.all(
    assets.map(async (asset) =>
      Buffer.from(
        await (
          await fetch(`${url}/chat/${requestId}/artifacts/${asset.id}`, { headers })
        ).arrayBuffer(),
      ),
    ),
  );
  const text = events
    .filter((event) => event.type === 'delta')
    .map((event) => event.text)
    .join('');
  await fetch(`${url}/chat/${requestId}/assets`, { method: 'DELETE', headers });
  return { events, assets, bytes, text };
}
it('uses the same primary for semantic routing and synthesis and reuses image generation and editing', async () => {
  const count = fixture.received.length;
  const generation = await read('Show a foggy harbor at dawn', [
    step('image', 'gpt-image-2.6-flare', 'image', 'image'),
  ]);
  expect(generation.events.map((event) => event.type)).toContain('reset');
  expect(generation.events.at(-1)?.type).toBe('completed');
  expect(generation.bytes).toEqual([fixture.png]);
  expect(fixture.received.slice(count).map((call) => call.body.model)).toEqual(
    Array(4).fill('fixture-model'),
  );
  const requestTools = fixture.received.slice(count).map((call) => JSON.stringify(call.body.tools));
  expect(requestTools[0]).not.toContain('media_image');
  expect(requestTools[2]).toContain('media_image');

  const reference = file('reference.png', 'image/png', fixture.png);
  const edit = await read(
    'Make the lights warmer',
    [
      step('edit', 'gpt-image-2.6-flare', 'image-edit', 'image', {
        inputs: [{ kind: 'attachment', id: reference.id }],
      }),
    ],
    [reference],
  );
  expect(edit.bytes).toEqual([fixture.png]);
  expect(fixture.mediaReceived.at(-1)).toMatchObject({
    path: '/v1/images/edits',
    authorization: 'Bearer test-only-key',
  });
  expect(fixture.mediaReceived.at(-1)?.body).toContain('name="image[]"');
});
it.each([
  fixtureRef('fixture-model'),
  'gpt-image-2.6-flare',
  fixtureRef('unconfigured-image-model'),
])(
  'lets the primary correct image target %s before dispatching the configured image model',
  async (target) => {
    const snapshot = config();
    for (const model of snapshot.connections[0].models)
      model.delegate = model.id === 'gpt-image-2.6-flare';
    registry.install(snapshot);
    const prompt = `Make a panda image dancing (${target})`;
    const instructions = 'Create an image of a happy panda dancing.';
    fixture.continueWithOperations(prompt, {
      steps: [step('panda', 'gpt-image-2.6-flare', 'image', 'image', { instructions })],
    });
    const count = fixture.mediaReceived.length;
    const primaryCalls = fixture.received.length;
    const result = await read(prompt, [
      step('invalid', '', 'image', 'image', {
        target: { kind: 'model', model: target },
        instructions,
      }),
    ]);
    expect(result.events.at(-1)).toMatchObject({
      type: 'completed',
      partial: false,
      run: { primary: fixtureRef('fixture-model'), billableChildStarted: true },
    });
    expect(result.bytes).toEqual([fixture.png]);
    expect(fixture.mediaReceived).toHaveLength(count + 1);
    expect(fixture.mediaReceived.at(-1)?.path).toBe('/v1/images/generations');
    expect(JSON.parse(fixture.mediaReceived.at(-1)!.body)).toMatchObject({
      model: 'gpt-image-2.6-flare',
      prompt: instructions,
    });
    const calls = fixture.received.slice(primaryCalls);
    expect(calls.map((call) => call.body.model)).toEqual(Array(5).fill('fixture-model'));
    expect(calls[3].body.messages.at(-1)?.content).toContain('No operation started');
    expect(calls[1].body.messages.at(-1)?.content).toContain(fixtureRef('gpt-image-2.6-flare'));
    expect(
      result.events.some(
        (event) =>
          event.type === 'activity' &&
          event.activity.status === 'completed' &&
          event.activity.target.includes('gpt-image-2.6-flare'),
      ),
    ).toBe(true);
  },
);
it('waits for a corrected primary decision after a target rejection without automatically choosing a model', async () => {
  const count = fixture.mediaReceived.length;
  const result = await read('Draw a panda with an invalid target', [
    step('invalid', 'fixture-model', 'image', 'image'),
  ]);
  expect(result.events.at(-1)).toMatchObject({
    type: 'failed',
    settingsHelp: false,
    run: { billableChildStarted: false },
  });
  expect(result.text).toContain('No operation started');
  expect(fixture.mediaReceived).toHaveLength(count);
});
it('resolves selected Sunburst image operations from authenticated OpenAI capability metadata', async () => {
  const snapshot = config();
  snapshot.crossConnection = true;
  snapshot.connections[0].models.find((model) => model.id === 'gpt-image-2.6-flare')!.enabled =
    false;
  snapshot.connections.push({
    id: secondId,
    name: 'Configured images',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'image-key',
    models: [{ id: 'gpt-image-2.6-sunburst', enabled: true, delegate: true, declared: [] }],
    verified: [],
    webSearch: false,
  });
  registry.install(snapshot);
  const nativeFetch = globalThis.fetch;
  const provider = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
    if (String(input) === 'https://api.openai.com/v1/models')
      return Response.json({ data: [{ id: 'gpt-image-2.6-sunburst' }] });
    if (String(input) === 'https://api.openai.com/v1/images/generations') {
      expect(options?.headers).toMatchObject({ Authorization: 'Bearer image-key' });
      expect(JSON.parse(String(options?.body))).toMatchObject({
        model: 'gpt-image-2.6-sunburst',
        output_format: 'png',
      });
      expect(JSON.parse(String(options?.body))).not.toHaveProperty('response_format');
      return Response.json({ data: [{ b64_json: fixture.png.toString('base64') }] });
    }
    return nativeFetch(input, options);
  });
  const result = await read('Make a dancing panda using the configured image model', [
    step('panda', '', 'image', 'image', {
      target: { kind: 'model', model: `${secondId}:gpt-image-2.6-sunburst` },
    }),
  ]);
  expect(result.events.at(-1)?.type).toBe('completed');
  expect(result.bytes).toEqual([fixture.png]);
  expect(
    provider.mock.calls.filter(
      ([input]) => String(input) === 'https://api.openai.com/v1/images/generations',
    ),
  ).toHaveLength(1);
});
it('discovers one compatible image model and includes capability details for automatic routing', async () => {
  const prompt = 'Create an image of a blue heron';
  fixture.queueTool(prompt, 'find_capabilities', { query: '', ids: ['media.image'] });
  fixture.queueTool(prompt, 'load_capabilities', { ids: ['media.image'] });
  let discovered: Record<string, unknown> | undefined;
  fixture.onToolResult(prompt, (result) => {
    const value = result as { items?: { id: string; models?: unknown[]; routing?: string }[] };
    const card = value.items?.find((item) => item.id === 'media.image');
    if (card) discovered = card;
    return undefined;
  });
  const result = await read(prompt);
  expect(discovered).toMatchObject({
    routing: 'automatic',
    models: [{
      model: 'gpt-image-2.6-flare',
      connection: 'Fixture',
      capabilities: expect.arrayContaining(['image', 'image-edit']),
    }],
  });
  expect(result.events.at(-1)?.type).toBe('completed');
});
it('presents all compatible image models and does not generate until a user-selected target is invoked', async () => {
  const snapshot = config();
  snapshot.crossConnection = true;
  snapshot.connections.push({
    ...snapshot.connections[0],
    id: secondId,
    name: 'Second image account',
    apiKey: 'second-key',
  });
  registry.install(snapshot);
  const prompt = 'Draw a paper crane';
  fixture.queueTool(prompt, 'find_capabilities', { query: '', ids: ['media.image'] });
  fixture.queueTool(prompt, 'load_capabilities', { ids: ['media.image'] });
  let discovered: Record<string, unknown> | undefined;
  fixture.onToolResult(prompt, (result) => {
    const value = result as { items?: { id: string; models?: unknown[]; routing?: string }[] };
    const card = value.items?.find((item) => item.id === 'media.image');
    if (card) discovered = card;
    return undefined;
  });
  const mediaCount = fixture.mediaReceived.length;
  const result = await read(prompt);
  expect(discovered).toMatchObject({
    routing: 'user-selection-required',
    models: expect.arrayContaining([
      expect.objectContaining({ model: 'gpt-image-2.6-flare', connection: 'Fixture' }),
      expect.objectContaining({ model: 'gpt-image-2.6-flare', connection: 'Second image account' }),
    ]),
  });
  expect(result.events.at(-1)?.type).toBe('completed');
  expect(fixture.mediaReceived).toHaveLength(mediaCount);
});
it('does not offer image routing when enabled models lack the requested image capability', async () => {
  const snapshot = config();
  snapshot.connections[0].models.find((model) => model.id === 'gpt-image-2.6-flare')!.declared = ['speech'];
  snapshot.connections[0].models.find((model) => model.id === 'gpt-image-2.6-flare')!.enabled = false;
  registry.install(snapshot);
  const prompt = 'Generate a watercolor landscape';
  fixture.queueTool(prompt, 'find_capabilities', { query: '', ids: ['media.image'] });
  let unavailable: { id: string; available: boolean; reason?: string } | undefined;
  fixture.onToolResult(prompt, (result) => {
    const value = result as { items?: { id: string; available: boolean; reason?: string }[] };
    unavailable = value.items?.find((item) => item.id === 'media.image');
    return undefined;
  });
  const mediaCount = fixture.mediaReceived.length;
  const result = await read(prompt);
  expect(unavailable).toMatchObject({ id: 'media.image', available: false });
  expect(unavailable?.reason).toMatch(/supports the image operation/i);
  expect(result.events.at(-1)).toMatchObject({
    type: 'failed', problem: { code: 'CAPABILITY_UNAVAILABLE' },
  });
  expect(fixture.mediaReceived).toHaveLength(mediaCount);
});
it('runs dependent transcription, speech, and downloadable text through authorized result references', async () => {
  const recording = file('recording.wav', 'audio/wav', fixture.wav);
  const result = await read(
    'Transcribe this and make a reading and a text file',
    [
      step('transcript', 'gpt-transcribe', 'transcription', 'text', {
        inputs: [{ kind: 'attachment', id: recording.id }],
      }),
      step('audio', 'tts-1', 'speech', 'audio', {
        dependsOn: ['transcript'],
        inputs: [{ kind: 'result', stepId: 'transcript' }],
      }),
      step('file', '', 'create-file', 'file', {
        target: { kind: 'tool', tool: 'create_text_artifact', model: null },
        instructions: 'transcript.txt',
        dependsOn: ['transcript'],
        inputs: [{ kind: 'result', stepId: 'transcript' }],
      }),
    ],
    [recording],
  );
  expect(result.events.at(-1)?.type).toBe('completed');
  expect(result.assets.map((asset) => asset.mimeType)).toEqual(
    expect.arrayContaining(['text/plain', 'audio/wav']),
  );
  expect(result.bytes).toContainEqual(fixture.wav);
  expect(result.bytes).toContainEqual(Buffer.from('A transcript from the uploaded audio.'));
  expect(fixture.mediaReceived.slice(-2).map((call) => call.path)).toEqual([
    '/v1/audio/transcriptions',
    '/v1/audio/speech',
  ]);
});
it('supports Realtime speech and vision using adapter metadata', async () => {
  const attachment = file('picture.png', 'image/png', fixture.png);
  const result = await read(
    'Describe the picture and read your description out loud',
    [
      step('vision', 'test-model', 'vision', 'text', {
        inputs: [{ kind: 'attachment', id: attachment.id }],
      }),
      step('spoken', 'gpt-realtime-2.1-mini', 'speech', 'audio', {
        dependsOn: ['vision'],
        inputs: [{ kind: 'result', stepId: 'vision' }],
      }),
    ],
    [attachment],
  );
  expect(result.events.at(-1)?.type).toBe('completed');
  expect(result.bytes[0].subarray(0, 4).toString()).toBe('RIFF');
  expect(
    [...fixture.received].reverse().find((call) => call.body.model === 'test-model')?.body.tools,
  ).toBeUndefined();
  expect(fixture.voiceReceived.some((event) => event.type === 'response.create')).toBe(true);
});
it('rejects a disabled target, a cycle, and a fabricated attachment before dispatch', async () => {
  const snapshot = config();
  snapshot.connections[0].models.find((model) => model.id === 'gpt-image-2.6-flare')!.enabled =
    false;
  registry.install(snapshot);
  const count = fixture.mediaReceived.length;
  const disabled = await read('Draw the first scene', [
    step('image', 'gpt-image-2.6-flare', 'image', 'image'),
  ]);
  expect(disabled.text).toContain('supports the image operation');
  const cyclic = await read('Handle these tasks', [
    step('a', 'test-model', 'chat', 'text', { dependsOn: ['b'] }),
    step('b', 'test-model', 'chat', 'text', { dependsOn: ['a'] }),
  ]);
  expect(cyclic.text).toContain('Reference only successful execution IDs');
  const fabricated = await read('Analyze that file', [
    step('vision', 'test-model', 'vision', 'text', {
      inputs: [{ kind: 'attachment', id: randomUUID() }],
    }),
  ]);
  expect(fabricated.text).toContain('outside this turn');
  expect(fixture.mediaReceived).toHaveLength(count);
});
it('dispatches parallel steps, aborts both on disconnect, and never substitutes a failed image model', async () => {
  const controller = new AbortController();
  const count = fixture.mediaReceived.length;
  const cancelled = fixture.cancelled;
  const { response } = await submit(
    'Make a diptych',
    [
      step('one', 'gpt-image-2.6-flare', 'image', 'image', { instructions: '[slow] left panel' }),
      step('two', 'gpt-image-2.6-flare', 'image', 'image', { instructions: '[slow] right panel' }),
    ],
    [],
    controller.signal,
  );
  await vi.waitFor(() => expect(fixture.mediaReceived).toHaveLength(count + 2));
  controller.abort();
  await response.body?.cancel().catch(() => undefined);
  await vi.waitFor(() => expect(fixture.cancelled).toBeGreaterThanOrEqual(cancelled + 2));
  const result = await read('Produce a detailed image', [
    step('image', 'gpt-image-2.6-flare', 'image', 'image', {
      instructions: '[fail] Test error redaction.',
    }),
  ]);
  expect(result.events.at(-1)).toMatchObject({
    type: 'failed',
    run: { billableChildStarted: true },
  });
  expect(JSON.stringify(result.events)).not.toContain('secret-response-text');
  expect(fixture.mediaReceived).toHaveLength(count + 3);
});
it('deduplicates equivalent operations and reports a missing capability without dispatch', async () => {
  const count = fixture.mediaReceived.length;
  const deduplicated = await read('Produce one image', [
    step('first', 'gpt-image-2.6-flare', 'image', 'image'),
    step('duplicate', 'gpt-image-2.6-flare', 'image', 'image'),
  ]);
  expect(deduplicated.events.at(-1)).toMatchObject({ type: 'completed', partial: true });
  expect(deduplicated.assets).toHaveLength(1);
  expect(fixture.mediaReceived).toHaveLength(count + 1);

  const snapshot = config();
  snapshot.connections[0].models.find((model) => model.id === 'gpt-image-2.6-flare')!.enabled =
    false;
  registry.install(snapshot);
  fixture.queueTool('Show a city', 'find_capabilities', { query: 'image', ids: ['media.image'] });
  const unavailable = await read('Show a city');
  expect(unavailable.events.at(-1)).toMatchObject({ type: 'failed', settingsHelp: true });
  expect(unavailable.text).toContain('supports the image operation');
  expect(fixture.mediaReceived).toHaveLength(count + 1);
});
it('blocks a model-requested replacement after a failed provider operation', async () => {
  const snapshot = config();
  snapshot.crossConnection = true;
  snapshot.connections.push({
    ...snapshot.connections[0],
    id: secondId,
    name: 'Second',
    apiKey: 'second-key',
  });
  registry.install(snapshot);
  const prompt = 'Design a coastal illustration';
  fixture.continueWithOperations(prompt, {
    steps: [
      step('replacement', 'gpt-image-2.6-flare', 'image', 'image', {
        target: { kind: 'model', model: `${secondId}:gpt-image-2.6-flare` },
      }),
    ],
  });
  const count = fixture.mediaReceived.length;
  const result = await read(prompt, [
    step('original', 'gpt-image-2.6-flare', 'image', 'image', {
      instructions: '[fail] illustration',
    }),
  ]);
  expect(result.events.at(-1)).toMatchObject({ type: 'failed' });
  expect(result.text).toContain('That capability already failed');
  expect(fixture.mediaReceived).toHaveLength(count + 1);
});
it('reads a native text attachment and prevents its contents from crossing connections in a later step', async () => {
  const snapshot = config();
  snapshot.crossConnection = true;
  snapshot.connections.push({
    ...snapshot.connections[0],
    id: secondId,
    name: 'Second',
    apiKey: 'second-key',
  });
  registry.install(snapshot);
  const prompt = 'Read the note and consider the next action';
  const attachment = file('notes.txt', 'text/plain', Buffer.from('Private attachment contents'));
  fixture.continueWithOperations(prompt, {
    steps: [
      step('share', 'test-model', 'chat', 'text', {
        target: { kind: 'model', model: `${secondId}:test-model` },
        instructions: 'Summarize Private attachment contents.',
      }),
    ],
  });
  const count = fixture.received.length;
  const result = await read(
    prompt,
    [
      step('read', '', 'read-file', 'text', {
        target: { kind: 'tool', tool: 'read_attachment', model: null },
        inputs: [{ kind: 'attachment', id: attachment.id }],
      }),
    ],
    [attachment],
  );
  expect(result.text).toContain('restrict attachment transfer');
  expect(
    fixture.received
      .slice(count)
      .every((request) => request.authorization === 'Bearer test-only-key'),
  ).toBe(true);
  expect(fixture.received.slice(count)[3]?.body.messages.at(-1)?.content).toContain(
    'Private attachment contents',
  );
});

it('isolates duplicate provider model IDs by connection and enforces cross-connection attachment policy', async () => {
  const snapshot = config();
  snapshot.crossConnection = true;
  snapshot.connections.push({
    ...snapshot.connections[0],
    id: secondId,
    name: 'Second',
    apiKey: 'second-key',
  });
  registry.install(snapshot);
  const delegate = { kind: 'model' as const, model: `${secondId}:test-model` };
  await read('Get a second opinion', [
    step('other', 'test-model', 'chat', 'text', { target: delegate }),
  ]);
  expect(
    [...fixture.received].reverse().find((call) => call.body.model === 'test-model')?.authorization,
  ).toBe('Bearer second-key');
  const attachment = file('picture.png', 'image/png', fixture.png);
  const result = await read(
    'Describe this on the other connection',
    [
      step('vision', 'test-model', 'vision', 'text', {
        target: delegate,
        inputs: [{ kind: 'attachment', id: attachment.id }],
      }),
    ],
    [attachment],
  );
  expect(result.text).toContain('restrict attachment transfer');
  const call = [...fixture.received].reverse().find((call) => call.body.model === 'test-model');
  expect(call?.body.messages).toHaveLength(2);
});
it('requires an explicit image operation and transport for an ID-only provider catalog', async () => {
  const snapshot = config();
  snapshot.crossConnection = true;
  const unsupportedImageModel = 'fixture-unknown-image-model';
  snapshot.connections.push({
    id: secondId,
    name: 'OpenAI images',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'image-fixture-key',
    verified: [],
    webSearch: false,
    models: [{ id: unsupportedImageModel, enabled: true, delegate: true, declared: [] }],
  });
  registry.install(snapshot);
  const nativeFetch = globalThis.fetch;
  const provider = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
    if (String(input) === 'https://api.openai.com/v1/models')
      return Response.json({ data: [{ id: unsupportedImageModel }] });
    if (String(input) === 'https://api.openai.com/v1/images/generations') {
      expect(JSON.parse(String(options?.body))).toMatchObject({
        model: unsupportedImageModel,
        output_format: 'png',
        n: 1,
      });
      return Response.json({ data: [{ b64_json: fixture.png.toString('base64') }] });
    }
    return nativeFetch(input, options);
  });

  const operations = [
    step('panorama', '', 'image', 'image', {
      target: { kind: 'model', model: `${secondId}:${unsupportedImageModel}` },
    }),
  ];
  const unavailable = await read('Create a panorama from the ID listing', operations);
  expect(unavailable.events.at(-1)).toMatchObject({
    type: 'failed', problem: { code: 'CAPABILITY_UNAVAILABLE' },
  });
  snapshot.connections[1].models[0].declared = ['image'];
  snapshot.connections[1].models[0].transport = 'inline-png';
  registry.install(snapshot);
  const result = await read('Create a detailed panorama', operations);

  expect(result.events.at(-1)).toMatchObject({ type: 'completed' });
  expect(result.bytes).toEqual([fixture.png]);
  expect(
    provider.mock.calls.filter(
      ([input]) => String(input) === 'https://api.openai.com/v1/images/generations',
    ),
  ).toHaveLength(1);
});
it('does not send a query to a legacy hosted search model', async () => {
  const snapshot = config();
  snapshot.crossConnection = true;
  snapshot.connections.push({
    id: secondId,
    name: 'Legacy OpenAI research',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'search-key',
    verified: [],
    webSearch: true,
    models: [{ id: 'gpt-6-luna', enabled: true, delegate: true, declared: [] }],
  });
  registry.install(snapshot);
  const nativeFetch = globalThis.fetch;
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
    if (String(input) === 'https://api.openai.com/v1/models')
      return Response.json({ data: [{ id: 'gpt-6-luna' }] });
    if (String(input) === 'https://api.openai.com/v1/responses')
      throw new Error('Legacy hosted search was called.');
    return nativeFetch(input, options);
  });
  const result = await read('Find information about electric cars', [
    step('research', '', 'web-search', 'sources', {
      target: { kind: 'tool', tool: 'web_search', model: `${secondId}:gpt-6-luna` },
      instructions: 'Compare electric cars.',
    }),
  ]);
  expect(
    fetch.mock.calls.some(([input]) => String(input) === 'https://api.openai.com/v1/responses'),
  ).toBe(false);
  expect(result.events.at(-1)).toMatchObject({
    type: 'failed',
    error: expect.stringContaining('Web & Browser'),
  });
});
it('routes client-delegated GPT-Live requests once through the same primary and returns the spoken result', async () => {
  const ws = new WebSocket(url.replace('http:', 'ws:') + '/voice', { headers });
  const events: Record<string, unknown>[] = [];
  const count = fixture.received.length;
  ws.on('message', (data) => events.push(JSON.parse(data.toString())));
  try {
    await new Promise<void>((resolve, reject) => {
      ws.on('open', resolve);
      ws.on('error', reject);
    });
    ws.send(
      JSON.stringify({
        type: 'start',
        sessionId: 'live',
        conversationId: 'voice',
        assistantMessageId: 'assistant',
        messages: [{ role: 'user', content: 'Earlier context' }],
      }),
    );
    await vi.waitFor(() => expect(events.some((event) => event.type === 'ready')).toBe(true));
    ws.send(JSON.stringify({ type: 'audio', audio: Buffer.alloc(960).toString('base64') }));
    await vi.waitFor(() =>
      expect(
        [...fixture.voiceReceived]
          .reverse()
          .find((event) => event.type === 'session.commentary.append'),
      ).toMatchObject({
        delegation_id: 'fixture-delegation',
        content: expect.stringContaining('test provider'),
      }),
    );
    expect(fixture.received.slice(count)).toHaveLength(1);
    expect(fixture.received.at(-1)?.body).toMatchObject({
      model: 'fixture-model',
      messages: expect.arrayContaining([{ role: 'user', content: 'Hello from my microphone.' }]),
    });
    expect(
      [...fixture.voiceReceived].reverse().find((event) => event.type === 'session.start'),
    ).toMatchObject({ session: { store: false, delegation: { type: 'client' } } });
    ws.send(JSON.stringify({ type: 'mute', muted: true }));
    await vi.waitFor(() =>
      expect(fixture.voiceReceived.some((event) => event.type === 'session.input_audio.mute')).toBe(
        true,
      ),
    );
    ws.send(JSON.stringify({ type: 'end' }));
    await vi.waitFor(() => expect(events.some((event) => event.type === 'ended')).toBe(true));
  } finally {
    ws.terminate();
  }
  const unauthorized = new WebSocket(url.replace('http:', 'ws:') + '/voice');
  await new Promise<void>((resolve) => unauthorized.on('error', () => resolve()));
  unauthorized.terminate();
});
