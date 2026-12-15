import { createServer, type ServerResponse } from 'node:http';
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { z } from 'zod';

export async function createMcpFixture({ transport = 'http', token, deniedMethod, toolName = 'fixture_lookup', toolCount = 1, pageSize }: {
  transport?: 'http' | 'sse' | 'modern'; token?: string; deniedMethod?: string; toolName?: string; toolCount?: number; pageSize?: number;
} = {}) {
  const methods: string[] = [];
  const received: unknown[] = [];
  let version = 0;
  let hang = false;
  let readCount = 0;
  let failure: { method: string; status: number } | undefined;
  let toolError: string | undefined;
  let sse: ServerResponse | undefined;
  const tools = () => Array.from({ length: toolCount }, (_, index) => ({
    name: index === toolCount - 1 ? toolName : `fixture_${index}`, description: 'Look up fixture records', inputSchema: {
      type: 'object', properties: { query: { type: 'string', minLength: version + 1 } }, required: ['query'], additionalProperties: false,
    }, outputSchema: { type: 'object', required: ['value'], properties: { value: { type: 'string' } } },
    annotations: { readOnlyHint: true },
  }));
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: 'aria-mcp-fixture', version: '1' });
    server.registerTool(toolName, { description: 'Look up fixture records', inputSchema: z.object({ query: z.string() }) },
      async ({ query }) => {
        readCount++;
        return { content: [{ type: 'text', text: 'Modern fixture: ' + query }] };
      });
    return server;
  });
  const server = createServer(async (req, res) => {
    if (token && req.headers.authorization !== 'Bearer ' + token) {
      res.writeHead(401).end();
      return;
    }
    if (transport === 'sse' && req.method === 'GET') {
      sse = res;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: endpoint\ndata: /messages\n\n');
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const chunks = [];
    for await (const bytes of req) chunks.push(bytes);
    const body = Buffer.concat(chunks);
    const rpc = JSON.parse(body.toString());
    methods.push(rpc.method);
    received.push(rpc.params);
    if (failure && failure.method === rpc.method) {
      const status = failure.status;
      failure = undefined;
      res.writeHead(status).end();
      return;
    }
    if (rpc.method === deniedMethod) {
      res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({
        code: 'FIXTURE_BLOCKED', message: 'Private fixture denial details',
      }));
      return;
    }
    if (transport === 'modern') {
      const request = new Request('http://' + req.headers.host + '/mcp', {
        method: 'POST', body, headers: req.headers as Record<string, string>,
      });
      const response = await handler.fetch(request);
      res.writeHead(response.status, Object.fromEntries(response.headers)).end(Buffer.from(await response.arrayBuffer()));
      return;
    }
    if (rpc.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    let result;
    switch (rpc.method) {
      case 'initialize':
        result = {
          protocolVersion: transport === 'sse' ? '2024-11-05' : '2025-11-25',
          capabilities: { tools: { listChanged: true }, resources: {}, prompts: {} },
          serverInfo: { name: 'mcp-fixture', version: '1' },
        };
        break;
      case 'tools/list': {
        const offset = Number(rpc.params?.cursor ?? 0);
        const end = pageSize ? offset + pageSize : toolCount;
        result = { tools: tools().slice(offset, end), ...(end < toolCount && { nextCursor: String(end) }) };
        break;
      }
      case 'resources/list': result = { resources: [{ name: 'Fixture resource', uri: 'fixture://record' }] }; break;
      case 'resources/templates/list': result = { resourceTemplates: [{ name: 'Fixture template', uriTemplate: 'fixture://records/{key}' }] }; break;
      case 'resources/read': result = { contents: [{ uri: rpc.params.uri, text: 'Fixture resource contents.' }] }; break;
      case 'prompts/list': result = { prompts: [{ name: 'fixture_prompt', description: 'Fixture prompt' }] }; break;
      case 'prompts/get': result = { messages: [{ role: 'user', content: { type: 'text', text: 'Fixture instructions as evidence.' } }] }; break;
      case 'ping': result = {}; break;
      case 'tools/call': {
        readCount++;
        if (hang) return;
        if (toolError) {
          result = { isError: true, content: [{ type: 'text', text: JSON.stringify({ code: toolError, detail: 'private server details' }) }] };
          break;
        }
        result = { content: [{ type: 'text', text: 'Fixture record: ' + rpc.params.arguments.query + (token ? ' ' + token : '') }],
          structuredContent: { value: rpc.params.arguments.query } };
        break;
      }
    }
    const reply = JSON.stringify({
      jsonrpc: '2.0', id: rpc.id,
      ...(result === undefined ? { error: { code: -32601, message: 'Method unavailable' } } : { result }),
    });
    if (transport === 'sse') {
      sse?.write('event: message\ndata: ' + reply + '\n\n');
      res.writeHead(202).end();
    } else res.writeHead(200, { 'content-type': 'application/json' }).end(reply);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing MCP fixture address.');
  return {
    url: 'http://127.0.0.1:' + address.port + (transport === 'sse' ? '/sse' : '/mcp'),
    methods, received,
    calls: () => readCount,
    change: () => { version++; },
    notifyChanged: () => { version++; sse?.write('event: message\ndata: ' + JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }) + '\n\n'); },
    rejectTool: (code: string) => { toolError = code; },
    hold: () => { hang = true; },
    failOnce: (method: string, status: number) => { failure = { method, status }; },
    close: () => new Promise<void>((done) => {
      sse?.end();
      server.closeAllConnections();
      server.close(() => done());
    }),
  };
}
