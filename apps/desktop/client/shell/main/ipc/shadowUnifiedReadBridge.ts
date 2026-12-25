/**
 * Wave 20B Lane 1: Shadow Unified Read Facade & Read-Only Materials Mount Bridge.
 *
 * Bridges the 6 agent-side Wave 6 unified read facades (`recall_story`, `read_chapters`,
 * `inspect_world`, `inspect_plot`, `inspect_atlas`, `search_craft`) into shadow branch
 * execution using `AsyncLocalStorage` so concurrent Leader tool calls remain 100% isolated,
 * and safely remaps read-only `materials/*` reads (mounted via junction/symlink from the
 * parent project) while enforcing Fail-Closed realpath containment and dual-track clamping.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  doesEffectiveRatingTrackAllowAdult,
  foldPathForDenyOrKey,
  type NativeReadContext,
} from '@closure/shared-contracts';
import {
  registerBuiltinTools,
  registry,
  setExecuteToolFn,
  type ToolContext,
} from '@closure/desktop-agent';
import type { ShadowWorkspaceRegistration } from '@closure/creative-domains/runtime/deepInquiry/branchShadowWorkspace';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import {
  isShowcaseSandboxReadonlyError,
  runWithShadowRatingTrackClamp,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  isRestrictedAdultRelativePath,
  resolveRealPathWithAncestors,
  stripRestrictedTextBlocks,
} from '@closure/shell-core/core/restrictedBlockSanitizer';

export interface ShadowUnifiedReadResult {
  ok: boolean;
  output: string;
  blockedReason?: string;
}

export const SHADOW_UNIFIED_READ_FACADE_IDS = [
  'recall_story',
  'read_chapters',
  'inspect_world',
  'inspect_plot',
  'inspect_atlas',
  'search_craft',
] as const;

const SHADOW_UNIFIED_READ_FACADE_SET: ReadonlySet<string> = new Set(SHADOW_UNIFIED_READ_FACADE_IDS);

const MATERIALS_READ_ONLY_TOOLS = new Set<string>([
  'material_library_read',
  'read_file',
  'parse_document',
  'analyze_image',
  'list_files',
  'search',
]);

const shadowFacadeContextStorage = new AsyncLocalStorage<ShadowWorkspaceRegistration>();

let headlessExecuteToolWired = false;

export function isShadowUnifiedReadFacade(toolName: string): boolean {
  return SHADOW_UNIFIED_READ_FACADE_SET.has(toolName.trim());
}

export function getActiveShadowBridgeContext(): ShadowWorkspaceRegistration | undefined {
  return shadowFacadeContextStorage.getStore();
}

export function runWithShadowBridgeContext<T>(
  shadowCtx: ShadowWorkspaceRegistration,
  fn: () => T,
): T {
  return shadowFacadeContextStorage.run(shadowCtx, fn);
}

const foldSeg = (seg: string): string =>
  seg
    .trim()
    .toLowerCase()
    .replace(/[. ]+$/u, '');
const canonicalKey = (dirPath: string): string => foldPathForDenyOrKey(path.resolve(dirPath));

function isSameOrInside(parentReal: string, candidateReal: string): boolean {
  const rel = path.relative(parentReal, candidateReal);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function extractMaterialsCandidateParam(
  toolId: string,
  params: Record<string, unknown>,
): string | undefined {
  const pick = (...keys: string[]): string | undefined => {
    for (const k of keys) {
      const val = params[k];
      if (typeof val === 'string' && val.trim().length > 0) return val.trim();
    }
    return undefined;
  };
  if (toolId === 'read_file') return pick('filePath', 'filepath');
  if (toolId === 'parse_document') return pick('filePath', 'path');
  if (toolId === 'analyze_image') return pick('filePath', 'imagePath', 'path');
  if (toolId === 'list_files') return pick('dirPath', 'path');
  if (toolId === 'search') return pick('path', 'dirPath');
  if (toolId === 'material_library_read') return pick('relPath', 'filePath', 'path');
  return undefined;
}

/**
 * Resolves the effective read-only project root when a shadow branch invokes a read tool
 * targeting `materials/` (which is mounted read-only via junction/symlink from the parent
 * project). Fails closed if the junction or resolved target escapes `<main>/materials` or
 * violates the shadow workspace's `EffectiveRatingTrack`.
 */
