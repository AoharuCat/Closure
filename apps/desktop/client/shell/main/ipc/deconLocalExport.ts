import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createWriteStream, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import {
  BrowserWindow,
  dialog,
  type IpcMainInvokeEvent,
  type SaveDialogReturnValue,
} from 'electron';
import {
  deconExportLocalInputSchema,
  type DeconExportLocalInput,
  type DeconExportLocalResult,
  type DeconJob,
  type Material,
} from '@closure/shared-contracts';
import {
  getDeconJob,
  getDeconProduct,
  listEffectiveDeconEntitiesWithAudit,
} from '@closure/storage-engine/db/closure-decon';
import { getDb } from '@closure/storage-engine/db';
import { listEffectiveDeconEntities as listScopedEffectiveEntities } from '@closure/creative-domains/decon/p1ScopedStore';
import {
  createDomainActionRegistrar,
  type DomainActionRegistrar,
  type DomainActionRegistrarDefaults,
} from '../security/domainAction';
import type { DeconAuthContext, DeconJobAuthResult } from './deconQueryIpc';
import { ensureSaveDialogExtension } from '@closure/shell-core/ipc/linuxDialogFilters';
import { assertNotManagedProjectDocument } from '@closure/storage-engine/ipc/managedProjectDocument';
import {
  assertExternalSaveDialogPath,
  assertNotInternalProjectMetadataPath,
} from '@closure/shell-core/core/pathGuard';
import {
  assertNotShowcaseSandboxWrite,
  isShowcaseSandboxReadonlyError,
} from '@closure/shell-core/core/showcaseExecutionPolicy';

export const DECON_EXPORT_LOCAL_CHANNEL = 'decon:export-local' as const;
const EXPORT_BATCH_SIZE = 200;

export interface DeconLocalExportDeps {
  resolveAuthoritativeContext: (
    event: IpcMainInvokeEvent | undefined,
    rawInput: unknown,
  ) => DeconAuthContext;
  authorizeJob: (
    job: DeconJob,
    ctx: { allowedProjectId: string | null; allowAdult: boolean },
  ) => DeconJobAuthResult;
  isMaterialAdultRestricted: (material: Material | null) => boolean;
  showSaveDialog?: (opts: {
    defaultPath: string;
    filters: Array<{ name: string; extensions: string[] }>;
    properties: Array<'showOverwriteConfirmation'>;
    event?: IpcMainInvokeEvent;
  }) => Promise<SaveDialogReturnValue>;
  now?: () => Date;
}

class StreamWriter {
  bytesWritten = 0;
  private readonly stream;
  private streamError: Error | null = null;
  private closed = false;
  constructor(filePath: string) {
    this.stream = createWriteStream(filePath, { encoding: 'utf8' });
    this.stream.on('error', (err) => {
      this.streamError = err instanceof Error ? err : new Error(String(err));
    });
    this.stream.on('close', () => {
      this.closed = true;
    });
  }
  async write(chunk: string): Promise<void> {
    if (this.streamError) throw this.streamError;
    if (!chunk) return;
    this.bytesWritten += Buffer.byteLength(chunk, 'utf8');
    if (!this.stream.write(chunk, 'utf8')) {
      await once(this.stream, 'drain');
      if (this.streamError) throw this.streamError;
    }
  }
  async close(): Promise<void> {
    if (this.streamError) throw this.streamError;
    this.stream.end();
    await once(this.stream, 'finish');
    if (this.streamError) throw this.streamError;
  }
  async destroyAndWait(): Promise<void> {
    if (this.closed) return;
    const waitClose = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1500);
      this.stream.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    try {
      this.stream.destroy();
    } catch {
      return;
    }
    await waitClose;
  }
}

function safeJsonFragment(raw: string | null | undefined, fallback: 'null' | '[]' | '{}'): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) return fallback;
  try {
    return JSON.stringify(JSON.parse(raw));
  } catch {
    return fallback;
  }
}

const safeFileStem = (name: string) =>
  name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .trim()
    .slice(0, 60) || 'decon-export';

async function forEachBatched<T>(
  queryRows: (limit: number, offset: number) => T[],
  onBatch: (rows: T[]) => Promise<void>,
): Promise<void> {
  let offset = 0;
  for (;;) {
    const rows = queryRows(EXPORT_BATCH_SIZE, offset);
    if (rows.length === 0) break;
    await onBatch(rows);
    offset += rows.length;
    if (rows.length < EXPORT_BATCH_SIZE) break;
  }
}

async function writeReportsMarkdown(
  writer: StreamWriter,
  jobId: string,
  kind: string,
  heading: string,
): Promise<void> {
  const stmt = getDb().prepare(
    'SELECT unit, content_md FROM closure_decon_report WHERE job_id = ? AND kind = ? ORDER BY unit ASC LIMIT ? OFFSET ?',
  );
  let wroteHeading = false;
  await forEachBatched(
    (limit, offset) =>
      stmt.all(jobId, kind, limit, offset) as Array<{ unit: string; content_md: string }>,
    async (rows) => {
      if (!wroteHeading) {
        await writer.write(`\n## ${heading}\n\n`);
        wroteHeading = true;
      }
      for (const row of rows) await writer.write(`### ${row.unit}\n\n${row.content_md.trim()}\n\n`);
    },
  );
}

