import { BadGatewayException, BadRequestException, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { modelCapabilitySchema, textPricingSchema, type DiscoveredModel } from '@aria/shared';
import { documentedModel } from './openai-catalog';
import { providerError } from '../ai/ai.service';

export interface Connection {
  provider: 'openai';
  baseUrl: string;
  apiKey: string;
}
export function endpoint(base: string, route: string): string {
  const url = new URL(base);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new BadRequestException(
      'Enter an HTTP or HTTPS endpoint without credentials, a query, or a fragment.',
    );
  return `${base.replace(/\/+$/, '')}/${route}`;
}
export async function readBounded(response: Response, limit: number): Promise<Buffer> {
  if (!response.body) throw new Error('Missing response body.');
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit)
        throw new BadGatewayException('The provider response exceeded the supported size.');
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
function describeModel(item: Record<string, unknown>, baseUrl: string): DiscoveredModel {
  const id = item.id as string;
  const official = new URL(baseUrl).origin === 'https://api.openai.com';
  const documented = official ? documentedModel(id) : undefined;
  const raw = Array.isArray(item.capabilities) ? item.capabilities : undefined;
  const capabilities = raw?.slice(0, 32).flatMap((value) => {
    const capability = modelCapabilitySchema.safeParse(value);
    return capability.success && (capability.data !== 'web-search' || official)
      ? [capability.data]
      : [];
  });
  if (!capabilities) return documented ?? { id, capabilities: [], source: 'unknown' };
  // Use the documented catalog only when the provider omits capabilities.
  // An explicit list (including an empty list) is authoritative for this account.
  const resolvedCapabilities = capabilities;
  const transport = item.transport;
  const pricing = textPricingSchema.safeParse(item.textPricing);
  return {
    id,
    capabilities: resolvedCapabilities,
    source: 'provider',
    ...(pricing.success && new URL(baseUrl).protocol === 'https:' && { textPricing: pricing.data }),
    ...(['realtime', 'speech-api', 'inline-png', 'base64-image'].includes(String(transport))
      ? { transport: transport as DiscoveredModel['transport'] }
      : raw === undefined && documented?.transport ? { transport: documented.transport }
      : {}),
    ...(Array.isArray(item.voices)
      ? {
          voices: item.voices
            .slice(0, 24)
            .filter(
              (voice): voice is string =>
                typeof voice === 'string' && /^[a-zA-Z0-9_-]{1,40}$/.test(voice),
            ),
        }
      : {}),
    ...Object.fromEntries(
      ['contextTokens', 'inputCost', 'outputCost'].flatMap((key) =>
        typeof item[key] === 'number' && Number.isFinite(item[key]) &&
          (key === 'contextTokens' ? Number.isSafeInteger(item[key]) && item[key] > 0 : item[key] >= 0)
          ? [[key, item[key]]]
          : [],
      ),
    ),
  };
}
@Injectable()
export class ProvidersService {
  private cache = new Map<string, { at: number; models: DiscoveredModel[] }>();
  private readonly pending = new Map<string, {
    controller: AbortController; result: Promise<DiscoveredModel[]>; waiters: number;
  }>();
  async discover(
    config: Connection,
    refresh = false,
    signal?: AbortSignal,
  ): Promise<DiscoveredModel[]> {
    signal?.throwIfAborted();
    if (config.provider !== 'openai') throw new BadRequestException('Select a supported provider.');
    if (!config.apiKey) throw new BadRequestException('Enter an API key before loading models.');
    const url = endpoint(config.baseUrl, 'models');
    const key = createHash('sha256').update(url).update('\0').update(config.apiKey).digest('hex');
    const cached = this.cache.get(key);
    if (!refresh && cached && Date.now() - cached.at < 300000) return cached.models;
    let pending = this.pending.get(key);
    if (!pending || pending.controller.signal.aborted) {
      const controller = new AbortController();
      const result = this.load(config, url, key, controller.signal).finally(() => {
        if (this.pending.get(key)?.controller === controller) this.pending.delete(key);
      });
      pending = { controller, result, waiters: 0 };
      this.pending.set(key, pending);
    }
    const active = pending;
    active.waiters++;
    let abort: (() => void) | undefined;
    try {
      if (!signal) return await active.result;
      return await new Promise<DiscoveredModel[]>((resolve, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        active.result.then(resolve, reject);
        if (signal.aborted) abort();
      });
    } finally {
      if (abort) signal?.removeEventListener('abort', abort);
      if (--active.waiters === 0 && this.pending.get(key) === active) active.controller.abort();
    }
  }

  private async load(config: Connection, url: string, key: string, signal: AbortSignal) {
    try {
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${config.apiKey}` },
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw { statusCode: response.status };
      }
      const body = JSON.parse((await readBounded(response, 2_000_000)).toString()) as {
        data?: Record<string, unknown>[];
      };
      if (!Array.isArray(body.data) || body.data.length > 10000)
        throw new Error('Invalid catalog.');
      const ids = new Set<string>();
      const models: DiscoveredModel[] = [];
      for (const item of body.data) {
        if (typeof item?.id !== 'string' || !item.id.trim() || item.id.length > 200)
          throw new Error('Invalid model.');
        const date = typeof item.shutdown_date === 'string' ? item.shutdown_date : undefined;
        if (
          date &&
          /^\d{4}-\d{2}-\d{2}$/.test(date) &&
          date <= new Date().toISOString().slice(0, 10)
        )
          continue;
        if (!ids.has(item.id)) models.push(describeModel(item, config.baseUrl));
        ids.add(item.id);
      }
      models.sort((a, b) => a.id.localeCompare(b.id));
      if (this.cache.size >= 20) this.cache.delete(this.cache.keys().next().value!);
      signal.throwIfAborted();
      this.cache.set(key, { at: Date.now(), models });
      return models;
    } catch (error) {
      // Keep the last complete catalog as a stale fallback. A transient
      // provider failure must not erase verified capabilities and context.
      throw new BadGatewayException(providerError(error));
    }
  }
}
