/**
 * 设定文档区块（task 08-30-asset-cards-visualization B 波 W5，design §7；CR patch 波修订）。
 *
 * settings/ 子目录 md 文件列表——**只做入口**（W0 拍板决策 4：文档区块仅列表，原生 MD
 * 编辑已存在——文件 tab TipTap，不造新编辑器）：
 *   - 数据 = 既有 readDirectory IPC 指向子目录（签名本就收任意目录路径——ProjectTree
 *     loadChildrenIfNeeded 同用法，零 shell 改动）；目录不存在 → []（空态）。
 *   - 行 = 文件名去 .md；点击经既有文件打开通道（readFile + openFile——ProjectTree
 *     handleSelect 同链），编辑即现有 TipTap markdown。**读失败不开空 tab**（CR P13：
 *     空内容 tab 一保存即截断有内容 md——失败走错误 toast，tab 不开、不新建）。
 *     W11a（design §16.2，PRD R13.7）：改为页内打开——openFile(..., { activate:false })
 *     不切文件视图，SettingPage 在右侧详情区（与卡片表单同位）渲染 EmbeddedFileEditor；
 *     列表行保留选中态（selectedPath）。
 *   - tab 显隐/死态/空态语义（CR-004 裁决 4，SettingPage 派生 docsDead）：hook 报
 *     entries/loading/loaded/hadEntries——初装即空 = 死态（tab 隐藏/回落 cards）；
 *     装载后被清空（hadEntries=true）且用户停 docs tab → tab 内显空态（docs.empty）。
 *   - 外部变更刷新：orison:tool-event file:changed（ProjectTree 同事件面——agent 写
 *     settings/*.md 后列表跟新）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useToastStore } from '../../shared/store/toastStore';
import { FluentIcon } from '../../shared/components/fluent';
import { PanelEmpty, PanelLoading, PanelRow } from '../../shared/components/panel';
import { normalizePath } from '../../shared/utils/paths';
import { readDirectory, readFile } from '../../shared/api/filesystem';

export type SettingDocEntry = {
  /** 文件名（含 .md）——磁盘身份。 */
  name: string;
  /** 显示名（去 .md）。 */
  label: string;
};

export type SettingDocsState = {
  entries: SettingDocEntry[];
  loading: boolean;
  /** 首次装载已落定（死态判定用——loading 期不判死，CR-004 裁决 4）。 */
  loaded: boolean;
  /** 本挂载周期内曾有过文档（装载后被清空 ≠ 初装即空——tab 内空态 vs 死态回落的分流）。 */
  hadEntries: boolean;
};

// 初态 loading:true——装载在挂载 effect 即发，首帧就以骨架呈现（防先闪 docs.empty 再骨架）。
const EMPTY_DOCS: SettingDocsState = {
  entries: [],
  loading: true,
  loaded: false,
  hadEntries: false,
};
/** 无项目路径：无 docs 可言——视为已落定死态（tab 回落 cards）。 */
const NO_PROJECT_DOCS: SettingDocsState = {
  entries: [],
  loading: false,
  loaded: true,
  hadEntries: false,
};

function extractDocEntries(raw: unknown): SettingDocEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: SettingDocEntry[] = [];
  for (const el of raw) {
    if (!el || typeof el !== 'object' || Array.isArray(el)) continue;
    const rec = el as Record<string, unknown>;
    if (rec.isDir === true) continue;
    if (typeof rec.name !== 'string' || !rec.name.toLowerCase().endsWith('.md')) continue;
    out.push({ name: rec.name, label: rec.name.slice(0, -3) });
  }
  // readDirectory 已排序（目录优先+字典序）；再排序一次保证 md-only 过滤后字典序稳定。
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * settings/*.md 列表装载（SettingPage 消费——tab 显隐需要可用性在页面层）。
 * 竞态守卫：epoch 计数 + 项目路径复核（ProjectTree loadTree 同模式）。
 */
export function useSettingDocs(projectPath: string | undefined): SettingDocsState {
  const [state, setState] = useState<SettingDocsState>(EMPTY_DOCS);
  const epochRef = useRef(0);
  const hadEntriesRef = useRef(false);

  const load = useCallback(async () => {
    const requestEpoch = ++epochRef.current;
    if (!projectPath) {
      hadEntriesRef.current = false;
      setState(NO_PROJECT_DOCS);
      return;
    }
    const capturedPath = projectPath;
    const isCurrent = () =>
      requestEpoch === epochRef.current &&
      useAppStore.getState().currentProject?.path === capturedPath;
    setState((prev) => ({ ...prev, loading: true }));
    let entries: SettingDocEntry[] = [];
    try {
      const raw = await readDirectory(normalizePath(`${capturedPath}/settings`), 1);
      if (!isCurrent()) return;
      entries = extractDocEntries(raw);
    } catch {
      if (!isCurrent()) return;
      entries = []; // 目录读失败（不存在/权限）→ 空态，不炸页面
    }
    if (entries.length > 0) hadEntriesRef.current = true;
    setState({ entries, loading: false, loaded: true, hadEntries: hadEntriesRef.current });
  }, [projectPath]);

  useEffect(() => {
    // 项目切换重置 hadEntries（新目录的装载历史从头计——初装即空即死态）。
    hadEntriesRef.current = false;
    void load();
  }, [load]);

  // 外部变更刷新（ProjectTree 同事件面）：file:changed 时重拉（agent 写 settings/*.md）。
  useEffect(() => {
    if (!projectPath) return;
    const handler = (e: Event) => {
      const { type } = (e as CustomEvent).detail ?? {};
      if (type === 'file:changed') void load();
    };
    window.addEventListener('closure:tool-event', handler);
    return () => window.removeEventListener('closure:tool-event', handler);
  }, [projectPath, load]);

  return state;
}

