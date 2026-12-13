/**
 * 统一字数统计工具（全仓单源委托 `@closure/shared-contracts`）。
 *
 * 与主进程 `project:word-count`、`open-shell`、`reconcile-chapters-meta` 共用同一套纯函数：
 * - 自动剥离 BOM 与前置 YAML Frontmatter；
 * - 仅剥离白名单真实 HTML 标签/注释与 Markdown 语法，绝不误删 `<系统提示：...>` 等网文尖括号正文；
 * - 中日韩按字计、拉丁/西里尔/数字按词计，使编辑器状态栏、阅读时长与项目总字数口径 100% 对齐。
 */
export {
  countManuscriptStats,
  countManuscriptWords,
  countMarkup,
  countTextStats,
  stripFrontmatterAndMarkup,
  stripLeadingFrontmatter,
  type TextStats,
} from '@closure/shared-contracts';
