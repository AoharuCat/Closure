import type { LintProseDiagnosticsArtifact } from '../nodes/lint-node';

export const PROSE_DIAGNOSTICS_REVIEW_SUMMARY_MAX_CHARS = 1800;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function truncateLine(text: string, max: number): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  return compact.length <= max ? compact : `${compact.slice(0, max - 1)}…`;
}

function clampSummary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const suffix = '\n…（诊断摘要已按上限裁剪）';
  const cut = Math.max(80, maxChars - suffix.length);
  return `${text.slice(0, cut).trimEnd()}${suffix}`;
}

/**
 * Compress `lint_prose_diagnostics` (11-criteria Chinese anti-AI slop, 5-chapter style drift,
 * dialogue voice convergence, and decon anti-leak/anti-copy guard) into a dense <= 1,800-char
 * structured review brief for `multi-review-agent` and `standaloneChapterReview`.
 */
export function formatProseDiagnosticsForReview(
  rawDiagnostics: unknown,
  maxChars = PROSE_DIAGNOSTICS_REVIEW_SUMMARY_MAX_CHARS,
): string {
  if (!isRecord(rawDiagnostics)) return '';
  const diag = rawDiagnostics as Partial<LintProseDiagnosticsArtifact>;
  const hasAnySection =
    Boolean(diag.chineseAntiAiElevenCriteria) ||
    Boolean(diag.fiveChapterDrift) ||
    Boolean(diag.dialogueVoiceConvergence) ||
    Boolean(diag.deconOriginGuard);
  if (!hasAnySection) return '';

  const sections: string[] = [];

  // 1. Decon anti-leak & verbatim copy (highest priority — feeds auto_revise via source='lint')
  const decon = diag.deconOriginGuard;
  if (decon) {
    const deconLines: string[] = [];
    const leaks = Array.isArray(decon.properNounLeaks) ? decon.properNounLeaks : [];
    const copies = Array.isArray(decon.verbatimCopies) ? decon.verbatimCopies : [];
    const overlaps = (Array.isArray(decon.fiveGramOverlaps) ? decon.fiveGramOverlaps : []).filter(
      (h) => h.flagged,
    );
    if (leaks.length > 0) {
      const items = leaks
        .slice(0, 6)
        .map((l) => `「${l.term}」(${l.count}处/${l.paragraphIds.slice(0, 3).join(',')})`)
        .join('、');
      deconLines.push(
        `- [高危/auto_revise · closure-decon.proper-noun-leak] 疑似串入原书专名 ${leaks.length} 项：${items}（请判真标 source="lint" 由写手洗净为本书设定）。`,
      );
    }
    if (copies.length > 0) {
      const items = copies
        .slice(0, 4)
        .map(
          (c) =>
            `${c.paragraphId}「${truncateLine(c.matchedExcerpt, 28)}」(${c.charCount}字, 源:${truncateLine(c.sourceLabel, 24)})`,
        )
        .join('；');
      deconLines.push(
        `- [高危/auto_revise · closure-decon.verbatim-copy] 检出 >=18 字连续原句照搬 ${copies.length} 处：${items}（请判真标 source="lint" 改写句式）。`,
      );
    }
    if (overlaps.length > 0) {
      const items = overlaps
        .slice(0, 3)
        .map(
          (h) =>
            `${truncateLine(h.sourceLabel, 24)}(J=${h.jaccard},C=${h.containment},共享=${h.sharedShingleCount})`,
        )
        .join('、');
      deconLines.push(`- [软提醒 · 5-gram] 局部句式重合偏高：${items}。`);
    }
    if (deconLines.length > 0) {
      sections.push(`### 拆书防串戏与照搬检测\n${deconLines.join('\n')}`);
    }
  }

  // 2. 11 Chinese anti-AI criteria
  const antiAi = diag.chineseAntiAiElevenCriteria;
  if (antiAi && antiAi.checked && !antiAi.skipped) {
    const findings = Array.isArray(antiAi.findings) ? antiAi.findings : [];
    const lines: string[] = [];
    if (findings.length > 0) {
      lines.push(
        `- 命中 ${antiAi.matchedCriteriaCount}/11 项（共 ${findings.length} 处；句长变异系数 CV=${antiAi.clauseRhythm?.cv ?? 0}）：`,
      );
      for (const f of findings.slice(0, 6)) {
        lines.push(
          `  - [${f.paragraphId}] ${f.title}：「${truncateLine(f.evidenceSentence, 34)}」→ ${truncateLine(f.rewriteSuggestion, 36)}`,
        );
      }
      if (findings.length > 6) {
        lines.push(`  - （其余 ${findings.length - 6} 处已折叠）`);
      }
    } else if (antiAi.clauseRhythm?.uniformRhythmFlagged) {
      lines.push(`- 分句节奏偏均匀（CV=${antiAi.clauseRhythm.cv}），建议错开长短句呼吸。`);
    }
    if (lines.length > 0) {
      sections.push(`### 中文去 AI 味十一项预筛\n${lines.join('\n')}`);
    }
  }

  // 3. 5-chapter sliding-window style drift
  const drift = diag.fiveChapterDrift;
  if (drift && (drift.status === 'mild_drift' || drift.status === 'significant_drift')) {
    const label = drift.status === 'significant_drift' ? '显著漂移' : '轻度漂移';
    const warnText =
      Array.isArray(drift.warnings) && drift.warnings.length > 0
        ? drift.warnings
            .slice(0, 3)
            .map((w) => truncateLine(w, 60))
            .join('；')
        : `近 ${drift.chaptersEvaluated?.length ?? 0} 章综合漂移分 ${drift.driftScore}`;
    sections.push(
      `### 五章滑窗文风漂移\n- 状态：${label}（driftScore=${drift.driftScore}）：${warnText}`,
    );
  }

  // 4. Dialogue voice convergence
  const voice = diag.dialogueVoiceConvergence;
  if (voice && voice.checked) {
    const pairs = Array.isArray(voice.convergentPairs) ? voice.convergentPairs : [];
    if (pairs.length > 0 || voice.voiceConvergenceHint) {
      const pairSummary = pairs
        .slice(0, 3)
        .map((p) => `${p.speakerA}↔${p.speakerB}(${Math.round(p.convergenceScore * 100)}%)`)
        .join('、');
      const hint = voice.voiceConvergenceHint ? truncateLine(voice.voiceConvergenceHint, 90) : '';
      sections.push(
        `### 对白声线趋同预筛\n- 检出趋同角色对：${pairSummary || '见提示'}${hint ? `；${hint}` : ''}`,
      );
    }
  }

  if (sections.length === 0) {
    return '【0-LLM 文体与防串戏诊断摘要】11 条中文去 AI 味、5 章风格漂移、对白声线趋同与拆书防串戏均未检出异常。';
  }

  const full = `【0-LLM 文体与防串戏诊断摘要】\n${sections.join('\n')}`;
  return clampSummary(full, maxChars);
}
