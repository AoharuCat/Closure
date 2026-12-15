import { isPlainObject } from '../runBudget';

const SESSION_STATE_TRAILER_RE =
  /\n\n\[session state note — system-injected status, not user input\]\n<session_state readonly="true">\n(?:(?!<\/session_state>)[\s\S])*\n<\/session_state>$/;

const ROOT_INTERACTIVE_TOOL_IDS = new Set([
  'workbench_request_execution',
  'dispatch_researcher',
  'write_chapter',
  'ask_author',
]);

export function stripSessionStateTrailer(value: unknown): unknown {
  const stripStr = (text: string) => text.replace(SESSION_STATE_TRAILER_RE, '');
  if (typeof value === 'string') return stripStr(value);
  if (Array.isArray(value)) {
    return value.map((part) =>
      part &&
      typeof part === 'object' &&
      'type' in part &&
      (part as { type?: unknown }).type === 'text' &&
      typeof (part as { text?: unknown }).text === 'string'
        ? { ...part, text: stripStr((part as { text: string }).text) }
        : part,
    );
  }
  return value;
}

export function hasRootInteractiveDialogueTool(
  permissionMode: string | undefined,
  tools: readonly { readonly id: string }[],
): boolean {
  return (
    permissionMode !== 'readonly' && tools.some((tool) => ROOT_INTERACTIVE_TOOL_IDS.has(tool.id))
  );
}

export function extractResearchWriterEpisodeId(args: unknown): string | undefined {
  return isPlainObject(args) && typeof args.episodeId === 'string' && args.episodeId.trim()
    ? args.episodeId.trim()
    : undefined;
}

export function isSingleChapterFullTextReadCall(toolId: string, args: unknown): boolean {
  if (toolId !== 'read_chapters' || !isPlainObject(args)) return false;
  if (args.mode !== undefined && args.mode !== 'full_text') return false;
  if (args.episodeIds !== undefined) return false;
  if (typeof args.chapterId === 'string' && args.chapterId.trim().length > 0) {
    return args.chapterIds === undefined;
  }
  return (
    args.chapterId === undefined &&
    Array.isArray(args.chapterIds) &&
    args.chapterIds.length === 1 &&
    typeof args.chapterIds[0] === 'string' &&
    args.chapterIds[0].trim().length > 0
  );
}

export function isValidAtlasSyncChapterReadCall(
  toolId: string,
  args: unknown,
  members: readonly { readonly chapterId: string }[],
): boolean {
  if (!isPlainObject(args)) return false;
  if (toolId === 'chapter_read') {
    return (
      Object.keys(args).length === 1 &&
      members.some((member) => member.chapterId === args.chapterId)
    );
  }
  if (toolId === 'read_chapters') {
    return (
      (args.mode === undefined || args.mode === 'full_text') &&
      Object.keys(args).every((key) => key === 'mode' || key === 'chapterId') &&
      typeof args.chapterId === 'string' &&
      members.some((member) => member.chapterId === args.chapterId)
    );
  }
  return false;
}
