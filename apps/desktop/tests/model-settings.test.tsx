import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  emptyRegistryPolicy,
  modelReference,
  type DesktopBridge,
  type DiscoveredModel,
  type RegistrySettings,
} from '@aria/shared';
import ModelSettings from '../src/components/settings/pages/ModelSettings';
import ProviderSettings from '../src/components/settings/pages/ProviderSettings';
import { useChatStore } from '../src/stores/chatStore';
import { useProviderStore } from '../src/stores/providerStore';

const connectionId = '10000000-0000-4000-8000-000000000001';
const settings: RegistrySettings = {
  ...emptyRegistryPolicy,
  revision: 'original',
  encryptionAvailable: true,
  environmentImportAvailable: false,
  connections: [
    {
      id: connectionId,
      name: 'Fixture',
      baseUrl: 'https://compatible.example/v1',
      keyConfigured: true,
      models: [],
      webSearch: false,
      verified: [],
    },
  ],
};
beforeEach(() => {
  useProviderStore.setState({ settings: null, loading: false, error: '', catalogs: {} });
  useChatStore.setState({ status: { state: 'ready', configured: false, model: '' } });
  window.aria = {
    registrySettings: vi.fn().mockResolvedValue(settings),
    discoverModels: vi
      .fn()
      .mockResolvedValue([
        { id: 'fetched-chat', capabilities: ['chat', 'tools'], source: 'provider' },
      ]),
    saveRegistry: vi.fn().mockResolvedValue({ ...settings, revision: 'saved' }),
    verifyModel: vi.fn().mockResolvedValue(undefined),
  } as unknown as DesktopBridge;
});
afterEach(() => {
  delete window.aria;
});

it('sends draft credentials only through the provider bridge and clears the input after saving', async () => {
  const user = userEvent.setup();
  render(<ProviderSettings />);
  await user.type(await screen.findByLabelText('API key'), 'unsaved-secret');
  await user.click(screen.getByRole('button', { name: 'Discover models' }));
  expect(window.aria!.discoverModels).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'unsaved-secret' }));
  await user.click(screen.getByRole('button', { name: 'Save providers' }));
  await waitFor(() => expect(window.aria!.saveRegistry).toHaveBeenCalledWith(expect.objectContaining({
    connections: [expect.objectContaining({ apiKey: 'unsaved-secret' })],
  })));
  expect(screen.getByLabelText('API key')).toHaveValue('');
});
it('selects only enabled discovered primary models on the models page', async () => {
  const user = userEvent.setup();
  render(<ModelSettings />);
  await user.click(await screen.findByRole('button', { name: 'Discover models' }));
  expect(screen.queryByRole('option', { name: 'Fixture · fetched-chat' })).toBeNull();
  await user.click(await screen.findByRole('checkbox', { name: 'Enable fetched-chat' }));
  await user.selectOptions(screen.getByRole('combobox', { name: 'Primary model' }), modelReference(connectionId, 'fetched-chat'));
  await user.click(screen.getByRole('button', { name: 'Save AI Models' }));
  await waitFor(() => expect(window.aria!.saveRegistry).toHaveBeenCalledWith(expect.objectContaining({
    primary: modelReference(connectionId, 'fetched-chat'),
    connections: [expect.objectContaining({ models: [expect.objectContaining({ id: 'fetched-chat', enabled: true })] })],
  })));
});
it('invalidates discovery when connection inputs change and ignores a late response', async () => {
  let complete!: (models: DiscoveredModel[]) => void;
  window.aria!.discoverModels = vi.fn(
    () =>
      new Promise<DiscoveredModel[]>((resolve) => {
        complete = resolve;
      }),
  );
  const user = userEvent.setup();
  render(<ProviderSettings />);
  await user.type(await screen.findByLabelText('API key'), 'old-key');
  await user.click(screen.getByRole('button', { name: 'Discover models' }));
  await user.type(screen.getByLabelText('Provider endpoint'), '/different');
  await act(async () =>
    complete([{ id: 'stale-model', capabilities: ['chat', 'tools'], source: 'provider' }]),
  );
  expect(screen.queryByText('stale-model')).toBeNull();
});
it('does not allow an unknown-capability model to become primary', async () => {
  window.aria!.discoverModels = vi
    .fn()
    .mockResolvedValue([{ id: 'unknown', capabilities: [], source: 'unknown' }]);
  const user = userEvent.setup();
  render(<ModelSettings />);
  await user.click(await screen.findByRole('button', { name: 'Discover models' }));
  expect(await screen.findByText('Unknown capabilities')).toBeVisible();
  await user.click(screen.getByRole('checkbox', { name: 'Enable unknown' }));
  expect(screen.queryByRole('option', { name: 'Fixture · unknown' })).toBeNull();
});
it('shows documented capabilities and distinguishes known unsupported operations from unknown models', async () => {
  window.aria!.discoverModels = vi.fn().mockResolvedValue([
    {
      id: 'gpt-image-2.6-sunburst',
      capabilities: ['image', 'image-edit'],
      source: 'documentation',
    },
    { id: 'text-embedding-3-large', capabilities: ['embeddings'], source: 'documentation' },
    { id: 'omni-moderation-latest', capabilities: [], source: 'documentation' },
  ]);
  const user = userEvent.setup();
  render(<ModelSettings />);
  await user.click(await screen.findByRole('button', { name: 'Discover models' }));

  expect(await screen.findByText('Image generation · Image editing')).toBeVisible();
  expect(screen.getByText('Embeddings', { exact: true })).toBeVisible();
  expect(screen.getByText('No supported Aria operations')).toBeVisible();
  expect(screen.queryByText('Unknown capabilities')).toBeNull();
  expect(screen.queryByText('Provider catalog lists only the ID')).toBeNull();
  await user.click(screen.getByRole('checkbox', { name: 'Enable text-embedding-3-large' }));
  expect(screen.queryByRole('option', { name: 'Fixture · text-embedding-3-large' })).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Save AI Models' }));
  expect(window.aria!.saveRegistry).toHaveBeenCalledWith(expect.objectContaining({
    connections: [expect.objectContaining({
      models: [expect.objectContaining({
        id: 'text-embedding-3-large',
        enabled: true,
        declared: [],
      })],
    })],
  }));
});
