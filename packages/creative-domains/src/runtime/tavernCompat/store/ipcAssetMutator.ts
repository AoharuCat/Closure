import path from 'node:path';
import {
  patchTavernBindingForTrack,
  resolveTavernTrackConfig,
  type EnhancedPolicyTrack,
  type TavernMutateAssetRequest,
  type TavernMutateAssetResult,
  type TavernOverlapAssessment,
  type TavernScriptAsset,
} from '@closure/shared-contracts';
import {
  novelizePromptBlock,
  type TavernDecisionRunner,
  type TavernPromptNovelizeTextFn,
} from '../compiler';
import {
  computeSha256Hex,
  detectRemoteScriptInjectorUrls,
  parseTavernPresetJson,
  parseTavernStandaloneRegexJson,
  parseTavernStandaloneScriptJson,
  serializeTavernPresetToRawJson,
} from '../l1';
import { assessPluginOverlap } from '../sandbox';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import type { TavernAssetStore } from './assetStore';
import {
  readProjectTavernBinding,
  writeProjectTavernBinding,
  type WriteProjectTavernBindingOptions,
} from './projectBindingStore';
import { ensureSafeImportedScriptId, errMsg, isSyntaxJsonError, safeCall } from './runtimeSupport';
import { executeApplySmartRecommendations } from './smartAdaptHandlers';
import type { TavernSmartCompileScheduler } from './smartCompileScheduler';

export interface ParsedTavernSlashAction {
  readonly type: 'send' | 'trigger' | 'other';
  readonly text: string;
}

export function parseStSlashActions(rawCommand: string): ParsedTavernSlashAction[] {
  return rawCommand
    .split('|')
    .map((seg) => seg.trim())
    .filter(Boolean)
    .map((seg) => {
      if (/^\/send(?:\s|$)/i.test(seg)) {
        return { type: 'send' as const, text: seg.replace(/^\/send\s*/i, '').trim() };
      }
      if (/^\/trigger(?:\s|$)/i.test(seg)) {
        return { type: 'trigger' as const, text: seg.replace(/^\/trigger\s*/i, '').trim() };
      }
      return { type: 'other' as const, text: seg };
    });
}

export async function persistSandboxPresetOverrides(
  ev: {
    projectId: string;
    projectDir?: string;
    promptEnabledOverrides: Record<string, boolean>;
  },
  storeOrWithLock?: TavernAssetStore | WriteProjectTavernBindingOptions['withLock'],
  maybeWithLock?: WriteProjectTavernBindingOptions['withLock'],
): Promise<void> {
  if (
    !ev.projectDir ||
    isShowcaseSandboxTarget({ projectId: ev.projectId, projectDir: ev.projectDir })
  ) {
    return;
  }
  const store = typeof storeOrWithLock === 'function' ? undefined : storeOrWithLock;
  const explicitLock = typeof storeOrWithLock === 'function' ? storeOrWithLock : maybeWithLock;
  const resolvedRoot = path.resolve(ev.projectDir);
  const lockRunner: NonNullable<WriteProjectTavernBindingOptions['withLock']> = explicitLock
    ? explicitLock
    : async (dir, op) => {
        const { withProjectLock } = await import('@closure/storage-engine/fs/projectWriteLock');
        return withProjectLock(dir, op, { allowReentrant: true });
      };

  await lockRunner(resolvedRoot, async () => {
    if (isShowcaseSandboxTarget({ projectId: ev.projectId, projectDir: resolvedRoot })) {
      return;
    }
    const cur = readProjectTavernBinding(resolvedRoot);
    const allowAdult =
      safeCall(() => resolveProjectEffectiveRatingTrack(resolvedRoot).allowAdult) ?? false;
    const legacyR18Only =
      cur.tracks === undefined && !cur.enabledTracks.allAges && cur.enabledTracks.r18;
    const policyTrack: EnhancedPolicyTrack = allowAdult || legacyR18Only ? 'r18' : 'all_ages';
    const trackCfg = resolveTavernTrackConfig(cur, policyTrack);
    let validPromptIds: Set<string> | null = null;
    if (store) {
      if (!trackCfg.activePresetId) return;
      const activePreset = safeCall(() => store.getPreset(trackCfg.activePresetId!));
      if (!activePreset) return;
      validPromptIds = new Set(activePreset.prompts.map((p) => p.identifier));
    }
    const filteredOverrides: Record<string, boolean> = {};
    let count = 0;
    for (const [key, value] of Object.entries(ev.promptEnabledOverrides)) {
      if (typeof value !== 'boolean') continue;
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      if (validPromptIds && !validPromptIds.has(key)) continue;
      filteredOverrides[key] = value;
      count += 1;
    }
    if (count === 0) return;

    const mergedOverrides = {
      ...(trackCfg.promptEnabledOverrides ?? {}),
      ...filteredOverrides,
    };
    const nextBinding =
      cur.tracks !== undefined
        ? patchTavernBindingForTrack(cur, policyTrack, { promptEnabledOverrides: mergedOverrides })
        : { ...cur, promptEnabledOverrides: mergedOverrides };
    await writeProjectTavernBinding(resolvedRoot, nextBinding, {
      withLock: (_dir, op) => Promise.resolve(op()),
    });
  });
}