export function resolveShadowReadOnlyProjectDir(
  shadowCtx: ShadowWorkspaceRegistration,
  toolId: string,
  params: Record<string, unknown>,
):
  | { ok: true; effectiveProjectDir: string }
  | { ok: false; blockedReason: string; output: string } {
  const shadowRoot = path.resolve(shadowCtx.shadowWorkspacePath);
  if (!MATERIALS_READ_ONLY_TOOLS.has(toolId)) {
    return { ok: true, effectiveProjectDir: shadowRoot };
  }

  const mainRoot = path.resolve(shadowCtx.mainProjectPath);
  const mainMaterialsDir = path.join(mainRoot, 'materials');
  const shadowMaterialsDir = path.join(shadowRoot, 'materials');
  const allowAdult = doesEffectiveRatingTrackAllowAdult(shadowCtx.effectiveRatingTrack);
  const rawCandidate = extractMaterialsCandidateParam(toolId, params);

  if (toolId === 'material_library_read') {
    if (rawCandidate) {
      if (rawCandidate.includes('\0') || path.isAbsolute(rawCandidate)) {
        return {
          ok: false,
          blockedReason: 'shadow-read-path-forbidden',
          output: `影子分支素材读取路径非法（${rawCandidate}）。`,
        };
      }
      const normRel = rawCandidate.replace(/\\/g, '/').replace(/^\/+/, '');
      const underMaterials = normRel.toLowerCase().startsWith('materials/')
        ? normRel.slice('materials/'.length)
        : normRel;
      if (
        !allowAdult &&
        (isRestrictedAdultRelativePath(normRel) ||
          isRestrictedAdultRelativePath(`materials/${underMaterials}`))
      ) {
        return {
          ok: false,
          blockedReason: 'shadow-dual-track-denied',
          output: `影子分支处于非成人轨（${shadowCtx.effectiveRatingTrack}），禁止读取受限素材路径。`,
        };
      }
      if (existsSync(mainMaterialsDir)) {
        const mainMatReal = resolveRealPathWithAncestors(mainMaterialsDir);
        const targetReal = resolveRealPathWithAncestors(
          path.resolve(mainMaterialsDir, underMaterials),
        );
        if (!isSameOrInside(mainMatReal, targetReal)) {
          return {
            ok: false,
            blockedReason: 'shadow-read-path-forbidden',
            output: `影子分支素材读取路径越界（${rawCandidate}）。`,
          };
        }
      }
    }
    if (existsSync(shadowMaterialsDir) && existsSync(mainMaterialsDir)) {
      const shadowMatReal = resolveRealPathWithAncestors(shadowMaterialsDir);
      const mainMatReal = resolveRealPathWithAncestors(mainMaterialsDir);
      if (!isSameOrInside(mainMatReal, shadowMatReal)) {
        return {
          ok: false,
          blockedReason: 'shadow-materials-mount-invalid',
          output: '影子分支 materials/ 挂载目标异常，已拒绝读取。',
        };
      }
    }
    return { ok: true, effectiveProjectDir: mainRoot };
  }

  if (!rawCandidate || rawCandidate.includes('\0')) {
    return { ok: true, effectiveProjectDir: shadowRoot };
  }
  const lexicalFull = path.resolve(shadowRoot, rawCandidate);
  const lexicalRel = path.relative(shadowRoot, lexicalFull).replace(/\\/g, '/');
  if (
    !lexicalRel ||
    lexicalRel === '.' ||
    lexicalRel.startsWith('../') ||
    path.isAbsolute(lexicalRel)
  ) {
    return { ok: true, effectiveProjectDir: shadowRoot };
  }
  const firstSeg = foldSeg(lexicalRel.split('/')[0] ?? '');
  if (firstSeg !== 'materials') {
    return { ok: true, effectiveProjectDir: shadowRoot };
  }

  // Target is lexically inside `<shadow>/materials` — verify mount & realpath strictly stay inside `<main>/materials`.
  if (!existsSync(mainMaterialsDir)) {
    return { ok: true, effectiveProjectDir: shadowRoot };
  }
  const mainMatReal = resolveRealPathWithAncestors(mainMaterialsDir);
  if (existsSync(shadowMaterialsDir)) {
    const shadowMatReal = resolveRealPathWithAncestors(shadowMaterialsDir);
    if (!isSameOrInside(mainMatReal, shadowMatReal)) {
      return {
        ok: false,
        blockedReason: 'shadow-materials-mount-invalid',
        output: '影子分支 materials/ 挂载目标超出主项目素材目录，已拒绝读取。',
      };
    }
  }
  const mainTargetFull = path.resolve(mainRoot, lexicalRel);
  try {
    assertWithinProject(mainRoot, mainTargetFull);
  } catch {
    return {
      ok: false,
      blockedReason: 'shadow-read-path-forbidden',
      output: `影子分支只读素材路径越界（${rawCandidate}）。`,
    };
  }
  const mainTargetReal = resolveRealPathWithAncestors(mainTargetFull);
  if (!isSameOrInside(mainMatReal, mainTargetReal)) {
    return {
      ok: false,
      blockedReason: 'shadow-read-path-forbidden',
      output: `影子分支只读素材目标解析越出主项目 materials/（${rawCandidate}）。`,
    };
  }
  if (!allowAdult && isRestrictedAdultRelativePath(lexicalRel)) {
    return {
      ok: false,
      blockedReason: 'shadow-dual-track-denied',
      output: `影子分支处于非成人轨（${shadowCtx.effectiveRatingTrack}），禁止读取受限素材（${rawCandidate}）。`,
    };
  }
  return { ok: true, effectiveProjectDir: mainRoot };
}

