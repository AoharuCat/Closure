/** In-place material source replacement locking `relPath`/`materialId` with atomic rollback. */
import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import {
  deconMaterialRef,
  type Material,
  type MaterialChangedEvent,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  LOCAL_VIDEO_FORMATS,
  LOCAL_VIDEO_MAX_FILE_BYTES,
} from '@closure/shared-contracts/contracts/media-evidence';
import { listDeconJobs } from '@closure/storage-engine/db/closure-decon';
import {
  registerMaterial,
  type MaterialIndexerDeps,
  type MaterialLane,
} from '../db/materialIndexer';
import { isDeconPipelineInflight } from '@closure/creative-domains/decon/deconInflight';
import { extractMaterialId } from '../decon/deconJob';
import { getLogger } from '@closure/shell-core/logger';
import type { CapturedGlobalMaterialAuthorization } from '../runtime/piDurable/globalMaterialOwner';
import {
  assertSafePath,
  assertWithinProject,
  assertWritableSafePath,
  consumeTransientFileGrant,
} from '@closure/shell-core/core/pathGuard';
import { hasValidBufferMagicForExtension, isBinaryExecutableMagic } from './projectFileIpc';
import { MATERIAL_MAX_FILE_BYTES } from '@closure/shell-core/core/materialPaths';

export interface MaterialSourceReplacementInput {
  grantToken?: string;
  bufferBase64?: string;
  fileName?: string;
}

export type MaterialSourceReplaceResult =
  | { ok: true; outcome: 'registered' | 'reused' | 'orphaned'; materialId: string }
  | {
      ok: false;
      error: 'not-found' | 'unregistered' | 'invalid-input' | 'operation-failed' | 'decon-inflight';
      message?: string;
    };

export type MaterialAuthorGenerateText = NonNullable<MaterialIndexerDeps['generateText']> & {
  assertCurrent?: () => void;
  assertSourceCurrent: () => void;
  expectedSourceByteHash: string | undefined;
};

export interface MaterialAuthorIntake {
  (relPath: string): MaterialAuthorGenerateText;
  capture: CapturedGlobalMaterialAuthorization | undefined;
  complete(relPath: string): void;
  release(): void;
}

export interface ExecuteMaterialSourceReplacementParams {
  material: Material;
  materialId: string;
  rel: string;
  resolved: {
    lane: MaterialLane;
    materialsRoot: string;
    projectId: string | null;
    projectDir?: string;
  };
  replacement: MaterialSourceReplacementInput;
  senderId?: number;
  isBlockedSource: (resolvedPath: string) => boolean;
  media?: Pick<MaterialIndexerDeps, 'mediaExecutables' | 'mediaLimits' | 'mediaSignal'>;
  parse?: MaterialIndexerDeps['parse'];
  globalCapture?: CapturedGlobalMaterialAuthorization;
  prepareAuthorIntake: (
    targetPath: string,
    blockedFn: (p: string) => boolean,
  ) => MaterialAuthorIntake;
  notify: (event: MaterialChangedEvent) => void;
  registerMaterialFn?: typeof registerMaterial;
}

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;
const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function byteLimitFor(file: string, scope: 'project' | 'global', videoMaxBytes?: number): number {
  const ext = path.extname(file).slice(1).toLowerCase();
  if (scope === 'project' && (LOCAL_VIDEO_FORMATS as readonly string[]).includes(ext)) {
    return Math.min(videoMaxBytes ?? LOCAL_VIDEO_MAX_FILE_BYTES, LOCAL_VIDEO_MAX_FILE_BYTES);
  }
  return MATERIAL_MAX_FILE_BYTES;
}

function hasSafeFileName(fileName: string): boolean {
  const trimmed = fileName.trim();
  return Boolean(
    trimmed &&
      !trimmed.includes('\0') &&
      !trimmed.includes('/') &&
      !trimmed.includes('\\') &&
      path.basename(trimmed) === trimmed &&
      trimmed !== '.' &&
      trimmed !== '..',
  );
}

