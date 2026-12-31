import { useEffect, useState, type KeyboardEvent, type ReactElement } from 'react';
import type {
  InfoReleaseEntry,
  ManipulationAction,
  ManipulationMode,
} from '@closure/shared-contracts/renderer';
import {
  Button,
  Field,
  FluentIcon,
  Input,
  Select,
  Textarea,
} from '../../../shared/components/fluent';

export const INFO_MODES: readonly ManipulationMode[] = [
  'protagonist_advantage',
  'reveal_first',
  'sustain_unknown',
  'method_foreseen',
  'omniscient_coincidence',
  'subjective_mislead',
];

const LAMP_TRUTH: Readonly<Record<ManipulationMode, readonly [boolean, boolean, boolean]>> = {
  protagonist_advantage: [true, true, false],
  reveal_first: [true, false, true],
  sustain_unknown: [false, false, true],
  method_foreseen: [false, true, false],
  omniscient_coincidence: [true, false, false],
  subjective_mislead: [false, true, true],
};

const DEFAULT_ACTIONS: Readonly<Record<ManipulationMode, ManipulationAction[]>> = {
  protagonist_advantage: ['dramatic_irony'],
  reveal_first: ['plant'],
  sustain_unknown: ['withhold'],
  method_foreseen: ['withhold', 'dramatic_irony'],
  omniscient_coincidence: ['plant', 'dramatic_irony'],
  subjective_mislead: ['withhold', 'plant'],
};

const splitLines = (raw: string): string[] =>
  raw
    .split(/[\n,，；;]+/)
    .map((s) => s.trim())
    .filter(Boolean);

export const sanitizeAnchorRef = (ref: string): string =>
  ref.startsWith('episode:') ? `chapter-plan:${ref.slice('episode:'.length)}` : ref;

export interface AnchorOption {
  value: string;
  label: string;
  episodeId?: string;
}

export interface InfoReleaseEntryCardProps {
  entry: InfoReleaseEntry;
  isEditing: boolean;
  isSceneAnchor: boolean;
  anchorDisplay: string;
  anchorOptions: { scenes: AnchorOption[]; chapters: AnchorOption[]; all: AnchorOption[] };
  sceneEpisodeById: ReadonlyMap<string, string | undefined>;
  modeLabel: (m: ManipulationMode) => string;
  tOr: (k: string, f: string, v?: Record<string, string | number>) => string;
  onToggleEdit: () => void;
  onSelectScene: (sceneId: string) => void;
  onCommit: (next: InfoReleaseEntry) => void;
  onDelete: () => void;
}

