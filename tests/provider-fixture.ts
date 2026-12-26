import http from 'node:http';
import https from 'node:https';
import { inflateSync } from 'node:zlib';
import { WebSocketServer, WebSocket } from 'ws';

export const fixtureConnectionId = '10000000-0000-4000-8000-000000000001';
export const fixtureRef = (id: string) => `${fixtureConnectionId}:${id}`;
export const fixtureDescriptors: Record<string, Record<string, unknown>> = {
  'test-model': { capabilities: ['chat', 'tools', 'vision'] },
  'fixture-model': { capabilities: ['chat', 'tools', 'vision'] },
  'gpt-6-luna': { capabilities: ['chat', 'tools', 'vision'] },
  'gpt-image-2.6-flare': { capabilities: ['image', 'image-edit'], transport: 'inline-png' },
  'tts-1': { capabilities: ['speech'], voices: ['alloy'], transport: 'speech-api' },
  'gpt-realtime-2.1-mini': { capabilities: ['speech'], voices: ['marin'], transport: 'realtime' },
  'gpt-transcribe': { capabilities: ['transcription'] },
  'gpt-live-1': { capabilities: ['live'], voices: ['marin'] },
  'unknown-model': {},
};

type FixtureStep = {
  id: string;
  target: { kind: 'model'; model: string } | { kind: 'tool'; tool: string; model: string | null };
  capability: string;
  instructions: string;
  args?: Record<string, unknown>;
  inputs: (
    | { kind: 'text'; text: string }
    | { kind: 'attachment'; id: string }
    | { kind: 'result'; stepId: string }
  )[];
  dependsOn: string[];
};
type ToolReply = { name: string; input: unknown; provisional?: string; reasoning?: string };
type OperationReply = {
  name: 'fixture_operations';
  input: { steps: FixtureStep[] };
  provisional?: string;
};
const isOperations = (reply: ToolReply): reply is OperationReply =>
  reply.name === 'fixture_operations';

function descriptorId(step: FixtureStep) {
  if (step.target.kind === 'model')
    return `${['chat', 'vision'].includes(step.capability) ? 'models' : 'media'}.${step.capability.replace('-', '_')}`;
  const { tool } = step.target;
  if (tool.includes('.')) return tool;
  return `${tool.startsWith('browser_') ? 'browser' : tool.startsWith('web_') ? 'web' : 'files'}.${tool}`;
}

function invocation(step: FixtureStep, ids: Map<string, string>): ToolReply {
  const name = descriptorId(step).replaceAll('.', '_');
  const dependsOn = step.dependsOn.map((id) => ids.get(id) ?? id);
  if (step.target.kind === 'model') {
    const inputs = step.inputs.map((input) =>
      input.kind === 'result' ? { ...input, stepId: ids.get(input.stepId) ?? input.stepId } : input,
    );
    return {
      name,
      input: { modelRef: step.target.model, instructions: step.instructions, inputs, dependsOn },
    };
  }
  if (step.target.tool === 'read_attachment') {
    const attachment = step.inputs.find((input) => input.kind === 'attachment');
    return { name, input: { attachmentId: attachment?.id } };
  }
  if (step.target.tool === 'create_text_artifact') {
    const [input] = step.inputs;
    return {
      name,
      input: {
        filename: step.instructions,
        dependsOn,
        ...(input?.kind === 'result'
          ? { resultId: ids.get(input.stepId) ?? input.stepId }
          : { text: input?.kind === 'text' ? input.text : undefined }),
      },
    };
  }
  if (step.target.tool.includes('.')) return { name, input: step.args ?? {} };
  return { name, input: { args: step.args ?? {}, dependsOn } };
}

type OperationState = {
  pending: FixtureStep[];
  dispatched: FixtureStep[];
  ids: Map<string, string>;
  provisional?: string;
  phase?: 'search' | 'load' | 'execute';
};

