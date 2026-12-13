import { useEffect, useId, useRef, useState } from 'react';
import type { CSSProperties, HTMLAttributes, ReactNode } from 'react';
import { FluentIcon, Tab, TabList } from '../fluent';
import { PanelBody, PanelHeaderAction, PanelShell, PanelToolbar } from '../panel';
import { ContentTransition, SlideIn } from '../motion';
import { ResizeHandle } from '../ResizeHandle';
import { hasActiveBlockingModal, useModalStackStore } from '../../store/modalStackStore';
import './detail-pane.css';

/**
 * W11c（design §16.6）：页内右侧停靠详情栏的共享外壳——抽自 W10 结构页
 * `SceneDetailPane`（该文件暂未迁移，归结构页负责方；行为与本外壳一一对应，后续可收敛）。
 *
 * 外壳只管「栏」本身，不碰业务数据：
 * - 位置：宿主页的 flex 行末子（在页面滚动容器之外）。宿主加 `closure-detail-host` 类
 *   （`position: relative` + 具名容器 `closure-detail-host`）；宿主宽 < 900px 时栏改为浮在
 *   右侧的覆盖层（不挤压内容，不透明 `--acrylic-fallback` + `--elevation-16`）。
 * - 宽度：由调用方传入（会话记忆用 `createDetailPaneStore`）；左缘 `ResizeHandle` 的指针
 *   增量在这里取反（指针右移 = 栏变窄；键盘 ← 变宽）后交给 `onResize`。
 * - 头部插槽：`title`（通常是大字号标题输入）+ `actions`（≤ 2 个，关闭钮由外壳追加）+
 *   `meta`（一行只读身份信息，省略号截断，`title` 给全文）。
 * - 标签页：`tabs` 给了就在 `PanelToolbar` 里渲染 Fluent `TabList`；`PanelBody` 带
 *   `role="tabpanel"` 指回当前 Tab。只渲染调用方给的当前页内容。
 * - 进出：`SlideIn`（减少动态下即时）；退场期间根元素 `inert` + `data-closing`。退场中
 *   仍需显示上一个对象时，调用方用 `useRetainedItem` 持有「最后一个对象」。
 * - 关闭规则：✕、Esc（目标在输入框 / 对话框 / 菜单 / 下拉列表里时不关）、点空白处
 *   （由调用方的 `isBlankTarget` 判定；document capture 阶段监听，只在打开时挂）。
 */

/** Esc 不关栏的来源：对话框 / 菜单 / 下拉列表内，或任何文本输入里（输入面各自处理 Esc）。 */
export const DETAIL_PANE_ESC_IGNORE_SELECTOR = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  'input',
  'textarea',
  'select',
  '[contenteditable="true"]',
].join(', ');

/**
 * 通用「非空白」选择器：可交互元素与栏自身。页面把自己的对象选择器（卡片 / 行）拼在
 * 前面，传给 `isBlankWithin`。
 */
export const DETAIL_PANE_NON_BLANK_BASE = [
  '.closure-detail-pane',
  'button',
  'a',
  'input',
  'select',
  'textarea',
  'label',
  '[contenteditable="true"]',
  '[role="button"]',
  '[role="menu"]',
  '[role="menuitem"]',
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="separator"]',
  '[role="tab"]',
  '[role="listbox"]',
  '[role="option"]',
  '[aria-expanded]',
];

/**
 * 空白判定助手：点击落在 `scopeSelector`（页面滚动容器）内，且 `closest()` 不命中排除表。
 * 已脱离文档的目标（点击后立即卸载的菜单项）一律不算空白。
 */
export function isBlankWithin(
  target: Element | null,
  scopeSelector: string,
  nonBlankSelector: string,
): boolean {
  if (!target || !target.isConnected) return false;
  if (!target.closest(scopeSelector)) return false;
  return target.closest(nonBlankSelector) === null;
}

/**
 * 退场期间保留最后一个对象：`display` = 当前对象 ?? 上一个；`open` = 当前是否有对象；
 * `onExited` 交给 `DetailPane`，退场动画结束时清掉保留值。
 */
export function useRetainedItem<T>(item: T | null): {
  display: T | null;
  open: boolean;
  onExited: () => void;
} {
  const [last, setLast] = useState<T | null>(item);
  if (item !== null && item !== last) setLast(item);
  return { display: item ?? last, open: item !== null, onExited: () => setLast(null) };
}

export type DetailPaneTab<TTab extends string = string> = { value: TTab; label: string };

export type DetailPaneProps<TTab extends string = string> = Omit<
  HTMLAttributes<HTMLElement>,
  'title' | 'children'
