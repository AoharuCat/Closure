import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Badge,
  Button,
  FluentIcon,
  Popover,
  PopoverSurface,
  PopoverTrigger,
  Tooltip,
} from '../../shared/components/fluent';
import { showAppToast } from '../../shared/components/shells';
import {
  hasChapterSwipesBridge,
  listChapterSwipes,
  switchChapterSwipe,
  type ChapterSwipesSnapshot,
} from '../../shared/api/chapterSwipesApi';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { canonicalProjectKey, canonicalProjectPath } from '../../shared/store/canonicalProjectPath';
import { flushPendingEditorContent } from '../../shared/store/editorContentFlush';
import { notifySandboxReadonly } from '../tour/sandboxGuard';
import { computeCharLcsDiff, type CharDiffSegment } from './charLcsDiff';
import './ChapterSwipeSwitcher.css';

export interface ChapterSwipeSwitcherProps {
  projectPath: string;
  chapterId?: string;
  manuscriptPath?: string | null;
  readOnly?: boolean;
  refreshTick?: number;
  onSwitched?: (writtenRelPath?: string) => void;
}

const SUBTLE_SM = { appearance: 'subtle', size: 'small' } as const;
const BADGE_TINT = { appearance: 'tint', size: 'small' } as const;

function diffSnippet(before: string, after: string): CharDiffSegment[] {
  if (before === after) return [];
  const a = Array.from(before);
  const b = Array.from(after);
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p += 1;
  const s = Math.max(0, p - 32);
  return computeCharLcsDiff(a.slice(s, s + 320).join(''), b.slice(s, s + 320).join(''));
}