export function parseMaterialSourceReplacement(
  rawInput: unknown,
): { ok: true; value: MaterialSourceReplacementInput | null } | { ok: false; message: string } {
  if (rawInput === null || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return { ok: true, value: null };
  }
  const raw = (rawInput as { replacement?: unknown }).replacement;
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, message: 'replacement 参数形态无效' };
  }
  const rec = raw as Record<string, unknown>;
  const grantToken = typeof rec.grantToken === 'string' ? rec.grantToken.trim() : undefined;
  const bufferBase64 =
    typeof rec.bufferBase64 === 'string' ? rec.bufferBase64.replace(/\s+/g, '') : undefined;
  const fileName = typeof rec.fileName === 'string' ? rec.fileName.trim() : undefined;
  if (rec.grantToken !== undefined && !grantToken)
    return { ok: false, message: 'grantToken 不能为空' };
  if (rec.bufferBase64 !== undefined && !bufferBase64)
    return { ok: false, message: 'bufferBase64 不能为空' };
  if (grantToken && bufferBase64)
    return { ok: false, message: 'grantToken 与 bufferBase64 不能同时传入' };
  if (!grantToken && !bufferBase64)
    return { ok: false, message: 'replacement 须提供 grantToken 或 bufferBase64 之一' };
  if (grantToken && !grantToken.startsWith('grant_')) {
    return { ok: false, message: '拒绝裸路径：请通过文件授权令牌（grant_ 前缀）提交替换源文件' };
  }
  if (fileName !== undefined && !hasSafeFileName(fileName)) {
    return { ok: false, message: 'replacement.fileName 包含非法字符或路径分隔符' };
  }
  return { ok: true, value: { grantToken, bufferBase64, fileName } };
}

function findInflightDeconJobIdForMaterial(material: Material, materialId: string): string | null {
  const expectedRef = deconMaterialRef(material);
  for (const job of listDeconJobs()) {
    const matches =
      job.materialRef === expectedRef ||
      job.materialRef.endsWith(`:${materialId}`) ||
      extractMaterialId(job.materialRef) === materialId;
    if (matches && (isDeconPipelineInflight(job.jobId) || job.status === 'running')) {
      return job.jobId;
    }
  }
  return null;
}

function validateBytes(
  bytes: Buffer,
  origExt: string,
  maxBytes: number,
): { ok: true; bytes: Buffer } | { ok: false; message: string } {
  if (bytes.byteLength <= 0 || bytes.byteLength > maxBytes) {
    return { ok: false, message: `替换文件大小超限或为空（上限 ${maxBytes} 字节）` };
  }
  if (isBinaryExecutableMagic(bytes) || !hasValidBufferMagicForExtension(origExt, bytes)) {
    return { ok: false, message: '替换文件内容魔数与目标格式不匹配' };
  }
  return { ok: true, bytes };
}

function resolveReplacementBytes(
  params: ExecuteMaterialSourceReplacementParams,
  origExt: string,
  maxBytes: number,
): { ok: true; bytes: Buffer } | { ok: false; message: string } {
  const { replacement, senderId, isBlockedSource } = params;
  if (replacement.fileName) {
    const namedExt = path.extname(replacement.fileName).toLowerCase();
    if (namedExt !== origExt) {
      return {
        ok: false,
        message: `替换更新需与原文件同格式（要求 ${origExt}，收到 ${namedExt || '无扩展名'}）`,
      };
    }
  }
  if (replacement.grantToken) {
    let grantedPath: string | null = null;
    for (const purpose of ['material-import', 'import-file'] as const) {
      try {
        grantedPath = consumeTransientFileGrant(replacement.grantToken, { senderId, purpose });
        break;
      } catch {
        /* try next grant purpose */
      }
    }
    if (grantedPath === null) return { ok: false, message: '文件授权令牌无效、已过期或无权限' };
    let realGranted: string;
    try {
      assertSafePath(grantedPath);
      const lst = lstatSync(grantedPath);
      if (lst.isSymbolicLink() || !lst.isFile())
        return { ok: false, message: '替换源必须是普通文件（拒绝符号链接或目录）' };
      realGranted = realpathSync(grantedPath);
    } catch (err) {
      return { ok: false, message: `替换源路径校验失败：${errMsg(err)}` };
    }
    if (isBlockedSource(grantedPath) || isBlockedSource(realGranted)) {
      return { ok: false, message: '拒绝敏感路径或跨项目源件' };
    }
    const grantedExt = path.extname(grantedPath).toLowerCase();
    if (grantedExt !== origExt) {
      return {
        ok: false,
        message: `替换更新需与原文件同格式（要求 ${origExt}，收到 ${grantedExt || '无扩展名'}）`,
      };
    }
    const size = statSync(realGranted).size;
    if (size <= 0 || size > maxBytes)
      return { ok: false, message: `替换文件大小超限或为空（上限 ${maxBytes} 字节）` };
    return validateBytes(readFileSync(realGranted), origExt, maxBytes);
  }
  const b64 = replacement.bufferBase64 ?? '';
  const maxB64Len = Math.ceil(maxBytes / 3) * 4 + 16;
  if (!b64.length || b64.length > maxB64Len || b64.length % 4 !== 0 || !BASE64_PATTERN.test(b64)) {
    return { ok: false, message: 'bufferBase64 格式无效或超出文件大小上限' };
  }
  return validateBytes(Buffer.from(b64, 'base64'), origExt, maxBytes);
}

