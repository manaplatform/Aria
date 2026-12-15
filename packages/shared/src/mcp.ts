import { z } from 'zod';

const uuid = z.uuid();
const name = z.string().trim().min(1).max(120);
export const mcpCapabilityId = z.string().regex(/^mcp\.[trp][a-f0-9]{48}$/);
export const mcpRevision = z.string().regex(/^[a-f0-9]{64}$/);
export const mcpJsonObject = z.record(z.string(), z.unknown());
export const mcpTransport = z.enum(['http', 'sse', 'stdio']);
export const mcpCredentialType = z.enum(['bearer', 'api-key', 'header', 'environment', 'oauth']);
const header = z.string().regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,80}$/);
const secret = z.string().min(1).max(16_384).refine((value) => !value.includes('\0'));
const model = z.strictObject({
  connectionId: z.string().min(1).max(200),
  model: z.string().min(1).max(200),
  endpoint: z.url(),
});
export const mcpServerInput = z.strictObject({
  name,
  description: z.string().max(500).default(''),
  transport: mcpTransport,
  endpoint: z.string().max(2048).optional(),
  command: z.string().max(4096).optional(),
  args: z.array(z.string().max(2048)).max(32).default([]),
  environment: z.array(z.strictObject({
    name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,79}$/),
    credential: uuid,
  })).max(16).default([]),
  auth: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('none') }),
    z.strictObject({ type: z.literal('bearer'), credential: uuid }),
    z.strictObject({ type: z.literal('api-key'), header, credential: uuid }),
    z.strictObject({ type: z.literal('headers'), headers: z.array(z.strictObject({ name: header, credential: uuid })).min(1).max(8) }),
    z.strictObject({ type: z.literal('oauth') }),
  ]).default({ type: 'none' }),
  timeoutMs: z.number().int().min(1000).max(80_000).default(20_000),
  concurrency: z.number().int().min(1).max(4).default(2),
  policy: z.enum(['deny', 'read-only', 'ask']).default('read-only'),
  publicResults: z.boolean().default(false),
});
export const mcpCredentialInput = z.strictObject({
  name, type: mcpCredentialType.exclude(['oauth']), secret,
  expiresAt: z.number().int().positive().optional(),
});
export const mcpToolReview = z.enum(['deny', 'read', 'ask']);
export const mcpDefinitionKind = z.enum(['tool', 'resource', 'template', 'prompt']);
export const mcpCard = z.strictObject({
  id: mcpCapabilityId,
  server: uuid,
  serverName: name,
  name: z.string().min(1).max(200),
  description: z.string().max(1000),
  revision: mcpRevision,
  kind: mcpDefinitionKind,
  effect: z.enum(['read', 'consequential']),
  programmatic: z.boolean(),
  timeoutMs: z.number().int().min(1000).max(80_000),
});
export const mcpDefinition = mcpCard.extend({
  remoteName: z.string().min(1).max(2048),
  annotations: z.object({ title: z.string().max(200).optional(), readOnlyHint: z.boolean().optional(),
    destructiveHint: z.boolean().optional(), idempotentHint: z.boolean().optional(), openWorldHint: z.boolean().optional() }).optional(),
  inputSchema: mcpJsonObject,
  outputSchema: z.union([mcpJsonObject, z.boolean()]).optional(),
});
export const mcpHostCommand = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('catalog'), offset: z.number().int().min(0).max(16384).default(0),
    query: z.string().max(240).optional(), ids: z.array(mcpCapabilityId).max(8).optional(),
  }),
  z.strictObject({ action: z.literal('definition'), capability: mcpCapabilityId, version: mcpRevision }),
  z.strictObject({
    action: z.literal('invoke'), capability: mcpCapabilityId, version: mcpRevision,
    args: mcpJsonObject, step: z.string().min(1).max(200), call: z.string().min(1).max(256),
    program: z.uuid().optional(),
  }),
]);
export const mcpHostPayload = z.strictObject({
  actor: model,
  delegate: z.uuid().optional(),
  command: mcpHostCommand,
});
export const mcpHostResult = z.strictObject({
  cards: z.array(mcpCard).max(128).optional(),
  nextOffset: z.number().int().nonnegative().optional(),
  servers: z.array(z.strictObject({
    id: uuid, name, description: z.string().max(500), status: z.string().max(80), protocol: z.string().max(30).optional(),
  })).max(16).optional(),
  definition: mcpDefinition.optional(),
  issues: z.array(z.strictObject({ server: name, status: z.string().max(200) })).max(16).optional(),
  result: z.strictObject({
    server: name,
    serverId: uuid,
    text: z.string().max(16_000),
    structured: z.unknown().optional(),
    source: z.url().optional(),
    private: z.boolean(),
  }).optional(),
});
export const mcpSettingsCommand = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('snapshot') }),
  z.strictObject({ action: z.literal('automatic'), enabled: z.boolean() }),
  z.strictObject({
    action: z.literal('save'), id: uuid.optional(), revision: z.number().int().positive().optional(),
    config: mcpServerInput, credential: mcpCredentialInput.optional(),
  }),
  z.strictObject({ action: z.literal('test-config'), config: mcpServerInput, credential: mcpCredentialInput.optional() }),
  z.strictObject({ action: z.enum(['connect', 'refresh', 'remove', 'authorize-primary', 'revoke-primary']), id: uuid }),
  z.strictObject({ action: z.literal('model-access'), id: uuid, actor: model, allowed: z.boolean() }),
  z.strictObject({ action: z.literal('enable'), id: uuid, enabled: z.boolean() }),
  z.strictObject({ action: z.literal('review'), id: uuid, capability: mcpCapabilityId, version: mcpRevision, policy: mcpToolReview }),
  z.strictObject({ action: z.literal('test-tool'), id: uuid, capability: mcpCapabilityId, version: mcpRevision, args: mcpJsonObject }),
  z.strictObject({ action: z.literal('put-credential'), id: uuid.optional(), credential: mcpCredentialInput }),
  z.strictObject({ action: z.literal('remove-credential'), id: uuid }),
  z.strictObject({ action: z.literal('import'), configurations: z.array(mcpServerInput).min(1).max(16) }),
]);
export type McpServerInput = z.infer<typeof mcpServerInput>;
export type McpCredentialInput = z.infer<typeof mcpCredentialInput>;
export type McpSettingsCommand = z.input<typeof mcpSettingsCommand>;
export type McpCard = z.infer<typeof mcpCard>;
export type McpDefinition = z.infer<typeof mcpDefinition>;
export type McpHostResult = z.infer<typeof mcpHostResult>;
export type McpActor = z.infer<typeof model>;
export type McpToolReview = z.infer<typeof mcpToolReview>;
export type McpStatus = 'idle' | 'connecting' | 'connected' | 'offline' | 'auth-required' | 'disabled';
export type McpCredentialView = {
  id: string;
  name: string;
  type: z.infer<typeof mcpCredentialType>;
  createdAt: number;
  updatedAt: number;
  expiresAt?: number;
  services: string[];
};
export type McpSettingsView = {
  automatic: boolean;
  secureStorage: boolean;
  servers: (McpServerInput & {
    id: string;
    revision: number;
    enabled: boolean;
    authorized: boolean;
    status: McpStatus;
    protocol?: string;
    issue?: string;
    inventoryState: 'disconnected' | 'discovering' | 'ready' | 'degraded';
    lastInventoryAt?: number;
    definitions: (McpDefinition & { policy: McpToolReview })[];
    activity: { at: number; event: string; durationMs?: number }[];
  })[];
  credentials: McpCredentialView[];
  models: (McpActor & { label: string; primary: boolean })[];
  modelGrants: Record<string, string[]>;
  message?: string;
};