async function writeMarkdownBundle(
  writer: StreamWriter,
  job: DeconJob,
  material: Material | null,
  exportedAt: string,
): Promise<void> {
  await writer.write(
    `# ${material?.name?.trim() || job.jobId}\n\n- Job ID: \`${job.jobId}\`\n- Material Ref: \`${job.materialRef}\`\n- Exported At: \`${exportedAt}\`\n`,
  );
  await writeReportsMarkdown(writer, job.jobId, 'book_reading', '全书读法');
  await writeReportsMarkdown(writer, job.jobId, 'style_report', '文风报告');
  await writeReportsMarkdown(writer, job.jobId, 'chapter_review', '逐章剖析');
  await writeReportsMarkdown(writer, job.jobId, 'scene_annotation', '名场面精批');
  const stmt = getDb().prepare(
    'SELECT domain, name, payload_json FROM closure_canon_entry WHERE job_id = ? ORDER BY domain ASC, name ASC LIMIT ? OFFSET ?',
  );
  let wroteHeading = false;
  await forEachBatched(
    (limit, offset) =>
      stmt.all(job.jobId, limit, offset) as Array<{
        domain: string;
        name: string;
        payload_json: string;
      }>,
    async (rows) => {
      if (!wroteHeading) {
        await writer.write('\n## 设定档案摘要\n\n');
        wroteHeading = true;
      }
      for (const row of rows)
        await writer.write(`- **[${row.domain}] ${row.name}**: ${row.payload_json}\n`);
    },
  );
}

async function streamJsonArray<T>(
  writer: StreamWriter,
  sql: string,
  jobId: string,
  formatItem: (row: T) => string,
): Promise<void> {
  const stmt = getDb().prepare(sql);
  let first = true;
  await writer.write('[');
  await forEachBatched(
    (limit, offset) => stmt.all(jobId, limit, offset) as T[],
    async (rows) => {
      for (const row of rows) {
        await writer.write(`${first ? '' : ','}${formatItem(row)}`);
        first = false;
      }
    },
  );
  await writer.write(']');
}

async function writeJsonExport(
  writer: StreamWriter,
  job: DeconJob,
  format: 'canon_json' | 'full_archive_json',
  exportedAt: string,
): Promise<void> {
  const effective = listEffectiveDeconEntitiesWithAudit(
    job.materialRef,
    job.derivedHash,
    listScopedEffectiveEntities(job.jobId, job),
  );
  const stats = getDeconProduct(job.jobId, 'p3b', 'stats')?.payload ?? null;
  const arcs = getDeconProduct(job.jobId, 'p3b', 'arcs')?.payload ?? null;
  await writer.write(
    `{"format":${JSON.stringify(format)},"exportedAt":${JSON.stringify(exportedAt)},"job":${JSON.stringify(job)},"entityOverrides":{"overrideCount":${effective.overrideCount},"ignoredCount":${effective.ignoredCount}},"entities":${JSON.stringify(effective.entities)},"stats":${JSON.stringify(stats)},"arcs":${JSON.stringify(arcs)},"canon":`,
  );
  await streamJsonArray<{
    domain: string;
    name: string;
    payload_json: string;
    anchors_json: string;
    provenance_json: string;
  }>(
    writer,
    'SELECT domain, name, payload_json, anchors_json, provenance_json FROM closure_canon_entry WHERE job_id = ? ORDER BY domain ASC, name ASC LIMIT ? OFFSET ?',
    job.jobId,
    (r) =>
      `{"domain":${JSON.stringify(r.domain)},"name":${JSON.stringify(r.name)},"payload":${safeJsonFragment(r.payload_json, 'null')},"anchors":${safeJsonFragment(r.anchors_json, '[]')},"provenance":${safeJsonFragment(r.provenance_json, '{}')}}`,
  );
  if (format === 'full_archive_json') {
    await writer.write(',"reports":');
    await streamJsonArray<{
      kind: string;
      unit: string;
      dimension: string | null;
      content_md: string;
      anchors_json: string;
      updated_at: string;
    }>(
      writer,
      'SELECT kind, unit, dimension, content_md, anchors_json, updated_at FROM closure_decon_report WHERE job_id = ? ORDER BY kind ASC, unit ASC LIMIT ? OFFSET ?',
      job.jobId,
      (r) =>
        `{"kind":${JSON.stringify(r.kind)},"unit":${JSON.stringify(r.unit)},"dimension":${JSON.stringify(r.dimension)},"contentMd":${JSON.stringify(r.content_md)},"anchors":${safeJsonFragment(r.anchors_json, '[]')},"updatedAt":${JSON.stringify(r.updated_at)}}`,
    );
  }
  await writer.write('}');
}

