import type { PlotRulerProfile, PresetHubPackRecord } from '@closure/shared-contracts';
import { callDesktop, hasDesktopMethod, toDesktopErrorMessage } from '../../shared/api/callDesktop';
import { readFile, writeFile } from '../../shared/api/filesystem';
import { mutateStyleExemplars } from '../../shared/api/styleExemplarsApi';
import { useAppStore } from '../../shared/store/appStore';

export interface BundleStepOutcome {
  key: 'style' | 'ruler';
  intent: 'success' | 'warning' | 'neutral';
  text: string;
  applied: boolean;
  failed?: boolean;
}

export const BUNDLE_APPLY_I18N_PREFIX = 'craft.hub.packs.applyBundle';
const JOB_ID_RE = /^[a-z0-9][a-z0-9_-]{3,80}$/i;

function readPayload(pack: PresetHubPackRecord): Record<string, unknown> {
  return pack.payload && typeof pack.payload === 'object'
    ? (pack.payload as Record<string, unknown>)
    : {};
}

export function readDeconBundleJobId(pack: PresetHubPackRecord): string | null {
  const raw = readPayload(pack).deconJobId;
  return typeof raw === 'string' && JOB_ID_RE.test(raw.trim()) ? raw.trim() : null;
}

export function readEmbeddedBundleStyle(pack: PresetHubPackRecord): Record<string, string> | null {
  const raw = readPayload(pack).styleSections;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const entries = Object.entries(raw).filter(
    (entry): entry is [string, string] =>
      typeof entry[1] === 'string' && entry[1].trim().length > 0,
  );
  return entries.length > 0 ? Object.fromEntries(entries) : null;
}

export function readEmbeddedBundleRuler(pack: PresetHubPackRecord): PlotRulerProfile | null {
  const raw = readPayload(pack).plotRulerProfile;
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as PlotRulerProfile) : null;
}

function formatEmbeddedStyle(sections: Record<string, string>, title: string): string {
  const body = Object.entries(sections)
    .map(([key, value]) => `## ${key}\n\n${value.trim()}`)
    .join('\n\n');
  return `# ${title}\n\n${body}\n`;
}

type TranslateFn = (key: string, vars?: Record<string, string | number>) => string;

function makeOutcome(
  t: TranslateFn,
  key: BundleStepOutcome['key'],
  intent: BundleStepOutcome['intent'],
  suffix: string,
  opts?: { vars?: Record<string, string | number>; applied?: boolean; failed?: boolean },
): BundleStepOutcome {
  return {
    key,
    intent,
    text: t(`${BUNDLE_APPLY_I18N_PREFIX}.${suffix}`, opts?.vars),
    applied: opts?.applied ?? false,
    failed: opts?.failed ?? false,
  };
}

export async function runBundleStyleStep(params: {
  deconJobId: string | null;
  embeddedStyle: Record<string, string> | null;
  packName: string;
  projectPath: string;
  projectId: string;
  t: TranslateFn;
}): Promise<BundleStepOutcome> {
  const { deconJobId, embeddedStyle, packName, projectPath, projectId, t } = params;
  let bindSucceeded = false;
  if (deconJobId) {
    let bindError: string | null = null;
    if (hasDesktopMethod('setting', 'mutateStyleExemplars')) {
      const bindRes = await mutateStyleExemplars({
        action: 'bind_from_decon',
        jobId: deconJobId,
        projectPath,
      });
      if (bindRes.ok) bindSucceeded = true;
      else bindError = bindRes.error ?? 'bind-failed';
    }
    if (hasDesktopMethod('decon', 'deconExportStyle')) {
      try {
        const expRes = await callDesktop('decon', 'deconExportStyle', {
          jobId: deconJobId,
          projectId,
        });
        if (expRes.ok) {
          const count = expRes.writtenSections.length;
          return bindError
            ? makeOutcome(t, 'style', 'warning', 'styleExportedOnly', {
                vars: { count, message: bindError },
                applied: true,
              })
            : makeOutcome(t, 'style', 'success', 'styleBoundAndExported', {
                vars: { count },
                applied: true,
              });
        }
        if (expRes.error === 'style-payload-missing' && bindSucceeded && !embeddedStyle) {
          return makeOutcome(t, 'style', 'success', 'styleBoundOnly', { applied: true });
        }
        if (expRes.error !== 'not-found' && expRes.error !== 'style-payload-missing') {
          return makeOutcome(t, 'style', 'warning', 'styleFailed', {
            vars: { message: expRes.message },
            failed: true,
          });
        }
      } catch (err) {
        if (bindSucceeded && !embeddedStyle) {
          return makeOutcome(t, 'style', 'success', 'styleBoundOnly', { applied: true });
        }
        if (!embeddedStyle) {
          return makeOutcome(t, 'style', 'warning', 'styleFailed', {
            vars: { message: toDesktopErrorMessage(err) },
            failed: true,
          });
        }
      }
    } else if (bindSucceeded && !embeddedStyle) {
      return makeOutcome(t, 'style', 'success', 'styleBoundOnly', { applied: true });
    }
  }
  if (!embeddedStyle) return makeOutcome(t, 'style', 'neutral', 'styleSkipped');
  try {
    const stylePath = `${projectPath.replace(/[\\/]+$/, '')}/settings/style.md`;
    const existing = await readFile(stylePath);
    const block = formatEmbeddedStyle(embeddedStyle, packName);
    await writeFile(stylePath, existing?.trim() ? `${existing.trimEnd()}\n\n${block}` : block);
    return makeOutcome(t, 'style', 'warning', 'styleEmbeddedWritten', {
      vars: { count: Object.keys(embeddedStyle).length },
      applied: true,
    });
  } catch (err) {
    return makeOutcome(t, 'style', 'warning', 'styleFailed', {
      vars: { message: toDesktopErrorMessage(err) },
      failed: true,
    });
  }
}

export async function runBundleRulerStep(params: {
  deconJobId: string | null;
  embeddedRuler: PlotRulerProfile | null;
  projectPath: string;
  projectId: string;
  t: TranslateFn;
}): Promise<BundleStepOutcome> {
  const { deconJobId, embeddedRuler, projectPath, projectId, t } = params;
  let profile: PlotRulerProfile | null = null;
  let usedLive = false;
  if (deconJobId && hasDesktopMethod('decon', 'deconExportPlotRuler')) {
    try {
      const res = await callDesktop('decon', 'deconExportPlotRuler', {
        jobId: deconJobId,
        projectPath,
        projectId,
      });
      if (res.ok) {
        profile = {
          ...res.profile,
          sourceDeconTitle: res.profile.sourceDeconTitle ?? res.sourceDeconTitle,
          source: 'decon_derived',
        };
        usedLive = true;
      }
    } catch {
      profile = null;
    }
  }
  if (!profile && embeddedRuler) profile = embeddedRuler;
  if (!profile) return makeOutcome(t, 'ruler', 'neutral', 'rulerSkipped');
  try {
    const state = useAppStore.getState();
    const brief = (state.creativeFields.creative_brief ?? {}) as Record<string, unknown>;
    state.updateField('creative_brief', { ...brief, plot_ruler_profile: profile });
    return makeOutcome(
      t,
      'ruler',
      'success',
      usedLive ? 'rulerAppliedLive' : 'rulerAppliedSnapshot',
      {
        applied: true,
      },
    );
  } catch (err) {
    return makeOutcome(t, 'ruler', 'warning', 'rulerFailed', {
      vars: { message: toDesktopErrorMessage(err) },
      failed: true,
    });
  }
}
