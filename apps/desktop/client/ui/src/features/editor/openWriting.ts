import { useAppStore } from '../../shared/store/appStore';
import { useSourceUpdatesStore } from '../../shared/store/sourceUpdatesStore';
import { useToastStore } from '../../shared/store/toastStore';
import { translate } from '../../shared/i18n/useI18n';
import type { NovelChapterMeta } from '../../shared/store/novelChapterSlice';
import { normalizePath } from '../../shared/utils/paths';
import {
  documentBufferRegistry,
  HUGE_DOC_WINDOW_CHARS,
} from '../../shared/store/documentBufferRegistry';
import { isCaseInsensitivePathPlatform } from '../../shared/store/canonicalProjectPath';
import { callDesktopOptional, getDesktopNamespace } from '../../shared/api/callDesktop';

const INITIAL_MANUSCRIPT_CHUNK_BYTES = 512 * 1024;
const STREAM_STEP_CHUNK_BYTES = 512 * 1024;

export function buildChapterIndexMap(
  chapters: readonly NovelChapterMeta[],
): Map<string, { chapter: NovelChapterMeta; index: number }> {
  const map = new Map<string, { chapter: NovelChapterMeta; index: number }>();
  for (let i = 0; i < chapters.length; i += 1) {
    const ch = chapters[i]!;
    map.set(ch.id, { chapter: ch, index: i });
  }
  return map;
}

export function buildPlaceholderChapterPathMap(
  chapters: readonly NovelChapterMeta[],
  projectPath: string | undefined,
  isPlaceholder: (title: string | undefined) => boolean,
): Map<string, string> {
  const map = new Map<string, string>();
  if (!projectPath) return map;
  const foldCase = isCaseInsensitivePathPlatform(projectPath);
  for (const ch of chapters) {
    if (!isPlaceholder(ch.title)) continue;
    const chPath = chapterManuscriptPath(ch, projectPath);
    if (!chPath) continue;
    const norm = normalizePath(chPath);
    map.set(foldCase ? norm.toLowerCase() : norm, ch.id);
  }
  return map;
}

export function collectOpenChapterH1Titles(
  openFiles: ReadonlyArray<{ path: string; content: string; savedContent: string }>,
  placeholderByPath: ReadonlyMap<string, string>,
  foldCase: boolean,
  field: 'content' | 'savedContent',
  extractH1: (text: string | undefined) => string | null,
  isPlaceholder: (title: string | undefined) => boolean,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (placeholderByPath.size === 0) return out;
  for (const file of openFiles) {
    const norm = normalizePath(file.path);
    const chapterId = placeholderByPath.get(foldCase ? norm.toLowerCase() : norm);
    if (!chapterId) continue;
    const h1 = extractH1(file[field]);
    if (h1 && !isPlaceholder(h1)) out[chapterId] = h1;
  }
  return out;
}

/**
 * 章稿件文件的绝对路径（首个**有** contentFile 的 section；无项目 / 无稿件 → null）。
 * 写作页渲染页内编辑器与 openWriting 加载共用同一推导，避免两处路径漂移。
 */
export function chapterManuscriptPath(
  chapter: NovelChapterMeta | undefined,
  projectPath: string | undefined,
): string | null {
  // F5（09-27-fluent2-writing-reviews D5）：取首个**有** contentFile 的 section（旧
  // sections[0] 残留——首节无文件时误判「无稿件」落大纲页；some() 语义：任一节有文件即可开）。
  const contentFile = chapter?.sections?.find((section) => section.contentFile)?.contentFile;
  if (!projectPath || !contentFile) return null;
  return `${normalizePath(projectPath)}/${contentFile}`;
}

// 连点两章时只让最后一次请求落地（先发后至的读盘结果不得覆盖后选的章）。
let openWritingSeq = 0;
// 读盘在途的稿件路径（写作页「补装」effect 据此跳过，避免同一稿件并发重读）。
let pendingManuscriptPath: string | null = null;

