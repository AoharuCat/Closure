import { describe, expect, it } from 'vitest';
import { compileCalendar } from '../../src/contracts/narrative-time/calendar';
import {
  calendarVersions,
  migrateTimeDocument,
  retainLegacyOrdinal,
  rollbackMigration,
  timeDocumentSchema,
} from '../../src/contracts/narrative-time/migration';
import type { MigrationRequest, TimeDocument } from '../../src/contracts/narrative-time/migration';
import { withinEnvelope } from '../../src/contracts/narrative-time/value';
import {
  documentCollectionLimits,
  documentEnvelope,
} from '../../src/contracts/narrative-time/limits';
import { anchor, date, domain, fixtureCalendar, ok } from './fixtures';

function fixture(): { document: TimeDocument; request: MigrationRequest } {
  const original = fixtureCalendar();
  const target = fixtureCalendar();
  target.revision = '2';
  target.segments[0].days = 3;
  return {
    document: {
      documentId: 'novel-time',
      projectId: domain.projectId,
      revision: '1',
      calendars: [original],
      anchors: [anchor('3000')],
      legacy: [
        {
          sceneId: 'scene-a',
          storyTime: 100,
          storyTimeLabel: '第三天夜晚',
          references: ['episode-2', 'event-original'],
        },
      ],
    },
    request: {
      migrationId: 'migration-1',
      baseRevision: '1',
      nextRevision: '2',
      from: { calendarId: original.calendarId, revision: original.revision },
      to: target,
      choices: [{ anchorId: 'scene-a:time', nextRevision: '2', mode: 'preserve-date' }],
    },
  };
}
describe('explicit in-memory version migration and rollback', () => {
  it('retains legacy order, label and references without interpreting dates', () => {
    const legacy = {
      sceneId: 'scene-a',
      storyTime: 100,
      storyTimeLabel: '第三天夜晚',
      references: ['event-1'],
    };
    const migrated = ok(
      retainLegacyOrdinal(legacy, { anchorId: 'scene-a:time', revision: '1', domain }),
    );
    expect(migrated.legacy).toEqual(legacy);
    expect(migrated.anchor.value.kind).toBe('unknown');
    expect(migrated.anchor.original).toEqual({
      text: '第三天夜晚',
      unit: 'story-ordinal',
      precision: 'ordinal',
    });
    expect(
      retainLegacyOrdinal({ ...legacy, storyTime: 1.5 }, { anchorId: 'a', revision: '1', domain }),
    ).toMatchObject({ code: 'invalid-input' });
  });
  it('preserves date explicitly while retaining complete old interpretation and JSON export', () => {
    const { document, request } = fixture();
    const snapshot = structuredClone(document);
    const receipt = ok(migrateTimeDocument(document, request));
    expect(receipt.before).toEqual(snapshot);
    expect(receipt.after.anchors[0].value).toMatchObject({ tick: '4000' });
    expect(receipt.after.anchors[0].original).toEqual(document.anchors[0].original);
    expect(receipt.after.legacy).toEqual(document.legacy);
    const versions = calendarVersions(receipt.after, 'four-suns');
    expect(versions.map((version) => version.revision)).toEqual(['1', '2']);
    expect(ok(ok(compileCalendar(versions[0])).fromTick('3000'))).toEqual(date('0', 'dusk'));
    expect(ok(ok(compileCalendar(versions[1])).fromTick('4000'))).toEqual(date('0', 'dusk'));
    expect(timeDocumentSchema.parse(JSON.parse(JSON.stringify(receipt.after)))).toEqual(
      receipt.after,
    );
    expect(document).toEqual(snapshot);
    expect(ok(rollbackMigration(receipt, receipt.after))).toEqual(snapshot);
    expect(rollbackMigration(receipt, { ...receipt.after, revision: '3' })).toMatchObject({
      code: 'conflict',
    });
  });
  it('retains old rules/anchor for keep-old and changes interpretation only by explicit coordinate choice', () => {
    const { document, request } = fixture();
    request.choices[0] = { anchorId: 'scene-a:time', mode: 'keep-old', nextRevision: '1' };
    expect(ok(migrateTimeDocument(document, request)).after.anchors[0]).toEqual(
      document.anchors[0],
    );
    request.choices[0] = {
      anchorId: 'scene-a:time',
      mode: 'preserve-coordinate',
      nextRevision: '2',
    };
    const receipt = ok(migrateTimeDocument(document, request));
    expect(receipt.after.anchors[0].value).toMatchObject({ tick: '3000' });
    expect(ok(ok(compileCalendar(request.to)).fromTick('3000'))).toEqual(date('0', 'leap'));
  });
  it('requires per-anchor choices and rejects stale/missing/duplicate revision choices', () => {
    const { document, request } = fixture();
    expect(migrateTimeDocument(document, { ...request, baseRevision: '0' })).toMatchObject({
      code: 'conflict',
    });
    expect(migrateTimeDocument(document, { ...request, choices: [] })).toMatchObject({
      code: 'invalid-input',
    });
    expect(
      migrateTimeDocument(document, {
        ...request,
        choices: [request.choices[0], request.choices[0]],
      }),
    ).toMatchObject({ code: 'invalid-input' });
    request.choices[0].nextRevision = '1';
    expect(migrateTimeDocument(document, request)).toMatchObject({ code: 'conflict' });
  });
  it('preserves unknown and single-point approximate semantics and refuses unproved uncertain ranges', () => {
    const { document, request } = fixture();
    document.anchors[0].value = { kind: 'unknown', reason: 'No date was stated' };
    expect(ok(migrateTimeDocument(document, request)).after.anchors[0].value).toEqual(
      document.anchors[0].value,
    );
    document.anchors[0].value = {
      kind: 'approximate',
      lower: '3000',
      upper: '6000',
      quantum: '100',
    };
    expect(migrateTimeDocument(document, request)).toMatchObject({ code: 'ambiguous' });
    document.anchors[0].value = {
      kind: 'approximate',
      lower: '3000',
      upper: '3000',
      quantum: '100',
    };
    expect(ok(migrateTimeDocument(document, request)).after.anchors[0].value).toEqual({
      kind: 'approximate',
      lower: '4000',
      upper: '4000',
      quantum: '100',
    });
  });
  it('rejects unsupported unit changes and missing leap segments atomically', () => {
    const { document, request } = fixture();
    const snapshot = structuredClone(document);
    request.to.ticksPerDay = '2000';
    expect(migrateTimeDocument(document, request)).toMatchObject({ code: 'unsupported' });
    request.to.ticksPerDay = '500';
    document.anchors[0].value = { kind: 'exact', tick: '3999', quantum: '1' };
    expect(migrateTimeDocument(document, request)).toMatchObject({ code: 'unsupported' });
    request.to.ticksPerDay = '1000';
    request.to.segments[2].days = 1;
    request.to.segments[2].leapDays = [];
    document.anchors[0].value = { kind: 'exact', tick: '6000', quantum: '1' };
    const changedSnapshot = structuredClone(document);
    expect(migrateTimeDocument(document, request)).toMatchObject({ code: 'invalid-date' });
    expect(document).toEqual(changedSnapshot);
    expect(snapshot.calendars[0].ticksPerDay).toBe('1000');
  });
  it('refuses cross-project transfer or coordinate reuse across domain revisions', () => {
    const { document, request } = fixture();
    request.to.domain.projectId = 'novel-b';
    expect(migrateTimeDocument(document, request)).toMatchObject({ code: 'incomparable' });
    request.to.domain.projectId = domain.projectId;
    request.to.domain.revision = '2';
    request.choices[0].mode = 'preserve-coordinate';
    expect(migrateTimeDocument(document, request)).toMatchObject({ code: 'incomparable' });
  });
  it.each(['unknown', 'approximate'] as const)(
    'checks coordinate-domain compatibility for %s anchors without endpoints',
    (kind) => {
      const { document, request } = fixture();
      document.anchors[0].value =
        kind === 'unknown' ? { kind, reason: 'No date stated' } : { kind, quantum: '1' };
      request.to.domain.revision = '2';
      request.choices[0].mode = 'preserve-coordinate';
      const before = structuredClone(document);
      expect(migrateTimeDocument(document, request)).toMatchObject({
        ok: false,
        code: 'incomparable',
      });
      expect(document).toEqual(before);
    },
  );
  it('rejects generated documents above the admission envelope before returning an unusable receipt', () => {
    const largeCalendar = (calendarId: string, count: number) => ({
      ...fixtureCalendar(),
      calendarId,
      cycleYears: 400,
      eras: [],
      units: [],
      ticksPerDay: '1',
      segments: Array.from({ length: count }, (_, index) => ({
        segmentId: `month-${index}`,
        label: `Month ${index}`,
        kind: 'month' as const,
        days: 1,
        outsideWeek: false,
        leapDays: Array.from({ length: 8 }, () => ({
          days: 1,
          occurs: { period: 400, residues: Array.from({ length: 400 }, (_, residue) => residue) },
        })),
      })),
    });
    const { document, request } = fixture();
    // 13-segment calendars stay under compileCalendar's own protected 50000-node budget;
    // eleven retained plus the appended target cross the shared 500000-node document budget.
    document.calendars = [
      'four-suns',
      ...Array.from({ length: 10 }, (_, index) => `retained-${index}`),
    ].map((id) => largeCalendar(id, 13));
    document.anchors[0].value = { kind: 'unknown', reason: 'No date stated' };
    request.to = { ...largeCalendar('four-suns', 13), revision: '2' };
    request.choices[0] = { anchorId: 'scene-a:time', mode: 'keep-old', nextRevision: '1' };
    expect(
      withinEnvelope(
        document,
        documentEnvelope.maxNodes,
        documentEnvelope.maxCharacters,
        documentCollectionLimits,
      ),
    ).toBe(true);
    expect(
      withinEnvelope(
        request,
        documentEnvelope.maxNodes,
        documentEnvelope.maxCharacters,
        documentCollectionLimits,
      ),
    ).toBe(true);
    for (const calendar of [...document.calendars, request.to])
      expect(compileCalendar(calendar).ok).toBe(true);
    const before = structuredClone(document);
    expect(migrateTimeDocument(document, request)).toMatchObject({ ok: false, code: 'range' });
    expect(document).toEqual(before);
  });
});

