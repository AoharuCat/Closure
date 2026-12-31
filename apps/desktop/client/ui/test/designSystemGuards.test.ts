/**
 * 设计系统护栏（R11.3 / AC14）——扫描 `src/**\/*.css`（排除 YAML 生成的
 * `shared/styles/tokens.css`），对下列规则做「棘轮」式守门。规范见
 * `docs/architecture/ui/design-system.md`（§9 自动化护栏）与 `theme-tokens.md`。
 *
 * 规则（只看声明值，不看选择器——`#root` / `.foo-red` 不算；注释先剥离）：
 *
 *   raw-color            裸色值：hex（#rgb/#rgba/#rrggbb/#rrggbbaa）、rgb()/rgba()/
 *                        hsl()/hsla()/hwb()/lab()/lch()/oklab()/oklch()/color() 字面、
 *                        CSS 命名色（white/black/red/…，完整命名色表）。`var()` 回退值
 *                        里的裸色同样算。放行：`transparent`、`currentColor`、字符串与
 *                        `url(...)` 内容（data: URI，如 acrylic 噪点 SVG）、color-mix() 的
 *                        色彩空间关键字。颜色走 YAML → tokens.css。
 *   bare-z-index         裸 z-index：值只允许 `var(--z-*)`、`calc(var(--z-*) ± 1..9)`、
 *                        `auto`、CSS 全局关键字，以及局部层叠小整数 `-1 / 0 / 1 / 2`。
 *                        小整数白名单依据：现存代码的局部提升全部是 -1（壁纸/延伸带压底）、
 *                        1（格侧/文字面抬到连线之上）、2（slot chrome）——都只在元素自己的
 *                        层叠上下文内比较，且严格低于阶梯最低档 --z-sticky(20)，属于「组件
 *                        内部叠放序」而非全局层级；≥3 的数字开始与阶梯语义混淆，一律要么
 *                        用 --z-* 要么进基线。
 *   backdrop-filter      `backdrop-filter` / `-webkit-backdrop-filter`（值非 none）只允许出现在
 *                        `shared/styles/materials.css`（.closure-acrylic / .closure-glass 共享类）。
 *                        其他文件想要模糊就套共享类。
 *   keyframes-name       每个 `@keyframes` 必须命名 `closure-*`（新动效统一进命名空间）。
 *   keyframes-coverage   使用 `closure-*` 关键帧的规则，其主体元素（选择器最后一个复合选择器，
 *                        去掉 ::before/::after）必须命中 motion.css 的减少动态效果总闸
 *                        `html[data-motion="reduced"] :is(...)` 的覆盖集（运行时从 motion.css
 *                        解析，当前 = class 含 `closure-` / `.stream-chunk` / `.app-material-sim`）。
 *                        关键帧叫 closure-* 不等于被覆盖——总闸按元素 class 匹配，不按关键帧名。
 *
 * 棘轮：现存违规登记在 `designSystemGuards.baseline.json`（按 规则+文件+选择器上下文+
 * 归一化声明片段 计数，不含行号——无关编辑不抖动）。
 *   (a) 出现基线外的违规（或同键计数上涨）→ 失败，并指出文件/选择器/片段；
 *   (b) 基线条目不再出现（或计数下降）→ 失败，提示从基线删除（只减不增）。
 * 重新生成：`UPDATE_DESIGN_GUARDS=1 npx vitest run test/designSystemGuards.test.ts`
 * （在 apps/desktop/client/ui 目录下）。仅用于修掉旧问题后收紧基线；新违规应当修，而不是登记。
 *
 * W2 追加（同一棘轮 / 同一基线文件）：
 *
 *   tsx-raw-color        `src/**\/*.tsx` 里 JSX `style={{ … }}` 对象字面量的裸色值：只看值里的
 *                        字符串字面量与模板字符串的静态片段（`'#fff'`、`` `rgba(${a}, .5)` ``、
 *                        `'red'`），判定规则与 CSS raw-color 相同（var()/color-mix()/url() 放行）。
 *                        变量 / 调用表达式无法静态判定，跳过。
 *   tsx-bare-z-index     同上对象里的 `zIndex`：数字字面量只允许 -1/0/1/2；字符串按 CSS
 *                        bare-z-index 规则（`'var(--z-*)'` / `calc(var(--z-*) ± n)`）。
 *                        基线键的「选择器」位是 `<Tag style>`（所在 JSX 标签名），不含行号。
 *                        不覆盖：`style={someObject}` 引用的常量对象、Griffel makeStyles。
 *
 * 面板护栏（R11.3「新面板必须使用统一面板组件或登记豁免」）：面板入口组件 = 侧栏 / 底部
 * 面板入口（显式清单）∪ `features/**\/*Panel.tsx`（按命名自动发现，新面板自动纳入）。
 * 每个入口必须渲染 `<PanelShell`，否则须在 PANEL_SHELL_EXEMPTIONS 登记并写明原因；
 * 已经用上 PanelShell（或已不存在）的豁免条目同样失败——豁免清单只减不增。
 *
 * Wave 15 追加 8 条防私造 UI 机械护栏（只减不增）：
 *   messagebar-multiline          所有 `<MessageBar>` 必须显式传 `layout="multiline"`（防窄栏 36px 塌陷）
 *   no-bare-messagebar            `shared/components/` 外禁止直接渲染 `<MessageBar>`（统一改用 AlertBanner / PanelError）
 *   no-raw-alert-container        `shared/components/feedback/` 与 `PanelStates.tsx` 外禁止在原生 HTML 标签写 `role="alert"`
 *   no-raw-status-container       同上禁止原生 HTML 标签写 `role="status"`（放行 feedback/PanelStates/LoadingState/*Skeleton 与 sr-only）
 *   no-duplicate-status-keyframes `shared/styles/motion.css` 外禁止定义 spin/rotat/pulse/ping/breathe/blink/shimmer 关键帧
 *   dialog-global-class           `DialogSurface`（非 AppDialog/overlays）必须带 `closure-global-dialog`（只减不增豁免表）
 *   no-raw-action-button          业务 TSX 禁止手写裸 `<button>`（排除 radio/tab/option、`aria-expanded`、`closure-settings-card`、`dev/`）
 *   pill-radius-ratchet           CSS 中 `999px` / `--radius-pill` 圆角纳入棘轮（排除 progress/Switch/`::after`/头像/滑块手柄/Composer 胶囊）
 *   agent-panel-status-mount-whitelist  `AgentPanel.tsx` / `AgentMessages.tsx` 的 `*Banner`/`*StatusStrip`/`*NoticeStrip`/`*IncidentCard`/`*UnlockCard` 挂载白名单（只减不增）
 *   no-orphan-css-modifier        TSX 中声明的 `--error`/`--warning`/`--paused`/`--running` BEM 修饰类必须在至少一个 CSS 文件中存在对应选择器
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = resolve(HERE, '../src');
const BASELINE_PATH = resolve(HERE, 'designSystemGuards.baseline.json');
const SPEC_POINTER = 'docs/architecture/ui/design-system.md';
const GENERATED_EXCLUDES = new Set(['shared/styles/tokens.css']);
const VENDOR_CSS_PREFIX_EXCLUDES = ['features/editor/visualAssets/studio/vendor/'];
const BACKDROP_ALLOWED_FILES = new Set(['shared/styles/materials.css']);
const MOTION_CSS = 'shared/styles/motion.css';
const UPDATE = process.env.UPDATE_DESIGN_GUARDS === '1';

type GuardRule =
  | 'raw-color'
  | 'bare-z-index'
  | 'backdrop-filter'
  | 'keyframes-name'
  | 'keyframes-coverage'
  | 'tsx-raw-color'
  | 'tsx-bare-z-index'
  | 'messagebar-multiline'
  | 'no-bare-messagebar'
  | 'no-raw-alert-container'
  | 'no-raw-status-container'
  | 'no-duplicate-status-keyframes'
  | 'no-raw-action-button'
  | 'pill-radius-ratchet'
  | 'no-raw-ui-emoji';

const RULES: GuardRule[] = [
  'raw-color',
  'bare-z-index',
  'backdrop-filter',
  'keyframes-name',
  'keyframes-coverage',
  'tsx-raw-color',
  'tsx-bare-z-index',
  'messagebar-multiline',
  'no-bare-messagebar',
  'no-raw-alert-container',
  'no-raw-status-container',
  'no-duplicate-status-keyframes',
  'no-raw-action-button',
  'pill-radius-ratchet',
  'no-raw-ui-emoji',
];

interface Violation {
  rule: GuardRule;
  file: string;
  /** Enclosing block preludes (at-rules + selector), innermost last, joined by " || ". */
  selector: string;
  snippet: string;
}

interface BaselineEntry extends Violation {
  count: number;
}

// ─────────────────────────────── CSS parsing ───────────────────────────────

interface Decl {
  prop: string;
  value: string;
  /** Normalized block preludes from outermost to innermost. */
  context: string[];
}

interface KeyframesDef {
  name: string;
  context: string[];
}

interface ParsedCss {
  decls: Decl[];
  keyframes: KeyframesDef[];
}

const norm = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Replace comments with a space, leaving strings (which may contain slash-star) intact. */
function stripComments(src: string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"' || ch === "'") {
      const start = i;
      i++;
      while (i < src.length && src[i] !== ch) {
        if (src[i] === '\\') i++;
        i++;
      }
      i++;
      out += src.slice(start, i);
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end === -1 ? src.length : end + 2;
      out += ' ';
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** Minimal block/declaration tokenizer: strings, parens (url(data:…;…)) and nesting aware. */
function parseCss(src: string): ParsedCss {
  const text = stripComments(src);
  const decls: Decl[] = [];
  const keyframes: KeyframesDef[] = [];
  const stack: string[] = [];
  let buf = '';
  let paren = 0;

  const flush = () => {
    const raw = buf.trim();
    buf = '';
    if (!raw || stack.length === 0 || raw.startsWith('@')) return;
    const colon = raw.indexOf(':');
    if (colon <= 0) return;
    decls.push({
      prop: raw.slice(0, colon).trim(),
      value: norm(raw.slice(colon + 1)),
      context: [...stack],
    });
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const start = i;
      i++;
      while (i < text.length && text[i] !== ch) {
        if (text[i] === '\\') i++;
        i++;
      }
      i++;
      buf += text.slice(start, i);
      continue;
    }
    if (ch === '(') paren++;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    if (paren === 0 && ch === '{') {
      const prelude = norm(buf);
      buf = '';
      const kf = /^@(?:-webkit-)?keyframes\s+(\S+)/i.exec(prelude);
      if (kf) keyframes.push({ name: kf[1], context: [...stack] });
      stack.push(prelude);
    } else if (paren === 0 && ch === '}') {
      flush();
      stack.pop();
    } else if (paren === 0 && ch === ';') {
      flush();
    } else {
      buf += ch;
    }
    i++;
  }
  return { decls, keyframes };
}

// ─────────────────────────────── selector helpers ──────────────────────────

/** Split on a delimiter at depth 0 of () and []. */
function splitTopLevel(s: string, isDelim: (ch: string) => boolean): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of s) {
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    if (depth === 0 && isDelim(ch)) {
      parts.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  parts.push(cur);
  return parts.map((p) => p.trim()).filter(Boolean);
}

/** The subject compound selector (last compound), pseudo-elements removed. */
function subjectCompound(selector: string): string {
  const compounds = splitTopLevel(selector, (ch) => /\s|>|\+|~/.test(ch));
  const last = compounds[compounds.length - 1] ?? '';
  return last.replace(/::?(?:before|after|marker|placeholder|selection|backdrop)\b/gi, '');
}

/** Class names on the subject itself (attribute and functional pseudo-class args ignored). */
function subjectClasses(compound: string): string[] {
  let s = compound.replace(/\[[^\]]*\]/g, '');
  let prev = '';
  while (prev !== s) {
    prev = s;
    s = s.replace(/:[\w-]+\([^()]*\)/g, '');
  }
  return [...s.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)].map((m) => m[1]);
}

type ClassMatcher = (classes: string[]) => boolean;