function restoreBackupFile(backupPath: string | null, targetPath: string): void {
  try {
    if (backupPath !== null && existsSync(backupPath)) renameSync(backupPath, targetPath);
    else if (backupPath === null && existsSync(targetPath)) rmSync(targetPath, { force: true });
  } catch (err) {
    getLogger().warn(
      { err: errMsg(err), targetPath, backupPath },
      'material source replace rollback failed',
    );
  }
}

export async function executeMaterialSourceReplacement(
  params: ExecuteMaterialSourceReplacementParams,
): Promise<MaterialSourceReplaceResult> {
  const { material, materialId, rel, resolved, notify } = params;
  const inflightJobId = findInflightDeconJobIdForMaterial(material, materialId);
  if (inflightJobId !== null) {
    return {
      ok: false,
      error: 'decon-inflight',
      message: `材料正在拆解中（${inflightJobId}），请先等待或取消拆解后再替换源文件`,
    };
  }
  const targetPath = path.resolve(resolved.materialsRoot, rel);
  try {
    assertWithinProject(resolved.materialsRoot, targetPath);
    assertWritableSafePath(targetPath);
  } catch (err) {
    return { ok: false, error: 'invalid-input', message: `目标路径校验失败：${errMsg(err)}` };
  }
  const origExt = path.extname(rel).toLowerCase();
  const maxBytes = byteLimitFor(rel, resolved.lane.scope, params.media?.mediaLimits?.maxBytes);
  const resolvedBytes = resolveReplacementBytes(params, origExt, maxBytes);
  if (!resolvedBytes.ok)
    return { ok: false, error: 'invalid-input', message: resolvedBytes.message };
  if (existsSync(targetPath)) {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink() || !st.isFile())
      return {
        ok: false,
        error: 'operation-failed',
        message: '原目标路径不是普通文件，拒绝原地替换',
      };
  }
  const backupPath = existsSync(targetPath)
    ? path.join(
        path.dirname(targetPath),
        `.${path.basename(targetPath)}.replace-bak-${Date.now()}-${randomUUID().slice(0, 8)}`,
      )
    : null;
  if (backupPath !== null) {
    try {
      copyFileSync(targetPath, backupPath);
    } catch (err) {
      return { ok: false, error: 'operation-failed', message: `创建原件备份失败：${errMsg(err)}` };
    }
  }
  let generationFor:
    | ReturnType<ExecuteMaterialSourceReplacementParams['prepareAuthorIntake']>
    | undefined;
  let committed = false;
  try {
    atomicWriteFileSync(targetPath, resolvedBytes.bytes);
    generationFor = params.prepareAuthorIntake(targetPath, params.isBlockedSource);
    const generateText = generationFor(rel);
    const result = await (params.registerMaterialFn ?? registerMaterial)(resolved.lane, rel, {
      ...params.media,
      generateText,
      assertSourceCurrent: generateText.assertSourceCurrent,
      expectedSourceByteHash: generateText.expectedSourceByteHash,
      globalCapture: generationFor.capture,
      parse: params.parse,
    });
    generationFor.complete(rel);
    if (result.outcome === 'unregistered') return { ok: false, error: 'unregistered' };
    if (result.outcome === 'rejected' || result.outcome === 'delete-pending') {
      return {
        ok: false,
        error: 'operation-failed',
        message:
          result.outcome === 'delete-pending'
            ? '材料处于删除挂起——删除补偿完成后可重新导入'
            : `摄取失败：${result.reason ?? 'unknown'}`,
      };
    }
    if (result.materialId !== materialId) {
      return {
        ok: false,
        error: 'operation-failed',
        message: '替换后 materialId 发生变化，已回滚原文件',
      };
    }
    committed = true;
    notify({
      scope: material.scope,
      projectId: material.projectId,
      materialId,
      reason: result.outcome === 'orphaned' ? 'deleted' : 'reingested',
    });
    return { ok: true, outcome: result.outcome, materialId };
  } catch (err) {
    getLogger().warn(
      { err: errMsg(err), materialId },
      'materials:reingest replacement threw; rolling back',
    );
    return { ok: false, error: 'operation-failed', message: errMsg(err) };
  } finally {
    generationFor?.release();
    if (committed) {
      if (backupPath !== null && existsSync(backupPath)) {
        try {
          rmSync(backupPath, { force: true });
        } catch (cleanErr) {
          getLogger().warn(
            { err: errMsg(cleanErr), backupPath },
            'material replace backup cleanup failed',
          );
        }
      }
    } else restoreBackupFile(backupPath, targetPath);
  }
}

