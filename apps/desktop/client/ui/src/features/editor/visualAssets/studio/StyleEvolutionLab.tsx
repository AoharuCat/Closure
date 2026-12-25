import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  VisualArtistMixEntry,
  VisualStylePack,
  VisualWeightSamplingConfig,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  Field,
  FluentIcon,
  Input,
  MessageBar,
  MessageBarBody,
  Slider,
  Textarea,
} from '../../../../shared/components/fluent';
import {
  visualStudioApi,
  type EvolvedStyleCandidate,
  type PromptCardItem,
} from '../../../../shared/api/visualStudioApi';
import { useAppStore } from '../../../../shared/store/appStore';
import { useVisualStudioStore } from '../../../../shared/store/visualStudioStore';
import { isSandboxShowcaseMeta } from '../../../tour/sandboxGuard';
import {
  STORAGE_KEYS,
  readTypedJsonStorage,
  removeTypedStorage,
  writeTypedJsonStorage,
} from '../../../../shared/store/storage';
import { extractArtistsFromPromptText } from './visualStudioWave6Helpers';
import type { LoadIntoComposerTabPayload } from './visualStudioDraftStore';

interface PersistedEvolutionState {
  readonly cards: PromptCardItem[];
  readonly seedArtistText: string;
  readonly macroText: string;
  readonly rootAncestors: Array<{
    readonly parentId: string;
    readonly artistWeights: VisualArtistMixEntry[];
    readonly preference: number;
  }>;
}

/**
 * Pure renderer Split-Beta normalized PDF sampler matching `promptCardEngine.ts` (`b = 12 - 11 * d`).
 */
export function buildSplitBetaSvgPoints(cfg: VisualWeightSamplingConfig, steps = 40): string {
  const span = Math.max(0.01, cfg.upper - cfg.lower);
  const bLeft = 12 - 11 * cfg.leftDispersion;
  const bRight = 12 - 11 * cfg.rightDispersion;
  const leftSpan = Math.max(1e-6, cfg.mode - cfg.lower);
  const rightSpan = Math.max(1e-6, cfg.upper - cfg.mode);

  const samples: Array<{ x: number; d: number }> = [];
  let maxD = 0;
  for (let i = 0; i <= steps; i++) {
    const x = cfg.lower + (span * i) / steps;
    let d: number;
    if (x <= cfg.mode) {
      const dist = Math.max(0, Math.min(1, (cfg.mode - x) / leftSpan));
      d = bLeft * Math.pow(Math.max(0, 1 - dist), bLeft - 1);
    } else {
      const dist = Math.max(0, Math.min(1, (x - cfg.mode) / rightSpan));
      d = bRight * Math.pow(Math.max(0, 1 - dist), bRight - 1);
    }
    if (d > maxD) maxD = d;
    samples.push({ x, d });
  }

  const width = 320;
  const height = 120;
  const padX = 14;
  const padY = 12;
  const innerW = width - padX * 2;
  const innerH = height - padY * 2;

  const coords = samples.map((pt) => {
    const sx = padX + ((pt.x - cfg.lower) / span) * innerW;
    const norm = maxD > 0 ? pt.d / maxD : 0;
    const sy = padY + innerH - norm * innerH;
    return `${sx.toFixed(1)},${sy.toFixed(1)}`;
  });

  return `${padX},${padY + innerH} ${coords.join(' ')} ${padX + innerW},${padY + innerH}`;
}

function expandPromptMacrosPreview(
  input: string,
  cards: readonly PromptCardItem[],
  depth = 0,
): string {
  if (depth >= 8) return input;
  return input.replace(/<([^:<>]+):([^:<>]+)>/g, (full, rawCat: string, rawSel: string) => {
    const cat = rawCat.trim();
    const sel = rawSel.trim();
    const matched = cards.filter((c) => c.category === cat);
    if (matched.length === 0) return full;
    if (sel === '随机' || sel.toLowerCase() === 'random') {
      return expandPromptMacrosPreview(matched[0].prompt, cards, depth + 1);
    }
    if (sel === '顺序' || sel.toLowerCase() === 'sequential') {
      return expandPromptMacrosPreview(matched[0].prompt, cards, depth + 1);
    }
    const exact = matched.find((c) => c.name === sel);
    return exact ? expandPromptMacrosPreview(exact.prompt, cards, depth + 1) : full;
  });
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return typeof btoa === 'function' ? btoa(bin) : Buffer.from(bytes).toString('base64');
}

function base64ToBytes(rawBase64: string): Uint8Array<ArrayBuffer> | null {
  try {
    if (typeof atob === 'function') {
      const binary = atob(rawBase64);
      if (binary.length === 0) return null;
      const out = new Uint8Array(new ArrayBuffer(binary.length));
      for (let i = 0; i < binary.length; i += 1) {
        out[i] = binary.charCodeAt(i);
      }
      return out;
    }
    if (typeof Buffer !== 'undefined') {
      const buf = Buffer.from(rawBase64, 'base64');
      if (buf.byteLength === 0) return null;
      const out = new Uint8Array(new ArrayBuffer(buf.byteLength));
      out.set(buf);
      return out;
    }
    return null;
  } catch {
    return null;
  }
}