function wireHeadlessShadowExecuteToolOnce(): void {
  if (headlessExecuteToolWired) return;
  headlessExecuteToolWired = true;
  setExecuteToolFn(async (toolId, params, ctx) => {
    const { handleToolExecute } = await import('./toolExecution');
    const activeShadow = getActiveShadowBridgeContext();
    const attachShadow =
      activeShadow &&
      canonicalKey(ctx.projectDir) === canonicalKey(activeShadow.shadowWorkspacePath)
        ? { shadowContext: activeShadow }
        : {};
    const res = await handleToolExecute({
      toolId,
      params:
        params && typeof params === 'object' && !Array.isArray(params)
          ? (params as Record<string, unknown>)
          : {},
      projectDir: ctx.projectDir,
      sessionId: ctx.sessionId,
      abort: ctx.abort,
      ...(ctx.nativeTurnReference !== undefined
        ? { nativeTurnReference: ctx.nativeTurnReference }
        : {}),
      ...(ctx.readContext !== undefined ? { readContext: ctx.readContext } : {}),
      ...attachShadow,
    });
    return res;
  });
}

function isExecuteToolUninitializedError(err: unknown): boolean {
  return err instanceof Error && err.message.includes('executeTool not initialized');
}

/**
 * Executes one of the 6 Wave 6 unified read facades (`recall_story`, `read_chapters`,
 * `inspect_world`, `inspect_plot`, `inspect_atlas`, `search_craft`) in shadow scope.
 */
export async function executeShadowUnifiedReadFacade(
  shadowCtx: ShadowWorkspaceRegistration,
  toolName: string,
  args: Record<string, unknown>,
  abort: AbortSignal,
  readContext: NativeReadContext,
): Promise<ShadowUnifiedReadResult> {
  if (!registry.get(toolName)) {
    registerBuiltinTools();
  }
  const tool = registry.get(toolName);
  if (!tool) {
    return {
      ok: false,
      blockedReason: 'shadow-facade-unavailable',
      output: `统一只读门面工具 "${toolName}" 未注册，无法在影子分支中执行。`,
    };
  }

  const parsed = tool.parameters.safeParse(args);
  if (!parsed.success) {
    return {
      ok: false,
      blockedReason: 'invalid-params',
      output: `统一只读门面 "${toolName}" 参数无效：${parsed.error.issues[0]?.message ?? parsed.error.message}`,
    };
  }

  const toolCtx: ToolContext = {
    sessionId: `shadow:${shadowCtx.runId}`,
    projectPath: shadowCtx.shadowWorkspacePath,
    abort,
    readContext,
  };

  const runOnce = () =>
    runWithShadowBridgeContext(shadowCtx, () =>
      runWithShadowRatingTrackClamp(shadowCtx.effectiveRatingTrack, () =>
        tool.execute(parsed.data, toolCtx),
      ),
    );

  try {
    let result: Awaited<ReturnType<typeof tool.execute>>;
    try {
      result = await runOnce();
    } catch (err) {
      if (!isExecuteToolUninitializedError(err)) throw err;
      wireHeadlessShadowExecuteToolOnce();
      result = await runOnce();
    }
    if (
      typeof result.output === 'string' &&
      result.output.includes('executeTool not initialized')
    ) {
      wireHeadlessShadowExecuteToolOnce();
      result = await runOnce();
    }

    const meta = (result.metadata ?? {}) as Record<string, unknown>;
    const allowAdult = doesEffectiveRatingTrackAllowAdult(shadowCtx.effectiveRatingTrack);
    const safeOutput = allowAdult
      ? result.output
      : stripRestrictedTextBlocks(result.output, { stripAuthorOnly: false, stripAdultOnly: true });
    const blockedReason =
      typeof meta.blockedReason === 'string'
        ? meta.blockedReason
        : meta.ok === false && typeof meta.reason === 'string'
          ? meta.reason
          : undefined;
    const explicitlyFailed = meta.ok === false || typeof meta.blockedReason === 'string';
    return {
      ok: !explicitlyFailed,
      output: safeOutput,
      ...(blockedReason ? { blockedReason } : {}),
    };
  } catch (err) {
    if (isShowcaseSandboxReadonlyError(err)) {
      return {
        ok: false,
        blockedReason: 'showcase-sandbox-readonly',
        output: '00000 示范书处于只读沙盒模式，禁止在影子分支执行。',
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    const blockedReason =
      msg.startsWith('shadow-') || msg.startsWith('dual-track-') ? msg.split(':')[0] : undefined;
    return {
      ok: false,
      output: `影子分支统一只读门面执行失败（${toolName}）：${msg}`,
      ...(blockedReason ? { blockedReason } : {}),
    };
  }
}