/** Parse the `:is(...)` coverage set out of the motion.css reduced-motion blanket rule. */
function reducedMotionCoverage(motionCss: ParsedCss): {
  selector: string;
  matchers: ClassMatcher[];
  labels: string[];
} | null {
  const blanket = motionCss.decls.find(
    (d) =>
      ((d.prop === 'animation' && /\bnone\b/.test(d.value)) || d.prop === 'animation-duration') &&
      /!important/.test(d.value) &&
      /html\[data-motion="reduced"\][^,]*:is\(/.test(d.context[d.context.length - 1] ?? ''),
  );
  if (!blanket) return null;
  const selector = blanket.context[blanket.context.length - 1];
  const start = selector.indexOf(':is(');
  let depth = 0;
  let end = start + 3;
  for (; end < selector.length; end++) {
    if (selector[end] === '(') depth++;
    else if (selector[end] === ')') {
      depth--;
      if (depth === 0) break;
    }
  }
  const args = splitTopLevel(selector.slice(start + 4, end), (ch) => ch === ',');
  const matchers: ClassMatcher[] = [];
  for (const arg of args) {
    const substr = /^\[class\*=["']([^"']+)["']\]$/.exec(arg);
    const cls = /^\.(-?[_a-zA-Z][\w-]*)$/.exec(arg);
    if (substr) matchers.push((classes) => classes.some((c) => c.includes(substr[1])));
    else if (cls) matchers.push((classes) => classes.includes(cls[1]));
  }
  return { selector, matchers, labels: args };
}

// ─────────────────────────────── detectors ─────────────────────────────────

// Full CSS named-colour table (CSS Color 4), minus the allowed `transparent` / `currentColor`.
const NAMED_COLORS = new Set(
  (
    'aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue ' +
    'blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk ' +
    'crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki ' +
    'darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen ' +
    'darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue ' +
    'dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite ' +
    'gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki ' +
    'lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan ' +
    'lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen ' +
    'lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen ' +
    'magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen ' +
    'mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream ' +
    'mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid ' +
    'palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum ' +
    'powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown ' +
    'seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen ' +
    'steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen'
  ).split(' '),
);

// Properties whose identifiers are names, not colours (keyframe / font / grid-area names).
const NAME_VALUED_PROPS =
  /^(?:font|font-family|animation|animation-name|grid-area|grid-template-areas|grid-row(?:-start|-end)?|grid-column(?:-start|-end)?|will-change|transition-property|counter-reset|counter-increment|counter-set|container-name|container|view-transition-name|list-style-type)$/i;

const HEX_RE = /#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})(?![\w-])/i;
const COLOR_FN_RE = /(?<![\w-])(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/i;

/** Value with strings and url(...) payloads removed (data: URIs, font names). */
function scrubValue(value: string): string {
  return value
    .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""')
    .replace(/url\([^)]*\)/gi, 'url()');
}

function hasRawColor(prop: string, value: string): boolean {
  const v = scrubValue(value);
  if (HEX_RE.test(v) || COLOR_FN_RE.test(v)) return true;
  if (NAME_VALUED_PROPS.test(prop)) return false;
  for (const m of v.matchAll(/(?<![\w-])[a-z]+(?![\w-])/gi)) {
    if (NAMED_COLORS.has(m[0].toLowerCase())) return true;
  }
  return false;
}

const Z_ALLOWED = [
  /^(?:auto|inherit|initial|unset|revert|revert-layer|-1|0|1|2)$/,
  /^var\(--z-[\w-]+\)$/,
  /^calc\(\s*var\(--z-[\w-]+\)\s*[+-]\s*[1-9]\s*\)$/,
];

function isBareZIndex(value: string): boolean {
  const v = norm(value.replace(/!important/i, ''));
  return !Z_ALLOWED.some((re) => re.test(v));
}

const contextOf = (ctx: string[]) => ctx.join(' || ');
const snippetOf = (d: Decl) => `${d.prop}: ${d.value}`;

const STATUS_KEYFRAME_NAME_RE = /(?:spin|rotat|pulse|ping|breathe|blink|shimmer)/i;
const PILL_RADIUS_VALUE_RE = /--radius-pill|\b999\d*px\b/i;
/**
 * Legitimate circular / pill / indicator uses exempt from `pill-radius-ratchet`:
 * - `.closure-progress*` / Fluent ProgressBar tracks & fills
 * - Fluent `Switch` tracks/thumbs
 * - `::before` / `::after` 2-3px active indicator underlines & streaming carets
 * - Circular avatars, portraits, slider/range/scrollbar thumbs
 * - Independent chat Composer floating capsule & circular send/stop controls (§22)
 */
const PILL_RATCHET_EXEMPT_SELECTOR_RE =
  /(?:\.closure-progress[\w-]*\b|\.fui-ProgressBar[\w-]*\b|\.fui-Switch[\w-]*\b|::?(?:before|after)\b|(?:avatar|portrait|scrollbar|slider-thumb|range-thumb|[-_]thumb)\b|\.(?:composer-primary-circle-btn|agent-input-btn|agent-input-box|composer-shell|agent-input-area|closure-composer-capsule)\b)/i;

interface CssFile {
  file: string;
  css: ParsedCss;
}

function collectViolations(files: CssFile[], coverage: ClassMatcher[]): Violation[] {
  const out: Violation[] = [];
  const closureKeyframes = new Set<string>();
  for (const { css } of files) {
    for (const kf of css.keyframes)
      if (kf.name.startsWith('closure-')) closureKeyframes.add(kf.name);
  }

  for (const { file, css } of files) {
    for (const kf of css.keyframes) {
      if (!kf.name.startsWith('closure-')) {
        out.push({
          rule: 'keyframes-name',
          file,
          selector: contextOf(kf.context),
          snippet: `@keyframes ${kf.name}`,
        });
      }
      if (file !== MOTION_CSS && STATUS_KEYFRAME_NAME_RE.test(kf.name)) {
        out.push({
          rule: 'no-duplicate-status-keyframes',
          file,
          selector: contextOf(kf.context),
          snippet: `@keyframes ${kf.name}`,
        });
      }
    }
    for (const d of css.decls) {
      const prop = d.prop.toLowerCase();
      const base = { file, selector: contextOf(d.context), snippet: snippetOf(d) };
      if (hasRawColor(prop, d.value)) out.push({ rule: 'raw-color', ...base });
      if (prop === 'z-index' && isBareZIndex(d.value)) out.push({ rule: 'bare-z-index', ...base });
      if (
        /^(?:-webkit-)?backdrop-filter$/.test(prop) &&
        !BACKDROP_ALLOWED_FILES.has(file) &&
        norm(d.value.replace(/!important/i, '')) !== 'none'
      ) {
        out.push({ rule: 'backdrop-filter', ...base });
      }
      if (
        /^border(?:-(?:top|bottom)-(?:left|right))?-radius$/.test(prop) &&
        PILL_RADIUS_VALUE_RE.test(d.value)
      ) {
        const inner = d.context[d.context.length - 1] ?? '';
        if (inner && !inner.startsWith('@')) {
          const branches = splitTopLevel(inner, (ch) => ch === ',');
          if (branches.some((branch) => !PILL_RATCHET_EXEMPT_SELECTOR_RE.test(branch))) {
            out.push({ rule: 'pill-radius-ratchet', ...base });
          }
        }
      }
      if (prop === 'animation' || prop === 'animation-name') {
        const used = [...d.value.matchAll(/(?<![\w-])closure-[\w-]+/g)]
          .map((m) => m[0])
          .filter((n) => closureKeyframes.has(n));
        const inner = d.context[d.context.length - 1] ?? '';
        if (used.length > 0 && !inner.startsWith('@')) {
          const selectors = splitTopLevel(inner, (ch) => ch === ',');
          const uncovered = selectors.some((sel) => {
            const classes = subjectClasses(subjectCompound(sel));
            return !coverage.some((match) => match(classes));
          });
          if (uncovered) out.push({ rule: 'keyframes-coverage', ...base });
        }
      }
    }
  }
  return out;
}

// ─────────────────────────────── tsx inline styles (W2) ─────────────────────

interface TsxFile {
  file: string;
  source: string;
}

interface StyleEntry {
  /** Property name as written (camelCase, or a quoted custom property). */
  key: string;
  /** Raw value expression text. */
  value: string;
}

interface InlineStyle {
  /** Enclosing JSX tag name (`div`, `Button`, …) or `jsx` when not found. */
  tag: string;
  entries: StyleEntry[];
}

/** Skip a JS string / template literal starting at `i`; returns the index after it. */
function skipJsString(src: string, i: number): number {
  const quote = src[i];
  let j = i + 1;
  while (j < src.length && src[j] !== quote) {
    if (src[j] === '\\') j++;
    else if (quote === '`' && src[j] === '$' && src[j + 1] === '{') {
      j = matchBrace(src, j + 1) + 1;
      continue;
    }
    j++;
  }
  return j + 1;
}

/** Index of the `}` matching the `{` at `open` (string / template aware). */
function matchBrace(src: string, open: number): number {
  let depth = 0;
  let i = open;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      i = skipJsString(src, i);
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return src.length - 1;
}

/** Split an object-literal body on top-level commas (string / bracket aware). */
function splitObjectEntries(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = '';
  let i = 0;
  while (i < body.length) {
    const ch = body[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      const end = skipJsString(body, i);
      cur += body.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    if (depth === 0 && ch === ',') {
      parts.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
    i++;
  }
  parts.push(cur);
  return parts.map((p) => p.trim()).filter(Boolean);
}

/** Nearest JSX tag opening before `pos` (skips `{…}` attribute expressions). */
function enclosingTag(src: string, pos: number): string {
  let depth = 0;
  for (let i = pos - 1; i >= 0 && pos - i < 4000; i--) {
    const ch = src[i];
    if (ch === '}') depth++;
    else if (ch === '{') depth = Math.max(0, depth - 1);
    else if (depth === 0 && ch === '<') {
      const m = /^<([A-Za-z][\w.]*)/.exec(src.slice(i, i + 64));
      if (m) return m[1];
    }
  }
  return 'jsx';
}

/** Every `style={{ … }}` object literal in a tsx source. */
function extractInlineStyles(src: string): InlineStyle[] {
  const out: InlineStyle[] = [];
  const re = /\bstyle=\{\s*\{/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const open = m.index + m[0].length - 1;
    const close = matchBrace(src, open);
    const body = src.slice(open + 1, close);
    const entries: StyleEntry[] = [];
    for (const part of splitObjectEntries(body)) {
      if (part.startsWith('...')) continue;
      const kv = /^(?:(['"])([^'"]+)\1|([A-Za-z_$][\w$]*))\s*:\s*([\s\S]+)$/.exec(part);
      if (!kv) continue;
      entries.push({ key: kv[2] ?? kv[3], value: norm(kv[4]) });
    }
    out.push({ tag: enclosingTag(src, m.index), entries });
    re.lastIndex = close;
  }
  return out;
}

/** Static text of the string / template literals inside a JS expression. */
function stringLiterals(expr: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      const end = skipJsString(expr, i);
      let text = expr.slice(i + 1, end - 1);
      if (ch === '`') text = text.replace(/\$\{[\s\S]*?\}/g, ' ');
      out.push(text);
      i = end;
      continue;
    }
    i++;
  }
  return out;
}

const kebab = (key: string) =>
  key.startsWith('--') ? key : key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

const stripJsComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\/|(?<!:)\/\/.*$/gm, ' ');

/**
 * Scan JSX opening tags matching `tagNamePattern` (string & `{...}` aware so arrow `=>` inside
 * props never terminates a tag prematurely) and return each matched tag name + normalized opening tag.
 */
function scanJsxOpenTags(
  source: string,
  tagNamePattern: string,
): Array<{ tag: string; openTag: string }> {
  const clean = stripJsComments(source);
  const hits: Array<{ tag: string; openTag: string }> = [];
  const openRe = new RegExp(`<(${tagNamePattern})(?=[\\s/>])`, 'g');
  let m: RegExpExecArray | null;
  while ((m = openRe.exec(clean))) {
    let i = m.index + m[0].length;
    let braceDepth = 0;
    while (i < clean.length) {
      const ch = clean[i];
      if (ch === '"' || ch === "'" || ch === '`') {
        i = skipJsString(clean, i);
        continue;
      }
      if (ch === '{') braceDepth++;
      else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
      else if (braceDepth === 0 && ch === '>') {
        hits.push({ tag: m[1]!, openTag: norm(clean.slice(m.index, i + 1)) });
        openRe.lastIndex = i + 1;
        break;
      }
      i++;
    }
  }
  return hits;
}

const MESSAGEBAR_MULTILINE_RE = /\blayout\s*=\s*(?:["']multiline["']|\{\s*["']multiline["']\s*\})/;
const ROLE_ALERT_RE = /\brole\s*=\s*(?:["']alert["']|\{\s*["']alert["']\s*\})/;
const ROLE_STATUS_RE = /\brole\s*=\s*(?:["']status["']|\{\s*["']status["']\s*\})/;
const SR_ONLY_LIVE_REGION_RE = /\b(?:sr-only|visually-hidden)\b/i;
const RAW_STATUS_EXEMPT_FILE_RE =
  /(?:^|\/)(?:PanelStates|LoadingState|PageSkeleton|\w*Skeleton)\.tsx$/;
const RAW_BUTTON_EXEMPT_RE =
  /(?:\brole\s*=\s*(?:["'](?:radio|tab|option)["']|\{\s*["'](?:radio|tab|option)["']\s*\})|\baria-expanded\b|\bclosure-settings-card\b)/;

const RAW_UI_EMOJI_RE =
  /[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u2713\u2714\u2715\u2716\u2717\u2718\u26A0\u2705\u274C\u2728\u2B50\u2605\u2606\u23F3\u23F0\u231A\u231B]/u;
const EMOJI_GUARD_ALLOW_MARKER = 'emoji-guard-allow:';

interface SplitSourceLine {
  raw: string;
  code: string;
  comment: string;
  isCommentOnly: boolean;
}

/** Line-preserving comment splitter that strips `//`, `/* *\/`, and JSX `{/* *\/}` comments. */
function splitTsLinesForGuards(source: string): SplitSourceLine[] {
  const lines = source.split(/\r?\n/);
  const out: SplitSourceLine[] = [];
  let inBlock = false;
  for (const raw of lines) {
    let code = '';
    let comment = '';
    let quote: string | null = null;
    let i = 0;
    while (i < raw.length) {
      const ch = raw[i]!;
      const next = raw[i + 1];
      if (inBlock) {
        if (ch === '*' && next === '/') {
          comment += '*/';
          inBlock = false;
          i += 2;
        } else {
          comment += ch;
          i++;
        }
        continue;
      }
      if (quote) {
        code += ch;
        if (ch === '\\' && i + 1 < raw.length) {
          code += next ?? '';
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
        i++;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        quote = ch;
        code += ch;
        i++;
        continue;
      }
      if (ch === '/' && next === '/' && raw[i - 1] !== ':' && raw[i - 1] !== '\\') {
        comment += raw.slice(i);
        break;
      }
      if (ch === '/' && next === '*') {
        comment += '/*';
        inBlock = true;
        i += 2;
        continue;
      }
      code += ch;
      i++;
    }
    const cleanedCode = code.replace(/\{\s*\}/g, ' ');
    out.push({
      raw,
      code: cleanedCode,
      comment,
      isCommentOnly: cleanedCode.trim().length === 0 && comment.trim().length > 0,
    });
  }
  return out;
}

/**
 * G1b: Scan `src/**\/*.{ts,tsx}` (excluding `dev/`, `shared/i18n/`, comments, `import` lines,
 * brand mark `✦`, and `// emoji-guard-allow:` lines) for raw UI emojis or raw status glyphs.
 */
function collectRawUiEmojiViolations(files: TsxFile[]): Violation[] {
  const out: Violation[] = [];
  for (const { file, source } of files) {
    if (file.startsWith('dev/') || file.startsWith('shared/i18n/')) continue;
    const lines = splitTsLinesForGuards(source);
    for (let i = 0; i < lines.length; i++) {
      const cur = lines[i]!;
      const trimmedCode = cur.code.trim();
      if (!trimmedCode || /^import\b/.test(trimmedCode)) continue;
      const prev = i > 0 ? lines[i - 1]! : null;
      const prev2 = i > 1 ? lines[i - 2]! : null;
      const allowed =
        cur.comment.includes(EMOJI_GUARD_ALLOW_MARKER) ||
        Boolean(prev && prev.isCommentOnly && prev.comment.includes(EMOJI_GUARD_ALLOW_MARKER)) ||
        Boolean(
          prev &&
            prev2 &&
            prev2.isCommentOnly &&
            prev2.comment.includes(EMOJI_GUARD_ALLOW_MARKER) &&
            /=\s*$/.test(prev.code.trim()),
        );
      if (allowed) continue;
      const scrubbed = trimmedCode.replace(/\u2726/g, '');
      if (RAW_UI_EMOJI_RE.test(scrubbed)) {
        out.push({
          rule: 'no-raw-ui-emoji',
          file,
          selector: '<ui-source>',
          snippet: norm(trimmedCode).slice(0, 140),
        });
      }
    }
  }
  return out;
}

function collectTsxViolations(files: TsxFile[]): Violation[] {
  const out: Violation[] = [];
  for (const { file, source } of files) {
    for (const style of extractInlineStyles(source)) {
      for (const { key, value } of style.entries) {
        const prop = kebab(key);
        const base = { file, selector: `<${style.tag} style>`, snippet: `${key}: ${value}` };
        if (stringLiterals(value).some((text) => hasRawColor(prop, text))) {
          out.push({ rule: 'tsx-raw-color', ...base });
        }
        if (prop === 'z-index') {
          const numeric = /^-?\d+(?:\.\d+)?$/.test(value);
          const literal = /^(['"`])([^'"`$]*)\1$/.exec(value);
          if (numeric && !['-1', '0', '1', '2'].includes(value))
            out.push({ rule: 'tsx-bare-z-index', ...base });
          else if (literal && isBareZIndex(literal[2]))
            out.push({ rule: 'tsx-bare-z-index', ...base });
        }
      }
    }

    // Wave 15 guard 1 & 2: MessageBar layout="multiline" + no bare <MessageBar> outside shared/components/
    for (const { openTag } of scanJsxOpenTags(source, 'MessageBar')) {
      const snippet = openTag.slice(0, 140);
      if (!MESSAGEBAR_MULTILINE_RE.test(openTag)) {
        out.push({ rule: 'messagebar-multiline', file, selector: '<MessageBar>', snippet });
      }
      if (!file.startsWith('shared/components/')) {
        out.push({ rule: 'no-bare-messagebar', file, selector: '<MessageBar>', snippet });
      }
    }

    // Wave 15 guard 3 & 4: no raw HTML role="alert" / role="status" containers
    const alertExemptFile =
      file.startsWith('shared/components/feedback/') ||
      file === 'shared/components/panel/PanelStates.tsx';
    const statusExemptFile =
      file.startsWith('shared/components/feedback/') || RAW_STATUS_EXEMPT_FILE_RE.test(file);
    if (!alertExemptFile || !statusExemptFile) {
      for (const { tag, openTag } of scanJsxOpenTags(source, 'div|p|span|section|aside')) {
        const snippet = openTag.slice(0, 140);
        if (!alertExemptFile && ROLE_ALERT_RE.test(openTag)) {
          out.push({
            rule: 'no-raw-alert-container',
            file,
            selector: `<${tag} role="alert">`,
            snippet,
          });
        }
        if (
          !statusExemptFile &&
          ROLE_STATUS_RE.test(openTag) &&
          !SR_ONLY_LIVE_REGION_RE.test(openTag)
        ) {
          out.push({
            rule: 'no-raw-status-container',
            file,
            selector: `<${tag} role="status">`,
            snippet,
          });
        }
      }
    }

    // Wave 15 guard 7: no raw <button> in business TSX (outside shared/components/ & dev/)
    if (!file.startsWith('shared/components/') && !file.startsWith('dev/')) {
      for (const { openTag } of scanJsxOpenTags(source, 'button')) {
        if (!RAW_BUTTON_EXEMPT_RE.test(openTag)) {
          out.push({
            rule: 'no-raw-action-button',
            file,
            selector: '<button>',
            snippet: openTag.slice(0, 140),
          });
        }
      }
    }
  }
  return out;
}

function listFiles(dir: string, ext: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, ext));
    else if (entry.isFile() && entry.name.endsWith(ext)) out.push(full);
  }
  return out;
}

function loadSourceTsx(): TsxFile[] {
  return listFiles(SRC_ROOT, '.tsx')
    .map((full) => ({ full, file: relative(SRC_ROOT, full).split(sep).join('/') }))
    .sort((a, b) => (a.file < b.file ? -1 : 1))
    .map(({ full, file }) => ({ file, source: readFileSync(full, 'utf8') }));
}

function loadSourceTsAndTsx(): TsxFile[] {
  return [...listFiles(SRC_ROOT, '.ts'), ...listFiles(SRC_ROOT, '.tsx')]
    .map((full) => ({ full, file: relative(SRC_ROOT, full).split(sep).join('/') }))
    .sort((a, b) => (a.file < b.file ? -1 : 1))
    .map(({ full, file }) => ({ file, source: readFileSync(full, 'utf8') }));
}

/**
 * Scan JSX `<input ...>` tags (string & `{...}` aware so arrow `=>` inside props never
 * terminates the tag prematurely) and return any disallowed native `type` values.
 */
function findRawNativeInputTypes(source: string): string[] {
  const clean = stripJsComments(source);
  const hits: string[] = [];
  const openRe = /<input(?=[\s/>])/g;
  let m: RegExpExecArray | null;
  while ((m = openRe.exec(clean))) {
    let i = m.index + m[0].length;
    let braceDepth = 0;
    while (i < clean.length) {
      const ch = clean[i];
      if (ch === '"' || ch === "'" || ch === '`') {
        i = skipJsString(clean, i);
        continue;
      }
      if (ch === '{') braceDepth++;
      else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
      else if (braceDepth === 0 && ch === '>') {
        const tagBody = clean.slice(m.index, i + 1);
        const typeMatch =
          /\btype\s*=\s*(?:["'](checkbox|radio|range)["']|\{\s*["'](checkbox|radio|range)["']\s*\})/i.exec(
            tagBody,
          );
        if (typeMatch) hits.push((typeMatch[1] ?? typeMatch[2] ?? '').toLowerCase());
        openRe.lastIndex = i + 1;
        break;
      }
      i++;
    }
  }
  return hits;
}

const RAW_DETAILS_RE = /<details(?:\s|>|\/)/i;
const DIALOG_SURFACE_JSX_RE = /<DialogSurface(?:\s|>|\/)/;
const USE_DIALOG_MOTION_CALL_RE = /\buseDialogMotion\s*\(/;
const DIALOG_GLOBAL_CLASS_RE = /\bclosure-global-dialog\b/;
const DIALOG_GLOBAL_CLASS_SKIP_FILES = new Set([
  'shared/components/shells/AppDialog.tsx',
  'shared/components/fluent/overlays.tsx',
]);

const RAW_NATIVE_INPUT_EXEMPTIONS: Record<string, string> = {
  'shared/components/shells/MarkdownView.tsx':
    'GFM 任务列表只读复选指示（readOnly tabIndex=-1 aria-hidden，非交互表单输入）',
};

const DIALOG_MOTION_EXEMPTIONS: Record<string, string> = {
  'features/command-palette/CommandPalette.tsx':
    '命令面板使用自定义亚克力定位与首 8 项错峰动效（design-system §16）',
  'dev/FluentSamples.tsx': '开发态隔离组件样板页（生产构建整段剔除，design-system §17）',
};

/**
 * Existing `<DialogSurface>` files that do not yet apply `closure-global-dialog`.
 * Only shrinks: migrating a dialog to `AppDialog` or adding `closure-global-dialog`
 * requires removing its entry here.
 */
const DIALOG_GLOBAL_CLASS_EXEMPTIONS: Record<string, string> = {
  'dev/FluentSamples.tsx': '开发态隔离组件样板页（生产构建整段剔除，design-system §17）',
  'features/assets/AssetsPanel.tsx':
    '存量地图/地标选择弹窗（待迁移至 AppDialog / closure-global-dialog）',
  'features/bottom-panel/LintPanel.tsx': '存量检查确认弹窗（待迁移至 AppDialog / requestConfirm）',
  'features/command-palette/CommandPalette.tsx':
    '命令面板使用专属亚克力浮层样式（.cmd-palette，design-system §16）',
  'features/craft/NewCraftCardDialog.tsx':
    '存量新建手艺卡弹窗（待迁移至 AppDialog / closure-global-dialog）',
  'features/editor/visualAssets/studio/StudioOperationPanel.tsx':
    '存量生图底图/地标选择弹窗（待迁移至 AppDialog / closure-global-dialog）',
  'features/materials/OnlineImportDialog.tsx':
    '存量在线材料导入弹窗（待迁移至 AppDialog / closure-global-dialog）',
  'features/outline/OutlineSandboxView.tsx':
    '存量大纲沙盒打包弹窗（待迁移至 AppDialog / closure-global-dialog）',
  'features/safe-delete/SafeDeleteModal.tsx':
    '存量安全删除确认弹窗（待迁移至 AppDialog / closure-global-dialog）',
  'features/setting/CardSchemaDrawer.tsx': '侧边停靠字段结构抽屉（待迁移至 AppDrawer）',
  'features/side-nav/NavRailShell.tsx':
    '窄窗侧边导航抽屉（.workspace-nav-drawer，含 macOS 交通灯避让）',
  'shared/components/SettingsDialog.tsx':
    '全屏双栏设置中心专属表面（.closure-settings-dialog，design-system §13.2）',
};

// ─────────────────────────────── Fluent 2 radius guards (§22) ───────────────

const FUI_CONTROL_SELECTOR_RE = /\.(?:fui-Button|fui-Tab|fui-Input)\b/;
/** Exempt 2-3px tab indicator pseudo-elements (e.g. `.fui-Tab::after`) and independent chat composer capsule/send controls. */
const FUI_PILL_EXEMPT_SELECTOR_RE =
  /(?:\.fui-Tab[^\s,]*::?(?:before|after)\b|\.(?:composer-primary-circle-btn|agent-input-btn|agent-input-box|composer-shell)\b)/;

function findFuiPillRadiusOverrides(files: CssFile[]): string[] {
  const hits: string[] = [];
  for (const { file, css } of files) {
    for (const d of css.decls) {
      const prop = d.prop.toLowerCase();
      if (!/^border(?:-(?:top|bottom)-(?:left|right))?-radius$/.test(prop)) continue;
      if (!PILL_RADIUS_VALUE_RE.test(d.value)) continue;
      const inner = d.context[d.context.length - 1] ?? '';
      if (!inner || inner.startsWith('@')) continue;
      const branches = splitTopLevel(inner, (ch) => ch === ',');
      for (const branch of branches) {
        if (!FUI_CONTROL_SELECTOR_RE.test(branch)) continue;
        if (FUI_PILL_EXEMPT_SELECTOR_RE.test(branch)) continue;
        hits.push(`${file} :: ${branch} :: ${prop}: ${d.value}`);
      }
    }
  }
  return hits;
}

/**
 * Scan `<Badge ... shape="circular" ...>children</Badge>` tags and flag non-numeric text badges
 * (Badge defaults to `shape="rounded"` in shared/components/fluent/overlays.tsx; circular is
 * reserved for pure numeric counter badges per design-system §22).
 */
function isPureNumericBadgeChildren(rawChildren: string): boolean {
  const trimmed = rawChildren.trim();
  if (!trimmed) return true; // Self-closing / dot / empty counter badge
  if (/^\d+\+?$/.test(trimmed)) return true;
  // Single JSX expression like `{count}` / `{dcStrip.pendingMessages}` (not `t(...)` localized text)
  const exprMatch = /^\{\s*([\s\S]+?)\s*\}$/.exec(trimmed);
  if (exprMatch) {
    const expr = exprMatch[1]!.trim();
    if (/\bt\s*\(/.test(expr)) return false;
    if (/['"`]/.test(expr) && !/^\d+\+?$/.test(expr.replace(/['"`]/g, ''))) return false;
    return true;
  }
  return false;
}

function findCircularTextBadges(source: string): string[] {
  const clean = stripJsComments(source);
  const hits: string[] = [];
  const openRe = /<Badge(?=[\s/>])/g;
  let m: RegExpExecArray | null;
  while ((m = openRe.exec(clean))) {
    let i = m.index + m[0].length;
    let braceDepth = 0;
    while (i < clean.length) {
      const ch = clean[i];
      if (ch === '"' || ch === "'" || ch === '`') {
        i = skipJsString(clean, i);
        continue;
      }
      if (ch === '{') braceDepth++;
      else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
      else if (braceDepth === 0 && ch === '>') {
        const openTag = clean.slice(m.index, i + 1);
        const isSelfClosing = /\/\s*>$/.test(openTag);
        const hasCircularShape =
          /\bshape\s*=\s*(?:["']circular["']|\{\s*["']circular["']\s*\})/.test(openTag);
        if (hasCircularShape && !isSelfClosing) {
          const closeIdx = clean.indexOf('</Badge>', i + 1);
          const children = closeIdx >= 0 ? clean.slice(i + 1, closeIdx) : '';
          if (!isPureNumericBadgeChildren(children)) {
            hits.push(norm(`${openTag}${children}</Badge>`).slice(0, 120));
          }
          openRe.lastIndex = closeIdx >= 0 ? closeIdx + 8 : i + 1;
        } else {
          openRe.lastIndex = i + 1;
        }
        break;
      }
      i++;
    }
  }
  return hits;
}

const CIRCULAR_TEXT_BADGE_EXEMPTIONS: Record<string, string> = {};

// ─────────────────────────────── panel guard (W2) ──────────────────────────

/**
 * Panel entry components that must render `<PanelShell` (design §11 / R9 / R11.3).
 * Sidebar + bottom panel entries are listed explicitly (their file names don't all
 * end in `Panel`); every `features/**\/*Panel.tsx` is discovered automatically so a
 * new panel is covered without touching this list.
 */
const EXPLICIT_PANEL_ENTRIES = [
  'features/project-tree/ProjectTree.tsx',
  'features/search-panel/SearchPanel.tsx',
  'features/timeline/TimelinePanel.tsx',
  'features/bottom-panel/BottomPanel.tsx',
];

/**
 * Entry components allowed not to render PanelShell — each with the reason. Only
 * shrinks: an exempt file that now renders PanelShell (or is gone) fails the guard
 * until its entry is deleted here.
 */
const PANEL_SHELL_EXEMPTIONS: Record<string, string> = {
  'features/agent-panel/AgentPanel.tsx':
    '工作台主面板：头部是定制形态（头像 / 状态 / 参与档胶囊 / 溢出菜单，design-system §11）；子视图（历史 / 设置 / 方法论库）已用 PanelShell',
  'features/atlas/AtlasEntryPanel.tsx':
    '世界地图编辑器（AtlasEditor）内部的定位提示横幅（MessageBar），不是独立面板',
  'features/atlas/AtlasFilesPanel.tsx':
    '世界地图编辑器（AtlasEditor）内部的文件导入导出工具条与预览子区块，不是独立面板',
  'features/bottom-panel/LintPanel.tsx':
    '底部面板「检查」标签页的内容，外壳由 BottomPanel 的 PanelShell 提供',
  'features/bottom-panel/OutputPanel.tsx':
    '底部面板「输出」标签页的内容，外壳由 BottomPanel 的 PanelShell 提供',
  'features/tasks/TaskFeedPanel.tsx':
    '底部面板「任务」标签页的内容，外壳由 BottomPanel 的 PanelShell 提供',
  'features/model-settings/ModelDefaultsPanel.tsx':
    '设置卡片内的子区块（设置对话框「模型配置」页），不是独立面板',
};

const usesPanelShell = (source: string) => /<PanelShell\b/.test(source);

function panelEntryFiles(tsx: TsxFile[]): string[] {
  const discovered = tsx
    .map((f) => f.file)
    .filter((file) => file.startsWith('features/') && /\/[A-Z]\w*Panel\.tsx$/.test(file));
  return [...new Set([...EXPLICIT_PANEL_ENTRIES, ...discovered])].sort();
}

// ─────────────────────────────── baseline ──────────────────────────────────

const keyOf = (v: Violation) => JSON.stringify([v.rule, v.file, v.selector, v.snippet]);

function tally(violations: Violation[]): Map<string, BaselineEntry> {
  const map = new Map<string, BaselineEntry>();
  for (const v of violations) {
    const k = keyOf(v);
    const hit = map.get(k);
    if (hit) hit.count++;
    else map.set(k, { ...v, count: 1 });
  }
  return map;
}

function sortedEntries(map: Map<string, BaselineEntry>): BaselineEntry[] {
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return [...map.values()].sort(
    (a, b) =>
      cmp(a.rule, b.rule) ||
      cmp(a.file, b.file) ||
      cmp(a.selector, b.selector) ||
      cmp(a.snippet, b.snippet),
  );
}

function listCssFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) out.push(...listCssFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.css')) out.push(full);
  }
  return out;
}

function loadSourceCss(): CssFile[] {
  return listCssFiles(SRC_ROOT)
    .map((full) => ({ full, file: relative(SRC_ROOT, full).split(sep).join('/') }))
    .filter(
      ({ file }) =>
        !GENERATED_EXCLUDES.has(file) &&
        !VENDOR_CSS_PREFIX_EXCLUDES.some((prefix) => file.startsWith(prefix)),
    )
    .sort((a, b) => (a.file < b.file ? -1 : 1))
    .map(({ full, file }) => ({ file, css: parseCss(readFileSync(full, 'utf8')) }));
}

// ─────────────────────────────── tests ─────────────────────────────────────

const sourceFiles = loadSourceCss();
const tsxFiles = loadSourceTsx();
const tsAndTsxFiles = loadSourceTsAndTsx();
const motionFile = sourceFiles.find((f) => f.file === MOTION_CSS);
const coverage = motionFile ? reducedMotionCoverage(motionFile.css) : null;
const current = tally([
  ...collectViolations(sourceFiles, coverage?.matchers ?? []),
  ...collectTsxViolations(tsxFiles),
  ...collectRawUiEmojiViolations(tsAndTsxFiles),
]);

if (UPDATE) {
  const body = {
    _comment:
      'Design-system guard baseline (ratchet: only shrinks). Generated by ' +
      'UPDATE_DESIGN_GUARDS=1 npx vitest run test/designSystemGuards.test.ts. ' +
      `Rules and rationale: test/designSystemGuards.test.ts header + ${SPEC_POINTER}.`,
    counts: Object.fromEntries(
      RULES.map((r) => [
        r,
        sortedEntries(current)
          .filter((e) => e.rule === r)
          .reduce((n, e) => n + e.count, 0),
      ]),
    ),
    violations: sortedEntries(current),
  };
  writeFileSync(BASELINE_PATH, `${JSON.stringify(body, null, 2)}\n`, 'utf8');
}

const baseline: Map<string, BaselineEntry> = (() => {
  if (!existsSync(BASELINE_PATH)) return new Map();
  const parsed = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as {
    violations?: BaselineEntry[] | Record<string, BaselineEntry[]>;
  };
  const list = Array.isArray(parsed.violations)
    ? parsed.violations
    : RULES.flatMap((r) => parsed.violations?.[r] ?? []);
  return new Map(list.map((e) => [keyOf(e), e]));
})();

const describeEntry = (e: Violation, n: number) =>
  `  - ${e.file} :: ${e.selector} :: ${e.snippet}${n > 1 ? ` (x${n})` : ''}`;

describe('design system guards (R11.3)', () => {
  it('scans the source stylesheets and has a committed baseline', () => {
    expect(sourceFiles.length).toBeGreaterThan(10);
    expect(tsxFiles.length).toBeGreaterThan(50);
    expect(motionFile, `${MOTION_CSS} not found`).toBeDefined();
    expect(existsSync(BASELINE_PATH), 'baseline missing — run with UPDATE_DESIGN_GUARDS=1').toBe(
      true,
    );
  });

  it('motion.css reduced-motion blanket rule exists and exposes a coverage set', () => {
    expect(
      coverage,
      `${MOTION_CSS} must keep html[data-motion="reduced"] :is(...) { animation: none !important } ` +
        `— the keyframes-coverage guard derives its coverage set from it (${SPEC_POINTER}).`,
    ).not.toBeNull();
    expect(coverage!.matchers.length).toBeGreaterThan(0);
    expect(coverage!.labels).toContain('[class*="closure-"]');
    expect(coverage!.labels).toContain('.workspace-sidebar--closing');
    expect(coverage!.labels).toContain('.icon-rail--motion');
  });

  for (const rule of RULES) {
    it(`no new ${rule} violations beyond the baseline`, () => {
      const added: string[] = [];
      for (const [k, e] of current) {
        if (e.rule !== rule) continue;
        const allowed = baseline.get(k)?.count ?? 0;
        if (e.count > allowed) added.push(describeEntry(e, e.count - allowed));
      }
      expect(
        added,
        `New ${rule} violation(s):\n${added.join('\n')}\n` +
          `Fix them per ${SPEC_POINTER} (colours → YAML tokens, layers → --z-*, blur → ` +
          '.closure-acrylic/.closure-glass, keyframes → closure-* on a closure-* class). ' +
          'Do not grow designSystemGuards.baseline.json for new code.',
      ).toEqual([]);
    });

    it(`baseline ${rule} entries still occur (ratchet only goes down)`, () => {
      const stale: string[] = [];
      for (const [k, e] of baseline) {
        if (e.rule !== rule) continue;
        const now = current.get(k)?.count ?? 0;
        if (now < e.count) stale.push(describeEntry(e, e.count - now));
      }
      expect(
        stale,
        `Baseline ${rule} entr(y/ies) no longer occur — nice, now delete/decrement them in ` +
          'test/designSystemGuards.baseline.json (or rerun with UPDATE_DESIGN_GUARDS=1):\n' +
          stale.join('\n'),
      ).toEqual([]);
    });
  }
});

describe('panel guard: panel entries use PanelShell (R9 / R11.3)', () => {
  const byFile = new Map(tsxFiles.map((f) => [f.file, f.source]));
  const entries = panelEntryFiles(tsxFiles);

  it('discovers the sidebar / bottom entries and the *Panel.tsx components', () => {
    for (const file of EXPLICIT_PANEL_ENTRIES)
      expect(byFile.has(file), `${file} not found`).toBe(true);
    expect(entries.length).toBeGreaterThan(EXPLICIT_PANEL_ENTRIES.length);
  });

  it('every panel entry renders <PanelShell> or has a written exemption', () => {
    const missing = entries.filter((file) => {
      const source = byFile.get(file);
      return (
        source !== undefined && !usesPanelShell(source) && !PANEL_SHELL_EXEMPTIONS[file]?.trim()
      );
    });
    expect(
      missing,
      `Panel entry component(s) without PanelShell:\n${missing.map((f) => `  - ${f}`).join('\n')}\n` +
        `Wrap them in PanelShell / PanelHeader / PanelBody (${SPEC_POINTER} §7), or — only if the ` +
        'component is not a standalone panel — add it to PANEL_SHELL_EXEMPTIONS with the reason.',
    ).toEqual([]);
  });

  it('exemptions only shrink (no exemption for a file that uses PanelShell or no longer exists)', () => {
    const stale = Object.keys(PANEL_SHELL_EXEMPTIONS).filter((file) => {
      const source = byFile.get(file);
      return source === undefined || usesPanelShell(source) || !entries.includes(file);
    });
    expect(
      stale,
      `Stale PANEL_SHELL_EXEMPTIONS entr(y/ies) — delete them:\n${stale.map((f) => `  - ${f}`).join('\n')}`,
    ).toEqual([]);
  });
});

describe('dropdown guard: all dropdowns use shared Fluent Select / Dropdown / Combobox', () => {
  const RAW_SELECT_EXEMPT_PREFIXES = ['shared/components/fluent/'];
  const DIRECT_FLUENT_IMPORT_EXEMPT_PREFIXES = ['shared/components/fluent/'];

  it('no TSX file renders a raw <select> element outside shared Fluent wrappers', () => {
    const offenders = tsxFiles
      .filter(({ file }) => !RAW_SELECT_EXEMPT_PREFIXES.some((prefix) => file.startsWith(prefix)))
      .filter(({ source }) => /<select(?:\s|>)/g.test(stripJsComments(source)))
      .map(({ file }) => file);
    expect(
      offenders,
      `Raw <select> element(s) found — use Select / Dropdown from shared/components/fluent (${SPEC_POINTER} §16):\n` +
        offenders.map((f) => `  - ${f}`).join('\n'),
    ).toEqual([]);
  });

  it('no TSX file imports Select / Dropdown / Combobox directly from @fluentui/react-components', () => {
    const directImportRe =
      /import\s*\{[^}]*\b(?:Select|Dropdown|Combobox)\b[^}]*\}\s*from\s*['"]@fluentui\/react-components['"]/;
    const offenders = tsxFiles
      .filter(
        ({ file }) =>
          !DIRECT_FLUENT_IMPORT_EXEMPT_PREFIXES.some((prefix) => file.startsWith(prefix)),
      )
      .filter(({ source }) => directImportRe.test(source))
      .map(({ file }) => file);
    expect(
      offenders,
      `Direct @fluentui/react-components dropdown import(s) found — import from shared/components/fluent (${SPEC_POINTER} §16):\n` +
        offenders.map((f) => `  - ${f}`).join('\n'),
    ).toEqual([]);
  });
});

describe('fluent normalization guards: zero <details>, zero raw checkbox/radio/range, DialogSurface motion', () => {
  const tsByFile = new Map(tsAndTsxFiles.map((f) => [f.file, f.source]));
  const tsxByFile = new Map(tsxFiles.map((f) => [f.file, f.source]));

  it('no src/**/*.{ts,tsx} renders a raw <details> element (use Collapsible / Accordion / CollapseMotion)', () => {
    const offenders = tsAndTsxFiles
      .filter(({ source }) => RAW_DETAILS_RE.test(stripJsComments(source)))
      .map(({ file }) => file);
    expect(
      offenders,
      `Raw <details> element(s) found — use Collapsible / Accordion / CollapseMotion (${SPEC_POINTER} §5, §9):\n` +
        offenders.map((f) => `  - ${f}`).join('\n'),
    ).toEqual([]);
  });

  it('no src/**/*.{ts,tsx} renders a raw <input type="checkbox|radio|range"> outside written exemptions', () => {
    const offenders = tsAndTsxFiles
      .filter(({ file }) => !RAW_NATIVE_INPUT_EXEMPTIONS[file]?.trim())
      .flatMap(({ file, source }) => {
        const types = findRawNativeInputTypes(source);
        return types.length > 0 ? [`${file} (${[...new Set(types)].join(', ')})`] : [];
      });
    expect(
      offenders,
      'Raw <input type="checkbox|radio|range"> found — use Fluent Checkbox / Radio / Slider or ' +
        `SegmentedControl (${SPEC_POINTER} §9, §15.2b):\n` +
        offenders.map((f) => `  - ${f}`).join('\n'),
    ).toEqual([]);
  });

  it('RAW_NATIVE_INPUT_EXEMPTIONS only shrink (no stale entry)', () => {
    const stale = Object.keys(RAW_NATIVE_INPUT_EXEMPTIONS).filter((file) => {
      const source = tsByFile.get(file);
      return source === undefined || findRawNativeInputTypes(source).length === 0;
    });
    expect(
      stale,
      `Stale RAW_NATIVE_INPUT_EXEMPTIONS entr(y/ies) — delete them:\n${stale.map((f) => `  - ${f}`).join('\n')}`,
    ).toEqual([]);
  });

  it('every TSX file rendering <DialogSurface> calls useDialogMotion (or has a written exemption)', () => {
    const offenders = tsxFiles
      .filter(({ file }) => !DIALOG_MOTION_EXEMPTIONS[file]?.trim())
      .filter(({ source }) => {
        const clean = stripJsComments(source);
        return DIALOG_SURFACE_JSX_RE.test(clean) && !USE_DIALOG_MOTION_CALL_RE.test(clean);
      })
      .map(({ file }) => file);
    expect(
      offenders,
      `<DialogSurface> rendered without useDialogMotion(open) (${SPEC_POINTER} §9, §13.3):\n` +
        offenders.map((f) => `  - ${f}`).join('\n'),
    ).toEqual([]);
  });

  it('DIALOG_MOTION_EXEMPTIONS only shrink (no stale entry)', () => {
    const stale = Object.keys(DIALOG_MOTION_EXEMPTIONS).filter((file) => {
      const source = tsxByFile.get(file);
      if (source === undefined) return true;
      const clean = stripJsComments(source);
      return !DIALOG_SURFACE_JSX_RE.test(clean) || USE_DIALOG_MOTION_CALL_RE.test(clean);
    });
    expect(
      stale,
      `Stale DIALOG_MOTION_EXEMPTIONS entr(y/ies) — delete them:\n${stale.map((f) => `  - ${f}`).join('\n')}`,
    ).toEqual([]);
  });

  it('every TSX file rendering <DialogSurface> (outside AppDialog/overlays) includes closure-global-dialog (or has a written exemption)', () => {
    const offenders = tsxFiles
      .filter(({ file }) => !DIALOG_GLOBAL_CLASS_SKIP_FILES.has(file))
      .filter(({ file }) => !DIALOG_GLOBAL_CLASS_EXEMPTIONS[file]?.trim())
      .filter(({ source }) => {
        const clean = stripJsComments(source);
        return DIALOG_SURFACE_JSX_RE.test(clean) && !DIALOG_GLOBAL_CLASS_RE.test(clean);
      })
      .map(({ file }) => file);
    expect(
      offenders,
      `<DialogSurface> rendered without closure-global-dialog (${SPEC_POINTER} §9, §13.3):\n` +
        offenders.map((f) => `  - ${f}`).join('\n') +
        '\nUse <AppDialog> or add className="closure-global-dialog closure-global-dialog--md".',
    ).toEqual([]);
  });

  it('DIALOG_GLOBAL_CLASS_EXEMPTIONS only shrink (no stale entry)', () => {
    const stale = Object.keys(DIALOG_GLOBAL_CLASS_EXEMPTIONS).filter((file) => {
      if (DIALOG_GLOBAL_CLASS_SKIP_FILES.has(file)) return true;
      const source = tsxByFile.get(file);
      if (source === undefined) return true;
      const clean = stripJsComments(source);
      return !DIALOG_SURFACE_JSX_RE.test(clean) || DIALOG_GLOBAL_CLASS_RE.test(clean);
    });
    expect(
      stale,
      `Stale DIALOG_GLOBAL_CLASS_EXEMPTIONS entr(y/ies) — delete them:\n${stale.map((f) => `  - ${f}`).join('\n')}`,
    ).toEqual([]);
  });
});

describe('fluent 2 radius guards: no pill overrides on .fui-Button/.fui-Tab/.fui-Input & no circular text <Badge> (§22)', () => {
  const tsxByFile = new Map(tsxFiles.map((f) => [f.file, f.source]));

  it('no stylesheet overrides .fui-Button / .fui-Tab / .fui-Input with --radius-pill or 999px', () => {
    const offenders = findFuiPillRadiusOverrides(sourceFiles);
    expect(
      offenders,
      `Disallowed pill border-radius on Fluent control(s) (${SPEC_POINTER} §22):\n` +
        offenders.map((x) => `  - ${x}`).join('\n') +
        '\nUse Fluent 2 standard radii (--borderRadiusMedium 4px / --borderRadiusLarge 6px).',
    ).toEqual([]);
  });

  it('no TSX file adds shape="circular" to a text <Badge> outside shrinking exemptions', () => {
    const offenders = tsxFiles
      .filter(({ file }) => !CIRCULAR_TEXT_BADGE_EXEMPTIONS[file]?.trim())
      .flatMap(({ file, source }) =>
        findCircularTextBadges(source).map((snippet) => `${file} :: ${snippet}`),
      );
    expect(
      offenders,
      `Text <Badge> with unnecessary shape="circular" (${SPEC_POINTER} §22):\n` +
        offenders.map((x) => `  - ${x}`).join('\n') +
        '\nOmit shape (defaults to "rounded") for text badges; reserve shape="circular" for pure numeric counters.',
    ).toEqual([]);
  });

  it('CIRCULAR_TEXT_BADGE_EXEMPTIONS only shrink (no stale entry)', () => {
    const stale = Object.keys(CIRCULAR_TEXT_BADGE_EXEMPTIONS).filter((file) => {
      const source = tsxByFile.get(file);
      return source === undefined || findCircularTextBadges(source).length === 0;
    });
    expect(
      stale,
      `Stale CIRCULAR_TEXT_BADGE_EXEMPTIONS entr(y/ies) — delete them:\n${stale.map((f) => `  - ${f}`).join('\n')}`,
    ).toEqual([]);
  });
});

const STATUS_MOUNT_TAG_RE =
  /<([A-Z][A-Za-z0-9]*(?:Banner|StatusStrip|NoticeStrip|IncidentCard|UnlockCard))\b/g;

const AGENT_PANEL_STATUS_MOUNT_WHITELIST: Record<string, readonly string[]> = {
  'features/agent-panel/AgentPanel.tsx': [
    'AlertBanner',
    'CouncilStatusBanner',
    'GatewayClaimUnlockCard',
    'InterruptedWorkBanner',
  ],
  'features/agent-panel/AgentMessages.tsx': [
    'BridgeNoticeStrip',
    'ModelFallbackNoticeStrip',
    'ModelRetryNoticeStrip',
    'ModelSelectionNoticeStrip',
  ],
};

function findStatusMountsInTsx(source: string): string[] {
  const clean = stripJsComments(source);
  const found = new Set<string>();
  for (const match of clean.matchAll(STATUS_MOUNT_TAG_RE)) {
    found.add(match[1]);
  }
  return [...found].sort();
}

const BEM_STATUS_MODIFIER_CSS_RE =
  /\.([a-z][a-z0-9-]*(?:__[a-z0-9-]+)?--(?:error|warning|paused|running))\b/g;
const BEM_STATUS_MODIFIER_TSX_RE =
  /\b([a-z][a-z0-9-]*(?:__[a-z0-9-]+)?--(?:error|warning|paused|running))\b/g;

function collectDefinedCssModifierClasses(files: CssFile[]): Set<string> {
  const defined = new Set<string>();
  for (const { css } of files) {
    for (const decl of css.decls) {
      for (const prelude of decl.context) {
        for (const match of prelude.matchAll(BEM_STATUS_MODIFIER_CSS_RE)) {
          defined.add(match[1]);
        }
      }
    }
  }
  return defined;
}

function findOrphanCssModifiersInTsx(
  files: { file: string; source: string }[],
  definedCssClasses: ReadonlySet<string>,
): string[] {
  const orphans = new Set<string>();
  for (const { file, source } of files) {
    const clean = stripJsComments(source);
    for (const line of clean.split(/\r?\n/)) {
      if (/^\s*import\b/.test(line)) continue;
      for (const match of line.matchAll(BEM_STATUS_MODIFIER_TSX_RE)) {
        const cls = match[1];
        if (!definedCssClasses.has(cls)) {
          orphans.add(`${file} :: .${cls}`);
        }
      }
    }
  }
  return [...orphans].sort();
}

describe('agent-panel-status-mount-whitelist guard: single-slot status architecture', () => {
  const tsxByFile = new Map(tsxFiles.map((f) => [f.file, f.source]));

  it('AgentPanel.tsx and AgentMessages.tsx only mount whitelisted status/banner components', () => {
    const unexpected: string[] = [];
    for (const [file, allowed] of Object.entries(AGENT_PANEL_STATUS_MOUNT_WHITELIST)) {
      const source = tsxByFile.get(file);
      expect(source, `${file} not found`).toBeDefined();
      const allowedSet = new Set(allowed);
      for (const tag of findStatusMountsInTsx(source!)) {
        if (!allowedSet.has(tag)) unexpected.push(`${file} :: <${tag}>`);
      }
    }
    expect(
      unexpected,
      `Unwhitelisted status/banner mount(s) detected — route through AgentAttentionRail or WorkbenchTaskCapsule (${SPEC_POINTER} §23):\n` +
        unexpected.map((x) => `  - ${x}`).join('\n'),
    ).toEqual([]);
  });

  it('AGENT_PANEL_STATUS_MOUNT_WHITELIST only shrinks (no stale entry)', () => {
    const stale: string[] = [];
    for (const [file, allowed] of Object.entries(AGENT_PANEL_STATUS_MOUNT_WHITELIST)) {
      const source = tsxByFile.get(file);
      const mounted = new Set(source ? findStatusMountsInTsx(source) : []);
      for (const tag of allowed) {
        if (!mounted.has(tag)) stale.push(`${file} :: <${tag}>`);
      }
    }
    expect(
      stale,
      `Stale AGENT_PANEL_STATUS_MOUNT_WHITELIST entr(y/ies) — delete them:\n` +
        stale.map((x) => `  - ${x}`).join('\n'),
    ).toEqual([]);
  });
});

describe('no-orphan-css-modifier guard: TSX --error/--warning/--paused/--running modifiers have CSS rules', () => {
  const definedCssModifiers = collectDefinedCssModifierClasses(sourceFiles);

  it('every --error/--warning/--paused/--running BEM modifier used in TSX exists in at least one stylesheet', () => {
    const orphans = findOrphanCssModifiersInTsx(tsxFiles, definedCssModifiers);
    expect(
      orphans,
      `Orphan CSS modifier class(es) declared in TSX without any matching CSS selector (${SPEC_POINTER} §9):\n` +
        orphans.map((x) => `  - ${x}`).join('\n'),
    ).toEqual([]);
  });
});

// ─────────────────────────────── G2 + G4a + G4c guards ──────────────────────

const MICROSECOND_DURATION_RE = /(?:^|[^\d.])0?\.01ms\b/i;
const REDUCED_MOTION_CTX_RE =
  /prefers-reduced-motion\s*:\s*reduce|\[data-motion=["']?reduced["']?\]/i;
const REDUCED_SCALE_VALUE_RE = /^(?:none|1)(?:\s*!important)?$/i;
const WORKSPACE_KEYFRAMES_RE = /^@(?:-webkit-)?keyframes\s+closure-workspace-/i;
const WORKSPACE_REFLOW_PROPS = new Set([
  'grid-template-columns',
  'width',
  'height',
  'margin-left',
  'padding-left',
  'border-width',
]);
const WORKSPACE_REFLOW_TRANSITION_RE =
  /(?<![\w-])(?:grid-template-columns|width|height|margin-left|padding-left|border-width)(?![\w-])/i;
const WORKSPACE_LAYOUT_SELECTOR_RE =
  /\.(?:workspace-body|workspace-sidebar|workspace-agent-pane|workspace-main)(?:--[\w-]+)?(?![\w-])/;

function findMicrosecondReducedMotionDecls(files: CssFile[]): string[] {
  const hits: string[] = [];
  for (const { file, css } of files) {
    for (const d of css.decls) {
      if (MICROSECOND_DURATION_RE.test(d.value)) {
        hits.push(`${file} :: ${contextOf(d.context)} :: ${snippetOf(d)}`);
      }
    }
  }
  return hits;
}

function findReducedMotionScalePropDecls(files: CssFile[]): string[] {
  const hits: string[] = [];
  for (const { file, css } of files) {
    for (const d of css.decls) {
      if (d.prop.toLowerCase() !== 'scale') continue;
      if (!REDUCED_SCALE_VALUE_RE.test(d.value)) continue;
      if (d.context.some((ctx) => REDUCED_MOTION_CTX_RE.test(ctx))) {
        hits.push(`${file} :: ${contextOf(d.context)} :: ${snippetOf(d)}`);
      }
    }
  }
  return hits;
}

function findWorkspaceLayoutReflowMotion(files: CssFile[]): string[] {
  const hits: string[] = [];
  for (const { file, css } of files) {
    for (const d of css.decls) {
      const prop = d.prop.toLowerCase();
      if (
        d.context.some((ctx) => WORKSPACE_KEYFRAMES_RE.test(ctx)) &&
        WORKSPACE_REFLOW_PROPS.has(prop)
      ) {
        hits.push(`${file} :: ${contextOf(d.context)} :: ${snippetOf(d)}`);
        continue;
      }
      if (prop !== 'transition' && prop !== 'transition-property') continue;
      if (!WORKSPACE_REFLOW_TRANSITION_RE.test(d.value)) continue;
      const inner = d.context[d.context.length - 1] ?? '';
      if (!inner || inner.startsWith('@')) continue;
      const branches = splitTopLevel(inner, (ch) => ch === ',');
      const offending = branches.some(
        (branch) => WORKSPACE_LAYOUT_SELECTOR_RE.test(branch) && !/\.icon-rail\b/.test(branch),
      );
      if (offending) {
        hits.push(`${file} :: ${contextOf(d.context)} :: ${snippetOf(d)}`);
      }
    }
  }
  return hits;
}

function checkWorkspaceSidebarClosingGridAuto(workspaceCss: ParsedCss): string[] {
  const groups = new Map<string, Map<string, string[]>>();
  for (const d of workspaceCss.decls) {
    const inner = d.context[d.context.length - 1] ?? '';
    if (!inner || inner.startsWith('@')) continue;
    const branches = splitTopLevel(inner, (ch) => ch === ',');
    const matchesClosing = branches.some((branch) =>
      subjectClasses(subjectCompound(branch)).includes('workspace-sidebar--closing'),
    );
    if (!matchesClosing) continue;
    const ctxKey = contextOf(d.context);
    let props = groups.get(ctxKey);
    if (!props) {
      props = new Map();
      groups.set(ctxKey, props);
    }
    const prop = d.prop.toLowerCase();
    const list = props.get(prop) ?? [];
    list.push(d.value);
    props.set(prop, list);
  }
  const hasCompliantRule = [...groups.values()].some((props) => {
    const gridCols = props.get('grid-column') ?? [];
    const positions = props.get('position') ?? [];
    return (
      gridCols.some((v) => /^auto(?:\s*!important)?$/i.test(v)) &&
      positions.some((v) => /^absolute(?:\s*!important)?$/i.test(v))
    );
  });
  return hasCompliantRule
    ? []
    : [
        'shared/styles/layout/workspace.css must declare both `grid-column: auto` and `position: absolute` on a rule targeting `.workspace-sidebar--closing`',
      ];
}

function checkAppDrawerShellRules(shellsCss: ParsedCss): string[] {
  const issues: string[] = [];
  let hasTopbarAvoidance = false;
  let hasForbiddenZeroTop = false;
  let hasStatusBarBottom = false;
  let hasRightBorderLeft = false;

  for (const d of shellsCss.decls) {
    const inner = d.context[d.context.length - 1] ?? '';
    if (!inner || inner.startsWith('@')) continue;
    const prop = d.prop.toLowerCase();
    const val = norm(d.value);
    const branches = splitTopLevel(inner, (ch) => ch === ',').map(norm);

    if (branches.includes('.closure-app-drawer-root')) {
      if (prop === 'top' && /^var\(--closure-topbar-height\b/i.test(val)) {
        hasTopbarAvoidance = true;
      }
      if (
        (prop === 'top' && /^0(?:px)?(?:\s*!important)?$/i.test(val)) ||
        (prop === 'inset' && /^0(?:px)?(?:\s+0(?:px)?){0,3}(?:\s*!important)?$/i.test(val))
      ) {
        hasForbiddenZeroTop = true;
      }
    }
    if (branches.includes('body:has(.status-bar) .closure-app-drawer-root')) {
      if (prop === 'bottom' && /^var\(--closure-statusbar-height\b/i.test(val)) {
        hasStatusBarBottom = true;
      }
    }
    if (branches.includes('.closure-app-drawer--right')) {
      if (prop === 'border-left' && /^1px\s+solid\s+var\(--layer-stroke\)$/i.test(val)) {
        hasRightBorderLeft = true;
      }
    }
  }

  if (!hasTopbarAvoidance || hasForbiddenZeroTop) {
    issues.push(
      '.closure-app-drawer-root must declare `top: var(--closure-topbar-height, ...)` and forbid `top: 0` / `inset: 0`',
    );
  }
  if (!hasStatusBarBottom) {
    issues.push(
      'body:has(.status-bar) .closure-app-drawer-root must declare `bottom: var(--closure-statusbar-height, ...)`',
    );
  }
  if (!hasRightBorderLeft) {
    issues.push(
      '.closure-app-drawer--right must declare `border-left: 1px solid var(--layer-stroke)`',
    );
  }
  return issues;
}

const ARIA_HIDDEN_TRUE_RE = /\baria-hidden\s*=\s*(?:["']true["']|\{\s*(?:true|["']true["'])\s*\})/;
const BACKDROP_SCRIM_CLASS_RE = /\bclassName\s*=\s*["'][^"']*backdrop[^"']*["']/i;
const ARIA_HIDDEN_CLICKABLE_EXEMPTIONS: Record<string, string> = {};

/** Replace `{...}` JSX expression bodies in an opening tag so nested props never bleed into top-level attribute checks. */
function extractTopLevelTagAttrs(openTag: string): string {
  let out = '';
  let i = 0;
  while (i < openTag.length) {
    const ch = openTag[i]!;
    if (ch === '"' || ch === "'") {
      const end = skipJsString(openTag, i);
      out += openTag.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '{') {
      const close = matchBrace(openTag, i);
      const expr = openTag.slice(i + 1, close).trim();
      out +=
        expr === 'true' || expr === '"true"' || expr === "'true'" || expr === '-1'
          ? `{${expr}}`
          : '{...}';
      i = close + 1;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function findMatchingClosingTagStart(clean: string, tagName: string, searchFrom: number): number {
  const escaped = tagName.replace(/\./g, '\\.');
  const tagRe = new RegExp(`<(/?)${escaped}(?=[\\s/>])`, 'g');
  tagRe.lastIndex = searchFrom;
  let nest = 1;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(clean))) {
    if (m[1] === '/') {
      nest--;
      if (nest === 0) return m.index;
      continue;
    }
    let k = m.index + m[0].length;
    let braceDepth = 0;
    while (k < clean.length) {
      const ch = clean[k]!;
      if (ch === '"' || ch === "'" || ch === '`') {
        k = skipJsString(clean, k);
        continue;
      }
      if (ch === '{') braceDepth++;
      else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
      else if (braceDepth === 0 && ch === '>') {
        if (!/\/\s*>$/.test(clean.slice(m.index, k + 1))) nest++;
        tagRe.lastIndex = k + 1;
        break;
      }
      k++;
    }
  }
  return -1;
}

function findClickableInAriaHidden(
  files: TsxFile[],
  exemptions: Record<string, string> = ARIA_HIDDEN_CLICKABLE_EXEMPTIONS,
): string[] {
  const hits: string[] = [];
  for (const { file, source } of files) {
    if (file.startsWith('dev/')) continue;
    const clean = stripJsComments(source);
    const openRe = /<([A-Za-z][\w.]*)(?=[\s/>])/g;
    let m: RegExpExecArray | null;
    while ((m = openRe.exec(clean))) {
      let i = m.index + m[0].length;
      let braceDepth = 0;
      while (i < clean.length) {
        const ch = clean[i]!;
        if (ch === '"' || ch === "'" || ch === '`') {
          i = skipJsString(clean, i);
          continue;
        }
        if (ch === '{') braceDepth++;
        else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
        else if (braceDepth === 0 && ch === '>') {
          const openTag = clean.slice(m.index, i + 1);
          const topAttrs = extractTopLevelTagAttrs(openTag);
          if (ARIA_HIDDEN_TRUE_RE.test(topAttrs)) {
            const tag = m[1]!;
            const isSelfClosing = /\/\s*>$/.test(openTag);
            if (/\bonClick\s*=/.test(topAttrs)) {
              const isBackdropScrim =
                isSelfClosing && tag === 'div' && BACKDROP_SCRIM_CLASS_RE.test(topAttrs);
              const isExempt = Boolean(exemptions[file]?.trim());
              if (!isBackdropScrim && !isExempt) {
                hits.push(`${file} :: same-tag :: ${norm(topAttrs).slice(0, 120)}`);
              }
            }
            if (!isSelfClosing) {
              const closeIdx = findMatchingClosingTagStart(clean, tag, i + 1);
              if (closeIdx !== -1) {
                const inner = clean.slice(i + 1, closeIdx);
                if (/\bonClick\s*=|<button(?=[\s/>])|<Button(?=[\s/>])/.test(inner)) {
                  hits.push(
                    `${file} :: container <${tag} aria-hidden="true"> :: ${norm(inner).slice(0, 120)}`,
                  );
                }
              }
            }
          }
          break;
        }
        i++;
      }
    }
  }
  return hits;
}

describe('motion & reduced-motion anti-regression guards (0-debt hard errors)', () => {
  const workspaceFile = sourceFiles.find((f) => f.file === 'shared/styles/layout/workspace.css');

  it('no-microsecond-reduced-motion: forbids 0.01ms / .01ms duration declarations across all CSS', () => {
    const hits = findMicrosecondReducedMotionDecls(sourceFiles);
    expect(
      hits,
      `Forbidden 0.01ms duration detected (${SPEC_POINTER} §5):\n${hits.map((x) => `  - ${x}`).join('\n')}`,
    ).toEqual([]);
  });

  it('no-reduced-motion-scale-prop: forbids standalone scale: none|1 inside reduced-motion rules', () => {
    const hits = findReducedMotionScalePropDecls(sourceFiles);
    expect(
      hits,
      `Forbidden reduced-motion scale: none|1 detected (${SPEC_POINTER} §5 — use transform: none !important instead):\n` +
        hits.map((x) => `  - ${x}`).join('\n'),
    ).toEqual([]);
  });

  it('no-workspace-layout-keyframes: forbids reflow properties in closure-workspace-* keyframes and workspace layout transitions (preserving .icon-rail hover)', () => {
    const hits = findWorkspaceLayoutReflowMotion(sourceFiles);
    expect(
      hits,
      `Forbidden layout-reflow property in workspace animation/transition (${SPEC_POINTER} §10):\n` +
        hits.map((x) => `  - ${x}`).join('\n'),
    ).toEqual([]);
  });

  it('workspace-sidebar-closing-grid-auto: closing sidebar keeps grid-column: auto and position: absolute', () => {
    expect(workspaceFile, 'shared/styles/layout/workspace.css not found').toBeDefined();
    expect(checkWorkspaceSidebarClosingGridAuto(workspaceFile!.css)).toEqual([]);
  });
});

describe('shell geometry & a11y guards: AppDrawer avoidance and no-clickable-in-aria-hidden', () => {
  const shellsFile = sourceFiles.find((f) => f.file === 'shared/components/shells/shells.css');
  const tsxByFile = new Map(tsxFiles.map((f) => [f.file, f.source]));

  it('AppDrawer shells.css locks topbar/statusbar avoidance and right-drawer left stroke', () => {
    expect(shellsFile, 'shared/components/shells/shells.css not found').toBeDefined();
    expect(checkAppDrawerShellRules(shellsFile!.css)).toEqual([]);
  });

  it('no-clickable-in-aria-hidden: forbids onClick / <button> / <Button> inside or on aria-hidden="true"', () => {
    const hits = findClickableInAriaHidden(tsxFiles);
    expect(
      hits,
      `Interactive element inside aria-hidden="true" (${SPEC_POINTER} §9):\n${hits.map((x) => `  - ${x}`).join('\n')}`,
    ).toEqual([]);
  });

  it('ARIA_HIDDEN_CLICKABLE_EXEMPTIONS only shrink (no stale entry)', () => {
    const stale = Object.keys(ARIA_HIDDEN_CLICKABLE_EXEMPTIONS).filter((file) => {
      const source = tsxByFile.get(file);
      return source === undefined || findClickableInAriaHidden([{ file, source }], {}).length === 0;
    });
    expect(
      stale,
      `Stale ARIA_HIDDEN_CLICKABLE_EXEMPTIONS entr(y/ies) — delete them:\n${stale.map((f) => `  - ${f}`).join('\n')}`,
    ).toEqual([]);
  });
});

describe('design system guard detectors (self-test)', () => {
  const fixture = `
    /* #ffffff in a comment, rgb(1,2,3) too, z-index: 999 */
    #root, .foo-red, .bar-white { color: var(--on-surface); }
    .a { color: #fff; }
    .b { background: rgba(0, 0, 0, 0.5); }
    .c { outline: 1px solid color-mix(in oklab, var(--x) 80%, black); }
    .d { border-color: transparent; color: currentColor; background: var(--red-ish); }
    .e { background-image: url("data:image/svg+xml,%3Csvg fill='%23fff'/%3E"); }
    .f { background: url(data:image/png;base64,AAAA#abc); color: var(--x, #123456); }
    .g { font-family: "Red Hat", sans-serif; animation: agent-spin 1s; }
    .h {
      box-shadow:
        0 0 0 1px
        hsl(0 0% 0%);
    }
    .z1 { z-index: 1; } .z2 { z-index: var(--z-sticky); } .z3 { z-index: calc(var(--z-base) - 1); }
    .z4 { z-index: 5; } .z5 { z-index: 9999 !important; }
    .bf { backdrop-filter: blur(4px); } .bf-none { backdrop-filter: none; }
    @supports not (backdrop-filter: blur(1px)) { .x { color: var(--y); } }
    @keyframes spin-old { to { transform: rotate(1turn); } }
    @keyframes closure-new { to { opacity: 1; } }
    .closure-thing { animation: closure-new 1s; }
    .host .plain-child::after { animation: closure-new 1s; }
    .stream-chunk.is-fresh:nth-last-of-type(-n + 2)::after { animation: closure-new 1s; }
  `;
  const motion = parseCss(`
    html[data-motion="reduced"] :is([class*="closure-"], .stream-chunk) {
      animation-duration: 0.01ms !important;
    }
  `);
  const cov = reducedMotionCoverage(motion);
  const found = collectViolations(
    [{ file: 'probe.css', css: parseCss(fixture) }],
    cov?.matchers ?? [],
  );
  const byRule = (r: GuardRule) =>
    found.filter((v) => v.rule === r).map((v) => `${v.selector} :: ${v.snippet}`);

  it('parses the coverage set (supports both animation: none !important and legacy animation-duration)', () => {
    expect(cov?.labels).toEqual(['[class*="closure-"]', '.stream-chunk']);
    const modernMotion = parseCss(`
      html[data-motion="reduced"] :is([class*="closure-"], .workspace-sidebar--closing, .icon-rail--motion) {
        animation: none !important;
      }
    `);
    expect(reducedMotionCoverage(modernMotion)?.labels).toEqual([
      '[class*="closure-"]',
      '.workspace-sidebar--closing',
      '.icon-rail--motion',
    ]);
  });

  it('raw-color flags values only, not selectors / comments / strings / data URIs', () => {
    expect(byRule('raw-color')).toEqual([
      '.a :: color: #fff',
      '.b :: background: rgba(0, 0, 0, 0.5)',
      '.c :: outline: 1px solid color-mix(in oklab, var(--x) 80%, black)',
      '.f :: color: var(--x, #123456)',
      '.h :: box-shadow: 0 0 0 1px hsl(0 0% 0%)',
    ]);
  });

  it('bare-z-index allows tokens / small local ints and flags magic numbers', () => {
    expect(byRule('bare-z-index')).toEqual([
      '.z4 :: z-index: 5',
      '.z5 :: z-index: 9999 !important',
    ]);
  });

  it('backdrop-filter is flagged outside materials.css (none and @supports preludes ignored)', () => {
    expect(byRule('backdrop-filter')).toEqual(['.bf :: backdrop-filter: blur(4px)']);
  });

  it('keyframes-name flags non closure-* keyframes', () => {
    expect(byRule('keyframes-name')).toEqual([' :: @keyframes spin-old']);
  });

  it('keyframes-coverage flags closure-* animations on elements outside the reduced-motion blanket', () => {
    expect(byRule('keyframes-coverage')).toEqual([
      '.host .plain-child::after :: animation: closure-new 1s',
    ]);
  });

  const tsxFixture = `
    export function Probe({ c, z }: { c: string; z: number }) {
      const style = { color: '#abc' };
      return (
        <div>
          <span style={{ color: 'var(--accent)', background: 'color-mix(in srgb, var(--a) 20%, transparent)' }} />
          <span style={{ color: '#ff0000', zIndex: 5 }} />
          <Button onClick={() => { if (c > 'a') return; }} style={{ borderColor: \`rgba(\${c}, 0.4)\`, zIndex: 'var(--z-tooltip)' }} />
          <div data-x="1" style={{
            backgroundImage: 'url("data:image/svg+xml,%3Csvg fill=%23fff/%3E")',
            fontFamily: '"Red Hat", sans-serif',
            outline: '1px solid red',
            zIndex: z,
            width: \`\${c}px\`,
            '--local-tint': 'hsl(0 0% 0%)',
            ...style,
          }} />
          <p style={{ zIndex: 1, color: c }} />
          <b style={{ zIndex: '999' }} />
          <i style={style} />
        </div>
      );
    }
  `;
  const tsxFound = collectTsxViolations([{ file: 'Probe.tsx', source: tsxFixture }]);
  const tsxByRule = (r: GuardRule) =>
    tsxFound.filter((v) => v.rule === r).map((v) => `${v.selector} :: ${v.snippet}`);

  it('tsx-raw-color checks string / template literals in style={{…}} values only', () => {
    expect(tsxByRule('tsx-raw-color')).toEqual([
      "<span style> :: color: '#ff0000'",
      '<Button style> :: borderColor: `rgba(${c}, 0.4)`',
      "<div style> :: outline: '1px solid red'",
      "<div style> :: --local-tint: 'hsl(0 0% 0%)'",
    ]);
  });

  it('tsx-bare-z-index allows tokens / small ints / expressions and flags magic numbers', () => {
    expect(tsxByRule('tsx-bare-z-index')).toEqual([
      '<span style> :: zIndex: 5',
      "<b style> :: zIndex: '999'",
    ]);
  });

  it('panel guard recognises PanelShell usage and *Panel.tsx discovery', () => {
    expect(usesPanelShell('return <PanelShell className="x">')).toBe(true);
    expect(usesPanelShell("import { PanelShell } from '../panel';")).toBe(false);
    const files = panelEntryFiles([
      { file: 'features/foo/FooPanel.tsx', source: '' },
      { file: 'features/foo/FooPanelRow.tsx', source: '' },
      { file: 'shared/components/BarPanel.tsx', source: '' },
    ]);
    expect(files).toContain('features/foo/FooPanel.tsx');
    expect(files).not.toContain('features/foo/FooPanelRow.tsx');
    expect(files).not.toContain('shared/components/BarPanel.tsx');
    expect(files).toEqual(expect.arrayContaining(EXPLICIT_PANEL_ENTRIES));
  });

  it('fluent normalization detectors catch raw details, raw checkbox/radio/range (even after =>), and unguarded DialogSurface', () => {
    expect(
      RAW_DETAILS_RE.test(stripJsComments('<details open><summary>x</summary></details>')),
    ).toBe(true);
    expect(RAW_DETAILS_RE.test(stripJsComments('// <details> in comment\n<Collapsible />'))).toBe(
      false,
    );
    expect(
      findRawNativeInputTypes(
        `<div>
          <input type="text" />
          <input onChange={(e) => setX(e.target.checked)} type="checkbox" />
          <input type={'radio'} />
          <input type="range" min={0} max={10} />
          // <input type="checkbox" />
        </div>`,
      ),
    ).toEqual(['checkbox', 'radio', 'range']);
    expect(DIALOG_SURFACE_JSX_RE.test(stripJsComments('<DialogSurface className="x" />'))).toBe(
      true,
    );
    expect(
      USE_DIALOG_MOTION_CALL_RE.test(stripJsComments('const motion = useDialogMotion(open);')),
    ).toBe(true);
    expect(
      USE_DIALOG_MOTION_CALL_RE.test(
        stripJsComments("import { useDialogMotion } from './useDialogMotion';"),
      ),
    ).toBe(false);
  });

  it('fluent 2 radius detectors catch .fui-Button/.fui-Tab/.fui-Input pill overrides and text circular Badges while allowing exemptions', () => {
    const radiusFixture = `
      .bad-btn.fui-Button { border-radius: var(--radius-pill); }
      .bad-tab .fui-Tab { border-radius: 999px; }
      .bad-input.fui-Input { border-top-left-radius: var(--radius-pill, 999px); }
      .ok-btn.fui-Button { border-radius: var(--borderRadiusMedium, 4px); }
      .ok-tab.fui-Tab[aria-selected="true"]::after { height: 2px; border-radius: var(--radius-pill); }
      .composer-primary-circle-btn.fui-Button { border-radius: 999px; }
      .progress-track { border-radius: var(--radius-pill); }
    `;
    expect(
      findFuiPillRadiusOverrides([{ file: 'probe.css', css: parseCss(radiusFixture) }]),
    ).toEqual([
      'probe.css :: .bad-btn.fui-Button :: border-radius: var(--radius-pill)',
      'probe.css :: .bad-tab .fui-Tab :: border-radius: 999px',
      'probe.css :: .bad-input.fui-Input :: border-top-left-radius: var(--radius-pill, 999px)',
    ]);

    const badgeFixture = `
      <div>
        <Badge shape="circular">{count}</Badge>
        <Badge shape="circular">99+</Badge>
        <Badge shape="circular" />
        <Badge appearance="tint">已就绪</Badge>
        <Badge shape="circular">{t('status.ready')}</Badge>
        <Badge shape={'circular'}>运行中</Badge>
      </div>
    `;
    expect(findCircularTextBadges(badgeFixture)).toEqual([
      `<Badge shape="circular">{t('status.ready')}</Badge>`,
      `<Badge shape={'circular'}>运行中</Badge>`,
    ]);
  });

  it('Wave 15 anti-custom-UI guards catch MessageBar, raw alert/status, raw buttons, duplicate status keyframes, and pill-radius ratchet while allowing targeted exemptions', () => {
    const cssGuardFixture = `
      @keyframes closure-custom-spin { to { transform: rotate(1turn); } }
      @keyframes closure-slide-enter { from { opacity: 0; } to { opacity: 1; } }
      .custom-pill-badge { border-radius: var(--radius-pill); }
      .custom-pill-btn { border-radius: 999px; }
      .closure-progress-track { border-radius: var(--radius-pill); }
      .fui-Switch__indicator { border-radius: 999px; }
      .fui-Tab[aria-selected="true"]::after { border-radius: var(--radius-pill); }
      .agent-avatar { border-radius: 999px; }
      .range-slider::-webkit-slider-thumb { border-radius: 999px; }
      .composer-primary-circle-btn { border-radius: 999px; }
    `;
    const cssOutsideMotion = collectViolations(
      [{ file: 'features/demo/demo.css', css: parseCss(cssGuardFixture) }],
      cov?.matchers ?? [],
    );
    const cssInMotion = collectViolations(
      [
        {
          file: MOTION_CSS,
          css: parseCss('@keyframes closure-custom-spin { to { transform: rotate(1turn); } }'),
        },
      ],
      cov?.matchers ?? [],
    );
    expect(
      cssOutsideMotion
        .filter((v) => v.rule === 'no-duplicate-status-keyframes')
        .map((v) => v.snippet),
    ).toEqual(['@keyframes closure-custom-spin']);
    expect(cssInMotion.filter((v) => v.rule === 'no-duplicate-status-keyframes')).toEqual([]);
    expect(
      cssOutsideMotion
        .filter((v) => v.rule === 'pill-radius-ratchet')
        .map((v) => `${v.selector} :: ${v.snippet}`),
    ).toEqual([
      '.custom-pill-badge :: border-radius: var(--radius-pill)',
      '.custom-pill-btn :: border-radius: 999px',
    ]);

    const featureTsx = `
      export function Demo() {
        return (
          <div>
            <MessageBar intent="error">bad singleline bare</MessageBar>
            <MessageBar intent="info" layout="multiline">multiline bare</MessageBar>
            <div role="alert">raw alert</div>
            <p role="status">raw status</p>
            <span className="sr-only" role="status">a11y live region</span>
            <button type="button" onClick={() => {}}>raw action</button>
            <button type="button" role="radio" aria-checked={true}>seg</button>
            <button type="button" aria-expanded={false}>disclosure</button>
            <button type="button" className="closure-settings-card">settings card</button>
          </div>
        );
      }
    `;
    const sharedFeedbackTsx = `
      export function SharedAlert() {
        return (
          <div role="alert">
            <span role="status" />
            <MessageBar intent="info" layout="multiline">ok</MessageBar>
            <button type="button">primitive</button>
          </div>
        );
      }
    `;
    const loadingTsx = `export function CustomSkeleton() { return <div role="status" aria-busy="true" />; }`;
    const w15Found = collectTsxViolations([
      { file: 'features/demo/Demo.tsx', source: featureTsx },
      { file: 'shared/components/feedback/SharedAlert.tsx', source: sharedFeedbackTsx },
      { file: 'shared/components/CustomSkeleton.tsx', source: loadingTsx },
    ]);
    const w15ByRule = (r: GuardRule) =>
      w15Found.filter((v) => v.rule === r).map((v) => `${v.file} :: ${v.selector} :: ${v.snippet}`);

    expect(w15ByRule('messagebar-multiline')).toEqual([
      'features/demo/Demo.tsx :: <MessageBar> :: <MessageBar intent="error">',
    ]);
    expect(w15ByRule('no-bare-messagebar')).toEqual([
      'features/demo/Demo.tsx :: <MessageBar> :: <MessageBar intent="error">',
      'features/demo/Demo.tsx :: <MessageBar> :: <MessageBar intent="info" layout="multiline">',
    ]);
    expect(w15ByRule('no-raw-alert-container')).toEqual([
      'features/demo/Demo.tsx :: <div role="alert"> :: <div role="alert">',
    ]);
    expect(w15ByRule('no-raw-status-container')).toEqual([
      'features/demo/Demo.tsx :: <p role="status"> :: <p role="status">',
    ]);
    expect(w15ByRule('no-raw-action-button')).toEqual([
      'features/demo/Demo.tsx :: <button> :: <button type="button" onClick={() => {}}>',
    ]);
    expect(
      DIALOG_GLOBAL_CLASS_RE.test(
        '<DialogSurface className="closure-global-dialog closure-global-dialog--sm">',
      ),
    ).toBe(true);
    expect(DIALOG_GLOBAL_CLASS_RE.test('<DialogSurface className="custom-dialog">')).toBe(false);
  });

  it('agent-panel-status-mount-whitelist and no-orphan-css-modifier detectors catch regressions', () => {
    expect(
      findStatusMountsInTsx(
        `<div>
          // <FakeBanner />
          <CouncilStatusBanner />
          <EnhancedGoalStatusStrip />
          <RuntimeIncidentCard />
          <AlertBanner />
        </div>`,
      ),
    ).toEqual([
      'AlertBanner',
      'CouncilStatusBanner',
      'EnhancedGoalStatusStrip',
      'RuntimeIncidentCard',
    ]);

    const cssDefined = collectDefinedCssModifierClasses([
      {
        file: 'probe.css',
        css: parseCss(`
          .pill--paused { color: var(--warning); }
          .pill--error:hover { color: var(--error); }
        `),
      },
    ]);
    expect(
      findOrphanCssModifiersInTsx(
        [
          {
            file: 'Probe.tsx',
            source: `
              // pill--running in comment should be ignored
              export const x = <div className="pill--paused pill--error pill--warning" />;
            `,
          },
        ],
        cssDefined,
      ),
    ).toEqual(['Probe.tsx :: .pill--warning']);
  });

  it('no-raw-ui-emoji detector catches raw emojis/symbols while allowing brand sparkle, comments, and emoji-guard-allow lines', () => {
    const sampleTsx = `
      import { CheckRegular } from '@fluentui/react-icons'; // ✓ comment ignored
      // 🚨 comment ignored
      /* ⚠️ block comment ignored */
      export function Probe() {
        const brand = '✦ Closure';
        const okRegex = /[🔱📍]/u; // emoji-guard-allow: decorative stripper
        const leakedNextLine = '⚠️ must not inherit inline allow';
        // emoji-guard-allow: multiline regex stripper
        const okMultiline =
          /[✨⚡]/u;
        const badObj = { badge: '🚨 告警' };
        return (
          <div>
            {/* 🔑 JSX comment ignored */}
            <span>✓ 已应用</span>
            <span>{brand}</span>
            <span>{badObj.badge}</span>
            <span>{leakedNextLine}</span>
          </div>
        );
      }
    `;
    const hits = collectRawUiEmojiViolations([
      { file: 'features/demo/Probe.tsx', source: sampleTsx },
      { file: 'dev/Playground.tsx', source: `export const x = '🚀 dev only';` },
      { file: 'shared/i18n/zh-CN/demo.ts', source: `export const y = '🚀 i18n dir';` },
    ]);
    expect(hits.map((h) => `${h.file} :: ${h.snippet}`)).toEqual([
      `features/demo/Probe.tsx :: const leakedNextLine = '⚠️ must not inherit inline allow';`,
      `features/demo/Probe.tsx :: const badObj = { badge: '🚨 告警' };`,
      `features/demo/Probe.tsx :: <span>✓ 已应用</span>`,
    ]);
  });

  it('G2 motion guards catch 0.01ms, reduced-motion scale: none|1, workspace reflow animations, and missing closing grid-column: auto', () => {
    expect(
      findMicrosecondReducedMotionDecls([
        {
          file: 'probe.css',
          css: parseCss(`
            .bad-a { transition-duration: 0.01ms !important; }
            .bad-b { animation-duration: .01ms; }
            .ok { transition-duration: 150ms; }
          `),
        },
      ]),
    ).toEqual([
      'probe.css :: .bad-a :: transition-duration: 0.01ms !important',
      'probe.css :: .bad-b :: animation-duration: .01ms',
    ]);

    expect(
      findReducedMotionScalePropDecls([
        {
          file: 'probe.css',
          css: parseCss(`
            @media (prefers-reduced-motion: reduce) {
              .btn:active { scale: none; }
              .reader { --reading-font-scale: 1; transform: none !important; }
            }
            html[data-motion="reduced"] .card { scale: 1 !important; }
            .normal { scale: 1; }
          `),
        },
      ]),
    ).toEqual([
      'probe.css :: @media (prefers-reduced-motion: reduce) || .btn:active :: scale: none',
      'probe.css :: html[data-motion="reduced"] .card :: scale: 1 !important',
    ]);

    expect(
      findWorkspaceLayoutReflowMotion([
        {
          file: 'probe.css',
          css: parseCss(`
            @keyframes closure-workspace-bad { from { width: 0; } to { width: 260px; } }
            @keyframes closure-workspace-ok { from { opacity: 0; transform: translateX(-8px); } to { opacity: 1; transform: none; } }
            .workspace-body { transition: grid-template-columns 200ms ease; }
            .workspace-agent-pane--motion { transition: opacity 250ms ease; }
            .icon-rail:not(.icon-rail--labelled) .icon-rail-btn { transition: width 250ms ease; }
          `),
        },
      ]),
    ).toEqual([
      'probe.css :: @keyframes closure-workspace-bad || from :: width: 0',
      'probe.css :: @keyframes closure-workspace-bad || to :: width: 260px',
      'probe.css :: .workspace-body :: transition: grid-template-columns 200ms ease',
    ]);

    expect(
      checkWorkspaceSidebarClosingGridAuto(
        parseCss(
          `.workspace-body--sidebar-motion .workspace-sidebar--closing { position: absolute; }`,
        ),
      ).length,
    ).toBe(1);
    expect(
      checkWorkspaceSidebarClosingGridAuto(
        parseCss(
          `.workspace-body--sidebar-motion .workspace-sidebar--closing { position: absolute; grid-column: auto; }`,
        ),
      ),
    ).toEqual([]);
  });

  it('G4a & G4c detectors catch broken AppDrawer avoidance and clickable elements in aria-hidden="true"', () => {
    expect(
      checkAppDrawerShellRules(
        parseCss(`.closure-app-drawer-root { position: fixed; top: 0; bottom: 0; }`),
      ).length,
    ).toBe(3);
    const a11yHits = findClickableInAriaHidden(
      [
        {
          file: 'features/demo/BadA11y.tsx',
          source: `export function Bad({ fn }: { fn: () => void }) { return (<div><div aria-hidden="true"><button onClick={fn}>hidden btn</button></div><span aria-hidden={true} onClick={fn}>hidden click</span><div className="closure-app-drawer-backdrop" aria-hidden="true" onClick={fn} /><Button icon={<FluentIcon name="check" aria-hidden="true" />} onClick={fn}>ok</Button></div>); }`,
        },
      ],
      {},
    );
    expect(a11yHits.length).toBe(2);
    expect(a11yHits[0]).toContain('container <div aria-hidden="true">');
    expect(a11yHits[1]).toContain('same-tag');
  });

  it('guards sticky question footer bleed, markdown question scroll, and tab fade', () => {
    const css = (p: string) => readFileSync(resolve(SRC_ROOT, p), 'utf8');
    const review = css('features/agent-panel/agent-chain-review.css');
    const rule = (re: RegExp) => re.exec(review)?.[1] ?? '';
    const stack = rule(/\.agent-question-card-stack\s*\{([^}]*)\}/);
    const qBlock = rule(/\.agent-question-card-question\s*\{([^}]*)\}/);
    const nonMd = rule(/\.agent-question-card-question:not\(\.agent-msg-md\)\s*\{([^}]*)\}/);
    expect(stack).toMatch(/padding:\s*2px\s+2px\s+0\s*;/);
    expect(qBlock).toMatch(/max-height:\s*180px[\s\S]*overflow-y:\s*auto/);
    expect(nonMd).not.toMatch(/max-height|overflow-y/);
    const fileCss = css('shared/styles/editor/file.css');
    expect(fileCss).toMatch(/\.file-tab-bar\.has-overflow-end[\s\S]*mask-image:\s*linear-gradient/);
  });
});
