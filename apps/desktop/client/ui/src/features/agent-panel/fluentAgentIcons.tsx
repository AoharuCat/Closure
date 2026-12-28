import type { ComponentType, CSSProperties } from 'react';
import {
  AppsRegular,
  ArrowDownRegular,
  ArrowSwapRegular,
  BoardRegular,
  BookmarkRegular,
  CalendarLtrRegular,
  ChartMultipleRegular,
  CheckmarkCircleRegular,
  ClockRegular,
  CloudArrowDownRegular,
  DismissCircleRegular,
  FilterRegular,
  FlagRegular,
  FlowchartRegular,
  FullScreenMaximizeRegular,
  FullScreenMinimizeRegular,
  GaugeRegular,
  GlobeRegular,
  HandshakeRegular,
  ImageRegular,
  ImageOffRegular,
  LayerRegular,
  LightbulbRegular,
  PaintBrushRegular,
  PersonAvailableRegular,
  PersonSearchRegular,
  PollRegular,
  QuestionCircleRegular,
  RecordRegular,
  TaskListLtrRegular,
  TextDensityRegular,
  ThinkingRegular,
  TimelineRegular,
  TranslateRegular,
  WindowRegular,
  WrenchScrewdriverRegular,
  FolderBriefcaseRegular,
  ChatMultipleRegular,
  MegaphoneRegular,
} from '@fluentui/react-icons';
import { FluentIcon, type FluentIconName } from '../../shared/components/fluent';
// CR-09-27-fluent2-workbench-10（F4 三层 CR）：chevron 对照单源在 Collapsible（契约
// owner），此处展开复用——不再双份维护（features→shared 方向合法）。
import { CHEVRON_MATERIAL_TO_FLUENT } from '../../shared/components/Collapsible';

/**
 * F4（09-27-fluent2-workbench，§5 图标统一）：agent-panel 域的 Material → Fluent 图标翻译层。
 *
 * 背景：本 feature 的图标名 lingua franca 是 Material Symbols 名（toolMeta 的
 * `icon` 字段 / Collapsible 的 `chevronIcons` / 各组件内联名），且 F5 卡片与既有
 * 数据继续产 Material 名——一次性改全部产名会跨 F5 边界。因此消费点把
 * `<span className="material-symbols-outlined">{name}</span>` 换成
 * `<AgentFluentIcon name={name} />`，由本模块集中翻译成 Fluent 图标：
 *
 * - F1 barrel 已有的语义名 → 直接复用（F1 文件零改动——implementation-map 边界）。
 * - barrel 没有的专用图标 → 从 @fluentui/react-icons 按名直取（F1 README 明示
 *   "Specialized icon names may be imported directly"；本域只用 Regular 态，无
 *   filled 切换面，不引入半套配对）。
 * - 未登记名 → 回落扳手（与 toolMeta FALLBACK 'build' 同语义：未知工具/图标给
 *   通用"工具"图形，永不渲空）。新图标三处之一加映射即可。
 *
 * 尺寸：Fluent SVG 以 `1em` 计宽高——CSS 侧继续用既有 `font-size` 规则控制大小
 * （F2 StatusBar 迁移同款范式；把旧 `.material-symbols-outlined` 后代选择器改为
 * 等价 svg/类选择器即零尺寸漂移）。
 */

/** barrel 覆盖的语义名（F1 icons.tsx 单源——此表只做 Material→barrel 名对照）。 */
const MATERIAL_TO_BARREL: Record<string, FluentIconName> = {
  // 文档族
  description: 'document',
  markdown: 'document',
  article: 'document',
  insert_drive_file: 'document',
  summarize: 'document',
  post_add: 'newDocument',
  edit_document: 'edit',
  edit_note: 'edit',
  folder_open: 'openFolder',
  // 阅读族
  menu_book: 'book',
  auto_stories: 'book',
  school: 'book',
  format_quote: 'quote',
  // 检索族
  search: 'search',
  visibility: 'eye',
  info: 'info',
  link: 'link',
  share: 'link',
  // 运行态 / 状态族
  progress_activity: 'refresh',
  replay: 'refresh',
  published_with_changes: 'refresh',
  error: 'error',
  warning: 'warning',
  gpp_maybe: 'warning',
  cancel: 'close',
  check: 'check',
  power_off: 'power',
  help: 'info',
  add: 'add',
  close: 'close',
  delete: 'delete',
  play_arrow: 'play',
  stop: 'stop',
  send: 'send',
  undo: 'undo',
  cut: 'cut',
  content_cut: 'cut',
  attach_file: 'attach',
  upload: 'upload',
  upload_file: 'upload',
  download: 'download',
  open_in_new: 'openInNew',
  fast_forward: 'lastPage',
  history: 'history',
  settings: 'settings',
  tune: 'settings',
  // 视角族
  smart_toy: 'bot',
  neurology: 'sparkle',
  groups: 'people',
  monitoring: 'dataUsage',
  rate_review: 'review',
  grading: 'review',
  view_agenda: 'numberedList',
  list_alt: 'numberedList',
  // 版本族
  commit: 'history',
  difference: 'code',
  git_diff: 'code',
  data_object: 'code',
  // 折叠 chevron 族：对照表单源在 shared/components/Collapsible（CR-…-10），此处展开。
  ...CHEVRON_MATERIAL_TO_FLUENT,
  // toolMeta 已登记名补遗（check 逐名核对：toolMeta 72 名须全部可达，漏登记 = 已知
  // 工具图标错落成扳手）。auto_fix_high → sparkle 沿 F1 LegacyMenuIcon 既有先例。
  auto_fix_high: 'sparkle',
  history_edu: 'edit',
};

