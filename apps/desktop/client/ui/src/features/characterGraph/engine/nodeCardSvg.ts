/**
 * 2x HiDPI SVG Data-URI rich character card & Morandi initials avatar renderer.
 *
 * Zero hardcoded hex palettes: every color is derived dynamically from the
 * active DOM-sampled `CanvasTheme` tokens so light/dark themes and all presets
 * re-render instantaneously with strong text contrast.
 */
import type { CanvasNode, CanvasTheme } from './cytoscapeAdapter';
import { getNodeCardSize } from './graphLayoutEngine';

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

const SVG_SHADOW_PAD = 8;

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function parseColorToRgb(raw: string | undefined): Rgb | null {
  if (!raw) return null;
  const s = raw.trim();
  const hex6 = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(s);
  if (hex6) {
    return {
      r: Number.parseInt(hex6[1], 16),
      g: Number.parseInt(hex6[2], 16),
      b: Number.parseInt(hex6[3], 16),
    };
  }
  const hex3 = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(s);
  if (hex3) {
    return {
      r: Number.parseInt(hex3[1] + hex3[1], 16),
      g: Number.parseInt(hex3[2] + hex3[2], 16),
      b: Number.parseInt(hex3[3] + hex3[3], 16),
    };
  }
  const rgbMatch =
    /^rgba?\(\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)/i.exec(s);
  if (rgbMatch) {
    return {
      r: Math.min(255, Math.max(0, Math.round(Number(rgbMatch[1])))),
      g: Math.min(255, Math.max(0, Math.round(Number(rgbMatch[2])))),
      b: Math.min(255, Math.max(0, Math.round(Number(rgbMatch[3])))),
    };
  }
  const hslMatch =
    /^hsla?\(\s*(-?\d+(?:\.\d+)?)(?:deg)?\s*[,\s]\s*(\d+(?:\.\d+)?)%\s*[,\s]\s*(\d+(?:\.\d+)?)%/i.exec(
      s,
    );
  if (hslMatch) {
    const h = (((Number(hslMatch[1]) % 360) + 360) % 360) / 360;
    const sat = Math.min(1, Math.max(0, Number(hslMatch[2]) / 100));
    const lit = Math.min(1, Math.max(0, Number(hslMatch[3]) / 100));
    if (sat === 0) {
      const v = Math.round(lit * 255);
      return { r: v, g: v, b: v };
    }
    const q = lit < 0.5 ? lit * (1 + sat) : lit + sat - lit * sat;
    const p = 2 * lit - q;
    const hue2rgb = (t: number) => {
      const tt = t < 0 ? t + 1 : t > 1 ? t - 1 : t;
      if (tt < 1 / 6) return p + (q - p) * 6 * tt;
      if (tt < 1 / 2) return q;
      if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
      return p;
    };
    return {
      r: Math.round(hue2rgb(h + 1 / 3) * 255),
      g: Math.round(hue2rgb(h) * 255),
      b: Math.round(hue2rgb(h - 1 / 3) * 255),
    };
  }
  return null;
}

export function rgbToCss(c: Rgb): string {
  return `rgb(${Math.round(c.r)}, ${Math.round(c.g)}, ${Math.round(c.b)})`;
}

export function mixRgb(a: Rgb, b: Rgb, weightA: number): Rgb {
  const wa = Math.max(0, Math.min(1, weightA));
  const wb = 1 - wa;
  return {
    r: a.r * wa + b.r * wb,
    g: a.g * wa + b.g * wb,
    b: a.b * wa + b.b * wb,
  };
}

export function relativeLuminance(c: Rgb): number {
  const channel = (v: number) => {
    const n = v / 255;
    return n <= 0.03928 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b);
}

export function contrastRatio(a: Rgb, b: Rgb): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

export function ensureReadableText(fg: Rgb, bg: Rgb, fallbackText: Rgb, minRatio = 4.5): Rgb {
  if (contrastRatio(fg, bg) >= minRatio) return fg;
  return contrastRatio(fallbackText, bg) >= contrastRatio(fg, bg) ? fallbackText : fg;
}

export function stablePaletteIndex(id: string, count = 6): number {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash) % count;
}

