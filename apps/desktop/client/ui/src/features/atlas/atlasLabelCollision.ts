export type LabelRect = { left: number; top: number; right: number; bottom: number };
export type PlacedAtlasLabel = { rawLabel: string; box: LabelRect };
export type PendingEdgePill = {
  text: string;
  conn: { label?: string; durationLabel?: string; selected?: boolean; hovered?: boolean };
  fromPt: { x: number; y: number };
  toPt: { x: number; y: number };
  mid: { x: number; y: number };
  w: number;
  color: string;
  stroke: string;
};

const DIRS = [0, 0, 0, -1, 0, 1, 1, 0, -1, 0, 0, -2, 0, 2, 1, -1, -1, -1, 1, 1, -1, 1];
const UNITS: Array<[RegExp, string]> = [
  [/^(?:min|mins|minute|minutes|分|分钟)$/, '(?:min(?:s|utes?)?|分钟|分)'],
  [/^(?:h|hr|hrs|hour|hours|小时|时)$/, '(?:h(?:rs?|ours?)?|小时|时)'],
  [/^(?:km|m|米|公里|千米)$/, '(?:km|公里|千米|m|米)'],
];
const overlaps = (a: LabelRect, b: LabelRect) =>
  a.left - 2 < b.right && a.right + 2 > b.left && a.top - 2 < b.bottom && a.bottom + 2 > b.top;
const distToRect = (px: number, py: number, r: LabelRect) => {
  const dx = px < r.left ? r.left - px : px > r.right ? px - r.right : 0;
  return Math.hypot(dx, py < r.top ? r.top - py : py > r.bottom ? py - r.bottom : 0);
};

function labelHasDuration(label: string, dur: string): boolean {
  const clean = dur.trim();
  if (!clean) return false;
  if (label.toLowerCase().includes(clean.toLowerCase())) return true;
  const m = /^(\d+(?:\.\d+)?)\s*([a-zA-Z\u4e00-\u9fff]+)?$/.exec(clean);
  const g = m && UNITS.find(([re]) => re.test((m[2] ?? '').toLowerCase()));
  return Boolean(
    g && new RegExp(`(?<!\\d)${m[1]!.replace('.', '\\.')}\\s*${g[1]}`, 'i').test(label),
  );
}

/** Merge route name and optional distance/duration text into a single compact capsule string. */
export function formatAtlasRouteLabel(label?: string, durationLabel?: string): string {
  const [a, b] = [label?.trim() ?? '', durationLabel?.trim() ?? ''];
  if (a && b && a !== b) return a.includes(b) ? a : b.includes(a) ? b : `${a} · ${b}`;
  return a || b;
}

/** Place a route capsule around (cx, anchorY) without overlapping occupied rects or viewport edges. */
export function placeRoutePillNonOverlapping(
  cx: number,
  anchorY: number,
  w: number,
  h: number,
  occupied: LabelRect[],
  vp?: { w: number; h: number } | null,
  allowFallback = true,
) {
  const [baseTop, sx, sy] = [anchorY - h - 2, w * 0.6 + 10, h + 4];
  for (let i = 0; i < DIRS.length; i += 2) {
    const [left, top] = [cx + DIRS[i]! * sx - w / 2, baseTop + DIRS[i + 1]! * sy];
    const r: LabelRect = { left, top, right: left + w, bottom: top + h };
    if (vp && (r.left < 2 || r.top < 2 || r.right > vp.w - 2 || r.bottom > vp.h - 2)) continue;
    if (!occupied.some((e) => overlaps(r, e))) {
      occupied.push(r);
      return { left, top, x: left + w / 2, y: top + h / 2 };
    }
  }
  if (!allowFallback) return null;
  const left = cx - w / 2;
  occupied.push({ left, top: baseTop, right: left + w, bottom: baseTop + h });
  return { left, top: baseTop, x: cx, y: baseTop + h / 2 };
}

/** Suppress duplicate duration pills along labeled routes and jointly avoid all occupied label boxes. */
export function resolveEdgePills(
  pending: readonly PendingEdgePill[],
  labels: readonly PlacedAtlasLabel[],
  occupied: readonly LabelRect[],
  opts: { vp: { w: number; h: number } | null; font: string; fill: string },
) {
  const taken = occupied.slice();
  const out = [];
  for (const p of pending) {
    const sel = Boolean(p.conn.selected || p.conn.hovered);
    const dur = p.conn.durationLabel?.trim() ?? '';
    const maxD = Math.max(88, Math.hypot(p.toPt.x - p.fromPt.x, p.toPt.y - p.fromPt.y) * 0.48);
    const isDup = (l: PlacedAtlasLabel) =>
      distToRect(p.mid.x, p.mid.y, l.box) <= maxD && labelHasDuration(l.rawLabel, dur);
    if (!sel && !p.conn.label?.trim() && dur && labels.some(isDup)) continue;
    const pos = placeRoutePillNonOverlapping(p.mid.x, p.mid.y, p.w, 18, taken, opts.vp, sel);
    if (!pos) continue;
    const pill = {
      left: pos.left,
      top: pos.top,
      width: p.w,
      height: 18,
      radius: 4,
      fill: opts.fill,
      stroke: p.stroke,
      alpha: 0.9,
    };
    const box = { left: pos.left, top: pos.top, right: pos.left + p.w, bottom: pos.top + 18 };
    out.push({
      box,
      draw: {
        text: p.text,
        x: pos.x,
        y: pos.y,
        font: opts.font,
        fillStyle: p.color,
        align: 'center' as const,
        baseline: 'middle' as const,
        pill,
      },
    });
  }
  return out;
}
