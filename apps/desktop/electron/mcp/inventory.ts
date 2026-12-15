import { z } from 'zod';
import { mcpDefinition, type McpDefinition } from '@aria/shared';
import { type Client, UriTemplate } from '@modelcontextprotocol/client';
import type { ValidateFunction } from 'ajv';
import { digest } from '../runtime/store';
import { compileMcpSchema, inspectMcpSchema } from './schema';
import type { SavedMcpServer } from './store';

export type Entry = {
  definition: McpDefinition;
  remoteName: string;
  input?: ValidateFunction;
  output?: ValidateFunction;
};

const emptySchema = { type: 'object', additionalProperties: false };

type RemoteEntry = {
  name: string;
  label?: string;
  description?: string;
  kind: McpDefinition['kind'];
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown> | boolean;
};

function entry(server: SavedMcpServer, identity: string, item: RemoteEntry) {
  const prefix = item.kind === 'tool' ? 't' : item.kind === 'prompt' ? 'p' : 'r';
  const id = 'mcp.' + prefix + digest(JSON.stringify([server.id, item.kind, item.name])).slice(0, 48);
  const inputSchema = item.inputSchema ?? emptySchema;
  const outputSchema = item.outputSchema;
  const revision = digest(JSON.stringify([server.revision, identity, item.name, item.description, item.label, inputSchema, outputSchema]));
  const definition = mcpDefinition.parse({
    id, revision, kind: item.kind, name: (item.label || item.name).slice(0, 200),
    server: server.id, serverName: server.config.name, description: item.description?.slice(0, 1000) ?? '',
    effect: 'consequential', programmatic: false, timeoutMs: server.config.timeoutMs, inputSchema, outputSchema,
  });
  inspectMcpSchema(inputSchema);
  if (outputSchema !== undefined) inspectMcpSchema(outputSchema);
  return { definition, remoteName: item.name };
}

export function validateDefinition(entry: Entry) {
  if (entry.input) return entry.input;
  if (entry.definition.outputSchema !== undefined) entry.output = compileMcpSchema(entry.definition.outputSchema);
  return entry.input = compileMcpSchema(entry.definition.inputSchema);
}

async function pages<T>(list: (cursor?: string) => Promise<{ items: T[]; nextCursor?: string }>) {
  const items: T[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await list(cursor);
    items.push(...page.items.slice(0, 128 - items.length));
    cursor = page.nextCursor;
    if (cursor === undefined || cursors.has(cursor)) break;
    cursors.add(cursor);
  } while (cursors.size < 5 && items.length < 128);
  return items;
}

const remoteSchema = z.union([z.record(z.string(), z.unknown()), z.boolean()]);
export async function inventory(client: Client, server: SavedMcpServer, signal: AbortSignal) {
  const capabilities = client.getServerCapabilities();
  const serverInfo = client.getServerVersion();
  const identity = JSON.stringify([client.getNegotiatedProtocolVersion(), serverInfo?.name, serverInfo?.version]);
  const settings = { signal, timeout: server.config.timeoutMs, cacheMode: 'refresh' as const };
  const groups = new Map<McpDefinition['kind'], Promise<RemoteEntry[]>>();
  if (capabilities?.tools) groups.set('tool', pages(async (cursor) => {
    const list = await client.listTools({ cursor }, settings);
    return { items: list.tools.map((tool) => ({
      kind: 'tool', name: tool.name, label: tool.title, description: tool.description,
      inputSchema: z.record(z.string(), z.unknown()).parse(tool.inputSchema),
      outputSchema: tool.outputSchema === undefined ? undefined : remoteSchema.parse(tool.outputSchema),
    })), nextCursor: list.nextCursor };
  }));
  if (capabilities?.resources) {
    groups.set('resource', pages(async (cursor) => {
      const list = await client.listResources({ cursor }, settings);
      return { items: list.resources.map((resource) => ({
        kind: 'resource', name: resource.uri, label: resource.name, description: resource.description,
      })), nextCursor: list.nextCursor };
    }));
    groups.set('template', pages(async (cursor) => {
      const list = await client.listResourceTemplates({ cursor }, settings);
      return { items: list.resourceTemplates.map((resource) => {
        const variables = new UriTemplate(resource.uriTemplate).variableNames;
        return {
          kind: 'template', name: resource.uriTemplate, label: resource.name, description: resource.description,
          inputSchema: {
            type: 'object', additionalProperties: false, required: variables,
            properties: Object.fromEntries(variables.map((key) => [key, { type: 'string', maxLength: 2000 }])),
          },
        };
      }), nextCursor: list.nextCursor };
    }));
  }
  if (capabilities?.prompts) groups.set('prompt', pages(async (cursor) => {
    const list = await client.listPrompts({ cursor }, settings);
    return { items: list.prompts.map((prompt) => ({
      kind: 'prompt', name: prompt.name, label: prompt.title, description: prompt.description,
      inputSchema: {
        type: 'object', additionalProperties: false,
        required: prompt.arguments?.filter((argument) => argument.required).map(({ name }) => name) ?? [],
        properties: Object.fromEntries((prompt.arguments ?? []).map(({ name, description }) => [
          name, { type: 'string', maxLength: 8000, description },
        ])),
      },
    })), nextCursor: list.nextCursor };
  }));
  const kinds = [...groups.keys()];
  const results = await Promise.allSettled(groups.values());
  signal.throwIfAborted();
  const failures = results.flatMap((result, index) => result.status === 'rejected'
    ? [{ kind: kinds[index]!, error: result.reason as unknown }]
    : []);
  const entries = new Map<string, Entry>();
  const ambiguous = new Set<string>();
  let skipped = failures.length;
  for (const result of results) if (result.status === 'fulfilled') for (const item of result.value) {
    if (entries.size >= 128) break;
    try {
      if (!item.name || item.name.length > 2048) continue;
      const value = entry(server, identity, item);
      const id = value.definition.id;
      if (entries.has(id) || ambiguous.has(id)) {
        ambiguous.add(id);
        entries.delete(id);
        skipped++;
      } else entries.set(id, value);
    } catch { skipped++; }
  }
  return { entries, skipped, failures, unavailable: failures.length > 0 && failures.length === results.length };
}
