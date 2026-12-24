import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import {
  evidenceSchema,
  executionLimits,
  modelReference,
  officialOpenAI,
  programSkillSource,
  programLimits,
  programJournalSchema,
  runtimeOperations,
  runtimeSettingsSchema,
  workspaceFilename,
  type CapabilityHostRequest,
  type ChatMessage,
  type MediaAsset,
  type ExecutionHistoryEntry,
  type RuntimeArgs,
  type RuntimeResult,
  type RuntimeRegistry,
  type RuntimeSettings,
} from '@aria/shared';
import { z } from 'zod';
import type { CapabilityStorage } from '../capability-storage';
import { decodeSkillText } from '../skill-bundles';
import type { SecretCipher } from '../provider-storage';
import type { MediaStorage } from '../media-storage';
import {
  listFiles,
  readFileLines,
  repository,
  searchFiles,
} from '../project';
import { downloadVerified } from './downloads';
import { editWorkbook, extractDocument, inspectWorkbook } from './extraction';
import { documentFormats } from './file-formats';
import { LocalEmbeddings, embeddingRevision } from './embeddings';
import { DocumentLibrary } from './library';
import { Knowledge, type SearchFile } from './knowledge';
import { RemoteEmbeddings } from './remote-embeddings';
import { DockerSandbox, sandboxImage } from './sandbox';
import { LocalShell, localShellSupported } from './local-shell';
import { digest, RuntimeError, RuntimeStore } from './store';
import { ProgramRuntime } from './programs';

type RuntimeRequest = Extract<CapabilityHostRequest, { type: 'runtime' }>;
const storedCheckpointSchema = z.strictObject({
  responseId: z.string().regex(/^resp_[A-Za-z0-9_-]{1,240}$/),
  final: z.boolean(),
  privateContent: z.boolean(),
});
type Grant = (title: string, detail: string, signal: AbortSignal, executionGrant?: string) => Promise<boolean>;

function checked<T>(result: { success: true; data: T } | { success: false }): T {
  if (!result.success) throw new RuntimeError('INVALID_ARGUMENT', 'The runtime input is invalid.');
  return result.data;
}