/** 该稿件是否正由 openWriting 读盘装入（写作页补装 effect 去重用）。 */
export function isManuscriptLoading(path: string): boolean {
  return pendingManuscriptPath === path;
}

/**
 * 打开一章稿件（稿件文件是唯一真相源）。不传章 = 最近编辑的一章（sortOrder 末章）。
 *
 * W11a（design §16.2，PRD R13.7）：改为**页内打开**——切到「写作」页、选中该章并以
 * `openFile(..., { activate: false })` 把稿件放进 openFiles（自动保存 / 脏标记 / 外部改动
 * 横幅 / 关闭确认沿用文件标签同一套），但不切 `mainView`：章节列保持可见，稿件在写作页
 * 主区编辑。要整页编辑走写作页头部「在标签页中打开」。资源管理器 / 搜索 / 命令面板打开
 * 文件仍走文件标签（不经此函数）。
 *
 * 调用方：总览「继续写作」、世界面板场景跳转、写作页章节列与空态「打开最近稿件」、
 * 终态产物区「打开稿件」。
 *
 * 项目无章节 / 该章无稿件文件时退回大纲页，「写作」入口总落在有用的地方。
 * dogfood R2 #20：无章节 fallback 只切大纲页——用户已在大纲页时是视觉 no-op，
 * 点击「无反应」。补 toast 引导（说明为什么落大纲页 + 下一步），反馈不再静默。
 */