export function InfoReleaseEntryCard({
  entry,
  isEditing,
  isSceneAnchor,
  anchorDisplay,
  anchorOptions,
  sceneEpisodeById,
  modeLabel,
  tOr,
  onToggleEdit,
  onSelectScene,
  onCommit,
  onDelete,
}: InfoReleaseEntryCardProps): ReactElement {
  const mode = entry.directive?.mode ?? 'protagonist_advantage';
  const [rKnow, pKnow, oKnow] = LAMP_TRUTH[mode];
  const safeRef = sanitizeAnchorRef(entry.sceneRef);
  const baseDirective = (nextMode: ManipulationMode = mode) => ({
    mode: nextMode,
    actions: entry.directive?.actions?.length ? entry.directive.actions : DEFAULT_ACTIONS[nextMode],
    ...(entry.directive?.target ? { target: entry.directive.target } : {}),
    ...(entry.directive?.forbiddenMoves ? { forbiddenMoves: entry.directive.forbiddenMoves } : {}),
  });

  const [targetDraft, setTargetDraft] = useState(entry.directive?.target ?? '');
  const [revealDraft, setRevealDraft] = useState((entry.reveal ?? []).join('，'));
  const [withholdDraft, setWithholdDraft] = useState((entry.withhold ?? []).join('，'));
  const [ironyDraft, setIronyDraft] = useState((entry.dramaticIrony ?? []).join('，'));
  const [forbiddenDraft, setForbiddenDraft] = useState(
    (entry.directive?.forbiddenMoves ?? []).join('，'),
  );
  const [notesDraft, setNotesDraft] = useState(entry.notes ?? '');

  useEffect(
    () => setTargetDraft(entry.directive?.target ?? ''),
    [entry.id, entry.directive?.target],
  );
  useEffect(() => setRevealDraft((entry.reveal ?? []).join('，')), [entry.id, entry.reveal]);
  useEffect(() => setWithholdDraft((entry.withhold ?? []).join('，')), [entry.id, entry.withhold]);
  useEffect(
    () => setIronyDraft((entry.dramaticIrony ?? []).join('，')),
    [entry.id, entry.dramaticIrony],
  );
  useEffect(
    () => setForbiddenDraft((entry.directive?.forbiddenMoves ?? []).join('，')),
    [entry.id, entry.directive?.forbiddenMoves],
  );
  useEffect(() => setNotesDraft(entry.notes ?? ''), [entry.id, entry.notes]);

  const commitOnEnter = (fn: () => void) => (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      fn();
    }
  };
  const commitTarget = () => {
    const dir = baseDirective(mode);
    const trimmed = targetDraft.trim();
    if (trimmed) dir.target = trimmed;
    else delete dir.target;
    onCommit({ ...entry, directive: dir });
  };
  const commitReveal = () => onCommit({ ...entry, reveal: splitLines(revealDraft) });
  const commitWithhold = () => onCommit({ ...entry, withhold: splitLines(withholdDraft) });
  const commitIrony = () => onCommit({ ...entry, dramaticIrony: splitLines(ironyDraft) });
  const commitForbidden = () =>
    onCommit({
      ...entry,
      directive: { ...baseDirective(mode), forbiddenMoves: splitLines(forbiddenDraft) },
    });
  const commitNotes = () => {
    const next: InfoReleaseEntry = { ...entry };
    if (notesDraft.trim()) next.notes = notesDraft;
    else delete next.notes;
    onCommit(next);
  };

  return (
    <article
      className={`infogap-card${isEditing ? ' is-editing' : ''}`}
      data-infogap-entry={entry.id}
    >
      <div className="infogap-card__head">
        <div className="infogap-card__meta">
          <span className="infogap-mode-chip">{modeLabel(mode)}</span>
          <span className="infogap-lamps">
            <span className={`infogap-lamp infogap-lamp--${rKnow ? 'know' : 'blind'}`}>
              {rKnow
                ? tOr('structure.v3.lampReaderKnow', '读知')
                : tOr('structure.v3.lampReaderBlind', '读盲')}
            </span>
            <span className={`infogap-lamp infogap-lamp--${pKnow ? 'know' : 'blind'}`}>
              {pKnow
                ? tOr('structure.v3.lampProtagKnow', '主知')
                : tOr('structure.v3.lampProtagBlind', '主盲')}
            </span>
            <span className={`infogap-lamp infogap-lamp--${oKnow ? 'know' : 'blind'}`}>
              {oKnow
                ? tOr('structure.v3.lampOtherKnow', '他知')
                : tOr('structure.v3.lampOtherBlind', '他盲')}
            </span>
          </span>
          {isSceneAnchor ? (
            <Button size="small" appearance="subtle" onClick={() => onSelectScene(safeRef)}>
              {anchorDisplay}
            </Button>
          ) : (
            <span className="ep-tag">{anchorDisplay}</span>
          )}
          {entry.directive?.target && <span className="ep-tag">{entry.directive.target}</span>}
        </div>
        <div className="flow-wb-banner__legend">
          <Button
            size="small"
            appearance="subtle"
            aria-expanded={isEditing}
            data-testid={`infogap-edit-${entry.id}`}
            icon={<FluentIcon name="edit" width={14} height={14} />}
            onClick={onToggleEdit}
          >
            {tOr('structure.v3.edit', '编辑')}
          </Button>
          <Button
            size="small"
            appearance="subtle"
            aria-label={tOr('structure.v3.deleteEntry', '删除条目')}
            icon={<FluentIcon name="delete" width={14} height={14} />}
            onClick={onDelete}
          />
        </div>
      </div>

      {entry.reveal?.length ? (
        <div className="infogap-row-text">
          <strong>{tOr('structure.v3.revealLabel', '透露：')}</strong>
          {entry.reveal.join('；')}
        </div>
      ) : null}
      {entry.withhold?.length ? (
        <div className="infogap-row-text">
          <strong>{tOr('structure.v3.withholdLabel', '隐瞒：')}</strong>
          {entry.withhold.join('；')}
        </div>
      ) : null}
      {entry.dramaticIrony?.length ? (
        <div className="infogap-row-text">
          <strong>{tOr('structure.v3.ironyLabel', '反讽张力：')}</strong>
          {entry.dramaticIrony.join('；')}
        </div>
      ) : null}
      {entry.directive?.forbiddenMoves?.length ? (
        <div className="infogap-forbid">
          <strong>{tOr('structure.v3.forbiddenLabel', '禁止提前剧透：')}</strong>
          {entry.directive.forbiddenMoves.join('；')}
        </div>
      ) : null}
      {entry.notes ? <div className="infogap-row-text">{entry.notes}</div> : null}

      {isEditing && (
        <div className="infogap-edit-grid" data-testid={`infogap-editor-${entry.id}`}>
          <Field label={tOr('structure.v3.anchorLabel', '绑定锚点')}>
            <Select
              size="small"
              value={safeRef}
              onChange={(e) => {
                const nextRef = e.target.value;
                const epId = nextRef.startsWith('chapter-plan:')
                  ? nextRef.slice('chapter-plan:'.length)
                  : sceneEpisodeById.get(nextRef);
                const nextEntry: InfoReleaseEntry = { ...entry, sceneRef: nextRef };
                if (epId) nextEntry.episodeId = epId;
                else delete nextEntry.episodeId;
                onCommit(nextEntry);
              }}
            >
              {!anchorOptions.all.some((o) => o.value === safeRef) && (
                <option value={safeRef}>{safeRef}</option>
              )}
              {anchorOptions.scenes.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
              {anchorOptions.chapters.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={tOr('structure.v3.modeLabel', '操控模式')}>
            <Select
              size="small"
              value={mode}
              onChange={(e) =>
                onCommit({ ...entry, directive: baseDirective(e.target.value as ManipulationMode) })
              }
            >
              {INFO_MODES.map((m) => (
                <option key={m} value={m}>
                  {modeLabel(m)}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={tOr('structure.v3.targetLabel', '核心秘密/信息标的')}>
            <Input
              size="small"
              value={targetDraft}
              data-testid={`infogap-target-${entry.id}`}
              onChange={(_, d) => setTargetDraft(d.value)}
              onBlur={commitTarget}
              onKeyDown={commitOnEnter(commitTarget)}
            />
          </Field>
          <Field label={tOr('structure.v3.revealInputLabel', '计划透露（逗号或换行分隔）')}>
            <Input
              size="small"
              value={revealDraft}
              data-testid={`infogap-reveal-${entry.id}`}
              onChange={(_, d) => setRevealDraft(d.value)}
              onBlur={commitReveal}
              onKeyDown={commitOnEnter(commitReveal)}
            />
          </Field>
          <Field label={tOr('structure.v3.withholdInputLabel', '计划隐瞒（逗号或换行分隔）')}>
            <Input
              size="small"
              value={withholdDraft}
              data-testid={`infogap-withhold-${entry.id}`}
              onChange={(_, d) => setWithholdDraft(d.value)}
              onBlur={commitWithhold}
              onKeyDown={commitOnEnter(commitWithhold)}
            />
          </Field>
          <Field label={tOr('structure.v3.ironyInputLabel', '戏剧反讽（逗号或换行分隔）')}>
            <Input
              size="small"
              value={ironyDraft}
              data-testid={`infogap-irony-${entry.id}`}
              onChange={(_, d) => setIronyDraft(d.value)}
              onBlur={commitIrony}
              onKeyDown={commitOnEnter(commitIrony)}
            />
          </Field>
          <Field
            className="infogap-edit-grid__full"
            label={tOr('structure.v3.forbiddenInputLabel', '禁止提前剧透红线')}
          >
            <Input
              size="small"
              value={forbiddenDraft}
              data-testid={`infogap-forbidden-${entry.id}`}
              onChange={(_, d) => setForbiddenDraft(d.value)}
              onBlur={commitForbidden}
              onKeyDown={commitOnEnter(commitForbidden)}
            />
          </Field>
          <Field
            className="infogap-edit-grid__full"
            label={tOr('structure.v3.notesLabel', '补充备注')}
          >
            <Textarea
              size="small"
              rows={2}
              value={notesDraft}
              onChange={(_, d) => setNotesDraft(d.value)}
              onBlur={commitNotes}
            />
          </Field>
        </div>
      )}
    </article>
  );
}