export async function executeMaterialReingest(params: {
  material: Material;
  materialId: string;
  rel: string;
  resolved: ExecuteMaterialSourceReplacementParams['resolved'];
  rawInput: unknown;
  senderId?: number;
  isBlockedSource: (resolvedPath: string) => boolean;
  reingestBlocked: (resolvedPath: string) => boolean;
  media?: ExecuteMaterialSourceReplacementParams['media'];
  parse?: ExecuteMaterialSourceReplacementParams['parse'];
  globalCapture?: CapturedGlobalMaterialAuthorization;
  prepareAuthorIntake: ExecuteMaterialSourceReplacementParams['prepareAuthorIntake'];
  notify: (event: MaterialChangedEvent) => void;
  registerMaterialFn?: typeof registerMaterial;
}): Promise<MaterialSourceReplaceResult> {
  const repl = parseMaterialSourceReplacement(params.rawInput);
  if (!repl.ok) return { ok: false, error: 'invalid-input', message: repl.message };
  if (repl.value !== null) {
    return executeMaterialSourceReplacement({ ...params, replacement: repl.value });
  }
  let result: Awaited<ReturnType<typeof registerMaterial>>;
  let generationFor:
    | ReturnType<ExecuteMaterialSourceReplacementParams['prepareAuthorIntake']>
    | undefined;
  try {
    generationFor = params.prepareAuthorIntake(
      path.join(params.resolved.materialsRoot, params.rel),
      params.reingestBlocked,
    );
    const generateText = generationFor(params.rel);
    result = await (params.registerMaterialFn ?? registerMaterial)(
      params.resolved.lane,
      params.rel,
      {
        ...params.media,
        generateText,
        assertSourceCurrent: generateText.assertSourceCurrent,
        expectedSourceByteHash: generateText.expectedSourceByteHash,
        globalCapture: generationFor.capture,
        parse: params.parse,
      },
    );
    generationFor.complete(params.rel);
  } catch (err) {
    getLogger().warn(
      { err: errMsg(err), materialId: params.materialId },
      'materials:reingest register threw',
    );
    return { ok: false, error: 'operation-failed', message: errMsg(err) };
  } finally {
    generationFor?.release();
  }
  if (result.outcome === 'unregistered') return { ok: false, error: 'unregistered' };
  if (result.outcome === 'rejected') {
    if (result.materialId) {
      params.notify({
        scope: params.material.scope,
        projectId: params.material.projectId,
        materialId: result.materialId,
        reason: 'reingested',
      });
    }
    return {
      ok: false,
      error: 'operation-failed',
      message: `摄取失败：${result.reason ?? 'unknown'}`,
    };
  }
  if (result.outcome === 'delete-pending') {
    return {
      ok: false,
      error: 'operation-failed',
      message: '材料处于删除挂起（原件仍被占用）——删除补偿完成后可重新导入',
    };
  }
  params.notify({
    scope: params.material.scope,
    projectId: params.material.projectId,
    materialId: params.materialId,
    reason: result.outcome === 'orphaned' ? 'deleted' : 'reingested',
  });
  return { ok: true, outcome: result.outcome, materialId: params.materialId };
}
