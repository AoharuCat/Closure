/**
 * Single-source terminal unresumable chapter chain checkpoint error patterns.
 * Zero external dependencies — safe for both Node (shell/agent) and renderer (`browser-index`) bundles.
 */
export const TERMINAL_UNRESUMABLE_CHAPTER_ERROR_RE =
  /(?:native-enhanced-chapter-original-mismatch|native-research-writer-original-mismatch|native-one-shot-original-[a-z-]*mismatch|native-one-shot-original-live-record-corrupt|native-chapter-checkpoint-[a-z0-9-]*|native-chapter-author-|read-context-checkpoint-scope-(?:changed|unavailable)|admission-authority\s*\(|chapter_chain_terminal_error|acp-spike-terminal-with-pending-tool|(?<![a-z0-9_-])turn-assignment-conflict(?![a-z0-9_-]))/i;

/**
 * Returns true when an error message string matches a fatal, non-resumable chapter checkpoint error.
 */
export function isTerminalUnresumableChapterErrorMessage(message: unknown): boolean {
  return typeof message === 'string' && TERMINAL_UNRESUMABLE_CHAPTER_ERROR_RE.test(message);
}