function sanitizeExportFileBase(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 64);
  return cleaned || fallback;
}

function triggerBlobDownload(blob: Blob, filename: string): boolean {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return false;
  }
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  if (typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(url);
  }
  return true;
}

function buildDefaultCards(t: (key: string) => string): PromptCardItem[] {
  return [
    {
      id: 'card-style-1',
      category: t('imageStudio.workbench.evolution.defaultCardStyleCategory'),
      name: t('imageStudio.workbench.evolution.defaultCardStyleName'),
      prompt: 'watercolor (medium), refined brushwork, year 2025',
    },
    {
      id: 'card-light-1',
      category: t('imageStudio.workbench.evolution.defaultCardLightCategory'),
      name: t('imageStudio.workbench.evolution.defaultCardLightName'),
      prompt: 'cold silver moonlight, warm amber paper lantern, rim lighting',
    },
    {
      id: 'card-cam-1',
      category: t('imageStudio.workbench.evolution.defaultCardCamCategory'),
      name: t('imageStudio.workbench.evolution.defaultCardCamName'),
      prompt: 'cowboy shot, depth of field, cinematic composition',
    },
  ];
}

function buildDefaultMacro(cards: readonly PromptCardItem[]): string {
  return cards.map((c) => `<${c.category}:${c.name}>`).join(', ');
}

function validatePersistedEvolutionState(parsed: unknown): PersistedEvolutionState | null {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Partial<PersistedEvolutionState>;
  return {
    cards: Array.isArray(obj.cards) ? obj.cards : [],
    seedArtistText: typeof obj.seedArtistText === 'string' ? obj.seedArtistText : '',
    macroText: typeof obj.macroText === 'string' ? obj.macroText : '',
    rootAncestors: Array.isArray(obj.rootAncestors) ? obj.rootAncestors : [],
  };
}

function readPersistedEvolutionState(projectId: string): PersistedEvolutionState | null {
  return readTypedJsonStorage<PersistedEvolutionState | null>(
    STORAGE_KEYS.visualEvolutionState(projectId),
    null,
    { validate: validatePersistedEvolutionState },
  );
}

function writePersistedEvolutionState(projectId: string, state: PersistedEvolutionState): void {
  writeTypedJsonStorage(STORAGE_KEYS.visualEvolutionState(projectId), state);
}

function clearPersistedEvolutionState(projectId: string): void {
  removeTypedStorage(STORAGE_KEYS.visualEvolutionState(projectId));
}

function parseSeedArtistsInput(rawText: string, defaultWeight: number): VisualArtistMixEntry[] {
  const fromSyntax = extractArtistsFromPromptText(rawText);
  if (fromSyntax.length > 0) {
    return fromSyntax.map((entry, idx) => ({
      artistId: entry.artistId,
      weight: entry.weight,
      role: idx === 0 ? 'primary' : 'companion',
    }));
  }
  const tokens = rawText
    .split(/[,，\n]+/)
    .map((s) => s.trim().replace(/^artist:/i, ''))
    .filter(Boolean);
  const seen = new Set<string>();
  const out: VisualArtistMixEntry[] = [];
  for (const tok of tokens) {
    const [rawId, rawWeight] = tok.split(':');
    const artistId = (rawId ?? '').trim();
    if (!artistId || seen.has(artistId.toLowerCase())) continue;
    seen.add(artistId.toLowerCase());
    const parsedWeight = rawWeight !== undefined ? Number(rawWeight) : defaultWeight;
    out.push({
      artistId,
      weight: Number.isFinite(parsedWeight)
        ? Math.max(-3, Math.min(3, parsedWeight))
        : defaultWeight,
      role: out.length === 0 ? 'primary' : 'companion',
    });
  }
  return out;
}