function fmtTime(iso: string, locale: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  try {
    return d.toLocaleString(locale, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso.slice(0, 16).replace('T', ' ');
  }
}

async function flushDirty(manuscriptPath?: string | null): Promise<boolean> {
  flushPendingEditorContent();
  if (!manuscriptPath) return true;
  const norm = canonicalProjectPath(manuscriptPath);
  const getTab = () =>
    useAppStore.getState().openFiles?.find((f) => canonicalProjectPath(f.path) === norm);
  let tab = getTab();
  if (!tab || tab.kind !== 'text' || tab.unloaded || tab.content === tab.savedContent) return true;
  if (typeof useAppStore.getState().saveFile !== 'function') return true;
  for (let i = 0; i < 4 && tab && tab.content !== tab.savedContent; i += 1) {
    const prev = tab.savedContent;
    const ok = await useAppStore.getState().saveFile(tab.path);
    tab = getTab();
    if (!ok && (!tab || tab.savedContent === prev)) return false;
  }
  return true;
}

export function ChapterSwipeSwitcher({
  projectPath,
  chapterId,
  manuscriptPath,
  readOnly = false,
  refreshTick = 0,
  onSwitched,
}: ChapterSwipeSwitcherProps) {
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale);
  const [snapshot, setSnapshot] = useState<ChapterSwipesSnapshot | null>(null);
  const [open, setOpen] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const scopeKey = `${canonicalProjectKey(projectPath) ?? ''}::${chapterId ?? ''}`;
  const ref = useRef({ mounted: true, seq: 0, scope: scopeKey });
  ref.current.scope = scopeKey;

  const refresh = useCallback(async () => {
    const expected = ref.current.scope;
    if (!projectPath || !chapterId || !hasChapterSwipesBridge()) {
      setSnapshot(null);
      return;
    }
    const seq = ++ref.current.seq;
    const next = await listChapterSwipes({ projectPath, chapterId });
    if (ref.current.mounted && ref.current.seq === seq && ref.current.scope === expected) {
      setSnapshot(next);
    }
  }, [projectPath, chapterId]);

  useEffect(() => {
    ref.current.mounted = true;
    setSnapshot(null);
    setOpen(false);
    setPreviewId(null);
    void refresh();
    if (!projectPath || !chapterId)
      return () => {
        ref.current.mounted = false;
      };
    const key = canonicalProjectKey(projectPath);
    const onEvt = (evt: Event) => {
      const d = (evt as CustomEvent<{ type?: string; projectPath?: string }>).detail;
      if (
        (d?.type === 'file:changed' || d?.type === 'chapter:changed') &&
        (!d.projectPath || canonicalProjectKey(d.projectPath) === key)
      ) {
        void refresh();
      }
    };
    window.addEventListener('closure:tool-event', onEvt);
    return () => {
      ref.current.mounted = false;
      window.removeEventListener('closure:tool-event', onEvt);
    };
  }, [scopeKey, projectPath, chapterId, refresh]);

  useEffect(() => {
    if (refreshTick > 0) void refresh();
  }, [refreshTick, refresh]);

  const swipes = snapshot?.swipes ?? [];
  const activeIdx = Math.max(
    0,
    swipes.findIndex((s) => s.swipeId === snapshot?.activeSwipeId),
  );
  const active = swipes[activeIdx];
  const diffSegs = useMemo(() => {
    const target = swipes.find((s) => s.swipeId === previewId);
    return active && target && active.swipeId !== target.swipeId
      ? diffSnippet(active.bodyMarkdown, target.bodyMarkdown)
      : null;
  }, [swipes, active, previewId]);

  const switchTo = async (swipeId: string) => {
    if (switching || !projectPath || !chapterId || !active || swipeId === active.swipeId) return;
    if (readOnly) {
      notifySandboxReadonly(locale);
      return;
    }
    const expected = ref.current.scope;
    setSwitching(true);
    try {
      const res = (await flushDirty(manuscriptPath))
        ? await switchChapterSwipe({
            projectPath,
            chapterId,
            swipeId,
            ...(manuscriptPath ? { manuscriptPath } : {}),
          })
        : null;
      if (!ref.current.mounted || ref.current.scope !== expected) return;
      if (!res?.ok) {
        showAppToast({ level: 'error', message: t('chapterSwipes.switchFailedToast') });
        return;
      }
      setSnapshot(res.snapshot);
      setPreviewId(null);
      setOpen(false);
      onSwitched?.(res.writtenRelativePath);
      const nextIdx = Math.max(
        0,
        res.snapshot.swipes.findIndex((s) => s.swipeId === res.activeSwipeId),
      );
      showAppToast({
        level: 'success',
        message: t('chapterSwipes.switchedToast', {
          current: nextIdx + 1,
          total: res.snapshot.swipes.length,
        }),
      });
    } finally {
      if (ref.current.mounted) setSwitching(false);
    }
  };

  if (!projectPath || !chapterId || swipes.length < 2 || !active) return null;
  const current = activeIdx + 1;
  const total = swipes.length;
  const step = (dir: 'prev' | 'next', target?: (typeof swipes)[number]) => {
    const tip = t(dir === 'prev' ? 'chapterSwipes.prevTooltip' : 'chapterSwipes.nextTooltip');
    const icon = (
      <FluentIcon name={dir === 'prev' ? 'chevronLeft' : 'chevronRight'} width={14} height={14} />
    );
    const onClick = () => target && void switchTo(target.swipeId);
    return (
      <Tooltip label={tip}>
        <Button
          {...SUBTLE_SM}
          icon={icon}
          aria-label={tip}
          data-testid={`chapter-swipe-${dir}-btn`}
          disabled={switching || !target}
          onClick={onClick}
        />
      </Tooltip>
    );
  };

  return (
    <div className="chapter-swipe-switcher" data-testid="chapter-swipe-switcher">
      {step('prev', swipes[activeIdx - 1])}
      <Popover open={open} onOpenChange={(_, d) => setOpen(d.open)} positioning="below-end">
        <PopoverTrigger disableButtonEnhancement>
          <Button
            {...SUBTLE_SM}
            className="chapter-swipe-switcher__trigger"
            disabled={switching}
            aria-label={t('chapterSwipes.triggerAria', { current, total })}
            data-testid="chapter-swipe-trigger"
          >
            {t('chapterSwipes.pillLabel', { current, total })}
          </Button>
        </PopoverTrigger>
        <PopoverSurface className="chapter-swipe-popover" data-testid="chapter-swipe-popover">
          <div className="chapter-swipe-popover__header">
            <h4 className="chapter-swipe-popover__title">{t('chapterSwipes.popoverTitle')}</h4>
            <Badge {...BADGE_TINT}>{t('chapterSwipes.countLabel', { count: total })}</Badge>
          </div>
          <div className="chapter-swipe-popover__list">
            {swipes.map((entry, idx) => {
              const cur = entry.swipeId === active.swipeId;
              const cmp = previewId === entry.swipeId;
              const src = t(`chapterSwipes.source.${entry.source}`);
              return (
                <div
                  key={entry.swipeId}
                  className={`chapter-swipe-item${cur ? ' is-active' : ''}`}
                  data-testid={`chapter-swipe-item-${entry.swipeId}`}
                >
                  <div className="chapter-swipe-item__top">
                    <span className="chapter-swipe-item__label">
                      #{idx + 1} · {entry.label ? `${src} · ${entry.label}` : src}
                    </span>
                    {cur && (
                      <Badge {...BADGE_TINT} color="brand">
                        {t('chapterSwipes.currentBadge')}
                      </Badge>
                    )}
                  </div>
                  <div className="chapter-swipe-item__meta">
                    <span>{t('chapterSwipes.charCount', { count: entry.charCount })}</span>
                    <span>{fmtTime(entry.createdAtIso, locale)}</span>
                  </div>
                  {!cur && (
                    <div className="chapter-swipe-item__actions">
                      <Button
                        {...SUBTLE_SM}
                        data-testid={`chapter-swipe-compare-${entry.swipeId}`}
                        onClick={() => setPreviewId(cmp ? null : entry.swipeId)}
                      >
                        {t(cmp ? 'chapterSwipes.hideCompareBtn' : 'chapterSwipes.compareBtn')}
                      </Button>
                      <Button
                        appearance="primary"
                        size="small"
                        disabled={switching || readOnly}
                        data-testid={`chapter-swipe-apply-${entry.swipeId}`}
                        onClick={() => void switchTo(entry.swipeId)}
                      >
                        {t('chapterSwipes.switchBtn')}
                      </Button>
                    </div>
                  )}
                  {cmp && diffSegs !== null && (
                    <div className="chapter-swipe-diff" data-testid="chapter-swipe-diff-preview">
                      <p className="chapter-swipe-diff__header">{t('chapterSwipes.diffHeader')}</p>
                      {diffSegs.length === 0 ? (
                        <span>{t('chapterSwipes.diffIdentical')}</span>
                      ) : (
                        diffSegs.map((s, i) =>
                          s.op === 'insert' ? (
                            <ins key={i} className="chapter-swipe-diff__ins">
                              {s.text}
                            </ins>
                          ) : s.op === 'delete' ? (
                            <del key={i} className="chapter-swipe-diff__del">
                              {s.text}
                            </del>
                          ) : (
                            <span key={i}>{s.text}</span>
                          ),
                        )
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </PopoverSurface>
      </Popover>
      {step('next', swipes[activeIdx + 1])}
    </div>
  );
}

export default ChapterSwipeSwitcher;