export function extractInitialChar(label: string): string {
  const trimmed = label.trim();
  if (!trimmed) return '?';
  const chars = Array.from(trimmed);
  for (const ch of chars) {
    if (/[\p{L}\p{N}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(ch)) {
      return ch.toUpperCase();
    }
  }
  return chars[0].toUpperCase();
}

export function estimateTextPixelWidth(text: string, fontSize: number): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code > 0x2e7f) width += fontSize * 1.04;
    else if (code >= 0x41 && code <= 0x5a) width += fontSize * 0.68;
    else width += fontSize * 0.58;
  }
  return width;
}

export function truncateByPixelWidth(text: string, maxPx: number, fontSize: number): string {
  const trimmed = text.trim();
  if (!trimmed || maxPx <= 0) return '';
  if (estimateTextPixelWidth(trimmed, fontSize) <= maxPx) return trimmed;
  const ellipsisW = fontSize * 1.02;
  const budget = Math.max(fontSize, maxPx - ellipsisW);
  let width = 0;
  let out = '';
  for (const ch of trimmed) {
    const code = ch.codePointAt(0) ?? 0;
    const w =
      code > 0x2e7f
        ? fontSize * 1.04
        : code >= 0x41 && code <= 0x5a
          ? fontSize * 0.68
          : fontSize * 0.58;
    if (width + w > budget) break;
    width += w;
    out += ch;
  }
  return `${out.trimEnd()}…`;
}

export function truncateByDisplayWidth(text: string, maxUnits: number): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  let units = 0;
  let out = '';
  for (const ch of trimmed) {
    const code = ch.codePointAt(0) ?? 0;
    const w = code > 0x2e7f ? 1.85 : 1;
    if (units + w > maxUnits) return `${out.trimEnd()}…`;
    units += w;
    out += ch;
  }
  return out;
}

export interface AvatarTonePair {
  readonly bg: string;
  readonly fg: string;
  readonly border: string;
}

/**
 * Derive 6 Morandi avatar color pairs directly from the active `CanvasTheme`
 * CSS tokens so zero raw hex colors live in code and contrast stays >= 4.5:1.
 */
export function deriveAvatarTonePair(id: string, theme: CanvasTheme): AvatarTonePair {
  const surface = parseColorToRgb(theme.cardSurface || theme.surface) ?? { r: 248, g: 247, b: 245 };
  const text = parseColorToRgb(theme.text) ?? { r: 26, g: 28, b: 27 };
  const isDark = relativeLuminance(surface) < 0.35;

  const seeds: (Rgb | null)[] = [
    parseColorToRgb(theme.accent),
    parseColorToRgb(theme.belief),
    parseColorToRgb(theme.undercurrent),
    parseColorToRgb(theme.flipThreshold),
    parseColorToRgb(theme.tension),
    parseColorToRgb(theme.accent2 || theme.line),
  ];

  const idx = stablePaletteIndex(id, 6);
  const seed = seeds[idx] ?? parseColorToRgb(theme.accent) ?? text;
  const bg = mixRgb(seed, surface, isDark ? 0.28 : 0.16);
  const border = mixRgb(seed, surface, isDark ? 0.48 : 0.32);
  const strongFg = mixRgb(seed, text, isDark ? 0.42 : 0.52);
  const fg = ensureReadableText(strongFg, bg, text);
  return { bg: rgbToCss(bg), fg: rgbToCss(fg), border: rgbToCss(border) };
}

/** CSS-variable based tone index class (`0..5`) for DOM roster initials avatars. */
export function getInitialsAvatarToneIndex(id: string): number {
  return stablePaletteIndex(id, 6);
}

export interface NodeCardRenderOptions {
  readonly selected?: boolean;
  readonly subtitle?: string;
  readonly avatarDataUri?: string;
  readonly transparentAvatarCutout?: boolean;
}

export interface AvatarLayerGeometry {
  readonly widthPx: string;
  readonly heightPx: string;
  readonly posXPx: string;
  readonly posYPx: string;
}

export function getNodeCardCanvasSize(tier?: CanvasNode['tier']): {
  width: number;
  height: number;
} {
  const card = getNodeCardSize(tier);
  return {
    width: card.width + SVG_SHADOW_PAD * 2,
    height: card.height + SVG_SHADOW_PAD * 2,
  };
}

