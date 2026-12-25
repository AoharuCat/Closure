import { type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Button, Input, FluentIcon, Tooltip } from '../../shared/components/fluent';
import { AnimatedMetric, SpringCollapse } from '../../shared/components/motion';
import {
  PanelBody,
  PanelEmpty,
  PanelError,
  PanelHeader,
  PanelLoading,
  PanelShell,
  PanelToolbar,
} from '../../shared/components/panel';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { searchProject, readFile, type ProjectSearchResult } from '../../shared/api/filesystem';
import './SearchPanel.css';
import { InlineNotice } from '../../shared/components/feedback';

type SearchCategory = 'chapters' | 'otherFiles' | 'metadata';

const CATEGORY_ORDER: readonly SearchCategory[] = ['chapters', 'otherFiles', 'metadata'];

function normalizeDisplayPath(filePath: string): string {
  return filePath.replace(/\\/g, '/');
}

function isTechnicalMetadataPath(filePath: string): boolean {
  const norm = normalizeDisplayPath(filePath).replace(/^\/+/, '');
  if (/^project\.ya?ml$/i.test(norm)) return true;
  if (/^\.closure\//i.test(norm)) return true;
  if (/^(assets|maps|settings)\//i.test(norm) && /\.(json|ya?ml)$/i.test(norm)) return true;
  if (/\.json$/i.test(norm) && /(manifest|meta|index|registry|seed|stamp)/i.test(norm)) return true;
  return false;
}

function classifySearchCategory(filePath: string): SearchCategory {
  const norm = normalizeDisplayPath(filePath).replace(/^\/+/, '');
  if (/^chapters\//i.test(norm)) return 'chapters';
  if (isTechnicalMetadataPath(norm)) return 'metadata';
  return 'otherFiles';
}

const SNIPPET_NO_TRIM_MAX_UNITS = 9.5;
const SNIPPET_NO_TRIM_MAX_CHARS = 14;
const SNIPPET_TARGET_LEADING_UNITS = 7.5;
const SNIPPET_MAX_LEADING_CHARS = 12;

function charVisualUnits(codePoint: number): number {
  return codePoint > 0x2e7f ? 1 : 0.55;
}

/**
 * Extracts a compact snippet window anchored near the first match so that
 * `<mark>` is always visible in the leading viewport of a narrow (240-320px)
 * search sidebar instead of being pushed past line-clamp truncation.
 */
export function buildHighlightedSnippetWindow(text: string, keyword: string): string {
  const trimmed = keyword.trim();
  if (!trimmed) return text;
  const cleanText = text.trimStart();
  const lowerText = cleanText.toLowerCase();
  const lowerKey = trimmed.toLowerCase();
  const firstIdx = lowerText.indexOf(lowerKey);
  if (firstIdx === -1) return text;

  const prefix = cleanText.slice(0, firstIdx);
  let prefixUnits = 0;
  let prefixCharCount = 0;
  for (const ch of prefix) {
    prefixUnits += charVisualUnits(ch.codePointAt(0) ?? 0);
    prefixCharCount += 1;
  }
  if (prefixUnits <= SNIPPET_NO_TRIM_MAX_UNITS && prefixCharCount <= SNIPPET_NO_TRIM_MAX_CHARS) {
    return cleanText;
  }

  // Walk backward by code points so surrogate pairs are never split.
  const prefixChars = Array.from(prefix);
  let units = 0;
  let keptChars = 0;
  let cutCharIdx = prefixChars.length;
  for (let i = prefixChars.length - 1; i >= 0; i -= 1) {
    const ch = prefixChars[i];
    const nextUnits = units + charVisualUnits(ch.codePointAt(0) ?? 0);
    if (
      keptChars > 0 &&
      (nextUnits > SNIPPET_TARGET_LEADING_UNITS || keptChars >= SNIPPET_MAX_LEADING_CHARS)
    ) {
      break;
    }
    units = nextUnits;
    keptChars += 1;
    cutCharIdx = i;
  }

  let leading = prefixChars.slice(cutCharIdx).join('');
  // Avoid awkward mid-word slice for Latin/ASCII text when a word boundary is nearby.
  if (
    cutCharIdx > 0 &&
    /^[A-Za-z0-9]/.test(leading) &&
    /[A-Za-z0-9]$/.test(prefixChars[cutCharIdx - 1])
  ) {
    const wsIdx = leading.search(/\s/);
    if (wsIdx > 0 && wsIdx <= 4) {
      leading = leading.slice(wsIdx + 1);
    }
  }
  leading = leading.trimStart();

  return `…${leading}${cleanText.slice(firstIdx)}`;
}

function renderHighlightedSnippet(text: string, keyword: string): ReactNode {
  const trimmed = keyword.trim();
  if (!trimmed) return text;
  const displayText = buildHighlightedSnippetWindow(text, trimmed);
  const lowerKey = trimmed.toLowerCase();
  const lowerDisplay = displayText.toLowerCase();
  const firstMatch = lowerDisplay.indexOf(lowerKey);
  if (firstMatch === -1) return displayText;

  const nodes: ReactNode[] = [];
  let cursor = 0;
  let matchIdx = firstMatch;
  let markIdx = 0;

  while (matchIdx !== -1) {
    if (matchIdx > cursor) {
      nodes.push(displayText.slice(cursor, matchIdx));
    }
    nodes.push(
      <mark className="search-result-mark" key={markIdx++}>
        {displayText.slice(matchIdx, matchIdx + trimmed.length)}
      </mark>,
    );
    cursor = matchIdx + trimmed.length;
    matchIdx = lowerDisplay.indexOf(lowerKey, cursor);
  }
  if (cursor < displayText.length) {
    nodes.push(displayText.slice(cursor));
  }
  return nodes;
}

export function SearchPanel() {
  const [query, setQuery] = useState('');
  const [searchedQuery, setSearchedQuery] = useState('');
  const [results, setResults] = useState<ProjectSearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [metadataExpanded, setMetadataExpanded] = useState(false);
  const metadataBodyId = useId();
  // CR-14（09-27 F2 审查）：搜索成功但命中文件读不出是另一类失败——与搜索失败
  // （error，带「搜索失败」前缀且遮蔽列表）分轨；openFailure 后列表仍可继续浏览。
  const [openError, setOpenError] = useState<string | null>(null);
  const projectPath = useAppStore((s) => s.currentProject?.path);
  const locale = useAppStore((s) => s.resolvedLocale);
  const openFile = useAppStore((s) => s.openFile);
  const { t } = useI18n(locale);
  const requestId = useRef(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  // Switching projects invalidates in-flight results and clears previous project hits.
  useEffect(() => {
    requestId.current += 1;
    setResults([]);
    setSearchedQuery('');
    setSearching(false);
    setError(null);
    setOpenError(null);
    setMetadataExpanded(false);
  }, [projectPath]);

  const handleQueryChange = useCallback((nextValue: string) => {
    setQuery(nextValue);
    setOpenError(null);
    if (nextValue === '') {
      requestId.current += 1;
      setResults([]);
      setSearchedQuery('');
      setSearching(false);
      setError(null);
      setMetadataExpanded(false);
    }
  }, []);

  const handleSearch = useCallback(async () => {
    const searchText = query.trim();
    if (!searchText || !projectPath) return;
    const id = ++requestId.current;
    setSearching(true);
    setError(null);
    setOpenError(null);
    setMetadataExpanded(false);
    setSearchedQuery(searchText);
    try {
      const hits = await searchProject(projectPath, searchText, 100);
      if (id !== requestId.current || useAppStore.getState().currentProject?.path !== projectPath)
        return;
      setResults(hits);
    } catch (cause) {
      if (id !== requestId.current) return;
      setError(cause instanceof Error ? cause.message : String(cause));
      setResults([]);
    } finally {
      if (id === requestId.current) setSearching(false);
    }
  }, [query, projectPath]);

  const openResult = useCallback(
    async (result: ProjectSearchResult) => {
      if (!projectPath) return;
      const id = requestId.current;
      const absolutePath = `${projectPath}/${result.path}`.replace(/\\/g, '/');
      setOpenError(null);
      try {
        const content = await readFile(absolutePath);
        if (content === null) {
          // CR-13/CR-14 契约：命中文件读不出（已被移动/删除等）不再静默 no-op——
          // 内联 role=alert 反馈，留在失败现场；列表保持可用（陈旧竞态仍静默丢弃）。
          if (
            id === requestId.current &&
            useAppStore.getState().currentProject?.path === projectPath
          ) {
            setOpenError(t('workspaceSearch.openFailed'));
          }
          return;
        }
        if (id !== requestId.current || useAppStore.getState().currentProject?.path !== projectPath)
          return;
        const name = result.path.split(/[/\\]/).pop() || result.path;
        const proceed = () => {
          openFile(absolutePath, name, content, {
            reveal: { line: result.line, text: result.text },
          });
        };
        const guard = useAppStore.getState().guardStaleChapterLeave;
        if (typeof guard === 'function') {
          guard(proceed, { targetMainView: 'files' });
        } else {
          proceed();
        }
      } catch (cause) {
        if (id === requestId.current)
          setOpenError(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [openFile, projectPath, t],
  );

  const orderedGroups = useMemo(() => {
    const buckets = new Map<SearchCategory, Map<string, ProjectSearchResult[]>>();
    for (const result of results) {
      const category = classifySearchCategory(result.path);
      const displayPath = normalizeDisplayPath(result.path);
      let files = buckets.get(category);
      if (!files) {
        files = new Map<string, ProjectSearchResult[]>();
        buckets.set(category, files);
      }
      const list = files.get(displayPath);
      if (list) list.push(result);
      else files.set(displayPath, [result]);
    }
    return CATEGORY_ORDER.filter((category) => buckets.has(category)).map((category) => {
      const files = buckets.get(category)!;
      let hitCount = 0;
      for (const matches of files.values()) hitCount += matches.length;
      return { category, files, hitCount };
    });
  }, [results]);

  const isStale = Boolean(searchedQuery) && !searching && query.trim() !== searchedQuery;
  const clearLabel = t('worldState.clearSearch');

  const categoryTitle = (category: SearchCategory): string => {
    if (category === 'metadata') {
      return t('workspaceSearch.metadataFiles');
    }
    return t(`workspaceSearch.${category}`);
  };

  // W2（design §11 / R9）：PanelShell 外壳 + 40px 头部 + 36px 工具条（搜索表单）+
  // PanelBody 滚动区；加载 / 空 / 错误三态走共享 PanelLoading / PanelEmpty / PanelError。
  // 错误块保留 role=alert（CR-13/CR-14 契约）；live region 仍独立承载结果集摘要（CR-17）。
  return (
    <PanelShell className="search-panel" aria-label={t('nav.search')}>
      <PanelHeader
        icon={<FluentIcon name="search" />}
        title={t('nav.search')}
        titleAs="div"
        count={
          !searching && !error && searchedQuery && results.length > 0 ? results.length : undefined
        }
      />
      <PanelToolbar>
        <form
          className="search-panel-header"
          onSubmit={(event) => {
            event.preventDefault();
            void handleSearch();
          }}
        >
          <Input
            ref={inputRef}
            value={query}
            onChange={(_, data) => handleQueryChange(data.value)}
            placeholder={t('workspaceSearch.placeholder')}
            aria-label={t('workspaceSearch.placeholder')}
            contentBefore={<FluentIcon name="search" />}
            contentAfter={
              query ? (
                <Tooltip label={clearLabel}>
                  <Button
                    type="button"
                    appearance="subtle"
                    size="small"
                    className="search-panel-clear"
                    aria-label={clearLabel}
                    icon={<FluentIcon name="close" />}
                    onClick={() => {
                      handleQueryChange('');
                      inputRef.current?.focus();
                    }}
                  />
                </Tooltip>
              ) : undefined
            }
            size="small"
          />
          <Button
            type="submit"
            size="small"
            disabled={!query.trim() || (searching && query.trim() === searchedQuery)}
          >
            {t('workspaceSearch.action')}
          </Button>
        </form>
      </PanelToolbar>
      {/* CR-17：精简 live region——此前 aria-live 挂整组结果容器，每次渲染全量重播。
          现只由独立 visually-hidden status 承载结果集摘要，仅在结果集变化时播报。 */}
      <InlineNotice
        intent="neutral"
        compact
        animated={false}
        className="search-panel-live"
        role="status"
      >
        {!searching &&
          !error &&
          searchedQuery &&
          (results.length === 0
            ? t('workspaceSearch.noResults')
            : t('workspaceSearch.resultCount', { count: results.length }))}
      </InlineNotice>
      <PanelBody
        className="search-panel-results"
        data-stale={isStale ? 'true' : undefined}
        stateKey={
          searching
            ? 'searching'
            : error
              ? 'error'
              : !searchedQuery
                ? 'idle'
                : results.length === 0
                  ? 'empty'
                  : 'results'
        }
      >
        {searching && <PanelLoading rows={4} twoLine label={t('workspaceSearch.searching')} />}
        {!searching && error && (
          <PanelError role="alert" title={t('workspaceSearch.failed')} message={error} />
        )}
        {!searching && !error && openError && <PanelError role="alert" title={openError} />}
        {!searching && !error && !searchedQuery && (
          <PanelEmpty iconName="search" decorated={false} title={t('workspaceSearch.hint')} />
        )}
        {!searching && !error && searchedQuery && results.length === 0 && (
          <PanelEmpty iconName="search" decorated={false} title={t('workspaceSearch.noResults')} />
        )}
        {!searching &&
          !error &&
          orderedGroups.map(({ category, files, hitCount }) => {
            const isMetadata = category === 'metadata';
            const fileNodes = [...files].map(([displayPath, matches]) => (
              <div className="search-result-group" key={displayPath}>
                <div className="search-result-group-title">
                  <FluentIcon name="document" />
                  <Tooltip label={displayPath}>
                    <span className="search-result-path">{displayPath}</span>
                  </Tooltip>
                  <AnimatedMetric value={matches.length} className="search-result-group-count" />
                </div>
                {matches.map((result, index) => (
                  <Button
                    appearance="subtle"
                    size="small"
                    className="search-result-item"
                    type="button"
                    key={`${displayPath}:${result.line}:${index}`}
                    onClick={() => void openResult(result)}
                  >
                    <span className="search-result-line">
                      {t('workspaceSearch.line', { line: result.line })}
                    </span>
                    <span className="search-result-text">
                      {renderHighlightedSnippet(result.text, searchedQuery)}
                    </span>
                  </Button>
                ))}
              </div>
            ));
            return (
              <div
                className={`search-result-category${isMetadata ? ' search-result-category--metadata' : ''}`}
                data-category={category}
                key={category}
              >
                {isMetadata ? (
                  <button
                    type="button"
                    className="search-result-category-toggle"
                    aria-expanded={metadataExpanded}
                    aria-controls={metadataExpanded ? metadataBodyId : undefined}
                    onClick={() => setMetadataExpanded((prev) => !prev)}
                  >
                    <FluentIcon
                      name="chevronRight"
                      className={`search-result-category-chevron${metadataExpanded ? ' is-open' : ''}`}
                    />
                    <span className="search-result-category-label">{categoryTitle(category)}</span>
                    <AnimatedMetric value={hitCount} className="search-result-group-count" />
                  </button>
                ) : (
                  <div className="search-result-category-head">
                    <h3>{categoryTitle(category)}</h3>
                    <AnimatedMetric value={hitCount} className="search-result-group-count" />
                  </div>
                )}
                {isMetadata ? (
                  <SpringCollapse
                    open={metadataExpanded}
                    id={metadataBodyId}
                    className="search-collapse-motion"
                  >
                    {fileNodes}
                  </SpringCollapse>
                ) : (
                  fileNodes
                )}
              </div>
            );
          })}
      </PanelBody>
    </PanelShell>
  );
}