describe('Closure review CR39 CR40 conservative date-preserving range migration', () => {
  function triad() {
    const { document, request } = fixture();
    const source = {
      ...fixtureCalendar(),
      cycleYears: 1,
      ticksPerDay: '1',
      units: [],
      eras: [],
      segments: ['A', 'B', 'C'].map((segmentId) => ({
        segmentId,
        label: segmentId,
        kind: 'month' as const,
        days: 1,
        outsideWeek: false,
        leapDays: [],
      })),
    };
    document.calendars = [source];
    document.anchors[0].value = { kind: 'approximate', lower: '0', upper: '2', quantum: '1' };
    request.to = { ...structuredClone(source), revision: '2' };
    return { document, request };
  }
  it('refuses a reordered interior possibility rather than narrowing it away', () => {
    const { document, request } = triad();
    request.to.segments = [request.to.segments[1], request.to.segments[0], request.to.segments[2]];
    const before = structuredClone({ document, request });
    expect(migrateTimeDocument(document, request)).toMatchObject({ ok: false, code: 'ambiguous' });
    expect({ document, request }).toEqual(before);
  });
  it('refuses an undefined removed interior even though both endpoints can convert', () => {
    const { document, request } = triad();
    request.to.segments.splice(1, 1);
    expect(migrateTimeDocument(document, request)).toMatchObject({ ok: false, code: 'ambiguous' });
  });
  it('keeps single-point and date-rule identity migrations valid without changing their certainty', () => {
    const { document, request } = triad();
    expect(ok(migrateTimeDocument(document, request)).after.anchors[0].value).toEqual(
      document.anchors[0].value,
    );
    request.to.segments = [request.to.segments[1], request.to.segments[0], request.to.segments[2]];
    document.anchors[0].value = { kind: 'approximate', lower: '1', upper: '1', quantum: '1' };
    expect(ok(migrateTimeDocument(document, request)).after.anchors[0].value).toEqual({
      kind: 'approximate',
      lower: '0',
      upper: '0',
      quantum: '1',
    });
    document.anchors[0].value = { kind: 'unknown', reason: 'Not dated' };
    expect(ok(migrateTimeDocument(document, request)).after.anchors[0].value).toEqual(
      document.anchors[0].value,
    );
  });
  it('refuses partial and huge nonidentity ranges while retaining identity and coordinate choices', () => {
    const { document, request } = triad();
    document.anchors[0].value = { kind: 'approximate', quantum: '1' };
    expect(ok(migrateTimeDocument(document, request)).after.anchors[0].value).toEqual(
      document.anchors[0].value,
    );
    request.to.segments.reverse();
    expect(migrateTimeDocument(document, request)).toMatchObject({ code: 'ambiguous' });
    request.choices[0].mode = 'preserve-coordinate';
    expect(ok(migrateTimeDocument(document, request)).after.anchors[0].value).toEqual(
      document.anchors[0].value,
    );
    request.choices[0].mode = 'preserve-date';
    document.anchors[0].value = {
      kind: 'approximate',
      lower: '-2999999997',
      upper: '2999999999',
      quantum: '1',
    };
    expect(migrateTimeDocument(document, request)).toMatchObject({ code: 'ambiguous' });
  });
});

