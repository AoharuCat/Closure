/** Shared by the CSS generator and Fluent themes; no browser or YAML dependency. */
const BUNDLED_SANS = '"Google Sans", "Noto Sans SC"';

function platformFallback(platform: string): string {
  switch (platform) {
    case 'win32':
      return '"Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif';
    case 'darwin':
      return '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", sans-serif';
    case 'linux':
      return 'system-ui, "Noto Sans CJK SC", "Noto Sans SC", "Source Han Sans SC", "WenQuanYi Micro Hei", "WenQuanYi Zen Hei", "Noto Sans", sans-serif';
    default:
      return '"Segoe UI Variable Text", "Segoe UI", -apple-system, BlinkMacSystemFont, "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", system-ui, "Noto Sans CJK SC", "Source Han Sans SC", "WenQuanYi Micro Hei", "WenQuanYi Zen Hei", sans-serif';
  }
}

/** Bundled faces first; platform fonts remain available for missing glyphs. */
export function uiFontFamily(platform: string): string {
  return `${BUNDLED_SANS}, ${platformFallback(platform)}`;
}

export const DEFAULT_FONT_FAMILY = uiFontFamily('');
// The CJK-only face cannot capture Latin characters when the Code face fails.
export const MONOSPACE_FONT_FAMILY =
  '"Google Sans Code", "Closure CJK Code", ui-monospace, "SFMono-Regular", Consolas, "Noto Sans Mono CJK SC", "DejaVu Sans Mono", "Liberation Mono", monospace';
