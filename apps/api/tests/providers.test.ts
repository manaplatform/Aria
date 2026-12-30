import { afterEach, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';

const { ProvidersService } = createRequire(import.meta.url)(
  '../dist/providers/providers.service.js',
) as typeof import('../src/providers/providers.service');

afterEach(() => vi.restoreAllMocks());

async function discover(items: Record<string, unknown>[], baseUrl = 'https://api.openai.com/v1') {
  const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ data: items }));
  const models = await new ProvidersService().discover({
    provider: 'openai',
    baseUrl,
    apiKey: 'fixture-key',
  });
  expect(fetcher).toHaveBeenCalledOnce();
  return new Map(models.map((model) => [model.id, model]));
}

it('recognizes current image models and published snapshots from an ID-only OpenAI catalog', async () => {
  const ids = [
    'gpt-image-2.6-sunburst',
    'gpt-image-2.5-flare',
    'gpt-image-2.5-sunburst-2026-09-08',
  ];
  const models = await discover(ids.map((id) => ({ id })));
  expect(models.size).toBe(ids.length);
  for (const id of ids) {
    expect(models.get(id)).toMatchObject({
      id,
      source: 'documentation',
      capabilities: ['image', 'image-edit'],
      transport: 'inline-png',
    });
  }
});

it('recognizes documented text aliases and snapshots with the correct context limit', async () => {
  const models = await discover([{ id: 'gpt-5.6-luna' }, { id: 'gpt-5.5-2026-04-23' }]);
  for (const model of models.values()) {
    expect(model).toMatchObject({
      source: 'documentation',
      capabilities: ['chat', 'tools', 'vision', 'web-search'],
      contextTokens: 1_050_000,
    });
  }
});

it('resolves speech transport and voices for documented audio variants and snapshots', async () => {
  const models = await discover([{ id: 'gpt-realtime-2.1' }, { id: 'gpt-4o-mini-tts-2025-12-15' }]);
  expect(models.get('gpt-realtime-2.1')).toMatchObject({
    capabilities: ['speech'],
    transport: 'realtime',
  });
  expect(models.get('gpt-4o-mini-tts-2025-12-15')).toMatchObject({
    capabilities: ['speech'],
    transport: 'speech-api',
  });
  for (const model of models.values()) expect(model.voices?.length).toBeGreaterThan(0);
});

it('recognizes documented embeddings and keeps moderation models unavailable', async () => {
  const ids = ['text-embedding-3-large', 'omni-moderation-latest'];
  const models = await discover(ids.map((id) => ({ id })));
  expect(models.get('text-embedding-3-large')).toMatchObject({
    source: 'documentation', capabilities: ['embeddings'],
  });
  expect(models.get('omni-moderation-latest')).toMatchObject({
    source: 'documentation', capabilities: [],
  });
});

it('keeps undocumented model IDs unknown instead of inferring capabilities from their spelling', async () => {
  const ids = ['gpt-image-2.6-sunburst-2099-01-01', 'gpt-unknown-model', 'private-deployment'];
  const models = await discover(ids.map((id) => ({ id })));
  for (const id of ids) expect(models.get(id)).toEqual({ id, source: 'unknown', capabilities: [] });
});

it('requires provider evidence for compatible endpoints even when they reuse an OpenAI model ID', async () => {
  const id = 'gpt-image-2.6-sunburst';
  const models = await discover([{ id }], 'https://compatible.example/v1');
  expect(models.get(id)).toEqual({ id, source: 'unknown', capabilities: [] });
});

it('keeps provider capabilities authoritative without inferring omitted transports', async () => {
  const models = await discover([
    { id: 'gpt-image-2.6-sunburst', capabilities: ['image'] },
    { id: 'gpt-realtime-2.1', capabilities: ['speech'], voices: ['cedar'] },
    { id: 'gpt-5.6-luna', capabilities: ['chat'], contextTokens: 4096 },
  ]);
  expect(models.get('gpt-image-2.6-sunburst')).toMatchObject({
    source: 'provider',
    capabilities: ['image'],
  });
  expect(models.get('gpt-realtime-2.1')).toMatchObject({
    source: 'provider',
    capabilities: ['speech'],
    voices: ['cedar'],
  });
  expect(models.get('gpt-5.6-luna')).toMatchObject({
    source: 'provider',
    capabilities: ['chat'],
    contextTokens: 4096,
  });
  expect(models.get('gpt-image-2.6-sunburst')?.transport).toBeUndefined();
  expect(models.get('gpt-realtime-2.1')?.transport).toBeUndefined();
});

it('honors an explicitly empty provider capability list', async () => {
  const model = (await discover([{ id: 'gpt-6-luna', capabilities: [] }])).get('gpt-6-luna');
  expect(model).toMatchObject({ source: 'provider', capabilities: [] });
});

it('refreshes cached catalogs explicitly while retaining the last verified snapshot on failure', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ data: [{ id: 'verified-model', capabilities: ['chat', 'tools'], contextTokens: 8192 }] }))
    .mockRejectedValueOnce(new Error('temporary provider outage'));
  const service = new ProvidersService();
  const connection = { provider: 'openai' as const, baseUrl: 'https://api.openai.com/v1', apiKey: 'fixture' };

  const initial = await service.discover(connection);
  await expect(service.discover(connection, true)).rejects.toThrow();
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(await service.discover(connection)).toEqual(initial);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('replaces the cached catalog with newly verified provider metadata on refresh', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ data: [{ id: 'changing-model', capabilities: ['chat'] }] }))
    .mockResolvedValueOnce(Response.json({ data: [{ id: 'changing-model', capabilities: ['chat', 'tools'], contextTokens: 16384 }] }));
  const service = new ProvidersService();
  const connection = { provider: 'openai' as const, baseUrl: 'https://api.openai.com/v1', apiKey: 'fixture' };

  expect(await service.discover(connection)).toMatchObject([
    { id: 'changing-model', capabilities: ['chat'], source: 'provider' },
  ]);
  const refreshed = await service.discover(connection, true);
  expect(refreshed).toMatchObject([
    { id: 'changing-model', capabilities: ['chat', 'tools'], contextTokens: 16384, source: 'provider' },
  ]);
  expect(await service.discover(connection)).toEqual(refreshed);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('invalidates cached catalogs when endpoint or credentials change', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    return Response.json({ data: [{ id: url.includes('other.example') ? 'other' : 'original' }] });
  });
  const service = new ProvidersService();
  const connection = { provider: 'openai' as const, baseUrl: 'https://api.openai.com/v1', apiKey: 'first' };

  expect((await service.discover(connection)).map(({ id }) => id)).toEqual(['original']);
  expect((await service.discover({ ...connection, apiKey: 'second' })).map(({ id }) => id)).toEqual(['original']);
  expect((await service.discover({ ...connection, baseUrl: 'https://other.example/v1' })).map(({ id }) => id)).toEqual(['other']);
  expect(fetcher).toHaveBeenCalledTimes(3);
});
