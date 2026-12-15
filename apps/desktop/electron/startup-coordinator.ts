import type { StartupHealth, StartupComponent, StartupState } from '@aria/shared';

type Check = () => Promise<StartupState>;
type Component = 'chat' | 'memory' | 'tools' | 'mcp' | 'github';

/** Coordinates optional checks without making them prerequisites for opening the window. */
export class StartupCoordinator {
  private readonly abort = new AbortController();
  private readonly pending = new Map<Component, Promise<void>>();
  private readonly states: Record<Component, StartupComponent> = {
    chat: { state: 'pending' }, memory: { state: 'pending' },
    tools: { state: 'pending' }, mcp: { state: 'pending' }, github: { state: 'pending' },
  };
  private generation = 0;

  constructor(private readonly checks: Record<Component, Check>,
    private readonly changed: (health: StartupHealth) => void = () => undefined) {}

  snapshot(): StartupHealth {
    const components = structuredClone(this.states);
    const values = Object.values(components).map((item) => item.state);
    const state: StartupState = values.includes('failed') && components.chat.state === 'failed' ? 'failed'
      : values.some((item) => item === 'pending' || item === 'initializing') ? 'initializing'
        : values.some((item) => item === 'failed' || item === 'degraded' || item === 'needs_attention') ? 'degraded' : 'ready';
    return { generation: this.generation, state, components };
  }

  private publish() { this.generation++; this.changed(this.snapshot()); }

  run(component: Component): Promise<void> {
    const pending = this.pending.get(component);
    if (pending) return pending;
    if (this.abort.signal.aborted) return Promise.resolve();
    this.states[component] = { state: 'initializing' };
    this.publish();
    const check = Promise.resolve().then(() => {
      this.abort.signal.throwIfAborted();
      return this.checks[component]();
    });
    const operation = (async () => {
      try {
        const state = await Promise.race([
          check,
          new Promise<never>((_, reject) => {
            const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(90_000)]);
            signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
          }),
        ]);
        if (!this.abort.signal.aborted) this.states[component] = { state, checkedAt: Date.now() };
      } catch {
        if (!this.abort.signal.aborted) this.states[component] = { state: 'failed', checkedAt: Date.now(), reason: 'The check could not complete. Retry from Settings.' };
      } finally {
        if (!this.abort.signal.aborted) this.publish();
      }
    })();
    this.pending.set(component, operation);
    // A timed-out check may still own a process or connection. Do not start a
    // second one until the original operation has actually settled.
    void check.then(() => this.pending.delete(component), () => this.pending.delete(component));
    return operation;
  }

  async start() {
    void this.run('memory');
    await this.run('chat');
    if (!this.abort.signal.aborted) await Promise.all([this.run('tools'), this.run('mcp'), this.run('github')]);
  }

  async refresh() { await Promise.all([this.run('tools'), this.run('mcp'), this.run('github')]); }
  async retryFailed() {
    const failed = (Object.keys(this.states) as Component[]).filter((key) =>
      ['failed', 'degraded'].includes(this.states[key].state));
    await Promise.all(failed.map((key) => this.run(key)));
  }
  close() { this.abort.abort(); }
}