/** Test-only OpenAI-compatible server. Never imported by application builds. */
export async function createProviderFixture(options?: { tls: { key: Buffer; cert: Buffer }; priced: boolean }) {
  const received: {
    path: string;
    authorization?: string;
    body: {
      model: string;
      messages: { role: string; content: string; reasoning_content?: string }[];
      stream: boolean;
      tools?: unknown[];
      tool_choice?: unknown;
    };
  }[] = [];
  const mediaReceived: { path: string; body: string; authorization?: string }[] = [];
  const voiceReceived: Record<string, unknown>[] = [];
  let models = Object.keys(fixtureDescriptors);
  const toolReplies = new Map<string, ToolReply[]>();
  const continuedReplies = new Map<string, ToolReply>();
  const toolResultReplies = new Map<string, (result: unknown) => ToolReply | undefined>();
  const operations = new Map<string, OperationState>();
  const finalReplies = new Map<string, string>();
  let callSequence = 0;
  let livePrompt = 'Hello from my microphone.';
  let catalogStatus = 200;
  let cancelled = 0;
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
    'base64',
  );
  const pcm = Buffer.alloc(4800);
  const wav = Buffer.alloc(44 + pcm.length);
  wav.write('RIFF');
  wav.writeUInt32LE(36 + pcm.length, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(24000, 24);
  wav.writeUInt32LE(48000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(pcm.length, 40);
  let holdSlow = false;
  const listener: http.RequestListener = async (request, response) => {
    let input = '';
    for await (const chunk of request) input += String(chunk);
    if (request.headers.authorization === 'Bearer rejected-key') {
      response
        .writeHead(401, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ error: { message: 'secret-rejected-key' } }));
      return;
    }
    if (request.url === '/v1/models') {
      response.writeHead(catalogStatus, { 'Content-Type': 'application/json' }).end(
        JSON.stringify(
          catalogStatus === 200
            ? {
                object: 'list',
                data: models.map((id) => ({
                  id,
                  object: 'model',
                  owned_by: 'fixture',
                  ...fixtureDescriptors[id],
                  ...(options?.priced && { textPricing: { unit: 'usd-micros-per-million-tokens', input: 100_000, output: 200_000 } }),
                })),
              }
            : { error: { message: 'secret-catalog-error' } },
        ),
      );
      return;
    }
    if (
      [
        '/v1/images/generations',
        '/v1/images/edits',
        '/v1/audio/speech',
        '/v1/audio/transcriptions',
      ].includes(request.url || '')
    ) {
      mediaReceived.push({
        path: request.url!,
        body: input,
        authorization: request.headers.authorization,
      });
      if (input.includes('[fail]')) {
        response
          .writeHead(400, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ error: { message: 'secret-response-text' } }));
        return;
      }
      if (input.includes('[slow]')) {
        // Cancellation tests control when their in-flight media request ends.
        response.once('close', () => { cancelled++; });
        return;
      }
      if (request.url === '/v1/audio/speech')
        response.writeHead(200, { 'Content-Type': 'audio/wav' }).end(wav);
      else
        response
          .writeHead(200, { 'Content-Type': 'application/json' })
          .end(
            JSON.stringify(
              request.url === '/v1/audio/transcriptions'
                ? { text: 'A transcript from the uploaded audio.' }
                : { data: [{ b64_json: png.toString('base64') }] },
            ),
          );
      return;
    }
    if (request.url !== '/v1/chat/completions') {
      response.writeHead(404).end();
      return;
    }
    const body = JSON.parse(input) as (typeof received)[number]['body'];
    received.push({ path: request.url, authorization: request.headers.authorization, body });
    const last = body.messages.at(-1);
    const prompt =
      typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content ?? '');
    const configuredTool =
      body.tool_choice &&
      typeof body.tool_choice === 'object' &&
      'function' in body.tool_choice &&
      (body.tool_choice.function as { name: string }).name === 'verify_connection';
    const userPrompt =
      [...body.messages].reverse().find((item) => item.role === 'user')?.content ?? '';
    const imageProbe = userPrompt === 'Request a screenshot and identify its color.';
    const latestResults: {
      id?: string;
      items?: { id: string; available?: boolean }[];
      problem?: { message: string };
      error?: string;
    }[] = [];
    for (
      let index = body.messages.length - 1;
      index >= 0 && body.messages[index].role === 'tool';
      index--
    ) {
      const content = body.messages[index].content;
      const multipart = Array.isArray(content) ? content : null;
      const text = multipart?.find((part) => part.type === 'text')?.text;
      latestResults.unshift(multipart ? (text ? JSON.parse(text) : {}) : JSON.parse(content));
    }
    const continuation = last?.role === 'tool' && continuedReplies.get(userPrompt);
    let script: ToolReply | undefined;
    let scripts: ToolReply[] | undefined;
    let operation = operations.get(userPrompt);
    if (operation && last?.role !== 'tool') {
      operations.delete(userPrompt);
      operation = undefined;
    }
    if (operation?.phase === 'execute') {
      const observed = operation.dispatched.map((step, index) => {
        const result = latestResults[index] ?? {};
        if (typeof result.id === 'string') operation!.ids.set(step.id, result.id);
        return { ...result, id: step.id, error: result.problem?.message ?? result.error };
      });
      operation.dispatched = [];
      if (!operation.pending.length) {
        script = continuation || toolResultReplies.get(userPrompt)?.(observed);
        if (continuation) continuedReplies.delete(userPrompt);
        operation.phase = undefined;
      }
    } else if (!operation && body.tools?.length && !configuredTool) {
      script =
        continuation ||
        (last?.role === 'tool' && toolResultReplies.get(userPrompt)?.(latestResults[0])) ||
        toolReplies.get(userPrompt)?.shift();
      if (continuation) continuedReplies.delete(userPrompt);
    }
    if (configuredTool) script = { name: 'verify_connection', input: { ok: true } };
    if (imageProbe && last?.role === 'user') script = { name: 'aria_observation_probe', input: {} };
    if (imageProbe && last?.role === 'tool' && Array.isArray(last.content)) {
      const source = last.content.find((part) => part.type === 'image_url')?.image_url?.url;
      if (typeof source === 'string' && source.startsWith('data:image/png;base64,')) {
        const frame = Buffer.from(source.slice('data:image/png;base64,'.length), 'base64');
        const pixel = inflateSync(frame.subarray(41, 41 + frame.readUInt32BE(33)));
        const [, red, green, blue] = pixel;
        finalReplies.set(
          userPrompt,
          blue > 200 ? 'blue' : red > 200 && green > 150 ? 'yellow' : red > 200 ? 'red' : 'green',
        );
      }
    }
    if (script && isOperations(script)) {
      operation ??= { pending: [], dispatched: [], ids: new Map() };
      operation.pending = [...script.input.steps];
      operation.provisional = script.provisional;
      operations.set(userPrompt, operation);
      script = undefined;
    }
    if (operation?.pending.length && !script) {
      const listed = new Set(
        (body.tools ?? []).flatMap((tool) => {
          const entry = tool as { function?: { name?: string } };
          return entry.function?.name ? [entry.function.name] : [];
        }),
      );
      const ready = operation.pending.filter((step) =>
        operation!.pending.every((candidate) => !step.dependsOn.includes(candidate.id)),
      );
      const group = ready.length ? ready : [operation.pending[0]];
      const missing = [...new Set(group.map(descriptorId))].filter(
        (id) => !listed.has(id.replaceAll('.', '_')),
      );
      if (missing.length && operation.phase === 'search') {
        const found = new Set(
          (latestResults[0]?.items ?? []).filter((item) => item.available !== false).map((item) => item.id),
        );
        const ids = missing.filter((id) => found.has(id)).slice(0, 4);
        if (ids.length) {
          script = { name: 'load_capabilities', input: { ids } };
          operation.phase = 'load';
        } else {
          script = { name: 'report_unavailable', input: { capability: group[0].capability } };
          operations.delete(userPrompt);
        }
      } else if (missing.length) {
        script = {
          name: 'find_capabilities',
          input: { query: '', ids: missing.slice(0, 8), kind: 'tools' },
          provisional: operation.provisional,
        };
        operation.phase = 'search';
        operation.provisional = undefined;
      } else {
        scripts = group.map((step) => invocation(step, operation!.ids));
        operation.dispatched = group;
        operation.pending = operation.pending.filter((step) => !group.includes(step));
        operation.phase = 'execute';
      }
    }
    if (!operation?.pending.length && !scripts && !script) operations.delete(userPrompt);
    scripts ??= script ? [script] : undefined;
    if (scripts?.length) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const [delta, finish_reason] of [
        [{ role: 'assistant', content: script?.provisional ?? '', reasoning_content: script?.reasoning }, null],
        [
          {
            tool_calls: scripts.map((reply, index) => ({
              index,
              id: `tool-fixture-${++callSequence}`,
              type: 'function',
              function: { name: reply.name, arguments: JSON.stringify(reply.input) },
            })),
          },
          null,
        ],
        [{}, 'tool_calls'],
      ])
        response.write(
          `data: ${JSON.stringify({
            id: 'fixture-tool',
            object: 'chat.completion.chunk',
            created: 1,
            model: body.model,
            choices: [{ index: 0, delta, finish_reason }],
            ...(finish_reason && script?.reasoning && {
              usage: { prompt_tokens: 12_000, completion_tokens: 500, total_tokens: 12_500 },
            }),
          })}\n\n`,
        );
      response.end('data: [DONE]\n\n');
      return;
    }
    if (prompt.includes('[fail]')) {
      response.writeHead(401, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({ error: { message: 'Rejected test-only-key', type: 'invalid_api_key' } }),
      );
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const answer =
      finalReplies.get(userPrompt) ??
      (last?.role === 'tool'
        ? `Result: ${prompt}`
        : prompt.includes('[long]')
          ? Array.from(
              { length: 55 },
              (_, index) =>
                `Paragraph ${index + 1}. A useful explanation with enough detail to exercise the reading position.\n\n`,
            ).join('')
          : `Hello from the test provider, 🌙.\n\nHere is a **streamed response** to “${prompt}”.\n\n| Idea | Next step |\n| --- | --- |\n| A little clarity | Start a conversation |\n\n\`\`\`typescript\nconst greeting = 'Hello, Aria';\n\`\`\``);
    const chunks = answer.match(/[\s\S]{1,18}/gu) ?? [];
    let index = 0;
    const send = (delta: unknown, finish: string | null = null) =>
      response.write(
        `data: ${JSON.stringify({ id: 'fixture-completion', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
      );
    send({ role: 'assistant', content: '' });
    const timer = setInterval(
      () => {
        if (prompt.includes('[drop]') && index === 2) {
          response.destroy();
          return;
        }
        if (index < chunks.length) send({ content: chunks[index++] });
        else if (!prompt.includes('[slow]') || !holdSlow) {
          clearInterval(timer);
          send({}, 'stop');
          response.end('data: [DONE]\n\n');
        }
      },
      prompt.includes('[slow]') ? 70 : 3,
    );
    response.on('close', () => {
      clearInterval(timer);
      if (!response.writableEnded) cancelled++;
    });
  };
  const server = options ? https.createServer(options.tls, listener) : http.createServer(listener);
  const sockets = new WebSocketServer({ noServer: true });
  server.on('upgrade', (request, socket, head) => {
    if (
      !request.headers.authorization?.startsWith('Bearer ') ||
      request.headers.authorization === 'Bearer rejected-key' ||
      !request.url?.startsWith('/v1/')
    ) {
      socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
      return;
    }
    sockets.handleUpgrade(request, socket, head, (ws) => {
      const send = (item: object) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(item));
      };
      let spoke = false;
      ws.on('message', (raw) => {
        const event = JSON.parse(raw.toString());
        voiceReceived.push(event);
        if (event.type === 'session.start') {
          send({ type: 'session.started', session: { id: 'fixture-live' } });
        } else if (event.type === 'session.input_audio.append' && !spoke) {
          spoke = true;
          send({
            type: 'session.input_transcript.delta',
            delta: livePrompt,
            start_ms: 0,
            end_ms: 300,
          });
          send({
            type: 'session.output_transcript.delta',
            delta: 'Hello from GPT-Live.',
            start_ms: 300,
            end_ms: 500,
          });
          send({ type: 'session.output_audio.delta', delta: pcm.toString('base64') });
          const delegation = {
            type: 'session.delegation.created',
            offset_ms: 300,
            delegation: { id: 'fixture-delegation', target: 'client' },
          };
          send(delegation);
          send(delegation);
        } else if (event.type === 'session.close') {
          send({ type: 'session.closed', usage: {} });
          ws.close();
        } else if (event.type === 'session.update') send({ type: 'session.updated', session: {} });
        else if (event.type === 'response.create') {
          send({ type: 'response.output_audio.delta', delta: pcm.toString('base64') });
          send({ type: 'response.done', response: { status: 'completed' } });
        }
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    baseUrl: `${options ? 'https' : 'http'}://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
    received,
    mediaReceived,
    voiceReceived,
    png,
    wav,
    queueOperations: (prompt: string, input: { steps: FixtureStep[] }, provisional?: string) =>
      toolReplies.set(prompt, [
        ...(toolReplies.get(prompt) ?? []),
        { name: 'fixture_operations', input, provisional },
      ]),
    continueWithOperations: (prompt: string, input: { steps: FixtureStep[] }) =>
      continuedReplies.set(prompt, { name: 'fixture_operations', input }),
    queueTool: (prompt: string, name: string, input: unknown, provisional?: string) =>
      toolReplies.set(prompt, [...(toolReplies.get(prompt) ?? []), { name, input, provisional }]),
    continueWithTool: (prompt: string, name: string, input: unknown) =>
      continuedReplies.set(prompt, { name, input }),
    onToolResult: (prompt: string, handler: (result: unknown) => ToolReply | undefined) =>
      toolResultReplies.set(prompt, handler),
    finalReply: (prompt: string, answer: string) => finalReplies.set(prompt, answer),
    setLivePrompt: (value: string) => {
      livePrompt = value;
    },
    setModels: (value: string[]) => {
      models = value;
    },
    setCatalogStatus: (value: number) => {
      catalogStatus = value;
    },
    holdSlow: () => {
      holdSlow = true;
    },
    releaseSlow: () => {
      holdSlow = false;
    },
    get cancelled() {
      return cancelled;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        sockets.clients.forEach((socket) => socket.terminate());
        sockets.close();
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