function renderCommandOutput(bytes: Buffer) {
  const text = stripVTControlCharacters(bytes.toString('utf8'));
  return Array.from(text, (character) => {
    const code = character.charCodeAt(0);
    return code === 9 || code === 10 || (code >= 32 && code !== 127) ? character : '';
  })
    .join('')
    .replace(
      /((?:Bearer |(?:api[_-]?key|token|password)\s*[:=]\s*)["']?)[^'"\s,;]{6,}/gi,
      '$1[redacted]',
    );
}

export class DesktopRuntime {
  readonly store: RuntimeStore;
  readonly knowledge: Knowledge;
  readonly library: DocumentLibrary;
  readonly embeddings: LocalEmbeddings;
  readonly programs = new ProgramRuntime();
  private readonly localShell: LocalShell;
  private engine?: DockerSandbox;
  private readonly busy = new Set<string>();
  private readonly grants = new Map<string, Set<string>>();
  private readonly unavailable = new Set<string>();
  private readonly verified = new Set<string>();
  private sweepTimer?: ReturnType<typeof setInterval>;
  private hostedCleanup = Promise.resolve();
  private readonly stopping = new AbortController();

  constructor(
    private readonly directory: string,
    private readonly assets: MediaStorage,
    private readonly skills: CapabilityStorage,
    private readonly scopeAssets: (conversation: string) => ReadonlySet<string>,
    private readonly approve: Grant,
    private readonly providerIdentity: () => string | undefined,
    private readonly resolveRegistry: () => Promise<RuntimeRegistry>,
    private readonly programCipher: SecretCipher,
    private readonly restrictedLocalShellContext: (requestId: string) => boolean,
    private readonly workspaces: () => { id: string; name: string; root: string; branch: string | null }[] = () => [],
  ) {
    this.store = skills.runtimeStore;
    this.knowledge = new Knowledge(this.store, extractDocument);
    this.library = new DocumentLibrary(directory, this.store);
    this.embeddings = new LocalEmbeddings(directory);
    this.localShell = new LocalShell(directory);
  }

  history(): ExecutionHistoryEntry[] {
    return this.store.db
      .prepare(
        `SELECT id, operation, state, started, elapsed, exit_code FROM attempts
         UNION ALL SELECT id, 'program.' || backend, state, started, finished - started, NULL FROM programs
         UNION ALL SELECT fingerprint, operation, state, started, finished - started, NULL
         FROM dispatch_receipts WHERE operation IS NOT NULL
         ORDER BY started DESC LIMIT 50`,
      )
      .all()
      .map((row) => ({
        id: String(row.id),
        operation: String(row.operation),
        state: String(row.state),
        started: Number(row.started),
        elapsed: row.elapsed === null ? null : Number(row.elapsed),
        exitCode: row.exit_code === null ? null : Number(row.exit_code),
      }));
  }

  settings() {
    return this.store.settings;
  }

  async configure(value: RuntimeSettings) {
    const previous = this.store.settings;
    const parsed = runtimeSettingsSchema.parse(value);
    const next = 'embeddingTarget' in parsed
      ? parsed
      : { ...parsed, embeddingTarget: previous.embeddingTarget };
    if (
      next.embeddingTarget &&
      (next.embeddingTarget.connectionId !== previous.embeddingTarget?.connectionId ||
        next.embeddingTarget.model !== previous.embeddingTarget?.model)
    )
      await this.verifyEmbeddingTarget(next.embeddingTarget);
    if (previous.engineSocket !== next.engineSocket) await this.sweep(this.sandbox(), true);
    this.store.settings = next;
    await this.expireArtifacts();
  }

  async saveEmbeddingTarget(target: RuntimeSettings['embeddingTarget']) {
    if (target) await this.verifyEmbeddingTarget(target);
    const settings = { ...this.store.settings, embeddingTarget: target };
    this.store.settings = settings;
    return settings;
  }

  private async verifyEmbeddingTarget(target: NonNullable<RuntimeSettings['embeddingTarget']>) {
    const remote = RemoteEmbeddings.resolve(await this.resolveRegistry(), target);
    await remote.embed(
      ['Aria embedding test.', 'Synthetic input for vector search.'],
      this.stopping.signal,
    );
  }

  private sandbox() {
    const { engineSocket } = this.store.settings;
    if (!this.engine || this.engine.endpoint !== engineSocket)
      this.engine = new DockerSandbox(engineSocket);
    return this.engine;
  }

  async inspect(signal: AbortSignal, backend = localShellSupported ? 'local' : 'managed') {
    if (backend === 'local')
      return {
        backend,
        ...await this.localShell.probe(signal),
        commandMs: this.store.settings.commandMs,
      };
    const engine = this.sandbox();
    const probe = await engine.probe(AbortSignal.any([signal, AbortSignal.timeout(8000)]));
    return {
      backend: 'managed',
      os: probe.os,
      architecture: probe.architecture,
      image: sandboxImage,
      runtime: 'POSIX shell and Python; exact version is verified on session creation',
      network: 'offline',
      commandMs: this.store.settings.commandMs,
    };
  }

  verifyProgramImage(image: string, signal: AbortSignal) {
    return this.programs.probe(this.sandbox(), image, signal);
  }

  async inspectProgramResult(conversation: string, id: string) {
    const payload = this.store.programResult(conversation, id);
    if (!payload || !(await this.programCipher.available()))
      throw new Error('The saved program result is unavailable or has expired.');
    const { result } = await this.programCipher.decrypt(payload);
    return JSON.stringify(JSON.parse(result), null, 2);
  }

  async dispatch(
    request: RuntimeRequest,
    signal: AbortSignal,
    onApproval?: () => void,
  ): Promise<RuntimeResult> {
    if (request.voiceSessionId)
      throw new RuntimeError('PERMISSION_DENIED', 'Open desktop chat to use the runtime.');
    signal.throwIfAborted();
    if (request.operation === 'artifacts.publish' || request.operation === 'files.edit_workbook')
      await this.expireArtifacts();
    switch (request.operation) {
      case 'program.checkpoint': {
        const input = checked(storedCheckpointSchema.safeParse(request.input));
        const provider = this.providerIdentity();
        const settings = this.skills.policy().programming;
        if (!provider || request.primary.endpoint.replace(/\/$/, '') !== officialOpenAI ||
          settings?.backend !== 'openai-responses' || settings.continuation !== 'stored' ||
          !(await this.programCipher.available()))
          throw new RuntimeError('CAPABILITY_UNAVAILABLE', 'Encrypted stored-response recovery is unavailable.');
        const payload = await this.programCipher.encrypt(JSON.stringify(input));
        signal.throwIfAborted();
        if (provider !== this.providerIdentity())
          throw new RuntimeError('PERMISSION_DENIED', 'The provider changed before recording this response.');
        const now = Date.now();
        this.store.transaction(() => {
          this.store.db.prepare('DELETE FROM provider_checkpoints WHERE expires <= ?').run(now);
          this.store.db.prepare(`
            INSERT INTO provider_checkpoints VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(conversation, turn, request) DO UPDATE SET
              payload = excluded.payload, expires = excluded.expires
            WHERE provider_checkpoints.provider = excluded.provider
              AND provider_checkpoints.revision = excluded.revision
          `).run(request.conversationId, request.assistantMessageId, request.requestId, provider,
            request.revision, payload, now + 24 * 60 * 60_000);
        });
        return {};
      }
      case 'program.journal': {
        const provider = this.providerIdentity();
        const settings = this.skills.policy().programming;
        if (!provider || !settings || settings.backend === 'off')
          throw new RuntimeError('PERMISSION_DENIED', 'Enable program execution in Tools settings.');
        const input = checked(programJournalSchema.safeParse(request.input));
        const result = input.action === 'finish' ? input.result : undefined;
        let sealed: Buffer | undefined;
        if (result && Buffer.byteLength(result) <= 24_000 && await this.programCipher.available().catch(() => false))
          sealed = await this.programCipher.encrypt(result).catch(() => undefined);
        signal.throwIfAborted();
        const saved = this.store.journalProgram(request, provider, sealed);
        return saved ? { data: { saved: true } } : {};
      }
      case 'program.start':
      case 'program.exchange':
      case 'program.stop': {
        const settings = this.skills.policy().programming;
        if (settings?.backend !== 'managed' || !settings.image)
          throw new RuntimeError('CAPABILITY_UNAVAILABLE', 'Verify an Aria program image in Tools settings.');
        if (request.operation === 'program.start' && request.input.skillSource !== undefined) {
          const ref = checked(programSkillSource.safeParse(request.input.skillSource));
          const script = await this.skills.executionScript(ref, ref.resourceId, signal, 'program');
          if (!script || script.bytes.length > programLimits.code)
            throw new RuntimeError('PERMISSION_DENIED', 'The approved program resource is unavailable.');
          const { bindings, toolCalls, milliseconds } = request.input;
          return this.programs.dispatch({
            ...request, input: { bindings, toolCalls, milliseconds, code: decodeSkillText(script.bytes) },
          }, this.sandbox(), settings.image, signal);
        }
        return this.programs.dispatch(request, this.sandbox(), settings.image, signal);
      }
      case 'hosted.resources': {
        const ident = z
          .string()
          .regex(/^\/(containers|files|vector_stores)\/[A-Za-z0-9_-]{4,100}$/);
        const operation = checked(
          z
            .discriminatedUnion('action', [
              z.strictObject({ action: z.literal('pending') }),
              z.strictObject({ action: z.literal('register'), path: ident }),
              z.strictObject({ action: z.literal('deleted'), path: ident }),
            ])
            .safeParse(request.input),
        );
        const provider = this.providerIdentity();
        if (!provider || new URL(request.primary.endpoint).origin !== 'https://api.openai.com')
          throw new RuntimeError(
            'PERMISSION_DENIED',
            'A verified hosted provider scope is required.',
          );
        const db = this.store.db;
        if (operation.action === 'pending') {
          const pending = db
            .prepare(
              'SELECT path FROM hosted_resources WHERE provider = ? AND conversation = ? AND request <> ? ORDER BY created LIMIT 24',
            )
            .all(provider, request.conversationId, request.requestId);
          return { data: { pending: pending.map((row) => String(row.path)) } };
        }
        if (operation.action === 'register')
          db.prepare('INSERT OR IGNORE INTO hosted_resources VALUES (?, ?, ?, ?, ?)').run(
            operation.path,
            provider,
            request.conversationId,
            request.requestId,
            Date.now(),
          );
        else
          db.prepare(
            'DELETE FROM hosted_resources WHERE path = ? AND provider = ? AND conversation = ?',
          ).run(operation.path, provider, request.conversationId);
        return {};
      }
      case 'knowledge.record_native': {
        const input = checked(
          evidenceSchema.omit({ id: true }).array().max(6).safeParse(request.input.evidence),
        );
        const verified = [];
        for (const item of input) {
          const file = await this.getScoped(request.conversationId, item.fileId);
          if (
            item.provenance !== 'openai' ||
            item.version !== digest(file.bytes) ||
            item.name !== file.asset.name
          )
            throw new RuntimeError(
              'PERMISSION_DENIED',
              'An OpenAI citation does not match its approved file version.',
            );
          const id = randomUUID();
          const document = `${request.conversationId}/${item.fileId}`;
          const db = this.store.db;
          db.prepare("INSERT OR IGNORE INTO documents VALUES (?, ?, NULL, ?, ?, 'provider')").run(
            document,
            request.conversationId,
            file.asset.name,
            item.version,
          );
          const evidence = { ...item, id };
          db.prepare('INSERT INTO evidence VALUES (?, ?, ?, ?, ?)').run(
            id,
            request.conversationId,
            document,
            item.version,
            JSON.stringify(evidence),
          );
          verified.push(evidence);
        }
        return { evidence: verified, privateContent: true };
      }
      case 'knowledge.prepare_search': {
        const { fileIds } = checked(runtimeOperations[request.operation].safeParse(request.input));
        return this.approveUpload(
          request,
          fileIds,
          'index these documents with OpenAI File Search',
          signal,
        );
      }
      case 'shell.inspect': {
        const { backend } = checked(runtimeOperations[request.operation].safeParse(request.input));
        return { data: await this.inspect(signal, backend) };
      }
      case 'files.read_document': {
        const { fileId, offset } = checked(
          runtimeOperations[request.operation].safeParse(request.input),
        );
        const file = await this.getScoped(request.conversationId, fileId);
        await this.allowContent(request, [file], signal);
        return this.knowledge.read(file, offset ?? 0, signal);
      }
      case 'files.inspect_workbook': {
        const { fileId, ...range } = checked(runtimeOperations[request.operation].safeParse(request.input));
        const file = await this.getWorkbook(request.conversationId, fileId);
        await this.allowContent(request, [file], signal);
        return { ...await inspectWorkbook(file.bytes, range, signal), privateContent: true };
      }
      case 'files.edit_workbook': {
        const { fileId, filename, changes } = checked(runtimeOperations[request.operation].safeParse(request.input));
        return this.lock(request.requestId, async () => {
          const file = await this.getWorkbook(request.conversationId, fileId);
          const bytes = await editWorkbook(file.bytes, changes, signal);
          this.checkArtifactCapacity(request.requestId, bytes.length);
          signal.throwIfAborted();
          const asset = await this.assets.put(bytes, filename, documentFormats['.xlsx']);
          await this.adoptArtifact(asset, request.conversationId, request.requestId, { stepId: request.stepId }, signal);
          return { artifact: { ...asset, storage: 'desktop' }, privateContent: true };
        });
      }
      case 'knowledge.list': {
        const semantic =
          Boolean(this.store.settings.embeddingTarget) || (await this.embeddings.available());
        return {
          data: {
            modes: semantic ? ['keyword', 'phrase', 'semantic', 'hybrid'] : ['keyword', 'phrase'],
            collections: this.library
              .list(true)
              .map(({ id, name, files }) => ({ id, name, files: files.length })),
          },
        };
      }
      case 'knowledge.search':
        return this.search(
          request,
          checked(runtimeOperations[request.operation].safeParse(request.input)),
          signal,
        );
      case 'shell.open': {
        const input = checked(runtimeOperations[request.operation].safeParse(request.input));
        if (input.backend === 'openai-hosted') {
          const destinations = input.allowDomains?.join(', ') || 'Network access disabled';
          const references =
            input.hostedSkills?.map((skill) => `${skill.skill_id}@${skill.version}`) ?? [];
          const inline = input.inlineSkills?.map((skill) => `${skill.id}@${skill.version}`) ?? [];
          const authorization = await this.approveUpload(
            request,
            input.inputs ?? [],
            `open an OpenAI-hosted Shell workspace
Network: ${destinations}
Skills: ${[...references, ...inline].join(', ') || 'none'}`,
            signal,
          );
          const inlineSkills = [];
          for (const ref of input.inlineSkills ?? []) {
            const bundle = await this.skills.hostedBundle(ref, signal);
            if (!bundle)
              throw new RuntimeError(
                'PERMISSION_DENIED',
                'The approved skill version changed or is unavailable.',
              );
            inlineSkills.push(bundle);
          }
          return { ...authorization, data: { ...authorization.data, inlineSkills } };
        }
        if (input.allowDomains?.length || input.hostedSkills?.length || input.inlineSkills?.length)
          throw new RuntimeError(
            'INVALID_ARGUMENT',
            'Hosted skills and domain grants apply only to a hosted workspace.',
          );
        return this.open(request, input, signal);
      }
      case 'shell.run': {
        const input = checked(runtimeOperations[request.operation].safeParse(request.input));
        return this.lock(input.sessionId, () =>
          this.run(
            request,
            input.sessionId,
            input.commands.map((command) => ['/bin/sh', '-c', command]),
            input.timeoutMs,
            signal,
            onApproval,
          ),
        );
      }
      case 'shell.fetch': {
        const input = checked(runtimeOperations[request.operation].safeParse(request.input));
        return this.lock(input.sessionId, async () => {
          const engine = this.authorizeManagedSession(request, input.sessionId);
          if (
            !(await this.approve(
              'Download a workspace file?',
              `Download the approved file from ${new URL(input.url).origin} into this conversation's isolated workspace.\n\nURL: ${input.url.slice(0, 500)}\nSHA-256: ${input.sha256}`,
              signal,
            ))
          )
            throw new RuntimeError('PERMISSION_DENIED', 'The workspace download was declined.');
          signal.throwIfAborted();
          const attempt = this.store.begin(request, input.sessionId, [request.operation, input]);
          try {
            const bytes = await downloadVerified(input.url, input.sha256, signal);
            await engine.stage(input.sessionId, 'inputs', input.name, bytes, signal);
            this.store.finish(attempt, 'completed');
            return { data: { path: `/workspace/inputs/${input.name}`, size: bytes.byteLength } };
          } catch (error) {
            this.store.finish(attempt, signal.aborted ? 'uncertain' : 'failed');
            throw error;
          }
        });
      }
      case 'skills.run_script': {
        const input = checked(runtimeOperations[request.operation].safeParse(request.input));
        return this.lock(input.sessionId, async () => {
          const engine = this.authorizeManagedSession(request, input.sessionId);
          const script = await this.skills.executionScript(input.skill, input.scriptId, signal);
          if (!script)
            throw new RuntimeError(
              'PERMISSION_DENIED',
              'The selected script version is unavailable.',
            );
          if (
            !(await this.approve(
              'Run a reviewed skill script?',
              `Skill: ${input.skill.id}\nScript: ${script.name}\nVersion: ${input.skill.version}\nEnvironment: offline Aria workspace` +
                (request.programId ? `\nWorkspace: ${input.sessionId}\nArguments: ${JSON.stringify(input.arguments ?? [])}` : ''),
              signal,
            ))
          )
            throw new RuntimeError('PERMISSION_DENIED', 'Skill execution was declined.');
          signal.throwIfAborted();
          const name = `${script.digest}.${script.extension}`;
          await this.stage(
            input.sessionId,
            input.scriptId,
            name,
            script.bytes,
            engine,
            signal,
            'skills',
          );
          return this.run(
            request,
            input.sessionId,
            [
              [
                script.extension === 'py' ? 'python3' : '/bin/sh',
                `/workspace/skills/${name}`,
                ...(input.arguments ?? []),
              ],
            ],
            input.timeoutMs,
            signal,
          );
        });
      }
      case 'artifacts.publish': {
        const input = checked(runtimeOperations[request.operation].safeParse(request.input));
        return this.lock(input.sessionId, async () => {
          const engine = this.authorizeSession(request, input.sessionId);
          const bytes = await engine.output(input.sessionId, input.filename, signal);
          const version = digest(bytes);
          const existing = this.store.db
            .prepare(
              `
            SELECT id FROM artifacts WHERE conversation = ? AND request = ? AND session = ?
              AND filename = ? AND version = ? AND state = 'available'
          `,
            )
            .get(
              request.conversationId,
              request.requestId,
              input.sessionId,
              input.filename,
              version,
            );
          if (existing) {
            const { asset } = await this.assets.get(String(existing.id));
            return { artifact: { ...asset, storage: 'desktop' } };
          }
          this.checkArtifactCapacity(request.requestId, bytes.length);
          const extension = path.extname(input.filename).toLowerCase();
          const textual = /\.(txt|md|csv|tsv|json|html|py|js|ts|sh|css|xml|yaml|yml|sql)$/i.test(
            extension,
          );
          if (extension === '.json')
            JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
          const asset = await this.assets.put(
            bytes,
            input.filename,
            textual ? 'text/plain' : undefined,
          );
          try {
            if (['.pdf', '.xlsx', '.docx', '.pptx'].includes(extension)) {
              await extractDocument(asset, bytes, signal).catch((error: unknown) => {
                if (!(
                  extension === '.pdf' &&
                  error instanceof RuntimeError &&
                  error.message.includes('requires OCR')
                ))
                  throw error;
              });
            }
            signal.throwIfAborted();
            this.recordArtifact(
              asset,
              bytes,
              request.conversationId,
              request.requestId,
              request.stepId,
              input.sessionId,
              engine instanceof LocalShell ? 'local-shell' : 'managed',
            );
            return { artifact: { ...asset, storage: 'desktop' } };
          } catch (error) {
            await this.assets.remove(asset.id);
            throw error;
          }
        });
      }
      case 'workspace.list_projects': {
        checked(runtimeOperations[request.operation].safeParse(request.input));
        return {
          data: {
            projects: this.workspaces().map(({ id, name, branch }) => ({ id, name, branch })),
          },
        };
      }
      case 'workspace.repo_info': {
        const { projectId } = checked(runtimeOperations[request.operation].safeParse(request.input));
        const project = this.resolveWorkspace(projectId);
        const [repo, entries] = await Promise.all([
          repository(project.root),
          listFiles(project.root, ''),
        ]);
        return {
          data: {
            project: { id: project.id, name: project.name },
            repository: repo,
            entries: entries.slice(0, 40),
            truncated: entries.length > 40,
          },
        };
      }
      case 'workspace.list_files': {
        const { projectId, path: relative } = checked(
          runtimeOperations[request.operation].safeParse(request.input),
        );
        const project = this.resolveWorkspace(projectId);
        const entries = await this.runWorkspaceIo(() => listFiles(project.root, relative ?? ''));
        return {
          data: {
            projectId: project.id,
            path: relative ?? '',
            entries: entries.slice(0, 200),
            truncated: entries.length > 200,
          },
        };
      }
      case 'workspace.search_files': {
        const { projectId, query, path: relative, limit } = checked(
          runtimeOperations[request.operation].safeParse(request.input),
        );
        const project = this.resolveWorkspace(projectId);
        await this.allowWorkspaceContent(request, project, signal);
        const result = await this.runWorkspaceIo(() =>
          searchFiles(
            project.root,
            relative ?? '',
            query,
            limit ?? 20,
            signal,
          ),
        );
        return { data: { projectId: project.id, ...result }, privateContent: true };
      }
      case 'workspace.read_file': {
        const { projectId, path: relative, startLine, maxLines } = checked(
          runtimeOperations[request.operation].safeParse(request.input),
        );
        const project = this.resolveWorkspace(projectId);
        await this.allowWorkspaceContent(request, project, signal);
        const result = await this.runWorkspaceIo(() =>
          readFileLines(
            project.root,
            relative,
            startLine ?? 1,
            maxLines ?? 200,
          ),
        );
        return { data: { projectId: project.id, ...result }, privateContent: true };
      }
    }
    throw new RuntimeError(
      'CAPABILITY_UNAVAILABLE',
      'The operation requires a different desktop runtime driver.',
    );
  }

  private resolveWorkspace(projectId: string) {
    const project = this.workspaces().find((item) => item.id === projectId);
    if (!project)
      throw new RuntimeError('PERMISSION_DENIED', 'Choose a registered project folder.');
    return project;
  }

  private async runWorkspaceIo<T>(task: () => Promise<T>): Promise<T> {
    try {
      return await task();
    } catch (error) {
      if (error instanceof RuntimeError) throw error;
      const message = error instanceof Error ? error.message : 'Unable to access project path.';
      if (message.includes('outside') || message.includes('relative')) {
        throw new RuntimeError('PERMISSION_DENIED', message);
      }
      throw error;
    }
  }

  private async allowWorkspaceContent(
    request: RuntimeRequest,
    project: { id: string; name: string },
    signal: AbortSignal,
  ) {
    const scope = !request.programId
      ? digest(JSON.stringify([request.primary, request.revision, 'workspace', project.id]))
      : undefined;
    const fingerprint = digest(
      JSON.stringify([
        request.primary,
        request.revision,
        'workspace',
        project.id,
        request.operation,
        request.input,
        request.programId ?? null,
      ]),
    );
    const grants = this.grants.get(request.requestId) ?? new Set<string>();
    if (scope || !grants.has(fingerprint)) {
      if (
        !(await this.approve(
          'Share workspace files with the configured model?',
          `Allow excerpts from project "${project.name}" to ${request.primary.model} at ${new URL(request.primary.endpoint).origin}.` +
            (request.programId
              ? `\n\nProgram operation: ${request.operation}\nArguments: ${JSON.stringify(request.input)}`
              : ''),
          signal,
          scope,
        ))
      )
        throw new RuntimeError(
          'PERMISSION_DENIED',
          'Sharing workspace files with the model was declined.',
        );
      signal.throwIfAborted();
      if (!scope) this.grants.set(request.requestId, grants.add(fingerprint));
    }
  }

  private async getScoped(conversation: string, id: string) {
    if (
      !this.scopeAssets(conversation).has(id) &&
      !this.store.db
        .prepare(
          "SELECT 1 FROM artifacts WHERE id = ? AND conversation = ? AND state = 'available'",
        )
        .get(id, conversation)
    )
      throw new RuntimeError(
        'PERMISSION_DENIED',
        'This file does not belong to the authorized conversation.',
      );
    return this.assets.get(id);
  }

  private async getWorkbook(conversation: string, id: string) {
    const file = await this.getScoped(conversation, id);
    if (file.asset.mimeType !== documentFormats['.xlsx'] || file.bytes.length > executionLimits.assetBytes)
      throw new RuntimeError('INVALID_ARGUMENT', 'Choose an authorized .xlsx workbook up to 20 MB.');
    return file;
  }

  private async approveUpload(
    request: RuntimeRequest,
    ids: string[],
    action: string,
    signal: AbortSignal,
  ) {
    const files = await Promise.all(
      [...new Set(ids)].map((id) => this.getScoped(request.conversationId, id)),
    );
    if (
      !(await this.approve(
        'Authorize an OpenAI-hosted operation?',
        `Allow Aria to ${action}. OpenAI receives the full contents of these files.

${
  files
    .map(({ asset }) => asset.name)
    .join('\n')
    .slice(0, 900) || 'No input files selected.'
}`,
        signal,
      ))
    )
      throw new RuntimeError('PERMISSION_DENIED', 'The OpenAI-hosted operation was declined.');
    signal.throwIfAborted();
    const attempt = this.store.begin(request, null, [request.operation, request.input]);
    this.store.finish(attempt, 'authorized');
    return {
      data: {
        versions: Object.fromEntries(files.map(({ asset, bytes }) => [asset.id, digest(bytes)])),
      },
      privateContent: files.length > 0,
    };
  }

  private async allowContent(request: RuntimeRequest, files: SearchFile[], signal: AbortSignal, lexical = false) {
    const versions = files.map(({ asset, bytes }) => [asset.id, digest(bytes)]).sort();
    const scope = lexical && !request.programId
      ? digest(JSON.stringify([request.primary, request.revision, request.operation, versions])) : undefined;
    const fingerprint = digest(
      JSON.stringify([
        request.primary,
        versions,
        request.revision, request.operation, request.input, request.programId ?? null,
      ]),
    );
    const grants = this.grants.get(request.requestId) ?? new Set<string>();
    if (scope || !grants.has(fingerprint)) {
      if (
        !(await this.approve(
          'Share document content with the configured model?',
        `Allow results from the selected files to ${request.primary.model} at ${new URL(request.primary.endpoint).origin}.\n\n${files
            .map(({ asset }) => asset.name)
            .join('\n')
            .slice(0, 900)}` + (request.programId
              ? `\n\nProgram operation: ${request.operation}\nArguments: ${JSON.stringify(request.input)}`
              : ''),
          signal, scope,
        ))
      )
        throw new RuntimeError(
          'PERMISSION_DENIED',
          'Sharing document content with the model was declined.',
        );
      signal.throwIfAborted();
      if (!scope) this.grants.set(request.requestId, grants.add(fingerprint));
    }
  }

  release(requestId: string) {
    this.revokeExecution(requestId);
    this.store.interruptDispatches(requestId);
    void this.programs.release(requestId);
    if (this.skills.policy().programming?.backend && this.skills.policy().programming?.backend !== 'off')
      this.store.interruptPrograms(requestId);
    if (this.store.hasHostedResources(requestId)) this.cleanHostedResources(requestId);
  }

  revokeExecution(requestId: string) { this.grants.delete(requestId); }

  cleanHostedResources(requestId?: string) {
    if (!this.store.hasHostedResources(requestId)) return;
    this.hostedCleanup = this.hostedCleanup.then(async () => {
      const identity = this.providerIdentity();
      if (!identity || this.stopping.signal.aborted) return;
      const select = this.store.db.prepare(`
        SELECT path FROM hosted_resources WHERE provider = ?
          AND (? IS NULL OR request = ?) ORDER BY path LIKE '/files/%', created LIMIT 24
      `);
      const rows = select.all(identity, requestId ?? null, requestId ?? null);
      if (!rows.length) return;
      const registry = await this.resolveRegistry();
      const connection = registry.connections.find((item) =>
        item.baseUrl.replace(/\/$/, '') === officialOpenAI &&
        item.models.some((model) => modelReference(item.id, model.id) === registry.primary));
      if (!connection?.apiKey || this.providerIdentity() !== identity) return;
      for (const row of rows) {
        if (this.stopping.signal.aborted || this.providerIdentity() !== identity) return;
        const resource = String(row.path);
        if (!/^\/(containers|files|vector_stores)\/[A-Za-z0-9_-]{4,100}$/.test(resource)) continue;
        const response = await fetch(officialOpenAI + resource, {
          method: 'DELETE', redirect: 'error',
          headers: { Authorization: `Bearer ${connection.apiKey}` },
          signal: AbortSignal.any([this.stopping.signal, AbortSignal.timeout(3000)]),
        }).catch(() => undefined);
        await response?.body?.cancel().catch(() => undefined);
        if (response?.ok || response?.status === 404)
          this.store.db.prepare('DELETE FROM hosted_resources WHERE provider = ? AND path = ?')
            .run(identity, resource);
      }
    }).catch(() => undefined);
  }

  private async search(
    request: RuntimeRequest,
    input: RuntimeArgs<'knowledge.search'>,
    signal: AbortSignal,
  ) {
    const semantic = input.mode === 'semantic' || input.mode === 'hybrid';
    const target = this.store.settings.embeddingTarget;
    const registry = semantic && target ? await this.resolveRegistry() : undefined;
    if (registry?.spendingLimitUsdMicros !== undefined)
      throw new RuntimeError('CAPABILITY_UNAVAILABLE', 'Remote embeddings have no verified rate for your turn spending cap.');
    const remote = registry && target ? RemoteEmbeddings.resolve(registry, target) : undefined;
    if (semantic && !remote && !(await this.embeddings.available()))
      throw new RuntimeError(
        'CAPABILITY_UNAVAILABLE',
        'Select a verified embedding backend for semantic and hybrid search.',
      );
    const files: (SearchFile & { collection?: string })[] = [];
    if (input.collectionIds?.length) {
      const authorized = new Map(
        this.library.list(true).map((collection) => [collection.id, collection]),
      );
      for (const id of new Set(input.collectionIds)) {
        const collection = authorized.get(id);
        if (!collection)
          throw new RuntimeError(
            'PERMISSION_DENIED',
            'A selected knowledge collection is unavailable.',
          );
        for (const file of collection.files) {
          if (input.fileIds && !input.fileIds.includes(file.id)) continue;
          if (files.length >= 16)
            throw new RuntimeError(
              'BUDGET_EXCEEDED',
              'Select up to sixteen files for a single library search.',
            );
          files.push({ ...(await this.library.get(id, file.id)), collection: id });
        }
      }
    } else {
      const fileIds = [
        ...new Set(input.fileIds ?? [...this.scopeAssets(request.conversationId)].slice(-8)),
      ];
      for (const id of fileIds) {
        const file = await this.getScoped(request.conversationId, id);
        if (
          file.asset.mimeType === 'text/plain' ||
          (file.asset.mimeType.startsWith('application/') &&
            file.asset.mimeType !== 'application/zip')
        )
          files.push(file);
      }
    }
    if (files.reduce((size, file) => size + file.bytes.length, 0) > 80_000_000)
      throw new RuntimeError('BUDGET_EXCEEDED', 'Choose a smaller document scope for this search.');
    if (files.length) await this.allowContent(request, files, signal, !semantic);
    const indexStarted = Date.now();
    const indexed: string[] = [];
    const problems: string[] = [];
    for (const file of files) {
      signal.throwIfAborted();
      try {
        indexed.push(
          await this.knowledge.index(
            file,
            file.collection
              ? { collection: file.collection }
              : { conversation: request.conversationId },
            signal,
          ),
        );
      } catch (error) {
        signal.throwIfAborted();
        problems.push(
          `${file.asset.name}: ${error instanceof RuntimeError ? error.message : 'Extraction failed.'}`,
        );
      }
    }
    const indexMs = Date.now() - indexStarted;
    if (remote && indexed.length) {
      if (
        !(await this.approve(
          'Send passages to the configured embedding provider?',
          `Allow Aria to send the search query and passages from these documents to ${remote.origin} to build vectors.

${files
  .map(({ asset }) => asset.name)
  .join(' • ')
  .slice(0, 900)}`,
          signal,
        ))
      )
        throw new RuntimeError('PERMISSION_DENIED', 'The embedding transfer was declined.');
      signal.throwIfAborted();
    }
    const retrievalStart = Date.now();
    const dense = semantic
      ? await this.knowledge.semantic(
          indexed,
          input.query,
          remote?.revision ?? embeddingRevision,
          (texts, deadline) =>
            remote ? remote.embed(texts, deadline) : this.embeddings.embed(texts, deadline),
          signal,
        )
      : undefined;
    const evidence = this.knowledge.find(request.conversationId, indexed, input, dense);
    return {
      evidence,
      privateContent: files.length > 0,
      data: {
        searched: indexed.length,
        results: evidence.length,
        problems,
        indexMs,
        retrievalMs: Date.now() - retrievalStart,
      },
    };
  }

  private async open(
    request: RuntimeRequest,
    input: RuntimeArgs<'shell.open'>,
    signal: AbortSignal,
  ) {
    const engine = input.backend === 'local' ? this.localShell : this.sandbox();
    const local = engine instanceof LocalShell;
    if (local) {
      this.requireLocalShellScope(request);
      if (input.inputs?.length)
        throw new RuntimeError('INVALID_ARGUMENT', 'Use a managed workspace to stage chat attachments.');
    }
    await engine.probe(AbortSignal.any([signal, AbortSignal.timeout(8000)]));
    await this.sweep(engine);
    if (engine !== this.localShell) await this.sweep(this.localShell);
    signal.throwIfAborted();
    const db = this.store.db;
    const files: SearchFile[] = [];
    for (const id of new Set(input.inputs ?? []))
      files.push(await this.getScoped(request.conversationId, id));
    if (files.length) await this.allowContent(request, files, signal);
    const identity = this.providerIdentity();
    const binding = identity ? digest(`${identity}/${request.revision}`) : null;
    let id = String(
      db
        .prepare(
          "SELECT id FROM sessions WHERE conversation = ? AND engine = ? AND provider = ? AND state = 'active' ORDER BY touched DESC LIMIT 1",
        )
        .get(request.conversationId, engine.endpoint, binding)?.id ?? '',
    );
    if (id) {
      const current = id;
      id = await this.lock(current, async () => {
        const owns = local ? await engine.owns(current)
          : await engine.owns(current, engine.profile(this.directory), signal);
        if (owns) return current;
        signal.throwIfAborted();
        await this.retire(current, engine);
        return '';
      });
    }
    let environment: Record<string, unknown> | undefined;
    if (!id) {
      if (
        Number(
          db.prepare("SELECT COUNT(*) AS count FROM sessions WHERE state = 'active'").get()?.count,
        ) >= executionLimits.workspaces
      )
        throw new RuntimeError('BUDGET_EXCEEDED', 'All runtime workspaces are in use.');
      id = randomUUID();
      db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, 'active')").run(
        id,
        request.conversationId,
        engine.endpoint,
        binding,
        Date.now(),
        Date.now(),
      );
      const created = id;
      await this.lock(created, async () => {
        try {
          if (local) await engine.create(created, signal);
          else environment = await engine.create(created, engine.profile(this.directory), signal);
        } catch (error) {
          await this.retire(created, engine);
          throw error;
        }
      });
      this.sweepTimer ??= setInterval(() => {
        void Promise.allSettled([this.sweep(this.sandbox()), this.sweep(this.localShell)]);
      }, 60_000);
      this.sweepTimer.unref();
    }
    this.verified.add(id);
    const workspaceId = id;
    return this.lock(id, async () => {
      this.authorizeSession(request, workspaceId);
      const paths: { id: string; path: string }[] = [];
      if (!local) {
        for (const { asset, bytes } of files) {
          const suffix = path
            .extname(asset.name)
            .slice(0, 12)
            .replace(/[^a-zA-Z.0-9]/g, '');
          const simple = asset.name.replace(/[^\p{L}\p{N}_. -]/gu, '_').slice(0, 100);
          const name = workspaceFilename.safeParse(simple).success
            ? `${asset.id}-${simple}`
            : `${asset.id}${suffix}`;
          await this.stage(workspaceId, asset.id, name, bytes, engine, signal);
          paths.push({ id: asset.id, path: `/workspace/inputs/${name}` });
        }
      }
      return {
        data: {
          sessionId: workspaceId,
          backend: input.backend,
          ...environment,
          inputs: paths,
          workingDirectory: local ? '.' : '/workspace/working',
          outputDirectory: local ? '../outputs' : '/workspace/outputs',
        },
        privateContent: files.length > 0,
      };
    });
  }

  private async stage(
    id: string,
    file: string,
    name: string,
    bytes: Buffer,
    engine: DockerSandbox,
    signal: AbortSignal,
    area: 'inputs' | 'skills' = 'inputs',
  ) {
    const version = digest(bytes);
    const old = this.store.db
      .prepare('SELECT version FROM staged_inputs WHERE session = ? AND asset = ?')
      .get(id, file);
    if (old?.version === version) return;
    if (old)
      throw new RuntimeError(
        'PERMISSION_DENIED',
        'The version of the staged file changed. Start a fresh workspace.',
      );
    try {
      await engine.stage(id, area, name, bytes, signal);
      signal.throwIfAborted();
      this.store.db
        .prepare('INSERT INTO staged_inputs VALUES (?, ?, ?, ?, ?)')
        .run(id, file, name, version, area);
    } catch (error) {
      await this.retire(id, engine);
      throw error;
    }
  }

  private authorizeSession(request: RuntimeRequest, id: string) {
    const identity = this.providerIdentity();
    const binding = identity ? digest(`${identity}/${request.revision}`) : null;
    const found = this.store.db
      .prepare(
        "SELECT engine FROM sessions WHERE id = ? AND conversation = ? AND provider = ? AND state = 'active' AND touched > ?",
      )
      .get(
        id,
        request.conversationId,
        binding,
        Date.now() - executionLimits.idleMs,
      );
    const engine = found?.engine === this.localShell.endpoint ? this.localShell : this.sandbox();
    if (!found || found.engine !== engine.endpoint || this.unavailable.has(id) || !this.verified.has(id))
      throw new RuntimeError(
        'CAPABILITY_UNAVAILABLE',
        'This authorized workspace expired or is unavailable. Prepare a fresh workspace.',
      );
    if (engine instanceof LocalShell) this.requireLocalShellScope(request);
    const scoped = this.scopeAssets(request.conversationId);
    const staged = this.store.db
      .prepare("SELECT asset FROM staged_inputs WHERE session = ? AND area = 'inputs'")
      .all(id);
    const artifactScope = this.store.db.prepare(
      'SELECT state FROM artifacts WHERE id = ? AND conversation = ?',
    );
    if (
      staged.some((file) => {
        const record = artifactScope.get(file.asset, request.conversationId);
        return record ? record.state !== 'available' : !scoped.has(String(file.asset));
      })
    )
      throw new RuntimeError(
        'PERMISSION_DENIED',
        'An input was removed from this workspace scope.',
      );
    this.store.db.prepare('UPDATE sessions SET touched = ? WHERE id = ?').run(Date.now(), id);
    return engine;
  }

  private authorizeManagedSession(request: RuntimeRequest, id: string) {
    const engine = this.authorizeSession(request, id);
    if (engine instanceof LocalShell)
      throw new RuntimeError('CAPABILITY_UNAVAILABLE', 'This operation requires an isolated managed workspace.');
    return engine;
  }

  private requireLocalShellScope(request: RuntimeRequest) {
    if (request.programId || this.restrictedLocalShellContext(request.requestId))
      throw new RuntimeError(
        'PERMISSION_DENIED',
        'Local Shell requires a direct chat operation without private memory or connector evidence.',
      );
  }

  private async lock<T>(id: string, operation: () => Promise<T>) {
    if (this.busy.has(id))
      throw new RuntimeError(
        'CAPABILITY_UNAVAILABLE',
        'The workspace is busy with another operation.',
      );
    this.busy.add(id);
    try {
      return await operation();
    } finally {
      this.busy.delete(id);
    }
  }

  private async run(
    request: RuntimeRequest,
    id: string,
    commands: string[][],
    requestedMs: number | undefined,
    signal: AbortSignal,
    onApproval?: () => void,
  ) {
    const engine = this.authorizeSession(request, id);
    const local = engine instanceof LocalShell;
    if (local) {
      if (commands.length !== 1 || commands[0][2].includes('\0'))
        throw new RuntimeError('INVALID_ARGUMENT', 'Submit one local shell command without null bytes.');
      onApproval?.();
      if (!(await this.approve('Run a command on this desktop?', engine.review(id, commands[0][2]), signal)))
        throw new RuntimeError('PERMISSION_DENIED', 'The local command was declined.');
      signal.throwIfAborted();
      this.requireLocalShellScope(request);
    }
    const maxMs = Math.min(requestedMs ?? 30_000, this.store.settings.commandMs);
    const started = Date.now();
    const results: Record<string, unknown>[] = [];
    let exit: number | null = null;
    let problem: RuntimeResult['commandProblem'];
    // Each command is journaled separately so a changed batch cannot replay an earlier side effect.
    for (const command of commands) {
      const remaining = maxMs - (Date.now() - started);
      if (remaining <= 0) break;
      const attempt = this.store.begin(request, id, [id, command]);
      const start = Date.now();
      try {
        const result = local
          ? await engine.run(id, command[2], signal, remaining)
          : await engine.run(id, command, signal, remaining);
        exit = result.code;
        const outcome = result.timedOut
          ? 'timeout'
          : result.aborted
            ? 'cancelled'
            : exit === null
              ? 'uncertain'
              : 'exit';
        this.store.finish(
          attempt,
          outcome === 'exit' ? (exit === 0 ? 'completed' : 'failed') : local ? 'uncertain' : outcome,
          exit ?? undefined,
        );
        if (result.recycled) await this.retire(id, engine);
        results.push({
          attemptId: attempt,
          outcome,
          exitCode: exit,
          durationMs: Date.now() - start,
          stdout: renderCommandOutput(result.stdout),
          stderr: renderCommandOutput(result.stderr),
          truncated: result.truncated,
          workspaceAvailable: !result.recycled,
        });
        if (outcome !== 'exit' || exit !== 0) {
          problem =
            outcome === 'timeout'
              ? {
                  code: 'TIMEOUT',
                  message: 'The command timed out. Available partial output was captured.',
                }
              : outcome === 'cancelled'
                ? { code: 'CANCELLED', message: 'The command was cancelled.' }
                : outcome === 'uncertain'
                  ? {
                      code: 'OUTCOME_UNCERTAIN',
                      message: 'The runtime could not verify the command outcome.',
                    }
                  : {
                      code: 'EXECUTION_FAILED',
                      message: `The command exited with status ${exit}.`,
                    };
          break;
        }
      } catch (error) {
        this.store.finish(attempt, 'uncertain');
        await this.retire(id, engine);
        throw error;
      }
    }
    return {
      data: {
        sessionId: id,
        results,
        completedCommands: results.length,
        requestedCommands: commands.length,
      },
      privateContent: true,
      ...(problem && { commandProblem: problem }),
    };
  }

  private async retire(id: string, engine: DockerSandbox | LocalShell) {
    this.unavailable.add(id);
    this.verified.delete(id);
    const removed = await engine.remove(id);
    this.store.db
      .prepare('UPDATE sessions SET state = ? WHERE id = ?')
      .run(removed ? 'expired' : 'cleanup', id);
    this.unavailable.delete(id);
  }

  private async sweep(engine: DockerSandbox | LocalShell, all = false) {
    if (engine instanceof DockerSandbox && engine.endpoint === this.localShell.endpoint) return;
    const idle = all ? Date.now() + 1 : Date.now() - executionLimits.idleMs;
    const rows = this.store.db
      .prepare(
        `
      SELECT id FROM sessions WHERE engine = ? AND
        (state = 'cleanup' OR (state = 'active' AND (touched < ? OR created < ?)))
    `,
      )
      .all(engine.endpoint, idle, Date.now() - 40 * 60_000);
    for (const row of rows) {
      const id = String(row.id);
      if (!this.busy.has(id) && !this.unavailable.has(id)) await this.retire(id, engine);
    }
  }

  private recordArtifact(
    asset: MediaAsset,
    bytes: Buffer,
    conversation: string,
    request: string,
    step: string,
    session: string,
    provenance: 'managed' | 'local-shell' | 'openai-shell' | 'computer' | 'conductor',
  ) {
    this.store.db
      .prepare('INSERT INTO artifacts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(
        asset.id,
        conversation,
        request,
        step,
        session,
        asset.name,
        asset.mimeType,
        asset.size,
        digest(bytes),
        Date.now(),
        'available',
        provenance,
      );
  }

  private checkArtifactCapacity(request: string, bytes: number) {
    const counts = this.store.db.prepare(`
      SELECT COALESCE(SUM(CASE WHEN request = ? THEN 1 ELSE 0 END), 0) AS per_turn,
        COALESCE(SUM(size), 0) AS total FROM artifacts WHERE state = 'available'
    `).get(request);
    if (Number(counts?.per_turn) >= 4 || Number(counts?.total) + bytes > 512_000_000)
      throw new RuntimeError('BUDGET_EXCEEDED', 'The generated file limit was reached. Remove earlier files or publish fewer outputs.');
  }

  async computerInput(conversation: string, assetId: string) {
    return this.getScoped(conversation, assetId);
  }

  computerScript(
    script: string,
    operation: (request: unknown, signal: AbortSignal) => Promise<unknown>,
    signal: AbortSignal,
  ) {
    const engine = this.sandbox();
    return engine.computerScript(engine.profile(this.directory), script, operation, signal);
  }

  async adoptComputerArtifact(
    request: RuntimeRequest,
    sessionId: string,
    name: string,
    bytes: Buffer,
    source: string,
    signal: AbortSignal,
  ) {
    const extension = path.extname(name).toLowerCase();
    const text = ['.txt', '.csv', '.md', '.json', '.tsv'].includes(extension);
    if (!text && !['.png', '.jpeg', '.jpg', '.pdf', '.docx', '.xlsx', '.pptx'].includes(extension))
      throw new RuntimeError(
        'INVALID_ARGUMENT',
        'Choose a supported text, image, PDF, or Office artifact format.',
      );
    const asset = await this.assets.put(bytes, name, text ? 'text/plain' : undefined);
    try {
      const expectedImage =
        extension === '.png'
          ? 'image/png'
          : ['.jpeg', '.jpg'].includes(extension)
            ? 'image/jpeg'
            : undefined;
      if (expectedImage && expectedImage !== asset.mimeType)
        throw new RuntimeError(
          'INVALID_ARGUMENT',
          'The downloaded file does not match its expected format.',
        );
      if (
        asset.mimeType === 'application/pdf' ||
        asset.mimeType.startsWith('application/vnd.openxmlformats')
      )
        await extractDocument(asset, bytes, signal).catch((error: unknown) => {
          if (!(
            asset.mimeType === 'application/pdf' &&
            error instanceof RuntimeError &&
            error.message.includes('requires OCR')
          ))
            throw error;
        });
      signal.throwIfAborted();
      this.store.transaction(() => {
        this.recordArtifact(
          asset,
          bytes,
          request.conversationId,
          request.requestId,
          request.stepId,
          sessionId,
          'computer',
        );
        this.store.db
          .prepare('INSERT INTO computer_artifact_sources VALUES (?, ?)')
          .run(asset.id, source);
      });
      return { ...asset, storage: 'desktop' as const };
    } catch (error) {
      await this.assets.remove(asset.id);
      throw error;
    }
  }

  async adoptArtifact(
    asset: MediaAsset,
    conversation: string,
    request: string,
    execution: { stepId: string; sessionId?: string },
    signal: AbortSignal,
  ) {
    try {
      const { bytes } = await this.assets.get(asset.id);
      if (
        asset.mimeType === 'application/pdf' ||
        asset.mimeType.startsWith('application/vnd.openxmlformats')
      )
        await extractDocument(asset, bytes, signal).catch((error: unknown) => {
          if (!(
            asset.mimeType === 'application/pdf' &&
            error instanceof RuntimeError &&
            error.message.includes('requires OCR')
          ))
            throw error;
        });
      signal.throwIfAborted();
      this.recordArtifact(
        asset,
        bytes,
        conversation,
        request,
        execution.stepId,
        execution.sessionId ?? execution.stepId,
        execution.sessionId ? 'openai-shell' : 'conductor',
      );
    } catch (error) {
      await this.assets.remove(asset.id);
      throw error;
    }
  }

  async preview(conversation: string, id: string) {
    const file = await this.getScoped(conversation, id);
    return (await this.knowledge.read(file, 0, AbortSignal.timeout(18000))).text;
  }

  async removeArtifact(conversation: string, id: string) {
    const db = this.store.db;
    const removed = db
      .prepare(
        "UPDATE artifacts SET state = 'deleted' WHERE conversation = ? AND id = ? AND state = 'available'",
      )
      .run(conversation, id);
    if (!removed.changes) throw new Error('This generated file is unavailable.');
    db.prepare('DELETE FROM documents WHERE id = ?').run(`${conversation}/${id}`);
    await this.assets.remove(id);
  }

  async resolveArtifact(id: string, conversation: string, request: string): Promise<MediaAsset> {
    await this.expireArtifacts();
    const row = this.store.db
      .prepare(
        "SELECT version FROM artifacts WHERE id = ? AND conversation = ? AND request = ? AND state = 'available'",
      )
      .get(id, conversation, request);
    if (!row) throw new Error('The generated file is unavailable to this turn.');
    const { asset, bytes } = await this.assets.get(id);
    if (digest(bytes) !== row.version)
      throw new Error('The generated file failed its integrity check.');
    return asset;
  }

  async recoverArtifacts(messages: ChatMessage[]) {
    if (!messages.some((message) => message.role === 'assistant')) return messages;
    const get = this.store.db.prepare(`
      SELECT id, version FROM artifacts WHERE conversation = ? AND request = ?
        AND state = 'available' ORDER BY created LIMIT 4
    `);
    let recovered: ChatMessage[] | undefined;
    for (const [index, message] of messages.entries()) {
      if (message.role !== 'assistant' || (message.assets?.length ?? 0) >= 4) continue;
      const current = message.assets ?? [];
      const rows = get.all(message.conversationId, message.requestId)
        .filter(({ id }) => !current.some((asset) => asset.id === id));
      if (!rows.length) continue;
      const additions: MediaAsset[] = [];
      for (const row of rows.slice(0, 4 - current.length)) {
        const saved = await this.assets.get(String(row.id)).catch(() => undefined);
        if (saved && digest(saved.bytes) === row.version) additions.push({ ...saved.asset, managed: true });
      }
      if (!additions.length) continue;
      recovered ??= [...messages];
      recovered[index] = { ...message, assets: [...current, ...additions] };
    }
    return recovered ?? messages;
  }

  async recoverStoredResponse(conversation: string, turn: string, request: string) {
    const provider = this.providerIdentity();
    const policy = this.skills.policy();
    if (!provider || policy.programming?.backend !== 'openai-responses' ||
      policy.programming.continuation !== 'stored')
      throw new Error('Stored response recovery requires the original OpenAI configuration.');
    const row = this.store.db.prepare(`
      SELECT payload FROM provider_checkpoints WHERE conversation = ? AND turn = ? AND request = ?
        AND provider = ? AND revision = ? AND expires > ?
    `).get(conversation, turn, request, provider, policy.revision, Date.now());
    if (!row || !ArrayBuffer.isView(row.payload) || !(await this.programCipher.available()))
      throw new Error('The encrypted response checkpoint is unavailable or expired.');
    const { result } = await this.programCipher.decrypt(Buffer.from(row.payload as Uint8Array));
    const checkpoint = storedCheckpointSchema.parse(JSON.parse(result));
    if (!checkpoint.final)
      throw new Error('The interrupted response has outstanding work. Review its activity before retrying.');
    const registry = await this.resolveRegistry();
    const connection = registry.connections.find((item) =>
      item.baseUrl.replace(/\/$/, '') === officialOpenAI &&
      item.models.some((model) => modelReference(item.id, model.id) === registry.primary));
    if (!connection?.apiKey || !registry.primary || this.providerIdentity() !== provider ||
      this.skills.policy().revision !== policy.revision)
      throw new Error('The OpenAI configuration changed. The stored response is unavailable.');
    const reply = await fetch(`${officialOpenAI}/responses/${checkpoint.responseId}`, {
      headers: { Authorization: `Bearer ${connection.apiKey}` },
      redirect: 'error',
      signal: AbortSignal.any([this.stopping.signal, AbortSignal.timeout(10_000)]),
    }).catch(() => undefined);
    if (!reply?.ok || !reply.body) {
      await reply?.body?.cancel().catch(() => undefined);
      throw new Error('OpenAI could not return the stored response.');
    }
    const reader = reply.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if ((size += value.byteLength) > 1_500_000) throw new Error('The stored response exceeded its size limit.');
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    const entry = z.object({
      id: z.literal(checkpoint.responseId),
      status: z.literal('completed'),
      output: z.array(z.object({ type: z.string() }).passthrough()).max(48),
    }).safeParse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    if (!entry.success || this.providerIdentity() !== provider || this.skills.policy().revision !== policy.revision)
      throw new Error('The stored response could not be verified.');
    const text = entry.data.output.filter((item) =>
      item.type === 'message' && item.role === 'assistant' && item.phase !== 'commentary' &&
      (item.status === 'completed' || item.status === undefined)).at(-1)?.content;
    const parts = z.array(z.object({
      type: z.string(), text: z.string().max(100_000).optional(), refusal: z.string().max(100_000).optional(),
    })).max(48).safeParse(text);
    if (!parts.success) throw new Error('The stored response has no verified final message.');
    const content = parts.data.map((part) =>
      part.type === 'output_text' ? part.text : part.type === 'refusal' ? part.refusal : '').join('\n').trim();
    if (!content || content.length > 100_000) throw new Error('The stored response has no usable final message.');
    return { content, privateContent: checkpoint.privateContent };
  }

  evidence(id: string, conversation: string) {
    const row = this.store.db
      .prepare(
        `
      SELECT e.payload FROM evidence e JOIN documents d ON d.id = e.document AND d.version = e.version
      WHERE e.id = ? AND e.conversation = ?
    `,
      )
      .get(id, conversation);
    if (!row) throw new Error('This source passage is unavailable.');
    const evidence = evidenceSchema.parse(JSON.parse(String(row.payload)));
    if (
      evidence.collectionId
        ? !this.library
            .list(true)
            .some(
              (item) =>
                item.id === evidence.collectionId &&
                item.files.some((file) => file.id === evidence.fileId),
            )
        : !this.scopeAssets(conversation).has(evidence.fileId)
    )
      throw new Error('This source is no longer attached to the conversation.');
    return evidence;
  }

  private async expireArtifacts() {
    const days = this.store.settings.artifactRetentionDays;
    if (!days) return;
    const db = this.store.db;
    const expired = db
      .prepare(
        "SELECT id, conversation FROM artifacts WHERE state = 'available' AND created < ? LIMIT 50",
      )
      .all(Date.now() - days * 86_400_000);
    for (const row of expired) {
      db.prepare("UPDATE artifacts SET state = 'expired' WHERE id = ?").run(row.id);
      db.prepare('DELETE FROM documents WHERE id = ?').run(`${row.conversation}/${row.id}`);
      await this.assets.remove(String(row.id)).catch(() => undefined);
    }
  }

  async close() {
    this.stopping.abort();
    await this.hostedCleanup;
    await this.programs.release();
    this.embeddings.close();
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      await Promise.all([this.sweep(this.sandbox(), true), this.sweep(this.localShell, true)]);
    }
    this.store.close();
  }
}
