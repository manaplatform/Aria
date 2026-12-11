import { createHash } from 'node:crypto';
import { createServer } from 'node:https';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

export async function createMcpOAuthFixture() {
  const root = path.resolve(__dirname, '../../../tests/fixtures/proactive');
  const ca = path.join(root, 'provider-fixture-cert.pem');
  const key = await readFile(path.join(root, 'provider-fixture-key.pem'));
  const cert = await readFile(ca);
  const grants: string[] = [];
  let base = '';
  let challenge = '';
  let callback = '';
  let currentToken = 'fixture-oauth-access-token-1';
  let acceptedToken = currentToken;
  const server = createServer({ cert, key }, async (request, response) => {
    const url = new URL(request.url ?? '/', base);
    const json = (value: unknown, status = 200) =>
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    if (url.pathname.startsWith('/.well-known/oauth-protected-resource'))
      return json({ resource: base + '/mcp', authorization_servers: [base] });
    if (url.pathname === '/.well-known/oauth-authorization-server')
      return json({
        issuer: base, authorization_endpoint: base + '/authorize', token_endpoint: base + '/token',
        registration_endpoint: base + '/register', response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
      });
    if (url.pathname === '/authorize') {
      challenge = url.searchParams.get('code_challenge') ?? '';
      callback = url.searchParams.get('redirect_uri') ?? '';
      if (!challenge || !callback || url.searchParams.get('code_challenge_method') !== 'S256')
        return response.writeHead(400).end();
      const redirect = new URL(callback);
      redirect.searchParams.set('state', url.searchParams.get('state') ?? '');
      redirect.searchParams.set('code', 'fixture-oauth-code');
      response.writeHead(302, { location: redirect.href }).end();
      return;
    }
    if (url.pathname === '/mcp' && request.headers.authorization !== 'Bearer ' + acceptedToken) {
      response.writeHead(401, { 'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` }).end();
      return;
    }
    const chunks = [];
    for await (const block of request) chunks.push(block);
    const payload = Buffer.concat(chunks).toString();
    if (url.pathname === '/register') {
      const input = JSON.parse(payload);
      return json({ ...input, client_id: 'fixture-native-client' }, 201);
    }
    if (url.pathname === '/token') {
      const form = new URLSearchParams(payload);
      const grant = form.get('grant_type') ?? '';
      if (grant === 'authorization_code') {
        if (form.get('code') !== 'fixture-oauth-code' || form.get('redirect_uri') !== callback ||
            challenge !== createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url'))
          return json({ error: 'invalid_grant' }, 400);
      } else if (grant !== 'refresh_token' || form.get('refresh_token') !== 'fixture-refresh-token') {
        return json({ error: 'invalid_grant' }, 400);
      }
      grants.push(grant);
      if (grant === 'refresh_token') currentToken = 'fixture-oauth-access-token-2';
      acceptedToken = currentToken;
      return json({ access_token: currentToken, token_type: 'Bearer', expires_in: 300, refresh_token: 'fixture-refresh-token' });
    }
    if (url.pathname !== '/mcp' || request.method !== 'POST') return response.writeHead(405).end();
    const rpc = JSON.parse(payload);
    if (rpc.id === undefined) return response.writeHead(202).end();
    const result = rpc.method === 'initialize' ? {
      protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'oauth-fixture', version: '1' },
    } : rpc.method === 'tools/list' ? { tools: [{ name: 'oauth_read', inputSchema: { type: 'object' } }] } : undefined;
    json({ jsonrpc: '2.0', id: rpc.id, ...(result ? { result } : { error: { code: -32601, message: 'Unsupported' } }) });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing OAuth fixture address.');
  base = 'https://127.0.0.1:' + address.port;
  return {
    ca, grants, url: base + '/mcp',
    expire: () => { acceptedToken = 'expired'; },
    close: () => new Promise<void>((done) => {
      server.closeAllConnections();
      server.close(() => done());
    }),
  };
}
