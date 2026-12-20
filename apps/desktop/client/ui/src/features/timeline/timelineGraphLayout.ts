import type { GitCommitEntry } from '@closure/shared-contracts';

export type GraphLine =
  | { fromCol: number; toCol: number; type: 'straight'; span: 'full' | 'top' | 'bottom' }
  | { fromCol: number; toCol: number; type: 'merge' | 'fork' };

export type GraphNode = {
  commit: GitCommitEntry;
  col: number;
  lines: GraphLine[];
};

export function computeGraph(commits: GitCommitEntry[]): GraphNode[] {
  if (commits.length === 0) return [];

  const activeCols: (string | null)[] = [];
  const result: GraphNode[] = [];

  function findCol(oid: string): number {
    return activeCols.indexOf(oid);
  }

  function allocCol(): number {
    const idx = activeCols.indexOf(null);
    if (idx >= 0) return idx;
    activeCols.push(null);
    return activeCols.length - 1;
  }

  for (const commit of commits) {
    let col = findCol(commit.oid);
    const hadIncoming = col !== -1;
    if (!hadIncoming) {
      col = allocCol();
      activeCols[col] = commit.oid;
    }

    const lines: GraphLine[] = [];

    for (let c = 0; c < activeCols.length; c++) {
      if (c !== col && activeCols[c] === commit.oid) {
        lines.push({ fromCol: c, toCol: col, type: 'fork' });
        activeCols[c] = null;
      }
    }

    const passThroughCols: number[] = [];
    for (let c = 0; c < activeCols.length; c++) {
      if (c !== col && activeCols[c] !== null) {
        passThroughCols.push(c);
      }
    }

    if (commit.parents.length > 0) {
      activeCols[col] = commit.parents[0];
      lines.push({
        fromCol: col,
        toCol: col,
        type: 'straight',
        span: hadIncoming ? 'full' : 'bottom',
      });
    } else {
      activeCols[col] = null;
      if (hadIncoming) {
        lines.push({ fromCol: col, toCol: col, type: 'straight', span: 'top' });
      }
    }

    for (let i = 1; i < commit.parents.length; i++) {
      const parentOid = commit.parents[i];
      let parentCol = findCol(parentOid);
      if (parentCol === -1) {
        parentCol = allocCol();
        activeCols[parentCol] = parentOid;
      }
      if (parentCol !== col) {
        lines.push({ fromCol: parentCol, toCol: col, type: 'merge' });
      }
    }

    for (const c of passThroughCols) {
      lines.push({ fromCol: c, toCol: c, type: 'straight', span: 'full' });
    }

    result.push({ commit, col, lines });
  }

  return result;
}
