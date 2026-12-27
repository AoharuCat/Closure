import { Badge } from '../../shared/components/fluent';
import { isPreWriteReadinessToolResult } from './PreWriteReadinessToolCard';
import { isToolErrorOutput } from './toolMeta';

type ToolResult = { toolId?: string; toolName?: string; output?: string; metadata?: unknown };
type ChapterResultState = 'saved' | 'draft' | 'unverified' | 'refused' | 'history';

/** Displays a producer result; this projection never grants, applies or retries anything. */
export function chapterResultState(result: ToolResult): ChapterResultState | null {
  const metadata =
    result.metadata && typeof result.metadata === 'object' && !Array.isArray(result.metadata)
      ? (result.metadata as Record<string, unknown>)
      : undefined;
  if (
    typeof metadata?.type === 'string' &&
    [
      'field_patch',
      'passage',
      'setting_md_patch',
      'author_profile_patch',
      'chapter_review',
    ].includes(metadata.type)
  )
    return 'history';
  if ((result.toolName ?? result.toolId) !== 'write_chapter' || isToolErrorOutput(result.output))
    return null;
  if (isPreWriteReadinessToolResult(result.metadata)) return null;
  if (metadata?.type === 'workbench-chapter-draft') return 'draft';
  if (metadata?.type === 'workbench-chapter-refused') return 'refused';
  const disposition = metadata?.nativeLeafDisposition;
  if (
    metadata?.type === 'workbench-chapter-landed' &&
    metadata.applied === true &&
    typeof metadata.chapterId === 'string' &&
    metadata.chapterId.length > 0 &&
    disposition &&
    typeof disposition === 'object' &&
    !Array.isArray(disposition) &&
    (disposition as Record<string, unknown>).status === 'confirmed'
  )
    return 'saved';
  return 'unverified';
}

export function ChapterResultStatus({
  state,
  t,
}: {
  state: ChapterResultState | null;
  t: (key: string) => string;
}) {
  if (!state) return null;
  return (
    <Badge
      className="workbench-chapter-result"
      size="small"
      appearance="tint"
      color={
        state === 'saved'
          ? 'success'
          : state === 'unverified'
            ? 'warning'
            : state === 'refused'
              ? 'danger'
              : 'informative'
      }
    >
      {t(`workbench.chapterResult.${state}`)}
    </Badge>
  );
}