/** barrel 没有、直取 @fluentui/react-icons 的专用图标（Regular 态）。 */
type DirectIconProps = { className?: string; style?: CSSProperties; 'aria-hidden'?: boolean };
const MATERIAL_TO_DIRECT: Record<string, ComponentType<DirectIconProps>> = {
  // 工作台 chrome
  compress: TextDensityRegular,
  open_in_full: FullScreenMaximizeRegular,
  close_fullscreen: FullScreenMinimizeRegular,
  lightbulb: LightbulbRegular,
  hourglass_top: ClockRegular,
  filter_alt: FilterRegular,
  block: DismissCircleRegular,
  broken_image: ImageOffRegular,
  // 模型 / 语音
  swap_horiz: ArrowSwapRegular,
  record_voice_over: RecordRegular,
  // 图像
  image: ImageRegular,
  image_search: ImageRegular,
  // 结构 / 图
  account_tree: FlowchartRegular,
  hub: FlowchartRegular,
  architecture: BoardRegular,
  stacks: BoardRegular,
  dashboard: BoardRegular,
  bubble_chart: ChartMultipleRegular,
  insights: ChartMultipleRegular,
  layers: LayerRegular,
  timeline: TimelineRegular,
  extension: AppsRegular,
  // 写作产出 / 手艺
  style: PaintBrushRegular,
  palette: PaintBrushRegular,
  handshake: HandshakeRegular,
  flag: FlagRegular,
  // 数据 / 曲线
  trending_up: PollRegular,
  monitor_heart: PollRegular,
  speed: GaugeRegular,
  trending_down: ArrowDownRegular,
  check_circle: CheckmarkCircleRegular,
  task_alt: CheckmarkCircleRegular,
  checklist: TaskListLtrRegular,
  fact_check: TaskListLtrRegular,
  pending_actions: TaskListLtrRegular,
  // 认知 / 记忆
  psychology: ThinkingRegular,
  // 日历 / 世界
  edit_calendar: CalendarLtrRegular,
  event_note: CalendarLtrRegular,
  travel_explore: GlobeRegular,
  public: GlobeRegular,
  language: TranslateRegular,
  cloud_download: CloudArrowDownRegular,
  web_asset: WindowRegular,
  bookmarks: BookmarkRegular,
  forum: ChatMultipleRegular,
  sync_alt: ArrowSwapRegular,
  troubleshoot: WrenchScrewdriverRegular,
  build: WrenchScrewdriverRegular,
  // 人物
  person_search: PersonSearchRegular,
  how_to_reg: PersonAvailableRegular,
  manage_search: PersonSearchRegular,
  topic: FolderBriefcaseRegular,
  campaign: MegaphoneRegular,
  // 状态徽标（CR-…-8）：ask_author 等答态——问号族图标与 awaiting_confirm 的
  // 待办族（pending_actions→TaskListLtr）可区分（§9：状态不靠 hover 才可辨）。
  contact_support: QuestionCircleRegular,
};

/** Material 名 → Fluent 组件解析（未登记回落扳手，与 toolMeta 'build' 兜底同语义）。 */
function resolveIcon(
  name: string,
):
  | { kind: 'barrel'; name: FluentIconName }
  | { kind: 'direct'; Comp: ComponentType<DirectIconProps> } {
  const barrel = MATERIAL_TO_BARREL[name];
  if (barrel !== undefined) return { kind: 'barrel', name: barrel };
  const direct = MATERIAL_TO_DIRECT[name];
  if (direct !== undefined) return { kind: 'direct', Comp: direct };
  const buildFallback = MATERIAL_TO_DIRECT.build;
  return { kind: 'direct', Comp: buildFallback };
}

/**
 * CR-09-27-fluent2-workbench-11（F4 三层 CR）：名字是否有**显式**映射。
 * false = 渲染会走扳手回落（通用工具图形）——覆盖穷尽性测试（toolMeta 图标全集 +
 * Collapsible chevron 默认名）用它当探针，锁「已知语义名不落通用回落」。
 */
export function hasExplicitIconMapping(name: string): boolean {
  return MATERIAL_TO_BARREL[name] !== undefined || MATERIAL_TO_DIRECT[name] !== undefined;
}

export function AgentFluentIcon({
  name,
  className,
  style,
}: {
  /** Material Symbols 名（toolMeta.icon / chevronIcons / 内联名——翻译层单源）。 */
  name: string;
  className?: string;
  style?: CSSProperties;
}) {
  const resolved = resolveIcon(name);
  if (resolved.kind === 'barrel') {
    return (
      <FluentIcon name={resolved.name} aria-hidden="true" className={className} style={style} />
    );
  }
  const Comp = resolved.Comp;
  return <Comp aria-hidden={true} className={className} style={style} />;
}