async function defaultShowSaveDialog(opts: {
  defaultPath: string;
  filters: Array<{ name: string; extensions: string[] }>;
  properties: Array<'showOverwriteConfirmation'>;
  event?: IpcMainInvokeEvent;
}): Promise<SaveDialogReturnValue> {
  const win = opts.event ? BrowserWindow.fromWebContents(opts.event.sender) : null;
  if (!win || win.isDestroyed()) throw new Error('decon-export:window-unavailable');
  return dialog.showSaveDialog(win, {
    defaultPath: opts.defaultPath,
    filters: opts.filters,
    properties: opts.properties,
  });
}

export function createDeconLocalExportHandlers(deps: DeconLocalExportDeps) {
  const now = deps.now ?? (() => new Date());
  const pickSavePath = deps.showSaveDialog ?? defaultShowSaveDialog;
  return {
    async exportLocal(
      rawInput: DeconExportLocalInput,
      event?: IpcMainInvokeEvent,
    ): Promise<DeconExportLocalResult> {
      const parsed = deconExportLocalInputSchema.safeParse(rawInput);
      if (!parsed.success) return { ok: false, error: 'invalid-input', message: '导出参数无效' };
      const input = parsed.data;
      const ctx = deps.resolveAuthoritativeContext(event, input);
      if (!ctx.ok) return { ok: false, error: ctx.error, message: ctx.message };
      const job = getDeconJob(input.jobId);
      if (!job) return { ok: false, error: 'not-found', message: `拆解会话 ${input.jobId} 不存在` };
      const auth = deps.authorizeJob(job, ctx);
      if (!auth.ok) {
        return {
          ok: false,
          error: auth.reason,
          message:
            auth.reason === 'adult-restricted'
              ? '当前项目或轨道未授权成人内容，禁止导出成人轨拆书报告'
              : '无权导出该拆解会话',
        };
      }
      if (!ctx.allowAdult && deps.isMaterialAdultRestricted(auth.material)) {
        return {
          ok: false,
          error: 'adult-restricted',
          message: '当前项目或轨道未授权成人内容，禁止导出成人轨拆书报告',
        };
      }
      const ext = input.format === 'markdown_bundle' ? 'md' : 'json';
      const picked = await pickSavePath({
        defaultPath: `${safeFileStem(auth.material?.name?.trim() || job.jobId)}-${input.format}.${ext}`,
        filters: [{ name: ext === 'md' ? 'Markdown' : 'JSON', extensions: [ext] }],
        properties: ['showOverwriteConfirmation'],
        event,
      });
      if (picked.canceled || !picked.filePath) return { ok: true, outcome: 'cancelled' };
      let safeFilePath: string;
      try {
        assertNotManagedProjectDocument(picked.filePath);
        const targetPath = ensureSaveDialogExtension(picked.filePath, ext);
        assertNotManagedProjectDocument(targetPath);
        safeFilePath = assertExternalSaveDialogPath(targetPath, { allowedExtensions: [`.${ext}`] });
        assertNotInternalProjectMetadataPath(safeFilePath);
        assertNotShowcaseSandboxWrite(safeFilePath);
      } catch (err) {
        return isShowcaseSandboxReadonlyError(err)
          ? {
              ok: false,
              error: 'showcase-sandbox-forbidden',
              message: '禁止导出写入示范书沙盒目录',
            }
          : {
              ok: false,
              error: 'invalid-export-path',
              message: err instanceof Error ? err.message : String(err),
            };
      }
      const tmpPath = path.join(
        path.dirname(safeFilePath),
        `.closure-export-${Date.now()}-${randomBytes(4).toString('hex')}.tmp`,
      );
      const writer = new StreamWriter(tmpPath);
      try {
        const exportedAt = now().toISOString();
        if (input.format === 'markdown_bundle')
          await writeMarkdownBundle(writer, job, auth.material, exportedAt);
        else await writeJsonExport(writer, job, input.format, exportedAt);
        await writer.close();
        renameSync(tmpPath, safeFilePath);
        return { ok: true, outcome: 'saved', bytesWritten: writer.bytesWritten };
      } catch (err) {
        await writer.destroyAndWait();
        try {
          rmSync(tmpPath, { force: true });
        } catch {
          /* ignore tmp cleanup error */
        }
        return {
          ok: false,
          error: 'export-write-failed',
          message: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };
}

export function registerDeconLocalExportIpc(
  deps: DeconLocalExportDeps,
  registrarDefaults?: DomainActionRegistrarDefaults,
): DomainActionRegistrar {
  const handlers = createDeconLocalExportHandlers(deps);
  const registrar = createDomainActionRegistrar({
    frame: 'main',
    auth: 'optional-project-bound',
    redactDto: true,
    ...registrarDefaults,
  });
  registrar.action<[DeconExportLocalInput], DeconExportLocalResult>({
    channel: DECON_EXPORT_LOCAL_CHANNEL,
    schema: deconExportLocalInputSchema,
    sandboxWrite: 'allow',
    pathScope: 'none',
    dualTrack: 'resolve',
    projectLock: false,
    resolveProjectTarget: (input) => ({
      projectId: input.projectId,
      projectPath: input.projectPath,
    }),
    handler: (ctx, input) => handlers.exportLocal(input, ctx.event),
  });
  return registrar;
}