export interface StyleEvolutionLabProps {
  projectId: string;
  projectPath: string;
  onLoadIntoComposerTab?: (payload: LoadIntoComposerTabPayload) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

/** Style Evolution Lab. */
export function StyleEvolutionLab({
  projectId,
  projectPath,
  onLoadIntoComposerTab,
  t,
}: StyleEvolutionLabProps) {
  const currentProject = useAppStore((s) => s.currentProject);
  const isReadOnly = isSandboxShowcaseMeta(currentProject);
  const stylePacks = useVisualStudioStore((s) => s.visualStylePacks);
  const exploreRound = useVisualStudioStore((s) => s.visualExploreRound);
  const styleBusy = useVisualStudioStore((s) => s.visualStyleBusy);
  const styleError = useVisualStudioStore((s) => s.visualStyleError);
  const runVisualStyleExplore = useVisualStudioStore((s) => s.runVisualStyleExplore);
  const reviewVisualStyleCandidate = useVisualStudioStore((s) => s.reviewVisualStyleCandidate);
  const saveVisualStylePack = useVisualStudioStore((s) => s.saveVisualStylePack);

  const defaultCards = useMemo(() => buildDefaultCards(t), [t]);
  const persistedInitial = useMemo(() => readPersistedEvolutionState(projectId), [projectId]);

  const activeStylePack = useMemo(
    () => (stylePacks ?? []).find((p) => p.lockedForBook) ?? stylePacks?.[0] ?? null,
    [stylePacks],
  );

  const [modeWeight, setModeWeight] = useState(0.4);
  const [leftDispersion, setLeftDispersion] = useState(0.4);
  const [rightDispersion, setRightDispersion] = useState(0.45);
  const [softBalance, setSoftBalance] = useState(0.25);
  const [activeCandidateIdx, setActiveCandidateIdx] = useState(0);
  const [decisions, setDecisions] = useState<Record<number, 'keep' | 'favorite' | 'discard'>>({});
  const [stylePackName, setStylePackName] = useState(() =>
    currentProject?.name
      ? t('imageStudio.workbench.evolution.defaultStylePackNamed', { name: currentProject.name })
      : t('imageStudio.workbench.evolution.defaultStylePackUnnamed'),
  );
  const [cards, setCards] = useState<PromptCardItem[]>(() =>
    persistedInitial && persistedInitial.cards.length > 0 ? persistedInitial.cards : defaultCards,
  );
  const [macroText, setMacroText] = useState(
    () =>
      persistedInitial?.macroText ||
      buildDefaultMacro(
        persistedInitial && persistedInitial.cards.length > 0
          ? persistedInitial.cards
          : defaultCards,
      ),
  );
  const [seedArtistText, setSeedArtistText] = useState(() => {
    if (persistedInitial?.seedArtistText) return persistedInitial.seedArtistText;
    if (activeStylePack && activeStylePack.novelAiConfig.artistWeights.length > 0) {
      return activeStylePack.novelAiConfig.artistWeights
        .map((a) => `${a.artistId}:${a.weight}`)
        .join(', ');
    }
    return '';
  });
  const [rootAncestors, setRootAncestors] = useState<PersistedEvolutionState['rootAncestors']>(
    () => persistedInitial?.rootAncestors ?? [],
  );
  const [statusNotice, setStatusNotice] = useState('');
  const [localError, setLocalError] = useState('');
  const [localActiveRound, setLocalActiveRound] = useState<{
    readonly roundId: string;
    readonly familyId?: string;
    readonly rootParentSetId?: string;
    readonly generationIndex: number;
    readonly candidates: EvolvedStyleCandidate[];
    readonly projectId: string;
  } | null>(null);
  const importInputRef = useRef<HTMLInputElement>(null);
  const hydratedProjectIdRef = useRef<string>(projectId);

  useEffect(() => {
    if (hydratedProjectIdRef.current === projectId) return;
    const loaded = readPersistedEvolutionState(projectId);
    const nextCards = loaded && loaded.cards.length > 0 ? loaded.cards : defaultCards;
    setCards(nextCards);
    setMacroText(loaded?.macroText || buildDefaultMacro(nextCards));
    setSeedArtistText(
      loaded?.seedArtistText ??
        (activeStylePack && activeStylePack.novelAiConfig.artistWeights.length > 0
          ? activeStylePack.novelAiConfig.artistWeights
              .map((a) => `${a.artistId}:${a.weight}`)
              .join(', ')
          : ''),
    );
    setRootAncestors(loaded?.rootAncestors ?? []);
    setLocalActiveRound(null);
    setActiveCandidateIdx(0);
    setDecisions({});
    setStatusNotice('');
    setLocalError('');
    hydratedProjectIdRef.current = projectId;
  }, [projectId, defaultCards, activeStylePack]);

  useEffect(() => {
    if (hydratedProjectIdRef.current !== projectId) return;
    writePersistedEvolutionState(projectId, {
      cards,
      seedArtistText,
      macroText,
      rootAncestors,
    });
  }, [projectId, cards, seedArtistText, macroText, rootAncestors]);

  const samplingConfig: VisualWeightSamplingConfig = useMemo(
    () => ({
      lower: 0.1,
      upper: 1.8,
      mode: modeWeight,
      leftDispersion,
      rightDispersion,
      softBalanceStrength: softBalance,
      minArtistCount: 2,
      maxArtistCount: 6,
    }),
    [modeWeight, leftDispersion, rightDispersion, softBalance],
  );

  const svgPoints = useMemo(() => buildSplitBetaSvgPoints(samplingConfig), [samplingConfig]);
  const modeLineX = useMemo(() => {
    const span = Math.max(0.01, samplingConfig.upper - samplingConfig.lower);
    return 14 + ((samplingConfig.mode - samplingConfig.lower) / span) * (320 - 28);
  }, [samplingConfig]);

  const activeRound =
    (localActiveRound && localActiveRound.projectId === projectId ? localActiveRound : null) ??
    exploreRound ??
    null;
  const candidates = activeRound?.candidates ?? [];
  const activeCandidate = candidates[activeCandidateIdx] ?? candidates[0] ?? null;

  const buildEvolutionParents = useCallback(
    (
      backcross: boolean,
    ): Array<{
      parentId: string;
      artistWeights: VisualArtistMixEntry[];
      preference: number;
      isRootAncestor: boolean;
    }> => {
      const selectedParents: Array<{
        parentId: string;
        artistWeights: VisualArtistMixEntry[];
        preference: number;
        isRootAncestor: boolean;
      }> = [];

      // 1. User's actual `keep` / `favorite` triaged candidates from the active round
      for (const candidate of candidates) {
        const decision = decisions[candidate.candidateIndex];
        if (decision === 'keep' || decision === 'favorite') {
          selectedParents.push({
            parentId: `round-${activeRound?.roundId ?? 'local'}-cand-${candidate.candidateIndex}`,
            artistWeights: candidate.artistWeights,
            preference: decision === 'favorite' ? 1.6 : 1.2,
            isRootAncestor: false,
          });
        }
      }

      // 2. If backcross mode, include preserved Gen-1 root ancestors from earlier user selections
      if (backcross && rootAncestors.length > 0) {
        for (const anc of rootAncestors) {
          selectedParents.push({
            parentId: anc.parentId,
            artistWeights: anc.artistWeights,
            preference: anc.preference,
            isRootAncestor: true,
          });
        }
      }

      if (selectedParents.length > 0) {
        return selectedParents;
      }

      // 3. Otherwise derive parents from user's explicit seed artists input, locked/active style pack, or imported cards
      const seedEntries = parseSeedArtistsInput(seedArtistText, modeWeight);
      if (seedEntries.length > 0) {
        return [
          {
            parentId: 'user-seed-artists',
            artistWeights: seedEntries,
            preference: 1.2,
            isRootAncestor: true,
          },
        ];
      }

      if (activeStylePack) {
        const packArtists: VisualArtistMixEntry[] =
          activeStylePack.novelAiConfig.artistWeights.length > 0
            ? activeStylePack.novelAiConfig.artistWeights.map((a) => ({
                artistId: a.artistId,
                weight: a.weight,
                role: a.role === 'negative_guard' ? 'companion' : a.role,
              }))
            : extractArtistsFromPromptText(activeStylePack.novelAiConfig.artistString).map(
                (a, idx) => ({
                  artistId: a.artistId,
                  weight: a.weight,
                  role: idx === 0 ? 'primary' : 'companion',
                }),
              );
        if (packArtists.length > 0) {
          return [
            {
              parentId: `style-pack-${activeStylePack.packId}`,
              artistWeights: packArtists,
              preference: 1.2,
              isRootAncestor: true,
            },
          ];
        }
      }

      const cardArtists = extractArtistsFromPromptText(
        `${cards.map((c) => c.prompt).join(', ')}, ${macroText}`,
      );
      if (cardArtists.length > 0) {
        return [
          {
            parentId: 'prompt-card-ancestors',
            artistWeights: cardArtists.map((a, idx) => ({
              artistId: a.artistId,
              weight: a.weight,
              role: idx === 0 ? 'primary' : 'companion',
            })),
            preference: 1.2,
            isRootAncestor: true,
          },
        ];
      }

      return [];
    },
    [
      candidates,
      decisions,
      activeRound?.roundId,
      rootAncestors,
      seedArtistText,
      modeWeight,
      activeStylePack,
      cards,
      macroText,
    ],
  );

  const handleRunRound = async (backcross: boolean) => {
    setStatusNotice('');
    setLocalError('');

    const parents = buildEvolutionParents(backcross);
    if (parents.length === 0) {
      setLocalError(t('imageStudio.workbench.evolution.noSeedArtistsError'));
      return;
    }

    if (rootAncestors.length === 0) {
      setRootAncestors(
        parents.slice(0, 4).map((p) => ({
          parentId: p.parentId,
          artistWeights: p.artistWeights,
          preference: p.preference,
        })),
      );
    }

    const rootParentSetId = activeRound?.rootParentSetId ?? `gen1-root-${projectId}`;
    const requestPayload = {
      requestId: `explore-${Date.now()}`,
      projectId,
      mode: backcross ? ('aesthetic_branch_backcross' as const) : ('deep_evolution' as const),
      familyId: activeRound?.familyId ?? `family-${projectId}`,
      rootParentSetId,
      parents,
      samplingConfig,
      candidateCount: 6,
      generationIndex: (activeRound?.generationIndex ?? 0) + 1,
    };

    const res = backcross ? await visualStudioApi.styleExploreBranch(requestPayload) : null;
    if (res && res.ok) {
      setLocalActiveRound({
        roundId: res.data.roundId,
        familyId: res.data.familyId,
        rootParentSetId: res.data.rootParentSetId,
        generationIndex: res.data.generationIndex,
        candidates: res.data.candidates,
        projectId,
      });
      useVisualStudioStore.setState({ visualExploreRound: res.data });
      setActiveCandidateIdx(0);
      setDecisions({});
      setStatusNotice(t('imageStudio.workbench.evolution.runBackcross'));
      return;
    }

    const storeRound = await runVisualStyleExplore?.(requestPayload);
    if (storeRound) {
      setLocalActiveRound(null);
      setActiveCandidateIdx(0);
      setDecisions({});
      return;
    }

    // Deterministic offline evolution strictly derived from user's real parents (zero hardcoded fixed artists)
    const baseParent = parents[0];
    const derivedWeights: VisualArtistMixEntry[] = baseParent.artistWeights.map((entry, idx) => ({
      ...entry,
      weight: Number(
        Math.max(
          samplingConfig.lower,
          Math.min(samplingConfig.upper, idx === 0 ? modeWeight : entry.weight),
        ).toFixed(2),
      ),
    }));
    const formattedPrompt = derivedWeights
      .map((a) => `${a.weight.toFixed(2)}::artist:${a.artistId} ::`)
      .join(', ');
    setLocalActiveRound({
      roundId: requestPayload.requestId,
      familyId: requestPayload.familyId,
      rootParentSetId: requestPayload.rootParentSetId,
      generationIndex: requestPayload.generationIndex,
      projectId,
      candidates: [
        {
          candidateIndex: 0,
          artistWeights: derivedWeights,
          formattedPrompt,
          parentIds: parents.map((p) => p.parentId),
          backcrossApplied: backcross,
          ancestorParentId: backcross ? parents[parents.length - 1]?.parentId : undefined,
          weightChanges: derivedWeights.map((w, idx) => ({
            artistId: w.artistId,
            op: backcross ? 'backcross_inherit' : 'weight',
            beforeWeight: baseParent.artistWeights[idx]?.weight ?? w.weight,
            afterWeight: w.weight,
          })),
        },
      ],
    });
    setActiveCandidateIdx(0);
    setDecisions({});
  };

  const handleTriage = useCallback(
    async (decision: 'keep' | 'favorite' | 'discard') => {
      if (!activeCandidate) return;
      const idx = activeCandidate.candidateIndex;
      setDecisions((prev) => ({ ...prev, [idx]: decision }));
      if (activeRound?.roundId) {
        await reviewVisualStyleCandidate?.({
          roundId: activeRound.roundId,
          candidateId: String(idx),
          decision,
        });
      }
      if (activeCandidateIdx < candidates.length - 1) {
        setActiveCandidateIdx((v) => v + 1);
      }
    },
    [
      activeCandidate,
      activeCandidateIdx,
      candidates.length,
      activeRound?.roundId,
      reviewVisualStyleCandidate,
    ],
  );

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      void handleTriage('keep');
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      void handleTriage('favorite');
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      void handleTriage('discard');
    }
  };

  const handleImportPack = async (file: File) => {
    setStatusNotice('');
    setLocalError('');
    try {
      const ext = file.name.toLowerCase().endsWith('.xlsx') ? 'xlsx' : 'auto';
      if (ext === 'xlsx') {
        const buf = new Uint8Array(await file.arrayBuffer());
        const res = await visualStudioApi.stylePackImportVpack({
          format: 'xlsx',
          bytesBase64: bytesToBase64(buf),
        });
        if (!res.ok) {
          setLocalError(res.error || t('imageStudio.workbench.evolution.importXlsxFailed'));
          return;
        }
        if (res.data.format === 'xlsx') {
          const importedCards = res.data.cards;
          setCards((prev) => {
            const byId = new Map(prev.map((c) => [c.id, c]));
            for (const c of importedCards) byId.set(c.id, c);
            return [...byId.values()];
          });
          setStatusNotice(
            t('imageStudio.workbench.evolution.importSuccess', {
              file: file.name,
              count: res.data.count,
            }),
          );
        }
      } else {
        const text = await file.text();
        const res = await visualStudioApi.stylePackImportVpack({
          format: 'auto',
          jsonText: text,
        });
        if (!res.ok) {
          setLocalError(res.error || t('imageStudio.workbench.evolution.importPackFailed'));
          return;
        }
        if (res.data.format === 'promptcard_json') {
          const importedCards = res.data.cardPack.cards;
          setCards((prev) => {
            const byId = new Map(prev.map((c) => [c.id, c]));
            for (const c of importedCards) byId.set(c.id, c);
            return [...byId.values()];
          });
          setStatusNotice(
            t('imageStudio.workbench.evolution.importSuccess', {
              file: file.name,
              count: importedCards.length,
            }),
          );
        } else if (res.data.format === 'vpack') {
          const importedPack = res.data.stylePack;
          const packArtists = importedPack.novelAiConfig.artistWeights
            .map((a) => `${a.artistId}:${a.weight}`)
            .join(', ');
          if (packArtists) {
            setSeedArtistText(packArtists);
          }
          setStatusNotice(
            t('imageStudio.workbench.evolution.importSuccess', {
              file: file.name,
              count: 1,
            }),
          );
        }
      }
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteCard = (cardId: string) => {
    setCards((prev) => prev.filter((c) => c.id !== cardId));
  };

  const handleResetCards = () => {
    clearPersistedEvolutionState(projectId);
    setCards(defaultCards);
    setMacroText(buildDefaultMacro(defaultCards));
    setRootAncestors([]);
    setDecisions({});
    setStatusNotice(t('imageStudio.workbench.evolution.cardsResetSuccess'));
  };

  const handleExportPack = async (format: 'promptcard_json' | 'xlsx') => {
    setStatusNotice('');
    setLocalError('');
    try {
      const res = await visualStudioApi.stylePackExportVpack({
        format,
        packName: stylePackName,
        cards,
      });
      if (!res.ok) {
        setLocalError(
          res.error ||
            t('imageStudio.workbench.evolution.exportFailed', { format: format.toUpperCase() }),
        );
        return;
      }

      const fileBase = sanitizeExportFileBase(stylePackName, 'closure-style-pack');
      if (res.data.format === 'xlsx') {
        const bytes = base64ToBytes(res.data.bytesBase64);
        if (!bytes) {
          setLocalError(t('imageStudio.workbench.evolution.exportXlsxInvalid'));
          return;
        }
        const filename = `${fileBase}.xlsx`;
        const downloaded = triggerBlobDownload(
          new Blob([bytes], {
            type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          }),
          filename,
        );
        if (!downloaded) {
          setLocalError(t('imageStudio.workbench.publish.downloadUnsupported'));
          return;
        }
        setStatusNotice(
          t('imageStudio.workbench.evolution.exportXlsxSuccess', {
            file: filename,
            bytes: bytes.byteLength,
          }),
        );
        return;
      }

      const jsonText = res.data.jsonText;
      if (typeof jsonText !== 'string' || jsonText.length === 0) {
        setLocalError(t('imageStudio.workbench.evolution.exportJsonEmpty'));
        return;
      }
      const filename = res.data.format === 'vpack' ? `${fileBase}.vpack.json` : `${fileBase}.json`;
      const downloaded = triggerBlobDownload(
        new Blob([jsonText], { type: 'application/json;charset=utf-8' }),
        filename,
      );
      if (!downloaded) {
        setLocalError(t('imageStudio.workbench.publish.downloadUnsupported'));
        return;
      }
      setStatusNotice(
        t('imageStudio.workbench.evolution.exportJsonSuccess', {
          file: filename,
          count: cards.length,
        }),
      );
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleLockBookStyleKit = async () => {
    const now = new Date().toISOString();
    const chosen = activeCandidate;
    const seedWeights = parseSeedArtistsInput(seedArtistText, modeWeight);
    const resolvedArtistWeights =
      chosen?.artistWeights.map((a) => ({
        artistId: a.artistId,
        weight: a.weight,
        role: a.role === 'accent' ? ('companion' as const) : a.role,
      })) ??
      seedWeights.map((a) => ({
        artistId: a.artistId,
        weight: a.weight,
        role: a.role === 'accent' ? ('companion' as const) : a.role,
      }));
    const pack: VisualStylePack = {
      packId: `book-style-${Date.now()}`,
      formatVersion: 1,
      name: stylePackName.trim() || t('imageStudio.workbench.evolution.defaultStylePackUnnamed'),
      scope: 'project',
      projectId,
      targetPrimaryEngine: 'hybrid',
      genreTags: ['webnovel'],
      novelAiConfig: {
        defaultModel: 'nai-diffusion-5-full',
        artistString: chosen?.formattedPrompt ?? expandPromptMacrosPreview(macroText, cards),
        artistWeights: resolvedArtistWeights,
        eraAndMediumTags: ['year 2025', 'watercolor (medium)'],
        qualityPrefix: 'very aesthetic, masterpiece',
        negativeGuardUc: 'artist collaboration, multiple views',
        antiSplitMode: 'anti_split',
        sampler: 'k_euler_ancestral',
        steps: 28,
        cfgScale: 5.5,
        cfgRescale: 0.4,
        decrisper: false,
        vibeEncodings: [],
      },
      naturalLanguageStyleGuide: {
        medium: 'Refined painterly illustration with delicate ink contour',
        lighting: 'Cinematic directional contrast with warm/cool interplay',
        palette: 'Cohesive atmospheric muted tones with focused focal accent',
        brushworkAndTexture: 'Clean luminous brushwork',
        cameraLanguage: 'Storybook cinematic framing',
        avoidances: ['plastic skin', 'split collage'],
      },
      motifCardIds: [],
      previewAssetIds: [],
      lockedForBook: true,
      createdAt: now,
      updatedAt: now,
    };

    await saveVisualStylePack?.(pack, projectPath);
    setStatusNotice(t('imageStudio.workbench.evolution.lockedSuccess'));
  };

  const expandedMacroPreview = useMemo(
    () => expandPromptMacrosPreview(macroText, cards),
    [macroText, cards],
  );

  return (
    <div className="vs-stack" data-testid="vs-style-evolution-lab">
      <div className="vs-surface-card">
        <div className="vs-section-head">
          <div className="vs-stack-sm">
            <h2 className="vs-section-title">{t('imageStudio.workbench.evolution.title')}</h2>
            <p className="vs-muted">{t('imageStudio.workbench.evolution.subtitle')}</p>
          </div>
          <div className="vs-row">
            <Button
              appearance={isReadOnly ? 'secondary' : 'primary'}
              size="small"
              disabled={styleBusy || isReadOnly}
              disabledFocusable={isReadOnly}
              data-testid="vs-run-explore-btn"
              onClick={() => void handleRunRound(false)}
            >
              {t('imageStudio.workbench.evolution.runExplore')}
            </Button>
            <Button
              appearance="secondary"
              size="small"
              disabled={styleBusy}
              data-testid="vs-run-backcross-btn"
              onClick={() => void handleRunRound(true)}
            >
              {t('imageStudio.workbench.evolution.runBackcross')}
            </Button>
          </div>
        </div>

        {styleError && (
          <MessageBar intent="error">
            <MessageBarBody>{styleError}</MessageBarBody>
          </MessageBar>
        )}
        {localError && (
          <MessageBar intent="error" data-testid="vs-style-error-notice">
            <MessageBarBody>{localError}</MessageBarBody>
          </MessageBar>
        )}
        {statusNotice && (
          <MessageBar intent="success" data-testid="vs-style-status-notice">
            <MessageBarBody>{statusNotice}</MessageBarBody>
          </MessageBar>
        )}

        <Field
          label={t('imageStudio.workbench.evolution.seedArtistsLabel')}
          hint={t('imageStudio.workbench.evolution.seedArtistsHint')}
        >
          <Input
            value={seedArtistText}
            placeholder={t('imageStudio.workbench.evolution.seedArtistsPlaceholder')}
            data-testid="vs-evolution-seed-artists-input"
            onChange={(_, data) => setSeedArtistText(data.value)}
          />
        </Field>

        <div className="vs-split-grid">
          <div className="vs-surface-subtle">
            <strong className="vs-capsule-label">
              {t('imageStudio.workbench.evolution.curveTitle')}
            </strong>
            <svg
              className="vs-beta-svg"
              viewBox="0 0 320 120"
              role="img"
              aria-label={t('imageStudio.workbench.evolution.curveTitle')}
              data-testid="vs-split-beta-svg"
            >
              <line className="vs-beta-axis" x1="14" y1="108" x2="306" y2="108" />
              <polygon className="vs-beta-curve" points={svgPoints} />
              <line className="vs-beta-mode-line" x1={modeLineX} y1="10" x2={modeLineX} y2="108" />
            </svg>

            <div className="vs-slider-grid" data-testid="vs-evolution-sliders">
              <Field
                label={`${t('imageStudio.workbench.evolution.modeLabel')}: ${modeWeight.toFixed(2)}`}
              >
                <Slider
                  min={0.1}
                  max={1.6}
                  step={0.1}
                  value={modeWeight}
                  onChange={(_, data) => setModeWeight(data.value)}
                />
              </Field>
              <Field
                label={`${t('imageStudio.workbench.evolution.softBalance')}: ${softBalance.toFixed(2)}`}
              >
                <Slider
                  min={0}
                  max={1}
                  step={0.05}
                  value={softBalance}
                  onChange={(_, data) => setSoftBalance(data.value)}
                />
              </Field>
              <Field
                label={`${t('imageStudio.workbench.evolution.leftDispersion')}: ${leftDispersion.toFixed(2)}`}
              >
                <Slider
                  min={0}
                  max={1}
                  step={0.05}
                  value={leftDispersion}
                  onChange={(_, data) => setLeftDispersion(data.value)}
                />
              </Field>
              <Field
                label={`${t('imageStudio.workbench.evolution.rightDispersion')}: ${rightDispersion.toFixed(2)}`}
              >
                <Slider
                  min={0}
                  max={1}
                  step={0.05}
                  value={rightDispersion}
                  onChange={(_, data) => setRightDispersion(data.value)}
                />
              </Field>
            </div>
          </div>

          <div
            className="vs-surface-subtle"
            tabIndex={0}
            onKeyDown={handleKeyDown}
            data-testid="vs-evolution-triage-stage"
          >
            <div className="vs-row-between">
              <strong className="vs-capsule-label">
                {t('imageStudio.workbench.evolution.triageHint')}
              </strong>
              {exploreRound && (
                <Badge appearance="tint" color="informative">
                  {t('imageStudio.workbench.evolution.generationBadge', {
                    count: exploreRound.generationIndex,
                  })}
                </Badge>
              )}
            </div>

            {activeCandidate ? (
              <div className="vs-stack-sm">
                <pre className="vs-code-block">{activeCandidate.formattedPrompt}</pre>
                <div className="vs-row">
                  {activeCandidate.backcrossApplied && (
                    <span className="vs-pill vs-pill--director">
                      {t('imageStudio.workbench.evolution.gen1Backcross')}
                    </span>
                  )}
                  {decisions[activeCandidate.candidateIndex] && (
                    <Badge appearance="filled" color="success">
                      {t(
                        decisions[activeCandidate.candidateIndex] === 'keep'
                          ? 'imageStudio.workbench.evolution.decisionKeep'
                          : decisions[activeCandidate.candidateIndex] === 'favorite'
                            ? 'imageStudio.workbench.evolution.decisionFavorite'
                            : 'imageStudio.workbench.evolution.decisionDiscard',
                      )}
                    </Badge>
                  )}
                </div>
                <div className="vs-row">
                  <Button
                    size="small"
                    appearance={isReadOnly ? 'secondary' : 'primary'}
                    disabled={isReadOnly}
                    disabledFocusable={isReadOnly}
                    onClick={() => void handleTriage('keep')}
                  >
                    {t('imageStudio.workbench.evolution.keepBtn')}
                  </Button>
                  <Button
                    size="small"
                    appearance="secondary"
                    onClick={() => void handleTriage('favorite')}
                  >
                    {t('imageStudio.workbench.evolution.favoriteBtn')}
                  </Button>
                  <Button
                    size="small"
                    appearance="subtle"
                    onClick={() => void handleTriage('discard')}
                  >
                    {t('imageStudio.workbench.evolution.discardBtn')}
                  </Button>
                  {onLoadIntoComposerTab && (
                    <Button
                      size="small"
                      appearance="secondary"
                      data-testid="vs-style-test-paint-btn"
                      onClick={() =>
                        onLoadIntoComposerTab({
                          title: t('imageStudio.workbench.evolution.testPaintTabTitle', {
                            index: activeCandidate.candidateIndex + 1,
                          }),
                          prompt: activeCandidate.formattedPrompt,
                          stylePackId: activeStylePack?.packId ?? null,
                          openNewTab: true,
                        })
                      }
                    >
                      {t('imageStudio.workbench.evolution.testPaintBtn')}
                    </Button>
                  )}
                </div>
              </div>
            ) : null}

            <div className="vs-row">
              <Field label={t('imageStudio.workbench.evolution.stylePackName')}>
                <Input value={stylePackName} onChange={(_, data) => setStylePackName(data.value)} />
              </Field>
              <Button
                appearance={isReadOnly ? 'secondary' : 'primary'}
                size="small"
                disabled={isReadOnly}
                disabledFocusable={isReadOnly}
                data-testid="vs-lock-book-style-btn"
                onClick={() => void handleLockBookStyleKit()}
              >
                {t('imageStudio.workbench.evolution.lockBookStyle')}
              </Button>
            </div>
          </div>
        </div>
      </div>

      <div className="vs-surface-card">
        <div className="vs-section-head">
          <h3 className="vs-section-title">{t('imageStudio.workbench.evolution.macroTitle')}</h3>
          <div className="vs-row">
            <Button
              size="small"
              appearance="subtle"
              data-testid="vs-style-import-pack-btn"
              onClick={() => importInputRef.current?.click()}
            >
              {t('imageStudio.workbench.evolution.importPack')}
            </Button>
            <Button
              size="small"
              appearance="subtle"
              data-testid="vs-style-export-json-btn"
              onClick={() => void handleExportPack('promptcard_json')}
            >
              {t('imageStudio.workbench.evolution.exportJson')}
            </Button>
            <Button
              size="small"
              appearance="subtle"
              data-testid="vs-style-export-xlsx-btn"
              onClick={() => void handleExportPack('xlsx')}
            >
              {t('imageStudio.workbench.evolution.exportXlsx')}
            </Button>
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="refresh" />}
              data-testid="vs-style-cards-reset-btn"
              onClick={handleResetCards}
            >
              {t('imageStudio.workbench.evolution.resetCards')}
            </Button>
            <input
              ref={importInputRef}
              type="file"
              accept=".xlsx,.json,.vpack"
              hidden
              data-testid="vs-style-import-file-input"
              onChange={(event) => {
                const f = event.target.files?.[0];
                if (f) void handleImportPack(f);
                event.target.value = '';
              }}
            />
          </div>
        </div>

        <Textarea
          resize="vertical"
          value={macroText}
          placeholder={t('imageStudio.workbench.evolution.macroPlaceholder')}
          onChange={(_, data) => setMacroText(data.value)}
        />
        <pre className="vs-code-block">{expandedMacroPreview}</pre>

        {/* Persisted Prompt Card Pack List with Delete & Reset */}
        <div className="vs-stack-sm" data-testid="vs-style-cards-list">
          <strong className="vs-capsule-label">
            {t('imageStudio.workbench.evolution.cardsListTitle', { count: cards.length })}
          </strong>
          {cards.map((card) => (
            <div
              key={card.id}
              className="vs-surface-subtle vs-row-between"
              data-style-card-id={card.id}
            >
              <div className="vs-stack-sm vs-flex-grow">
                <strong>{`${card.category} · ${card.name}`}</strong>
                <span className="vs-muted">{card.prompt}</span>
              </div>
              <Button
                size="small"
                appearance="subtle"
                icon={<FluentIcon name="delete" />}
                data-testid={`vs-style-card-delete-${card.id}`}
                onClick={() => handleDeleteCard(card.id)}
              >
                {t('imageStudio.workbench.evolution.deleteCard')}
              </Button>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
