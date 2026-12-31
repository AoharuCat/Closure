/** Pure volume chapter allocation helper used by OverviewPage. */
export function allocateVolumeChapters(
  count: number,
  totalTarget: number,
  mode: 'even' | 'ascending' | 'three_act',
): number[] {
  if (count <= 0) return [];
  const target = totalTarget > 0 ? Math.round(totalTarget) : Math.max(count * 30, 90);
  if (count === 1) return [target];

  if (mode === 'even') {
    const base = Math.floor(target / count);
    const remainder = target - base * count;
    return Array.from({ length: count }, (_, i) => base + (i < remainder ? 1 : 0));
  }

  if (mode === 'ascending') {
    const weights = Array.from({ length: count }, (_, i) => i + 2);
    const weightSum = weights.reduce((s, w) => s + w, 0);
    const raw = weights.map((w) => Math.max(1, Math.floor((target * w) / weightSum)));
    let diff = target - raw.reduce((s, v) => s + v, 0);
    let idx = count - 1;
    while (diff > 0) {
      raw[idx] += 1;
      diff -= 1;
      idx = idx > 0 ? idx - 1 : count - 1;
    }
    return raw;
  }

  // three_act
  if (count === 2) {
    const first = Math.max(1, Math.round(target * 0.35));
    return [first, Math.max(1, target - first)];
  }
  if (count === 3) {
    const act1 = Math.max(1, Math.round(target * 0.2));
    const act3 = Math.max(1, Math.round(target * 0.25));
    return [act1, Math.max(1, target - act1 - act3), act3];
  }
  const opening = Math.max(1, Math.round(target * 0.18));
  const finale = Math.max(1, Math.round(target * 0.22));
  const middleTotal = Math.max(count - 2, target - opening - finale);
  return [opening, ...allocateVolumeChapters(count - 2, middleTotal, 'even'), finale];
}
