import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { publicAddress } from '@aria/shared';
import { RuntimeError } from '../runtime/store';

export function remoteEndpoint(raw: string) {
  const url = URL.parse(raw);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search)
    throw new RuntimeError('INVALID_ARGUMENT', 'Use an HTTP or HTTPS MCP endpoint without credentials, query parameters or fragments.');
  return url;
}

function localAddress(address: string) {
  const normalized = address.replace(/^::ffff:/i, '');
  return /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(normalized) ||
    normalized === '::1' || /^f[cd][a-f\d]{2}:/i.test(normalized);
}

export function loopback(address: string) {
  return address === '::1' || /^(?:::ffff:)?127\./i.test(address);
}

async function addresses(url: URL, signal: AbortSignal) {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const family = isIP(host);
  const records = family ? [{ address: host, family }] : await lookup(host, { all: true });
  signal.throwIfAborted();
  if (!records.length || records.some(({ address }) => !publicAddress(address) && !localAddress(address)))
    throw new RuntimeError('PERMISSION_DENIED', 'That MCP network destination is blocked.');
  if (records.some(({ address }) => publicAddress(address)) && records.some(({ address }) => localAddress(address)))
    throw new RuntimeError('PERMISSION_DENIED', 'The MCP host resolved to mixed public and private addresses.');
  return records;
}

export async function reviewEndpoint(url: URL, authenticated: boolean, signal: AbortSignal) {
  const [target] = await addresses(url, signal);
  if (publicAddress(target.address)) {
    if (url.protocol !== 'https:') throw new RuntimeError('PERMISSION_DENIED', 'Public MCP endpoints require HTTPS.');
    return undefined;
  }
  if (authenticated && url.protocol !== 'https:' && !loopback(target.address))
    throw new RuntimeError('PERMISSION_DENIED', 'Private LAN credentials require HTTPS.');
  return target.address;
}

const maxBody = 2_000_000;
export function mcpFetch(
  endpoint: URL,
  approvedAddress: string | undefined,
  session: AbortSignal,
  oauth?: {
    accept(url: URL, method: string, headers: Headers): boolean;
    observe(url: URL, response: Response): Promise<void>;
  },
) {
  return async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const signal = AbortSignal.any([session, ...(init?.signal ? [init.signal] : [])]);
    let url = new URL(input);
    const initialOrigin = url.origin;
    const initialPath = url.pathname;
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    headers.set('accept-encoding', 'identity');
    const body = init?.body == null ? undefined
      : typeof init.body === 'string' ? init.body
      : init.body instanceof URLSearchParams ? init.body.toString() : undefined;
    if (init?.body != null && body === undefined)
      throw new RuntimeError('INVALID_ARGUMENT', 'Unsupported MCP request body.');
    const rpc = typeof body === 'string' && body.trimStart().startsWith('{') &&
      (() => { try { return JSON.parse(body).jsonrpc === '2.0'; } catch { return false; } })();
    if (body && Buffer.byteLength(body) > 64_000)
      throw new RuntimeError('INVALID_ARGUMENT', 'MCP request exceeds the size limit.');
    for (let hop = 0; hop <= 3; hop++) {
      signal.throwIfAborted();
      if (url.username || url.password || url.hash || url.origin !== initialOrigin ||
          !['http:', 'https:'].includes(url.protocol))
        throw new RuntimeError('PERMISSION_DENIED', 'The MCP redirect was blocked.');
      const sameOrigin = url.origin === endpoint.origin;
      if (approvedAddress && sameOrigin && hop > 0 && url.pathname !== initialPath)
        throw new RuntimeError('PERMISSION_DENIED', 'The local MCP endpoint redirected to an unapproved path.');
      if ((!sameOrigin || method === 'POST' && !rpc) && (!oauth || !oauth.accept(url, method, headers)))
        throw new RuntimeError('PERMISSION_DENIED', 'The MCP authorization destination was blocked.');
      const resolved = await addresses(url, signal);
      const local = sameOrigin && approvedAddress;
      const address = local
        ? resolved.find((entry) => entry.address === local && localAddress(entry.address))
        : resolved.every((entry) => publicAddress(entry.address)) && url.protocol === 'https:' ? resolved[0] : undefined;
      if (!address || local && resolved.some((entry) => publicAddress(entry.address)))
        throw new RuntimeError('PERMISSION_DENIED', 'The MCP address changed. Review the endpoint in Settings.');
      const actual = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
        const host = url.hostname.replace(/^\[|\]$/g, '');
        const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)({
          hostname: address.address,
          port: url.port,
          servername: isIP(host) ? '' : host,
          path: url.pathname + url.search,
          method,
          setHost: false,
          headers: { ...Object.fromEntries(headers), host: url.host },
          signal,
          agent: false,
          maxHeaderSize: 24_000,
        }, resolve);
        request.on('error', reject);
        request.end(body);
      });
      const status = actual.statusCode ?? 502;
      const location = actual.headers.location;
      if ([301, 302, 303, 307, 308].includes(status) && location) {
        actual.destroy();
        if (hop === 3 || method !== 'GET' && method !== 'HEAD')
          throw new RuntimeError('PERMISSION_DENIED', 'The MCP response requested an unsupported redirect.');
        url = new URL(location, url);
        continue;
      }
      const responseHeaders = new Headers();
      for (const [key, value] of Object.entries(actual.headers)) {
        if (typeof value === 'string') responseHeaders.set(key, value);
        else value?.forEach((entry) => responseHeaders.append(key, entry));
      }
      if (Number(responseHeaders.get('content-length')) > maxBody ||
          ![null, 'identity'].includes(responseHeaders.get('content-encoding'))) {
        actual.destroy();
        throw new RuntimeError('INVALID_TOOL_OUTPUT', 'The MCP response exceeds its transport limits.');
      }
      const noBody = [204, 205, 304].includes(status) || method === 'HEAD';
      if (noBody) actual.resume();
      let received = 0;
      const chunks = actual[Symbol.asyncIterator]();
      const stream = noBody ? null : new ReadableStream<Uint8Array>({
        async pull(controller) {
          const chunk = await chunks.next();
          if (chunk.done) {
            controller.close();
            return;
          }
          const bytes: Uint8Array = chunk.value;
          received += bytes.byteLength;
          if (received > maxBody) {
            actual.destroy();
            controller.error(new RuntimeError('INVALID_TOOL_OUTPUT', 'The MCP response exceeds its transport limits.'));
          } else controller.enqueue(bytes);
        },
        cancel() { actual.destroy(); },
      });
      const response = new Response(stream, { status, headers: responseHeaders });
      if (oauth && method === 'GET' && response.ok && responseHeaders.get('content-type')?.includes('json'))
        await oauth.observe(url, response);
      return response;
    }
    throw new RuntimeError('EXECUTION_FAILED', 'The MCP request could not be sent.');
  };
}
