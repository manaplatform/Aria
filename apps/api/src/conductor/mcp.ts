import type { JSONSchema7 } from 'ai';
import { z } from 'zod';
import {
  mcpJsonObject, mcpCapabilityId, sourceSchema, type CapabilityHostRequest, type ChatRequest, type McpCard, type McpDefinition, type McpHostResult,
} from '@aria/shared';
import { ToolError, type CapabilityHost } from './capability-host';
import type { ResolvedModel } from '../providers/model-registry.service';
import type { StepValue, ToolContext, ToolDescriptor } from './tool-registry';

type Command = Extract<CapabilityHostRequest, { type: 'mcp' }>['command'];
export type McpDescriptor = ToolDescriptor & {
  mcp: { server: string; input: JSONSchema7; output?: Record<string, unknown> | boolean };
};

const result = z.strictObject({
  text: z.string(), data: mcpJsonObject, privateContent: z.boolean(),
  references: z.array(sourceSchema).max(1).optional(),
});

export class McpTurn {
  private readonly cards = new Map<string, McpCard>();
  private readonly issues = new Map<string, string>();
  private summaries: McpHostResult['servers'] = [];

  constructor(
    private readonly host: CapabilityHost,
    private readonly context: ToolContext,
    private readonly request: ChatRequest,
    private readonly voiceSessionId?: string,
    private readonly delegated?: { id: string; model: ResolvedModel },
  ) {}

  active() {
    return this.host.current.mcp && !this.context.temporary && !this.context.memoryPrivate &&
      !this.context.connectorPrivate && (!this.context.privateContent || Boolean(this.context.mcpPrivate)) &&
      (!this.context.proactive || Boolean(this.context.proactive.scope.mcp?.length)) &&
      Boolean(this.context.runtime || this.voiceSessionId);
  }

  private command(command: Command, signal: AbortSignal, progress?: (event: 'approval' | 'dispatch') => void) {
    const { requestId, conversationId, assistantMessageId } = this.request;
    const primary = this.delegated?.model ?? this.context.registry.primary;
    return this.host.mcp({
      type: 'mcp', command, requestId, conversationId, assistantMessageId, delegate: this.delegated?.id,
      revision: this.host.current.revision, voiceSessionId: this.voiceSessionId,
      actor: { connectionId: primary.connection.id, model: primary.id, endpoint: primary.connection.baseUrl },
    }, signal, progress);
  }

  async discover(signal: AbortSignal, query?: string, ids?: string[]) {
    if (!this.active()) return [];
    let offset = 0;
    const mcpIds = ids?.filter((id) => mcpCapabilityId.safeParse(id).success);
    const cards = new Map<string, McpCard>();
    this.issues.clear();
    try {
      do {
        const page = await this.command({ action: 'catalog', offset, ...(query && { query }), ...(mcpIds?.length && { ids: mcpIds }) }, signal);
        this.summaries = page.servers ?? [];
        for (const card of page.cards ?? []) cards.set(card.id, card);
        for (const issue of page.issues ?? []) this.issues.set(issue.server, issue.status);
        offset = page.nextOffset ?? 0;
      } while (offset > 0 && offset <= 16384);
      for (const card of cards.values()) this.cards.set(card.id, card);
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof ToolError)) throw error;
      this.issues.set('MCP', error.message);
    }
    return [...cards.values()];
  }

  servers() { return this.summaries; }

  problems() { return [...this.issues].slice(0, 8).map(([server, status]) => ({ server, status })); }

  async load(id: string, signal: AbortSignal): Promise<McpDescriptor | undefined> {
    const card = this.cards.get(id);
    if (!card || !this.active()) return;
    const response = await this.command({ action: 'definition', capability: id, version: card.revision }, signal);
    if (!response.definition || response.definition.id !== id || response.definition.revision !== card.revision)
      throw new ToolError('INVALID_REFERENCE', 'Discover the current MCP definition.');
    return this.descriptor(response.definition);
  }

  private descriptor(definition: McpDefinition): McpDescriptor {
    const { id, revision, server, serverName, name, description, effect, timeoutMs } = definition;
    const managedProgram = definition.programmatic && effect === 'read' && Boolean(this.context.runtime) && !this.voiceSessionId && !this.delegated;
    return {
      id, name: `${serverName} / ${name}`.slice(0, 200), description: description || `Use ${name} on ${serverName}.`,
      version: revision, provenance: 'mcp', input: mcpJsonObject, outputSchema: result,
      capability: id, output: 'text', effect, permission: 'MCP server, tool and model authorization',
      dependency: 'local', hostJournal: true, requiredModelCapabilities: ['tools'], timeoutMs,
      deferred: true, modes: managedProgram ? ['direct', 'programmatic'] : ['direct'],
      programmaticEligible: managedProgram,
      ...(managedProgram && { program: { backends: ['managed'], scope: 'public', parallel: false, retry: 'never' } }),
      repeatable: effect === 'read', parallelRead: false, artifacts: false, citations: false, settingsSection: 'MCP Servers',
      available: () => Boolean(this.active() && (!this.context.mcpPrivate || this.context.mcpPrivate === server) && this.cards.get(id)?.revision === revision),
      mcp: { server, input: definition.inputSchema as JSONSchema7, output: definition.outputSchema },
      execute: async (raw, invocation): Promise<StepValue> => {
        const reply = await this.command({
          action: 'invoke', capability: id, version: revision, args: mcpJsonObject.parse(raw),
          step: invocation.step.id, call: invocation.callId, program: invocation.programId,
        }, invocation.signal, (event) => {
          if (event === 'approval') invocation.approval();
          else invocation.browserProgress('network');
        }).catch((error: unknown) => {
          if (error instanceof ToolError && ['CAPABILITY_UNAVAILABLE', 'INVALID_REFERENCE', 'PERMISSION_DENIED'].includes(error.code))
            this.cards.delete(id);
          throw error;
        });
        const value = reply.result;
        if (!value) throw new ToolError('EXECUTION_FAILED', 'The MCP server returned no result.');
        if (value.private) this.context.mcpPrivate = value.serverId;
        return {
          text: value.text, privateContent: value.private,
          ...(value.source && { references: [{ url: value.source, title: value.server, provenance: 'connector' as const,
            evidenceStatus: 'metadata' as const }] }),
          data: {
            server: value.server, ...(effect === 'consequential' && { effectStatus: 'server_reported' }), ...(value.source && { source: value.source }),
            ...(value.structured !== undefined && { structured: value.structured }),
          },
        };
      },
    };
  }
}
