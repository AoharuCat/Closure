export interface CharDiffSegment {
  op: 'equal' | 'delete' | 'insert';
  text: string;
}

/**
 * Unicode code-point Longest Common Subsequence (LCS) character diff.
 * Coalesces consecutive operations into clean equal / delete / insert spans.
 */
export function computeCharLcsDiff(before: string, after: string): CharDiffSegment[] {
  const a = Array.from(before);
  const b = Array.from(after);
  const m = a.length;
  const n = b.length;

  if (m === 0 && n === 0) return [];
  if (m === 0) return [{ op: 'insert', text: after }];
  if (n === 0) return [{ op: 'delete', text: before }];

  // Guard pathological huge spans (> 600 chars) with prefix/suffix trim + middle fallback
  if (m * n > 360_000) {
    let pre = 0;
    while (pre < m && pre < n && a[pre] === b[pre]) pre += 1;
    let suf = 0;
    while (suf < m - pre && suf < n - pre && a[m - 1 - suf] === b[n - 1 - suf]) suf += 1;
    const out: CharDiffSegment[] = [];
    if (pre > 0) out.push({ op: 'equal', text: a.slice(0, pre).join('') });
    const delMid = a.slice(pre, m - suf).join('');
    const insMid = b.slice(pre, n - suf).join('');
    if (delMid) out.push({ op: 'delete', text: delMid });
    if (insMid) out.push({ op: 'insert', text: insMid });
    if (suf > 0) out.push({ op: 'equal', text: a.slice(m - suf).join('') });
    return out;
  }

  const dp = new Uint16Array((m + 1) * (n + 1));
  const width = n + 1;
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      if (a[i] === b[j]) {
        dp[i * width + j] = dp[(i + 1) * width + (j + 1)]! + 1;
      } else {
        const down = dp[(i + 1) * width + j]!;
        const right = dp[i * width + (j + 1)]!;
        dp[i * width + j] = down >= right ? down : right;
      }
    }
  }

  const rawOps: CharDiffSegment[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      rawOps.push({ op: 'equal', text: a[i]! });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * width + j]! >= dp[i * width + (j + 1)]!) {
      rawOps.push({ op: 'delete', text: a[i]! });
      i += 1;
    } else {
      rawOps.push({ op: 'insert', text: b[j]! });
      j += 1;
    }
  }
  while (i < m) {
    rawOps.push({ op: 'delete', text: a[i]! });
    i += 1;
  }
  while (j < n) {
    rawOps.push({ op: 'insert', text: b[j]! });
    j += 1;
  }

  const merged: CharDiffSegment[] = [];
  for (const seg of rawOps) {
    const last = merged[merged.length - 1];
    if (last && last.op === seg.op) {
      last.text += seg.text;
    } else {
      merged.push({ ...seg });
    }
  }
  return merged;
}