function assessScript(script: TavernScriptAsset, filename: string) {
  return assessPluginOverlap({
    name: script.name,
    filename,
    description: script.info,
    code: script.content,
    buttonNames: script.button?.buttons.map((b) => b.name),
  });
}

export interface TavernMutateAssetRuntimeDeps {
  readonly getDecisionRunner?: () => TavernDecisionRunner | undefined;
  readonly novelizeText?: TavernPromptNovelizeTextFn;
  readonly smartScheduler?: TavernSmartCompileScheduler;
  readonly isShowcaseSandbox?: boolean;
  readonly allowAdult?: boolean;
  readonly ratingTrack?: string;
  readonly withLock?: WriteProjectTavernBindingOptions['withLock'];
}

export async function executeTavernMutateAsset(
  store: TavernAssetStore,
  req: TavernMutateAssetRequest,
  runtimeDeps?: TavernMutateAssetRuntimeDeps,
): Promise<TavernMutateAssetResult> {
  switch (req.action) {
    case 'accept_disclaimer': {
      if (req.scope === 'script_import' && !req.sha256) {
        return {
          ok: false,
          code: 'SCHEMA_VALIDATION_FAILED',
          error: 'script_import disclaimer requires sha256.',
        };
      }
      const receipt = store.recordDisclaimer({
        scope: req.scope,
        targetId: req.targetId,
        ...(req.sha256 ? { sha256: req.sha256 } : {}),
        disclaimerVersion: req.disclaimerVersion,
        acceptedAt: new Date().toISOString(),
      });
      return { ok: true, receipt };
    }

    case 'import_preset': {
      if (!store.isModuleUnlocked()) {
        return {
          ok: false,
          code: 'DISCLAIMER_REQUIRED',
          error: 'Module unlock disclaimer must be accepted first.',
        };
      }
      let parsedPreset: ReturnType<typeof parseTavernPresetJson>;
      try {
        parsedPreset = parseTavernPresetJson(req.rawJson, {
          originalFilename: req.originalFilename,
          name: req.name,
        });
      } catch (err) {
        return {
          ok: false,
          code: isSyntaxJsonError(err) ? 'INVALID_JSON' : 'SCHEMA_VALIDATION_FAILED',
          error: errMsg(err),
        };
      }

      const detectedExtensions = parsedPreset.asset.detectedExtensions ?? [];
      const embeddedAssessments: TavernOverlapAssessment[] = [];
      const normalizedScripts: TavernScriptAsset[] = [];
      for (const rawScript of parsedPreset.asset.embeddedScripts) {
        // Hard-block embedded remote script injectors (R3 zero-remote-code policy):
        // skip saving/enabling the remote loader while keeping safe sibling scripts & preset prompts intact.
        if (detectRemoteScriptInjectorUrls(rawScript.content).length > 0) {
          continue;
        }
        const safeScript = ensureSafeImportedScriptId(rawScript);
        const assessment = await assessScript(safeScript, req.originalFilename);
        embeddedAssessments.push(assessment);
        normalizedScripts.push({ ...safeScript, overlapAssessment: assessment });
      }

      const unconfirmed = normalizedScripts.some(
        (s) =>
          !(req.scriptDisclaimerAccepted === true && Boolean(req.disclaimerVersion)) &&
          !store.hasScriptDisclaimer({ scriptId: s.id, sha256: s.sha256 }),
      );
      if (unconfirmed) {
        return {
          ok: false,
          code: 'DISCLAIMER_REQUIRED',
          error:
            'Preset contains embedded JavaScript scripts requiring sha256 disclaimer acceptance.',
          ...(embeddedAssessments[0] ? { overlapAssessment: embeddedAssessments[0] } : {}),
          ...(detectedExtensions.length > 0 ? { detectedExtensions } : {}),
        };
      }

      const nowIso = new Date().toISOString();
      const finalizedEmbedded = normalizedScripts.map((script) => {
        const acceptedAt = store.hasScriptDisclaimer({ scriptId: script.id, sha256: script.sha256 })
          ? nowIso
          : store.recordDisclaimer({
              scope: 'script_import',
              targetId: script.id,
              sha256: script.sha256,
              disclaimerVersion: req.disclaimerVersion!,
              acceptedAt: nowIso,
            }).acceptedAt;
        return store.saveScript({ ...script, enabled: false, disclaimerAcceptedAt: acceptedAt });
      });

      if (parsedPreset.asset.embeddedRegexScripts.length > 0) {
        store.saveRegexSet({
          id: `regex-${parsedPreset.asset.id}`,
          name: `${parsedPreset.asset.name} (Regex)`,
          sourceKind: 'preset-embedded',
          sourcePresetId: parsedPreset.asset.id,
          scripts: parsedPreset.asset.embeddedRegexScripts,
          sha256: computeSha256Hex(JSON.stringify(parsedPreset.asset.embeddedRegexScripts)),
          originalFilename: req.originalFilename,
          importedAt: nowIso,
        });
      }

      const preset = store.savePreset({
        ...parsedPreset.asset,
        embeddedScripts: finalizedEmbedded,
      });
      runtimeDeps?.smartScheduler?.schedule({ presetId: preset.id });
      return {
        ok: true,
        preset,
        ...(embeddedAssessments.length > 0
          ? { embeddedScriptAssessments: embeddedAssessments }
          : {}),
        ...(detectedExtensions.length > 0 ? { detectedExtensions } : {}),
      };
    }

    case 'update_preset': {
      const existing = safeCall(() => store.getPreset(req.presetId));
      if (!existing) {
        return { ok: false, code: 'NOT_FOUND', error: `Preset "${req.presetId}" not found.` };
      }
      const next = {
        ...existing,
        ...(req.name !== undefined ? { name: req.name } : {}),
        ...(req.prompts !== undefined ? { prompts: req.prompts } : {}),
        ...(req.prompt_order !== undefined ? { prompt_order: req.prompt_order } : {}),
        ...(req.sampling !== undefined ? { sampling: req.sampling } : {}),
        updatedAt: new Date().toISOString(),
      };
      const sha256 = computeSha256Hex(JSON.stringify(serializeTavernPresetToRawJson(next)));
      return { ok: true, preset: store.savePreset({ ...next, sha256 }) };
    }

    case 'delete_preset': {
      if (!safeCall(() => store.deletePreset(req.presetId))) {
        return { ok: false, code: 'NOT_FOUND', error: `Preset "${req.presetId}" not found.` };
      }
      store.deleteRoutingMatricesForPreset(req.presetId);
      return { ok: true, deletedId: req.presetId };
    }

    case 'export_preset': {
      const existing = safeCall(() => store.getPreset(req.presetId));
      if (!existing) {
        return { ok: false, code: 'NOT_FOUND', error: `Preset "${req.presetId}" not found.` };
      }
      return {
        ok: true,
        exportedJson: JSON.stringify(serializeTavernPresetToRawJson(existing), null, 2),
      };
    }

    case 'import_script': {
      if (!store.isModuleUnlocked()) {
        return {
          ok: false,
          code: 'DISCLAIMER_REQUIRED',
          error: 'Module unlock disclaimer must be accepted first.',
        };
      }
      let parsedScript: TavernScriptAsset;
      try {
        parsedScript = ensureSafeImportedScriptId(
          parseTavernStandaloneScriptJson(req.rawJson, {
            originalFilename: req.originalFilename,
          }),
        );
      } catch (err) {
        return {
          ok: false,
          code: isSyntaxJsonError(err) ? 'INVALID_JSON' : 'SCHEMA_VALIDATION_FAILED',
          error: errMsg(err),
        };
      }

      const remoteInjectorUrls = detectRemoteScriptInjectorUrls(parsedScript.content);
      if (remoteInjectorUrls.length > 0) {
        return {
          ok: false,
          code: 'SECURITY_BLOCKED',
          error: `Blocked remote script injector attempting to load external JavaScript: ${remoteInjectorUrls.join(', ')}`,
          detectedExtensions: [
            {
              kind: 'remote_script_injector',
              name: parsedScript.name,
              location: req.originalFilename,
              handling: 'security_blocked',
              blockedTargets: remoteInjectorUrls,
              summary: `已硬拦截远端脚本注入器（${remoteInjectorUrls.join(', ')}），严守零远端代码执行红线。`,
            },
          ],
        };
      }

      const overlapAssessment = await assessScript(parsedScript, req.originalFilename);
      const alreadyAccepted = store.hasScriptDisclaimer({
        scriptId: parsedScript.id,
        sha256: parsedScript.sha256,
      });
      if (!req.disclaimerAccepted && !alreadyAccepted) {
        return {
          ok: false,
          code: 'DISCLAIMER_REQUIRED',
          error:
            'Explicit sha256 disclaimer acceptance is required before importing JavaScript scripts.',
          overlapAssessment,
        };
      }

      const nowIso = new Date().toISOString();
      const acceptedAt = alreadyAccepted
        ? nowIso
        : store.recordDisclaimer({
            scope: 'script_import',
            targetId: parsedScript.id,
            sha256: parsedScript.sha256,
            disclaimerVersion: req.disclaimerVersion,
            acceptedAt: nowIso,
          }).acceptedAt;
      const script = store.saveScript({
        ...parsedScript,
        enabled: false,
        disclaimerAcceptedAt: acceptedAt,
        overlapAssessment,
      });
      return { ok: true, script, overlapAssessment };
    }

    case 'delete_script':
      return safeCall(() => store.deleteScript(req.scriptId))
        ? { ok: true, deletedId: req.scriptId }
        : { ok: false, code: 'NOT_FOUND', error: `Script "${req.scriptId}" not found.` };

    case 'import_regex': {
      if (!store.isModuleUnlocked()) {
        return {
          ok: false,
          code: 'DISCLAIMER_REQUIRED',
          error: 'Module unlock disclaimer must be accepted first.',
        };
      }
      try {
        const regexSet = store.saveRegexSet(
          parseTavernStandaloneRegexJson(req.rawJson, {
            originalFilename: req.originalFilename,
            name: req.name,
          }),
        );
        return { ok: true, regexSet };
      } catch (err) {
        return {
          ok: false,
          code: isSyntaxJsonError(err) ? 'INVALID_JSON' : 'SCHEMA_VALIDATION_FAILED',
          error: errMsg(err),
        };
      }
    }

    case 'update_regex': {
      const existing = safeCall(() => store.getRegexSet(req.regexSetId));
      if (!existing) {
        return { ok: false, code: 'NOT_FOUND', error: `Regex set "${req.regexSetId}" not found.` };
      }
      const regexSet = store.saveRegexSet({
        ...existing,
        ...(req.name !== undefined ? { name: req.name } : {}),
        scripts: req.scripts,
        sha256: computeSha256Hex(JSON.stringify(req.scripts)),
      });
      return { ok: true, regexSet };
    }

    case 'delete_regex':
      return safeCall(() => store.deleteRegexSet(req.regexSetId))
        ? { ok: true, deletedId: req.regexSetId }
        : { ok: false, code: 'NOT_FOUND', error: `Regex set "${req.regexSetId}" not found.` };

    case 'preview_novelize_prompt': {
      if (isShowcaseSandboxTarget({ projectPath: req.projectPath, projectDir: req.projectPath })) {
        return {
          ok: false,
          code: 'SHOWCASE_SANDBOX_FORBIDDEN',
          error: 'Showcase sandbox cannot run preset prompt novelization.',
        };
      }
      const preset = safeCall(() => store.getPreset(req.presetId));
      if (!preset) {
        return { ok: false, code: 'NOT_FOUND', error: `Preset "${req.presetId}" not found.` };
      }
      const entry = preset.prompts.find((p) => p.identifier === req.promptId);
      if (!entry) {
        return {
          ok: false,
          code: 'NOT_FOUND',
          error: `Prompt "${req.promptId}" not found in preset "${req.presetId}".`,
        };
      }
      const decisionRunner = safeCall(() => runtimeDeps?.getDecisionRunner?.()) ?? undefined;
      try {
        const novelizePreview = await novelizePromptBlock({
          presetId: preset.id,
          promptId: entry.identifier,
          promptName: entry.name || entry.identifier,
          content: entry.content ?? '',
          mode: req.mode,
          preferLocalOnly: req.preferLocalOnly,
          maxAttempts: req.maxAttempts,
          previousJudgeIssues: req.previousJudgeIssues,
          decisionRunner,
          novelizeText: runtimeDeps?.novelizeText
            ? (input) =>
                runtimeDeps.novelizeText!(
                  Object.assign({}, input, { projectPath: req.projectPath }),
                )
            : undefined,
        });
        return { ok: true, novelizePreview };
      } catch (err) {
        return { ok: false, code: 'IO_ERROR', error: errMsg(err) };
      }
    }
    case 'apply_smart_recommendations':
      return executeApplySmartRecommendations(store, req, {
        isShowcaseSandbox: runtimeDeps?.isShowcaseSandbox,
        allowAdult: runtimeDeps?.allowAdult,
        ratingTrack: runtimeDeps?.ratingTrack,
        withLock: runtimeDeps?.withLock,
      });
    case 'cancel_smart_compile':
      return {
        ok: true,
        cancelledCount:
          runtimeDeps?.smartScheduler?.cancel({
            presetId: req.presetId,
            presetSha256: req.presetSha256,
          }) ?? 0,
      };
  }
}