export function computeAvatarLayerGeometry(
  tier: CanvasNode['tier'],
  naturalWidth: number,
  naturalHeight: number,
): AvatarLayerGeometry {
  const card = getNodeCardSize(tier);
  const isTierS = tier === 'S';
  const avatarR = card.avatarSize / 2;
  const avatarCx = SVG_SHADOW_PAD + (isTierS ? 14 : 12) + avatarR;
  const avatarCy = SVG_SHADOW_PAD + card.height / 2;
  const aspect = naturalWidth > 0 && naturalHeight > 0 ? naturalWidth / naturalHeight : 1;

  let drawW = card.avatarSize;
  let drawH = card.avatarSize;
  let posY = avatarCy - drawH / 2;
  if (aspect >= 1) {
    const maxW = Math.max(card.avatarSize, (avatarCx - SVG_SHADOW_PAD - 2) * 2);
    drawW = Math.min(Math.round(card.avatarSize * aspect), maxW);
  } else {
    const maxH = Math.max(card.avatarSize, card.height - 6);
    drawH = Math.min(Math.round(card.avatarSize / aspect), maxH);
    const minY = SVG_SHADOW_PAD + 3;
    const maxY = SVG_SHADOW_PAD + card.height - 3 - drawH;
    posY = Math.max(minY, Math.min(maxY, avatarCy - drawH * 0.4));
  }
  const posX = Math.round(avatarCx - drawW / 2);
  return {
    widthPx: `${Math.round(drawW)}px`,
    heightPx: `${Math.round(drawH)}px`,
    posXPx: `${posX}px`,
    posYPx: `${Math.round(posY)}px`,
  };
}

/**
 * Render a crisp 2x HiDPI SVG data URI representing a S/A/B/C character card
 * (with circular portrait / transparent cutout / Morandi initials avatar, bold name,
 * high-contrast tier badge, single-line subtitle, top-right discrepancy micro-dot,
 * and unmistakable multi-layer selected ring).
 */
