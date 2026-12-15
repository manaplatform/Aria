// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { StartupCoordinator } from '../electron/startup-coordinator';

describe('startup coordinator', () => {
  it('deduplicates checks and isolates optional failures from chat readiness', async () => {
    const chat = vi.fn(async () => 'ready' as const);
    const memory = vi.fn(async () => 'degraded' as const);
    const tools = vi.fn(async () => 'ready' as const);
    const mcp = vi.fn(async () => 'failed' as const);
    const coordinator = new StartupCoordinator({ chat, memory, tools, mcp, github: async () => 'disabled' });
    await Promise.all([coordinator.start(), coordinator.start()]);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(mcp).toHaveBeenCalledTimes(1);
    expect(coordinator.snapshot()).toMatchObject({ state: 'degraded', components: { chat: { state: 'ready' } } });
    coordinator.close();
  });

  it('does not publish a late result after shutdown', async () => {
    let finish!: (state: 'ready') => void;
    const blocked = () => new Promise<'ready'>((resolve) => { finish = resolve; });
    const ready = async () => 'ready' as const;
    const coordinator = new StartupCoordinator({ chat: blocked, memory: ready, tools: ready, mcp: ready, github: ready });
    const pending = coordinator.start();
    await Promise.resolve();
    coordinator.close();
    finish('ready');
    await pending;
    expect(coordinator.snapshot().components.chat.state).toBe('initializing');
  });

  it('does not hold MCP discovery behind a slow memory worker', async () => {
    let finish!: (state: 'ready') => void;
    const memory = () => new Promise<'ready'>((resolve) => { finish = resolve; });
    const ready = async () => 'ready' as const;
    const mcp = vi.fn(ready);
    const coordinator = new StartupCoordinator({ chat: ready, memory, tools: ready, mcp, github: ready });
    const pending = coordinator.start();
    await vi.waitFor(() => expect(mcp).toHaveBeenCalledTimes(1));
    finish('ready');
    await pending;
    coordinator.close();
  });
});