> & {
  /** 是否显示（false = 退场中；调用方在 `display` 为空时不要渲染本组件）。 */
  open: boolean;
  /** 退场动画结束（清掉调用方保留的对象）。 */
  onExited?: () => void;
  /** ✕ / Esc / 点空白处。 */
  onClose: () => void;
  /** 栏的可访问名。 */
  label: string;
  closeLabel: string;
  resizeLabel: string;
  /** 当前宽度（px）。 */
  width: number;
  /** 宽度增量（已取反：正 = 变宽）。 */
  onResize: (delta: number) => void;
  /** 头部标题插槽。 */
  title: ReactNode;
  /** 头部动作插槽（关闭钮之前）。 */
  actions?: ReactNode;
  /** 一行只读身份信息。 */
  meta?: string;
  tabs?: ReadonlyArray<DetailPaneTab<TTab>>;
  selectedTab?: TTab;
  onTabSelect?: (tab: TTab) => void;
  tabsLabel?: string;
  /** 点空白处关闭的判定（缺省 = 不按空白关闭）。 */
  isBlankTarget?: (target: Element) => boolean;
  bodyClassName?: string;
  children?: ReactNode;
};

export function DetailPane<TTab extends string = string>({
  open,
  onExited,
  onClose,
  label,
  closeLabel,
  resizeLabel,
  width,
  onResize,
  title,
  actions,
  meta,
  tabs,
  selectedTab,
  onTabSelect,
  tabsLabel,
  isBlankTarget,
  bodyClassName,
  className,
  style,
  children,
  ...rest
}: DetailPaneProps<TTab>) {
  const baseId = useId();
  const tabId = (v: string) => `${baseId}-tab-${v}`;
  const panelId = `${baseId}-panel`;

  // 关闭监听只在打开时挂；回调经 ref 取最新值（调用方传内联箭头函数也不会反复重挂）。
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const isBlankRef = useRef(isBlankTarget);
  isBlankRef.current = isBlankTarget;
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (useModalStackStore.getState().hasAnyModal() || hasActiveBlockingModal()) return;
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest(DETAIL_PANE_ESC_IGNORE_SELECTOR)) return;
      onCloseRef.current();
    };
    const onClick = (e: MouseEvent) => {
      const isBlank = isBlankRef.current;
      if (!isBlank) return;
      const target = e.target instanceof Element ? e.target : null;
      if (target && isBlank(target)) onCloseRef.current();
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('click', onClick, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('click', onClick, true);
    };
  }, [open]);

  const hasTabs = tabs !== undefined && tabs.length > 0 && selectedTab !== undefined;

  return (
    <SlideIn
      visible={open}
      unmountOnExit
      from="right"
      distance={16}
      onMotionFinish={(_, data) => {
        if (data.direction === 'exit') onExited?.();
      }}
    >
      <aside
        {...rest}
        className={['closure-detail-pane', className].filter(Boolean).join(' ')}
        aria-label={label}
        data-closing={open ? undefined : 'true'}
        inert={!open || undefined}
        style={{ ...style, '--closure-detail-pane-width': `${width}px` } as CSSProperties}
      >
        <ResizeHandle
          className="closure-detail-pane__resize"
          aria-label={resizeLabel}
          onResize={(delta) => onResize(-delta)}
        />
        <PanelShell as="div" surface="layer" className="closure-detail-pane__shell">
          <div className="closure-panel__header closure-detail-pane__header">
            <div className="closure-detail-pane__title-row">
              <div className="closure-detail-pane__title">{title}</div>
              <div className="closure-panel__actions closure-detail-pane__actions">
                {actions}
                <PanelHeaderAction
                  icon={<FluentIcon name="close" />}
                  label={closeLabel}
                  data-action="close"
                  onClick={onClose}
                />
              </div>
            </div>
            {meta && (
              <p className="closure-detail-pane__meta" data-meta="identity" title={meta}>
                {meta}
              </p>
            )}
          </div>
          {hasTabs && (
            <PanelToolbar className="closure-detail-pane__tabs">
              <TabList
                size="small"
                selectedValue={selectedTab}
                onTabSelect={(_, data) => onTabSelect?.(data.value as TTab)}
                aria-label={tabsLabel}
              >
                {tabs.map((tab) => (
                  <Tab
                    key={tab.value}
                    id={tabId(tab.value)}
                    value={tab.value}
                    data-tab={tab.value}
                    aria-controls={panelId}
                  >
                    {tab.label}
                  </Tab>
                ))}
              </TabList>
            </PanelToolbar>
          )}
          <PanelBody
            id={panelId}
            className={['closure-detail-pane__body', bodyClassName].filter(Boolean).join(' ')}
            role={hasTabs ? 'tabpanel' : undefined}
            aria-labelledby={hasTabs ? tabId(selectedTab) : undefined}
            data-tab-panel={hasTabs ? selectedTab : undefined}
          >
            {hasTabs ? (
              <ContentTransition
                transitionKey={selectedTab}
                className="closure-detail-pane__tab-content"
              >
                {children}
              </ContentTransition>
            ) : (
              children
            )}
          </PanelBody>
        </PanelShell>
      </aside>
    </SlideIn>
  );
}