describe('Closure review CR45 document-bound rollback', () => {
  it('requires a real current document and rejects the obsolete revision-string API', () => {
    const { document, request } = fixture();
    const receipt = ok(migrateTimeDocument(document, request));
    const current = structuredClone(receipt.after);
    expect(rollbackMigration(receipt, '2')).toMatchObject({ code: 'invalid-input' });
    expect(ok(rollbackMigration(receipt, current))).toEqual(document);
    expect(current).toEqual(receipt.after);
  });
  it('rejects cross-document/cross-project and changed revision or same-revision content baselines', () => {
    const { document, request } = fixture();
    const receipt = ok(migrateTimeDocument(document, request));
    expect(
      rollbackMigration(receipt, { ...receipt.after, documentId: 'other-document' }),
    ).toMatchObject({ code: 'conflict' });
    const otherProject = structuredClone(receipt.after);
    otherProject.projectId = 'novel-b';
    for (const calendar of otherProject.calendars) calendar.domain.projectId = 'novel-b';
    for (const value of otherProject.anchors) value.domain.projectId = 'novel-b';
    expect(rollbackMigration(receipt, otherProject)).toMatchObject({ code: 'conflict' });
    expect(rollbackMigration(receipt, { ...receipt.after, revision: '3' })).toMatchObject({
      code: 'conflict',
    });
    const changed = structuredClone(receipt.after);
    changed.anchors[0].original.text = 'Changed without a revision';
    expect(rollbackMigration(receipt, changed)).toMatchObject({ code: 'conflict' });
  });
  it('rejects incoherent before/after receipt identities before rollback', () => {
    const { document, request } = fixture();
    const receipt = ok(migrateTimeDocument(document, request));
    const changedDocument = structuredClone(receipt);
    changedDocument.before.documentId = 'other';
    expect(rollbackMigration(changedDocument, changedDocument.after)).toMatchObject({
      code: 'invalid-input',
    });
    const changedProject = structuredClone(receipt);
    changedProject.before.projectId = 'other-project';
    expect(rollbackMigration(changedProject, changedProject.after)).toMatchObject({
      code: 'invalid-input',
    });
    const noVersionChange = structuredClone(receipt);
    noVersionChange.before.revision = noVersionChange.after.revision;
    expect(rollbackMigration(noVersionChange, noVersionChange.after)).toMatchObject({
      code: 'invalid-input',
    });
  });
});
