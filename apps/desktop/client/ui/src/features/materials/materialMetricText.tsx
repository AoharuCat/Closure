import type { ReactNode } from 'react';
import { AnimatedMetric } from '../../shared/components/motion';

export function renderMaterialMetricText(
  t: (key: string, vars?: Record<string, string | number>) => string,
  key: string,
  metrics: Record<string, number>,
): Array<string | ReactNode> {
  const tokens: Record<string, string> = {};
  for (const k of Object.keys(metrics)) tokens[k] = `__M_${k}__`;
  const raw = t(key, tokens);
  const parts: Array<string | ReactNode> = [raw];
  for (const [k, val] of Object.entries(metrics)) {
    const marker = tokens[k];
    for (let i = 0; i < parts.length; i += 1) {
      const segment = parts[i];
      if (typeof segment !== 'string') continue;
      const idx = segment.indexOf(marker);
      if (idx < 0) continue;
      parts.splice(
        i,
        1,
        segment.slice(0, idx),
        <AnimatedMetric key={`${k}-${i}`} value={val} format={{ useGrouping: false }} />,
        segment.slice(idx + marker.length),
      );
      break;
    }
  }
  return parts;
}
