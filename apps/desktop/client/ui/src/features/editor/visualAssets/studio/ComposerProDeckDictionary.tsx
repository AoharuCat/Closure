import { useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { VisualContentRail } from '@closure/shared-contracts';
import { Button, Input, Tab, TabList } from '../../../../shared/components/fluent';
import { ContentTransition } from '../../../../shared/components/motion';
import {
  visualStudioApi,
  type PersonalCodexSearchRecord,
  type VisualGuideRecord,
  type VisualRecipeRecord,
  type VisualTagSearchItem,
} from '../../../../shared/api/visualStudioApi';
import { useAppStore } from '../../../../shared/store/appStore';
import { useVisualStudioStore } from '../../../../shared/store/visualStudioStore';
import { resolveProjectAllowedRail } from './visualStudioWave6Helpers';

const BUILTIN_FALLBACK_TAGS: readonly VisualTagSearchItem[] = [
  {
    tag: 'hanfu',
    tagNorm: 'hanfu',
    tagSpace: 'hanfu',
    zhPrimary: 'hanfu',
    zhAliases: ['traditional robes'],
    category: 'clothing',
    tier: 'danbooru_dso',
    postCount: 42000,
    rail: 'general',
    isV5Control: false,
    preserveParens: false,
    source: 'builtin',
    sourcePack: 'dso',
  },
  {
    tag: 'watercolor (medium)',
    tagNorm: 'watercolor (medium)',
    tagSpace: 'watercolor (medium)',
    zhPrimary: 'watercolor (medium)',
    zhAliases: ['watercolor'],
    category: 'style_quality',
    tier: 'danbooru_meta',
    postCount: 68000,
    rail: 'general',
    isV5Control: false,
    preserveParens: true,
    source: 'builtin',
    sourcePack: 'meta',
  },
  {
    tag: 'rim lighting',
    tagNorm: 'rim lighting',
    tagSpace: 'rim lighting',
    zhPrimary: 'rim lighting',
    zhAliases: ['backlighting'],
    category: 'environment',
    tier: 'danbooru_dso',
    postCount: 31000,
    rail: 'general',
    isV5Control: false,
    preserveParens: false,
    source: 'builtin',
    sourcePack: 'dso',
  },
  {
    tag: 'high complexity',
    tagNorm: 'high complexity',
    tagSpace: 'high complexity',
    zhPrimary: 'high complexity',
    zhAliases: ['v5 control'],
    category: 'style_quality',
    tier: 'nai_control',
    postCount: 12000,
    rail: 'general',
    isV5Control: true,
    preserveParens: false,
    source: 'builtin',
    sourcePack: 'nai_v5',
  },
  {
    tag: 'depth of field',
    tagNorm: 'depth of field',
    tagSpace: 'depth of field',
    zhPrimary: 'depth of field',
    zhAliases: ['bokeh'],
    category: 'composition',
    tier: 'danbooru_dso',
    postCount: 95000,
    rail: 'general',
    isV5Control: false,
    preserveParens: false,
    source: 'builtin',
    sourcePack: 'dso',
  },
  {
    tag: 'rain',
    tagNorm: 'rain',
    tagSpace: 'rain',
    zhPrimary: 'rain',
    zhAliases: ['night rain'],
    category: 'environment',
    tier: 'danbooru_dso',
    postCount: 54000,
    rail: 'general',
    isV5Control: false,
    preserveParens: false,
    source: 'builtin',
    sourcePack: 'dso',
  },
];

const BUILTIN_FALLBACK_GUIDES: readonly VisualGuideRecord[] = [
  {
    id: 1,
    guideKey: 'v5-text-guard',
    title: 'V5 Text: Overlay Guard',
    topic: 'text',
    naVersion: 'N5',
    summary: 'Append Text: "..." on the final line and remove conflicting no-text negative tags.',
    rules: ['Keep Text: on the final line', 'Do not combine with no text'],
    examples: ['\nText: "Title"'],
    sourceDoc: 'closure-builtin',
    rail: 'general',
  },
  {
    id: 2,
    guideKey: 'v5-artist-weight',
    title: 'V4.5 & V5 Artist Weight Window',
    topic: 'artist',
    naVersion: 'N4.5/N5',
    summary:
      'Recommended artist weight 0.40-0.85 with trailing space before :: and Anti-Split enabled.',
    rules: ['Enable Anti-Split', 'Keep CFG around 5.0-6.0'],
    examples: ['0.6::artist:example ::, year 2025'],
    sourceDoc: 'closure-builtin',
    rail: 'general',
  },
];

export interface ComposerProDeckDictionaryProps {
  activeStudioRail?: VisualContentRail;
  onAppendTag: (tag: string) => void;
  onReplaceTags: (promptPositive: string) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export function ComposerProDeckDictionary({
  activeStudioRail,
  onAppendTag,
  onReplaceTags,
  t,
}: ComposerProDeckDictionaryProps) {
  const projectPath = useAppStore((s) => s.currentProject?.path);
  const writingRulesByPath = useAppStore((s) => s.projectWritingRulesByPath);
  const authoritativeAllowAdult = useVisualStudioStore((s) => s.visualAuthoritativeAllowAdult);
  const effectiveRail = useMemo<VisualContentRail>(
    () =>
      activeStudioRail ??
      resolveProjectAllowedRail(writingRulesByPath, projectPath, authoritativeAllowAdult),
    [activeStudioRail, writingRulesByPath, projectPath, authoritativeAllowAdult],
  );
  const [dictTab, setDictTab] = useState<'tags' | 'recipes' | 'guides' | 'codex'>('tags');
  const [dictQuery, setDictQuery] = useState('');
  const [dictTags, setDictTags] = useState<readonly VisualTagSearchItem[]>(BUILTIN_FALLBACK_TAGS);
  const [dictRecipes, setDictRecipes] = useState<readonly VisualRecipeRecord[]>([]);
  const [dictGuides, setDictGuides] =
    useState<readonly VisualGuideRecord[]>(BUILTIN_FALLBACK_GUIDES);
  const [dictCodex, setDictCodex] = useState<readonly PersonalCodexSearchRecord[]>([]);
  const virtualParentRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    const trimmed = dictQuery.trim();
    const timer = setTimeout(async () => {
      if (dictTab === 'codex') {
        const res = trimmed
          ? await visualStudioApi.codexSearch({ query: trimmed, limit: 60 })
          : await visualStudioApi.codexList({ limit: 60 });
        if (cancelled) return;
        setDictCodex(res.ok && Array.isArray(res.data) ? res.data : []);
        return;
      }
      if (!visualStudioApi.hasBridge()) {
        if (!trimmed) {
          setDictTags(BUILTIN_FALLBACK_TAGS);
          setDictGuides(BUILTIN_FALLBACK_GUIDES);
          return;
        }
        const q = trimmed.toLowerCase();
        setDictTags(
          BUILTIN_FALLBACK_TAGS.filter(
            (item) =>
              item.tag.toLowerCase().includes(q) ||
              item.zhPrimary.toLowerCase().includes(q) ||
              item.zhAliases.some((a) => a.toLowerCase().includes(q)),
          ),
        );
        return;
      }
      const res = await visualStudioApi.dictionarySearch({
        query: trimmed || 'lighting',
        limit: 80,
        includeRecipes: true,
        recipeLimit: 24,
        includeGuides: true,
        guideLimit: 24,
        scope: {
          requestedRail: effectiveRail,
          projectAdultRailEnabled: effectiveRail === 'adult_only',
        },
      });
      if (cancelled || !res.ok) return;
      setDictTags(res.data.tags.length > 0 ? res.data.tags : BUILTIN_FALLBACK_TAGS);
      setDictRecipes(res.data.recipes ?? []);
      setDictGuides(res.data.guides?.length ? res.data.guides : BUILTIN_FALLBACK_GUIDES);
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [dictQuery, dictTab, effectiveRail]);

  const activeListCount =
    dictTab === 'tags'
      ? dictTags.length
      : dictTab === 'recipes'
        ? dictRecipes.length
        : dictTab === 'codex'
          ? dictCodex.length
          : dictGuides.length;

  const rowVirtualizer = useVirtualizer({
    count: activeListCount,
    getScrollElement: () => virtualParentRef.current,
    estimateSize: () => 40,
    overscan: 6,
    initialRect: { width: 320, height: 220 },
  });

  return (
    <div className="vs-surface-subtle">
      <div className="vs-row-between">
        <TabList
          size="small"
          selectedValue={dictTab}
          onTabSelect={(_, data) => {
            if (
              data.value === 'tags' ||
              data.value === 'recipes' ||
              data.value === 'guides' ||
              data.value === 'codex'
            ) {
              setDictTab(data.value);
            }
          }}
        >
          <Tab value="tags">{t('imageStudio.workbench.compose.dictTabTags')}</Tab>
          <Tab value="recipes">{t('imageStudio.workbench.compose.dictTabRecipes')}</Tab>
          <Tab value="guides">{t('imageStudio.workbench.compose.dictTabGuides')}</Tab>
          <Tab value="codex" data-testid="vs-dict-tab-codex">
            {t('imageStudio.workbench.compose.dictTabCodex')}
          </Tab>
        </TabList>
      </div>
      <Input
        size="small"
        value={dictQuery}
        placeholder={t('imageStudio.workbench.compose.dictSearchPlaceholder')}
        onChange={(_, data) => setDictQuery(data.value)}
      />

      <div ref={virtualParentRef} className="vs-virtual-list" data-testid="vs-dict-virtual-list">
        <ContentTransition transitionKey={dictTab} distance={0}>
          {dictTab === 'codex' && dictCodex.length === 0 ? (
            <p className="vs-muted vs-evo-strip__empty">
              {t('imageStudio.workbench.compose.dictCodexEmpty')}
            </p>
          ) : (
            <div style={{ height: `${rowVirtualizer.getTotalSize()}px`, position: 'relative' }}>
              {rowVirtualizer.getVirtualItems().map((vRow) => {
                if (dictTab === 'tags') {
                  const item = dictTags[vRow.index];
                  if (!item) return null;
                  return (
                    <div
                      key={item.tag}
                      className="vs-virtual-row"
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        height: `${vRow.size}px`,
                        transform: `translateY(${vRow.start}px)`,
                      }}
                    >
                      <span>
                        {item.zhPrimary && item.zhPrimary !== item.tag
                          ? `${item.zhPrimary} · ${item.tag}`
                          : item.tag}
                      </span>
                      <Button
                        size="small"
                        appearance="subtle"
                        onClick={() => onAppendTag(item.tag)}
                      >
                        +
                      </Button>
                    </div>
                  );
                }
                if (dictTab === 'recipes') {
                  const rec = dictRecipes[vRow.index];
                  if (!rec) return null;
                  return (
                    <div
                      key={rec.recipeKey}
                      className="vs-virtual-row"
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        height: `${vRow.size}px`,
                        transform: `translateY(${vRow.start}px)`,
                      }}
                    >
                      <span>{rec.title}</span>
                      <Button
                        size="small"
                        appearance="subtle"
                        onClick={() => onReplaceTags(rec.promptPositive)}
                      >
                        +
                      </Button>
                    </div>
                  );
                }
                if (dictTab === 'codex') {
                  const entry = dictCodex[vRow.index];
                  if (!entry) return null;
                  const insertText = entry.positivePrompt.trim() || entry.tags.join(', ');
                  return (
                    <div
                      key={entry.entryId}
                      className="vs-virtual-row"
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        height: `${vRow.size}px`,
                        transform: `translateY(${vRow.start}px)`,
                      }}
                    >
                      <span>{entry.title || insertText}</span>
                      <Button
                        size="small"
                        appearance="subtle"
                        disabled={!insertText}
                        onClick={() => onAppendTag(insertText)}
                      >
                        +
                      </Button>
                    </div>
                  );
                }
                const guide = dictGuides[vRow.index];
                if (!guide) return null;
                const guideTitle =
                  guide.guideKey === 'v5-text-guard'
                    ? t('imageStudio.workbench.compose.fallbackGuideTextTitle')
                    : guide.guideKey === 'v5-artist-weight'
                      ? t('imageStudio.workbench.compose.fallbackGuideArtistTitle')
                      : guide.title;
                return (
                  <div
                    key={guide.guideKey}
                    className="vs-virtual-row"
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      height: `${vRow.size}px`,
                      transform: `translateY(${vRow.start}px)`,
                    }}
                  >
                    <span>{guideTitle}</span>
                  </div>
                );
              })}
            </div>
          )}
        </ContentTransition>
      </div>
    </div>
  );
}
