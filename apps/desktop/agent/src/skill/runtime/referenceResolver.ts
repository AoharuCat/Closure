import { readFile } from 'node:fs/promises';
import path from 'node:path';

export interface ResolvedReferencePayload {
  key: string;
  path: string;
  mode: 'full' | 'excerpt' | 'summary';
  content: string;
}

/** The host qualifies actual catalog containment or the original material
 * scope. These locators alone never grant access to a directory. */
export type ScopedSkillReferenceReader = (input: {
  readonly skillName: string;
  readonly skillDir: string;
  readonly referencePath: string;
}) => Promise<string>;

export interface LoadReferenceInput {
  skillDir: string;
  referencePath: string;
  mode: 'full' | 'excerpt' | 'summary';
  maxLines?: number;
  cache?: Map<string, ResolvedReferencePayload>;
  scoped?: { readonly skillName: string; readonly reader: ScopedSkillReferenceReader };
}

export function resolveReferencePath(skillDir: string, referencePath: string): string {
  return path.isAbsolute(referencePath) ? referencePath : path.join(skillDir, referencePath);
}

export async function loadReference(input: LoadReferenceInput): Promise<ResolvedReferencePayload> {
  const absolutePath = resolveReferencePath(input.skillDir, input.referencePath);
  const key = `${absolutePath}:${input.mode}:${input.maxLines ?? ''}`;
  // A scoped reader must run again even on a payload cache hit: native proof,
  // cancellation and actual bytes are current on each read.
  const cached = input.scoped ? undefined : input.cache?.get(key);
  if (cached) {
    return cached;
  }

  const raw = input.scoped
    ? await input.scoped.reader({
        skillName: input.scoped.skillName,
        skillDir: input.skillDir,
        referencePath: input.referencePath,
      })
    : await readFile(absolutePath, 'utf-8');
  const payload: ResolvedReferencePayload = {
    key,
    path: input.scoped ? input.referencePath : absolutePath,
    mode: input.mode,
    content: buildReferencePayload(raw, input.mode, input.maxLines),
  };
  const previous = input.scoped ? input.cache?.get(key) : undefined;
  if (
    previous &&
    previous.path === payload.path &&
    previous.mode === payload.mode &&
    previous.content === payload.content
  )
    return previous;
  input.cache?.set(key, payload);
  return payload;
}

function buildReferencePayload(
  raw: string,
  mode: 'full' | 'excerpt' | 'summary',
  maxLines = 3,
): string {
  if (mode === 'full') {
    return raw;
  }

  const lines = raw.split(/\r?\n/);
  const meaningfulLines = lines.filter((line) => line.trim().length > 0);
  if (mode === 'excerpt') {
    return meaningfulLines.slice(0, maxLines).join('\n');
  }

  return meaningfulLines.slice(0, Math.max(2, maxLines)).join('\n').trim();
}
