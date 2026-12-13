/**
 * 项目卡片文字封面（design §7.3：无封面时 = 预设渐变 + 书名首字）。纯函数。
 *
 * - 首字按码点取（代理对 / CJK 扩展区不被拆开），拉丁字母转大写；空名返回 ''（调用方退回图标）。
 * - 渐变预设按项目路径稳定散列选取，同一项目每次渲染同一底色；颜色只在 CSS 里用 token 表达。
 */
export const COVER_PRESET_COUNT = 4;

export function coverInitial(name: string): string {
  const first = [...name.trim()][0];
  return first ? first.toLocaleUpperCase() : '';
}

export function coverPresetIndex(key: string): number {
  let hash = 0;
  for (const ch of key) hash = (Math.imul(hash, 31) + (ch.codePointAt(0) ?? 0)) >>> 0;
  return hash % COVER_PRESET_COUNT;
}
