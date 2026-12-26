import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { app, BrowserWindow } from 'electron';
import { evidenceSchema, executionLimits, type RuntimeArgs } from '@aria/shared';
import { z } from 'zod';
import { textPassages, type Extract } from './knowledge';
import { RuntimeError } from './store';

const resultSchema = z.union([
  z.strictObject({
    passages: z
      .array(
        z.strictObject({
          text: z.string().max(1_000_000),
          location: evidenceSchema.shape.location,
        }),
      )
      .max(1500),
  }),
  z.strictObject({ error: z.string().max(300) }),
]);
let queue = Promise.resolve();

function runDocumentJob(
  method: 'extractDocument' | 'inspectWorkbook' | 'editWorkbook',
  bytes: Buffer,
  input: unknown,
  signal: AbortSignal,
): Promise<unknown> {
  const operation = queue.then(async () => {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(16_000)]);
    deadline.throwIfAborted();
    const window = new BrowserWindow({
      show: false,
      webPreferences: {
        partition: `aria-extract-${randomUUID()}`,
        sandbox: true,
        nodeIntegration: false,
        contextIsolation: true,
        webSecurity: true,
        devTools: false,
      },
    });
    const web = window.webContents;
    web.setWindowOpenHandler(() => ({ action: 'deny' }));
    web.on('will-navigate', (event) => event.preventDefault());
    const partition = web.session;
    partition.setPermissionRequestHandler((_contents, _permission, done) => done(false));
    partition.setPermissionCheckHandler(() => false);
    partition.webRequest.onBeforeRequest(
      { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
      (_details, callback) => callback({ cancel: true }),
    );
    const destroy = () => {
      if (!window.isDestroyed()) window.destroy();
    };
    deadline.addEventListener('abort', destroy, { once: true });
    const memory = setInterval(() => {
      if (
        !web.isDestroyed() &&
        (app.getAppMetrics().find((process) => process.pid === web.getOSProcessId())?.memory
          .workingSetSize ?? 0) > 350_000
      )
        destroy();
    }, 500);
    try {
      await window.loadFile(path.resolve(__dirname, '../../dist/extraction.html'));
      const result: unknown = await web.executeJavaScript(
        `window.${method}(${JSON.stringify(bytes.toString('base64'))}, ${JSON.stringify(input)})`,
      );
      deadline.throwIfAborted();
      const error = z.strictObject({ error: z.string().max(300) }).safeParse(result);
      if (error.success) throw new RuntimeError('EXECUTION_FAILED', error.data.error);
      return result;
    } finally {
      clearInterval(memory);
      deadline.removeEventListener('abort', destroy);
      destroy();
    }
  });
  queue = operation.then(
    () => undefined,
    () => undefined,
  );
  return operation;
}

export const extractDocument: Extract = async (asset, bytes, signal) => {
  const extension = path.extname(asset.name).toLowerCase();
  if (asset.mimeType === 'text/plain' && extension !== '.html') return textPassages(bytes);
  if (!['.pdf', '.xlsx', '.docx', '.pptx', '.html'].includes(extension))
    throw new RuntimeError(
      'CAPABILITY_UNAVAILABLE',
      'Text extraction is unavailable for this file format.',
    );
  const result = resultSchema.parse(
    await runDocumentJob('extractDocument', bytes, extension, signal),
  );
  if ('error' in result) throw new RuntimeError('EXECUTION_FAILED', result.error);
  return result.passages;
};

const workbookInspection = z.strictObject({
  data: z.union([
    z.strictObject({ sheets: z.array(z.string().max(31)).max(200) }),
    z.strictObject({
      sheet: z.string().max(31),
      cells: z
        .array(
          z.strictObject({
            cell: z.string().max(10),
            value: z.string().max(2000),
            truncated: z.literal(true).optional(),
            formula: z.literal(true).optional(),
          }),
        )
        .max(120),
      nextRow: z.number().int().positive().optional(),
      nextColumn: z.number().int().positive().optional(),
    }),
  ]),
});

export async function inspectWorkbook(
  bytes: Buffer,
  input: Omit<RuntimeArgs<'files.inspect_workbook'>, 'fileId'>,
  signal: AbortSignal,
) {
  return workbookInspection.parse(await runDocumentJob('inspectWorkbook', bytes, input, signal));
}

export async function editWorkbook(
  bytes: Buffer,
  changes: RuntimeArgs<'files.edit_workbook'>['changes'],
  signal: AbortSignal,
) {
  const result = z
    .strictObject({ workbook: z.base64().max(Math.ceil(executionLimits.assetBytes / 3) * 4) })
    .parse(await runDocumentJob('editWorkbook', bytes, changes, signal));
  return Buffer.from(result.workbook, 'base64');
}
