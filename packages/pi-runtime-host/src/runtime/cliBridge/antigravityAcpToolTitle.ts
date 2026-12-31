const ACP_MCP_TOOL_TITLE_PREFIX_RE =
  /^(?:(?:run|call|invoke|execute)\s+)?mcp_novel[_-]writing_(?:[0-9a-f]{6,}_)?([a-z][a-z0-9_]*)\b/i;

/**
 * Strips ACP MCP display wrapper prefixes like `Run mcp_novel_writing_<hash>_<tool>`
 * down to the canonical bare tool name while preserving arbitrary non-MCP titles.
 */
export function normalizeAcpToolCallTitle(raw: unknown): string | undefined {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return undefined;
  return ACP_MCP_TOOL_TITLE_PREFIX_RE.exec(trimmed)?.[1] ?? trimmed;
}