export async function openWriting(
  chapter?: NovelChapterMeta,
  options: { requireExisting?: boolean } = {},
): Promise<void> {
  const state = useAppStore.getState();
  const projectPath = state.currentProject?.path;
  const chapters = state.novelChapters as NovelChapterMeta[];
  const recent = [...chapters].sort((a, b) => b.sortOrder - a.sortOrder);
  const target = chapter ?? recent[0];
  const filePath = chapterManuscriptPath(target, projectPath);
  if (!projectPath || !target || !filePath) {
    useToastStore
      .getState()
      .showToast(translate(state.resolvedLocale, 'nav.writingNoChapters'), 'info', 4000);
    state.setActivePage('outline');
    return;
  }
  const seq = ++openWritingSeq;
  let scopeChanged = false;
  const unsubscribe = useAppStore.subscribe((fresh) => {
    if (
      fresh.currentProject?.path !== projectPath ||
      fresh.currentProject?.projectId !== state.currentProject?.projectId
    )
      scopeChanged = true;
  });
  const isCurrent = () => {
    const fresh = useAppStore.getState();
    return (
      seq === openWritingSeq &&
      !scopeChanged &&
      fresh.currentProject?.path === projectPath &&
      (!options.requireExisting ||
        chapterManuscriptPath(
          fresh.novelChapters.find((item) => item.id === target.id),
          projectPath,
        ) === filePath)
    );
  };
  const navigate = () => {
    const fresh = useAppStore.getState();
    if (useSourceUpdatesStore.getState().sourceUpdatesMode !== 'closed') {
      useSourceUpdatesStore.getState().closeSourceUpdates();
    }
    if (fresh.activePage !== 'writing' || fresh.mainView !== 'page') fresh.setActivePage('writing');
    fresh.selectWritingChapter(target.id);
  };
  // 先切页并选中（页面立即给出选中态与稿件区），再读盘装入。
  // A confirmed-result link waits for an existing file before leaving the conversation.
  if (!options.requireExisting) navigate();
  // 已在 openFiles（含未保存改动）→ 直接复用，不重读盘。
  if (state.openFiles.some((f) => f.path === filePath)) {
    pendingManuscriptPath = null; // 先前在途的读盘已被本次请求作废
    if (options.requireExisting && isCurrent()) navigate();
    unsubscribe();
    return;
  }
  const name = filePath.slice(filePath.lastIndexOf('/') + 1);
  pendingManuscriptPath = filePath;
  try {
    const readChunkFn = getDesktopNamespace('fs')?.readFileChunk;
    let content: string | null | undefined;
    let firstChunkResult: Awaited<ReturnType<NonNullable<typeof readChunkFn>>> = null;
    if (typeof readChunkFn === 'function') {
      firstChunkResult = await readChunkFn({
        projectPath,
        filePath,
        offsetBytes: 0,
        maxBytes: INITIAL_MANUSCRIPT_CHUNK_BYTES,
      });
      content = firstChunkResult ? firstChunkResult.chunk : null;
    } else {
      content = await callDesktopOptional('fs', 'readFile', filePath);
    }
    const fresh = useAppStore.getState();
    // 竞态守卫：读盘期间切了项目，或又点了别的章 → 丢弃本次结果。
    if (!isCurrent()) return;
    if (content == null && options.requireExisting) {
      useToastStore
        .getState()
        .showToast(
          translate(fresh.resolvedLocale, 'workbench.chapterResult.openUnavailable'),
          'warning',
        );
      return;
    }
    if (options.requireExisting) navigate();
    if (content !== null && content !== undefined) {
      documentBufferRegistry.set(filePath, content, {
        savedText: content,
        chunkMeta: firstChunkResult
          ? {
              totalBytes: firstChunkResult.totalBytes,
              loadedBytes: firstChunkResult.nextOffset,
              nextOffset: firstChunkResult.nextOffset,
              eof: firstChunkResult.eof,
              truncated: firstChunkResult.truncated,
              chunkCount: 1,
            }
          : null,
      });
    }
    // 不存在的稿件读回 null：照旧开空稿，并标记 diskAbsent 令首次保存走 CAS expected=null 建文件。
    if (!fresh.openFiles.some((file) => file.path === filePath)) {
      fresh.openFile(filePath, name, content ?? '', {
        activate: false,
        ...(content === null ? { diskAbsent: true } : {}),
      });
    }
    // Progressive background streaming for 512KB–2MB files without blocking initial render.
    if (firstChunkResult && !firstChunkResult.eof && typeof readChunkFn === 'function') {
      void (async () => {
        let nextOffset = firstChunkResult.nextOffset;
        let chunkCount = 1;
        while (nextOffset < firstChunkResult.totalBytes && nextOffset < HUGE_DOC_WINDOW_CHARS) {
          if (!isCurrent() || !documentBufferRegistry.has(filePath)) return;
          const nextRes = await readChunkFn({
            projectPath,
            filePath,
            offsetBytes: nextOffset,
            maxBytes: STREAM_STEP_CHUNK_BYTES,
          });
          if (!nextRes || !isCurrent() || !documentBufferRegistry.has(filePath)) return;
          chunkCount += 1;
          nextOffset = nextRes.nextOffset;
          documentBufferRegistry.appendChunk(filePath, nextRes.chunk, {
            totalBytes: nextRes.totalBytes,
            loadedBytes: nextRes.nextOffset,
            nextOffset: nextRes.nextOffset,
            eof: nextRes.eof,
            truncated: nextRes.truncated,
            chunkCount,
          });
          if (nextRes.eof) {
            const fullText = documentBufferRegistry.getText(filePath);
            const curTab = useAppStore.getState().openFiles.find((f) => f.path === filePath);
            if (fullText !== undefined && curTab && curTab.content === curTab.savedContent) {
              useAppStore.getState().reconcileExternalFile(filePath, fullText, curTab.savedContent);
            }
            break;
          }
        }
      })().catch(() => undefined);
    }
  } catch {
    if (!isCurrent()) return;
    if (options.requireExisting) {
      useToastStore
        .getState()
        .showToast(
          translate(state.resolvedLocale, 'workbench.chapterResult.openUnavailable'),
          'warning',
        );
    } else useAppStore.getState().setActivePage('outline');
  } finally {
    unsubscribe();
    if (seq === openWritingSeq) pendingManuscriptPath = null;
  }
}