export function SettingDocsList({
  state,
  selectedPath,
  onOpened,
}: {
  state: SettingDocsState;
  /** W11a：当前在右侧详情区打开的文档绝对路径（列表选中态）。 */
  selectedPath?: string | null;
  /** W11a：文档已放进 openFiles（activate:false）后回调——页面把它显示在详情区。 */
  onOpened?: (fullPath: string, entry: SettingDocEntry) => void;
}) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const openFile = useAppStore((s) => s.openFile);
  const currentPath = useAppStore((s) => s.currentProject?.path);
  // 连点两篇时只让最后一次落地（先发后至的读盘结果不得抢走后选的文档）。
  const openSeqRef = useRef(0);

  const handleOpen = async (entry: SettingDocEntry) => {
    const { name } = entry;
    const projectPath = useAppStore.getState().currentProject?.path;
    if (!projectPath) return;
    const capturedPath = projectPath;
    const fullPath = normalizePath(`${capturedPath}/settings/${name}`);
    const seq = ++openSeqRef.current;
    // 已在 openFiles（含未保存改动）→ 直接在详情区显示，不重读盘。
    if (useAppStore.getState().openFiles.some((f) => f.path === fullPath)) {
      onOpened?.(fullPath, entry);
      return;
    }
    try {
      const content = await readFile(fullPath);
      if (useAppStore.getState().currentProject?.path !== capturedPath) return; // 竞态守卫
      if (seq !== openSeqRef.current) return;
      // 读失败（null/异常）不开空 tab（CR P13）：空内容 tab 一保存即截断有内容 md——
      // 错误 toast + tab 不开（复用全库 toast 通道）。
      if (content === null) {
        useToastStore.getState().showToast(t('settingPage.docs.openFailed', { name }), 'error');
        return;
      }
      // W11a（design §16.2）：页内打开——进 openFiles 但不切文件视图，文档在右侧详情区编辑。
      openFile(fullPath, name, content, { activate: false });
      onOpened?.(fullPath, entry);
    } catch {
      if (useAppStore.getState().currentProject?.path !== capturedPath) return;
      useToastStore.getState().showToast(t('settingPage.docs.openFailed', { name }), 'error');
    }
  };

  // W7a：加载 / 空态走共享 PanelLoading / PanelEmpty（加载文案复用功能自己的 i18n 作可访问名）。
  if (state.loading) {
    return (
      <PanelLoading
        className="setting-docs-state"
        data-setting-docs-loading="true"
        label={t('settingPage.docs.loading')}
        rows={3}
      />
    );
  }
  if (state.entries.length === 0) {
    // CR-004 裁决 4：装载后被清空且用户停 docs tab → tab 内空态（死态由 SettingPage 派生
    // docsDead 回落 cards，不进此分支）。
    return (
      <PanelEmpty
        className="setting-docs-state"
        data-setting-docs-empty
        iconName="document"
        decorated={false}
        title={t('settingPage.docs.empty')}
      />
    );
  }
  return (
    <ul className="setting-docs-list">
      {state.entries.map((entry) => {
        const isSelected =
          selectedPath != null &&
          currentPath !== undefined &&
          selectedPath === normalizePath(`${currentPath}/settings/${entry.name}`);
        return (
          // CR P11（BH-008）：`<button role="listitem">` 抹掉按钮隐式角色（读屏不播报可交互）
          // ——改为语义正确结构 ul > li > button。
          <li key={entry.name} className="setting-docs-item">
            {/* W7a：行 = PanelRow（32px / hover 填充 / 内缩焦点环），仍是原生 button。
                W11a：选中态 = 当前在详情区打开的文档。 */}
            <PanelRow
              as="button"
              className="setting-docs-row"
              data-setting-doc={entry.name}
              selected={isSelected}
              aria-current={isSelected ? 'true' : undefined}
              icon={<FluentIcon name="document" className="setting-docs-glyph" />}
              onClick={() => {
                void handleOpen(entry);
              }}
            >
              <span className="setting-docs-name">{entry.label}</span>
            </PanelRow>
          </li>
        );
      })}
    </ul>
  );
}