export function buildNodeCardSvgDataUri(
  node: CanvasNode,
  theme: CanvasTheme,
  options?: NodeCardRenderOptions,
): string {
  const card = getNodeCardSize(node.tier);
  const totalW = card.width + SVG_SHADOW_PAD * 2;
  const totalH = card.height + SVG_SHADOW_PAD * 2;
  const x = SVG_SHADOW_PAD;
  const y = SVG_SHADOW_PAD;

  const isTierS = node.tier === 'S';
  const isTierA = node.tier === 'A';
  const isSelected = Boolean(options?.selected);

  const surfaceColor = theme.cardSurface || theme.surface;
  const textColor = theme.text;
  const mutedColor = theme.mutedText || theme.line;
  const accentColor = theme.accent;

  const surfaceRgb = parseColorToRgb(surfaceColor) ?? { r: 250, g: 249, b: 247 };
  const textRgb = parseColorToRgb(textColor) ?? { r: 28, g: 30, b: 28 };
  const accentRgb = parseColorToRgb(accentColor) ?? { r: 78, g: 112, b: 92 };
  const borderStrongRgb = parseColorToRgb(theme.borderStrong || theme.line) ?? {
    r: 165,
    g: 166,
    b: 158,
  };
  const isDark = relativeLuminance(surfaceRgb) < 0.35;

  // Discrepancy / near-flip stay as compact top-right corner indicators; never coat the whole border coral.
  const cardFillColor = isSelected
    ? rgbToCss(mixRgb(accentRgb, surfaceRgb, isDark ? 0.22 : 0.1))
    : surfaceColor;
  const borderColor = isSelected
    ? accentColor
    : isTierS
      ? rgbToCss(mixRgb(accentRgb, borderStrongRgb, isDark ? 0.52 : 0.45))
      : isTierA
        ? theme.borderStrong || theme.line
        : theme.borderSubtle || theme.line;
  const strokeWidth = isSelected ? 3 : node.folded ? 2.2 : isTierS ? 1.6 : isTierA ? 1.25 : 1;
  const dashAttr = node.orphan ? ' stroke-dasharray="4 3"' : '';

  const shadowOpacity = isDark
    ? isSelected
      ? 0.52
      : 0.42
    : isSelected
      ? 0.22
      : isTierS
        ? 0.13
        : 0.08;
  const shadowColor = rgbToCss(
    mixRgb(isSelected ? accentRgb : surfaceRgb, textRgb, isDark ? 0.85 : isSelected ? 0.45 : 0.05),
  );

  // Circular avatar geometry
  const avatarR = card.avatarSize / 2;
  const avatarCx = x + (isTierS ? 14 : 12) + avatarR;
  const avatarCy = y + card.height / 2;
  const tone = deriveAvatarTonePair(node.id, theme);
  const avatarRingColor = isSelected ? accentColor : tone.border;
  const initial = escapeXml(extractInitialChar(node.label));

  // Right-side 2-row typography with hard >= 10px breathing room before the S/A/B badge
  const textX = avatarCx + avatarR + 10;
  const hasBadge = isTierS || isTierA || node.tier === 'B';
  const badgeW = 20;
  const badgeH = 16;
  const badgeX = x + card.width - badgeW - 8;
  const badgeY = y + 7;
  const nameFontSize = isTierS ? 13.5 : isTierA ? 13 : 12.5;
  const maxNamePx = hasBadge
    ? Math.max(40, badgeX - textX - 10)
    : Math.max(48, x + card.width - 12 - textX);
  const nameText = escapeXml(truncateByPixelWidth(node.label, maxNamePx, nameFontSize));
  const subtitleRaw = (options?.subtitle ?? node.subtitle ?? '').trim();
  const maxSubPx = Math.max(48, x + card.width - 12 - textX);
  const subtitleText = subtitleRaw
    ? escapeXml(truncateByPixelWidth(subtitleRaw, maxSubPx, 10.5))
    : '';
  const fontFamily = escapeXml(theme.font || 'sans-serif');
  const nameY = subtitleText ? y + card.height / 2 - 4 : y + card.height / 2 + 4.5;
  const subY = y + card.height / 2 + 13;

  // Compact high-contrast tier badge (S/A/B) + top-right alert micro-dot
  let badgeSvg = '';
  if (hasBadge) {
    const bw = badgeW;
    const bh = badgeH;
    const bx = badgeX;
    const by = badgeY;
    const whiteRgb: Rgb = { r: 255, g: 255, b: 255 };
    const inkRgb: Rgb = { r: 18, g: 20, b: 19 };
    let badgeBgRgb: Rgb;
    let badgeFgRgb: Rgb;
    if (isTierS || isSelected) {
      badgeBgRgb = accentRgb;
      const bestSolid =
        contrastRatio(whiteRgb, badgeBgRgb) >= contrastRatio(inkRgb, badgeBgRgb)
          ? whiteRgb
          : inkRgb;
      badgeFgRgb = bestSolid;
      if (contrastRatio(badgeFgRgb, badgeBgRgb) < 4.5) {
        badgeBgRgb = mixRgb(accentRgb, isDark ? whiteRgb : inkRgb, 0.72);
      }
    } else if (isTierA) {
      badgeBgRgb = mixRgb(accentRgb, surfaceRgb, isDark ? 0.34 : 0.16);
      badgeFgRgb = ensureReadableText(mixRgb(accentRgb, textRgb, 0.45), badgeBgRgb, textRgb);
    } else {
      badgeBgRgb = mixRgb(borderStrongRgb, surfaceRgb, isDark ? 0.28 : 0.16);
      badgeFgRgb = ensureReadableText(parseColorToRgb(mutedColor) ?? textRgb, badgeBgRgb, textRgb);
    }
    const badgeBorder =
      isTierS || isSelected
        ? ''
        : ` stroke="${escapeXml(rgbToCss(mixRgb(badgeFgRgb, badgeBgRgb, 0.3)))}" stroke-width="0.75"`;
    badgeSvg += `<rect x="${bx}" y="${by}" width="${bw}" height="${bh}" rx="4" fill="${escapeXml(rgbToCss(badgeBgRgb))}"${badgeBorder}/>`;
    badgeSvg += `<text x="${bx + bw / 2}" y="${by + 11.5}" text-anchor="middle" font-family="${fontFamily}" font-size="10" font-weight="700" fill="${escapeXml(rgbToCss(badgeFgRgb))}">${node.tier}</text>`;
  }

  if (node.nearFlip || node.hasDiscrepancy || node.hasActiveClock) {
    const dotColor = node.nearFlip
      ? theme.flipThreshold || accentColor
      : node.hasDiscrepancy
        ? theme.tension || accentColor
        : theme.undercurrent || accentColor;
    const dotCx = x + card.width - 3;
    const dotCy = y + 3;
    badgeSvg += `<circle cx="${dotCx}" cy="${dotCy}" r="4.2" fill="${escapeXml(dotColor)}" stroke="${escapeXml(cardFillColor)}" stroke-width="1.8"/>`;
  }

  const selectionRing = isSelected
    ? `<rect x="${x - 3.5}" y="${y - 3.5}" width="${card.width + 7}" height="${card.height + 7}" rx="${card.radius + 3.5}" fill="none" stroke="${escapeXml(accentColor)}" stroke-width="5" stroke-opacity="0.26"/>` +
      `<rect x="${x - 3}" y="${y - 3}" width="${card.width + 6}" height="${card.height + 6}" rx="${card.radius + 3}" fill="none" stroke="${escapeXml(accentColor)}" stroke-width="2" stroke-opacity="0.72"/>`
    : '';
  const leftBar =
    isSelected || isTierS
      ? `<rect x="${x + 1.5}" y="${y + 8}" width="${isSelected ? 4 : 3}" height="${card.height - 16}" rx="1.8" fill="${escapeXml(accentColor)}"/>`
      : '';

  const hasDataUriAvatar = Boolean(options?.avatarDataUri);
  const useCutoutMask = !hasDataUriAvatar && Boolean(options?.transparentAvatarCutout);
  const filterId = `s${isSelected ? '1' : '0'}`;

  let extraDefs = '';
  let avatarSvg = '';
  if (hasDataUriAvatar) {
    extraDefs = `<clipPath id="ac"><circle cx="${avatarCx}" cy="${avatarCy}" r="${avatarR}"/></clipPath>`;
    avatarSvg =
      `<image href="${escapeXml(options!.avatarDataUri!)}" x="${avatarCx - avatarR}" y="${avatarCy - avatarR}" width="${card.avatarSize}" height="${card.avatarSize}" preserveAspectRatio="xMidYMid slice" clip-path="url(#ac)"/>` +
      `<circle cx="${avatarCx}" cy="${avatarCy}" r="${avatarR}" fill="none" stroke="${escapeXml(avatarRingColor)}" stroke-width="${isSelected ? 1.5 : 1.1}"/>`;
  } else if (useCutoutMask) {
    extraDefs =
      `<mask id="mh">` +
      `<rect x="0" y="0" width="${totalW}" height="${totalH}" fill="rgb(255, 255, 255)"/>` +
      `<circle cx="${avatarCx}" cy="${avatarCy}" r="${avatarR}" fill="rgb(0, 0, 0)"/>` +
      `</mask>`;
    avatarSvg = `<circle cx="${avatarCx}" cy="${avatarCy}" r="${avatarR}" fill="none" stroke="${escapeXml(avatarRingColor)}" stroke-width="${isSelected ? 1.5 : 1.1}"/>`;
  } else {
    avatarSvg =
      `<circle cx="${avatarCx}" cy="${avatarCy}" r="${avatarR}" fill="${escapeXml(tone.bg)}" stroke="${escapeXml(avatarRingColor)}" stroke-width="${isSelected ? 1.5 : 1}"/>` +
      `<text x="${avatarCx}" y="${avatarCy + (isTierS ? 5.5 : 5)}" text-anchor="middle" font-family="${fontFamily}" font-size="${isTierS ? 15.5 : 14}" font-weight="600" fill="${escapeXml(tone.fg)}">${initial}</text>`;
  }

  const cardRectGroup =
    `<g filter="url(#${filterId})">` +
    `<rect x="${x}" y="${y}" width="${card.width}" height="${card.height}" rx="${card.radius}" fill="${escapeXml(cardFillColor)}" stroke="${escapeXml(borderColor)}" stroke-width="${strokeWidth}"${dashAttr}/>` +
    `</g>`;
  const maskedCardBody = useCutoutMask ? `<g mask="url(#mh)">${cardRectGroup}</g>` : cardRectGroup;

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${totalW * 2}" height="${totalH * 2}" viewBox="0 0 ${totalW} ${totalH}">` +
    `<defs><filter id="${filterId}" x="-12%" y="-20%" width="124%" height="150%">` +
    `<feDropShadow dx="0" dy="${isSelected ? 3 : 2}" stdDeviation="${isSelected ? 4 : 3}" flood-color="${shadowColor}" flood-opacity="${shadowOpacity}"/>` +
    `</filter>${extraDefs}</defs>` +
    selectionRing +
    maskedCardBody +
    leftBar +
    avatarSvg +
    `<text x="${textX}" y="${nameY}" font-family="${fontFamily}" font-size="${nameFontSize}" font-weight="700" fill="${escapeXml(textColor)}">${nameText}</text>` +
    (subtitleText
      ? `<text x="${textX}" y="${subY}" font-family="${fontFamily}" font-size="10.5" font-weight="400" fill="${escapeXml(mutedColor)}">${subtitleText}</text>`
      : '') +
    badgeSvg +
    `</svg>`;

  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
