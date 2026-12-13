import { describe, expect, it } from 'vitest';
import {
  durationTicks,
  elapsedTicks,
  shiftAnchor,
} from '../../src/contracts/narrative-time/arithmetic';
import { compileCalendar } from '../../src/contracts/narrative-time/calendar';
import { solveConstraints } from '../../src/contracts/narrative-time/constraints';
import { domainMappingSchema, mapCoordinate } from '../../src/contracts/narrative-time/mapping';
import {
  migrateTimeDocument,
  timeDocumentSchema,
} from '../../src/contracts/narrative-time/migration';
import {
  positiveIntegerSchema,
  temporalAnchorSchema,
  withinEnvelope,
} from '../../src/contracts/narrative-time/value';
import { wholeWorkCapacity } from '../../src/contracts/narrative-time/limits';
import { anchor, domain, fixtureCalendar, ok } from './fixtures';

describe('bounded input and exact output contracts', () => {
  const calendar = ok(compileCalendar(fixtureCalendar()));
  const other = { ...domain, domainId: 'other' };
  it.each(['not-an-integer', '1.5', '9'.repeat(100), '-0'])(
    'rejects invalid BigInt refinements without throwing: %s',
    (input) => {
      expect(positiveIntegerSchema.safeParse(input).success).toBe(false);
      const data = anchor();
      data.value = { kind: 'approximate', lower: input, upper: '100', quantum: input };
      expect(temporalAnchorSchema.safeParse(data).success).toBe(false);
      expect(shiftAnchor(calendar, data, { amount: '1', unit: 'day' })).toMatchObject({
        code: 'invalid-input',
      });
      const definition = fixtureCalendar();
      definition.ticksPerDay = input;
      expect(compileCalendar(definition)).toMatchObject({ code: 'invalid-rules' });
      expect(
        domainMappingSchema.safeParse({
          mappingId: 'bad',
          revision: '1',
          from: domain,
          to: other,
          scale: { numerator: input, denominator: '1' },
          offset: { numerator: '0', denominator: '1' },
        }).success,
      ).toBe(false);
    },
  );
  it('checks collection lengths before reading any oversized collection item', () => {
    const unread = Array(33);
    Object.defineProperty(unread, 0, {
      get() {
        throw new Error('Oversized calendar items must not be read');
      },
    });
    expect(compileCalendar({ ...fixtureCalendar(), segments: unread })).toMatchObject({
      code: 'range',
    });
    const variables = Array(65);
    Object.defineProperty(variables, 0, {
      get() {
        throw new Error('Oversized variables must not be read');
      },
    });
    expect(solveConstraints({ variables, constraints: [] })).toMatchObject({
      status: 'limit',
      work: 0,
    });
    const mappings = Array(257);
    Object.defineProperty(mappings, 0, {
      get() {
        throw new Error('Oversized mappings must not be read');
      },
    });
    expect(mapCoordinate({ domain, tick: '0', quantum: '1' }, other, mappings)).toMatchObject({
      code: 'range',
    });
  });
  it('bounds aggregate text/nodes/depth before schema traversal', () => {
    const data = anchor();
    data.original.text = 'x'.repeat(16001);
    expect(shiftAnchor(calendar, data, { amount: '1', unit: 'day' })).toMatchObject({
      code: 'range',
    });
    expect(withinEnvelope(Array.from({ length: 20 }, () => 'x'.repeat(16000)))).toBe(false);
    expect(
      withinEnvelope(
        Array.from({ length: 400 }, () => Array(400).fill(1)),
        50000,
      ),
    ).toBe(false);
    let nested: unknown = 0;
    for (let i = 0; i < 18; i++) nested = { value: nested };
    expect(withinEnvelope(nested)).toBe(false);
    expect(
      migrateTimeDocument({ calendars: Array(wholeWorkCapacity.calendars + 1) }, {}),
    ).toMatchObject({ code: 'range' });
  });
  it('keeps legacy ordinals bounded at the whole-work capacity (schema-level secondary guard)', () => {
    const document = {
      documentId: 'novel-time',
      projectId: domain.projectId,
      revision: '1',
      calendars: [fixtureCalendar()],
      anchors: [anchor('3000')],
      legacy: Array.from({ length: wholeWorkCapacity.legacy + 1 }, (_, index) => ({
        sceneId: `scene-${index}`,
        storyTime: index,
        storyTimeLabel: '第三天夜晚',
        references: [],
      })),
    };
    expect(timeDocumentSchema.safeParse(document).success).toBe(false);
  });
  it('returns typed range errors for valid input integers whose outputs need more than 40 digits', () => {
    const huge = '9'.repeat(40);
    expect(durationTicks(calendar, { amount: huge, unit: 'day' })).toMatchObject({ code: 'range' });
    expect(elapsedTicks(anchor(`-${huge}`), anchor(huge))).toMatchObject({ code: 'range' });
    const mapping = {
      mappingId: 'large',
      revision: '1',
      from: domain,
      to: other,
      scale: { numerator: '9', denominator: '1' },
      offset: { numerator: '0', denominator: '1' },
    };
    expect(mapCoordinate({ domain, tick: huge, quantum: '1' }, other, [mapping])).toMatchObject({
      code: 'range',
    });
    const problem = {
      variables: [
        { variableId: 'a', domain },
        { variableId: 'b', domain },
      ],
      constraints: [
        { constraintId: 'origin', from: null, to: 'a', min: huge, max: huge },
        { constraintId: 'later', from: 'a', to: 'b', min: huge, max: huge },
      ],
    };
    expect(solveConstraints(problem)).toMatchObject({ status: 'limit' });
  });
  it('solves the maximum supported variable count as a finite functional fixture', () => {
    const variables = Array.from({ length: 64 }, (_, index) => ({
      variableId: `v${String(index).padStart(2, '0')}`,
      domain,
    }));
    const constraints = variables.map((variable, index) => ({
      constraintId: `c${index}`,
      from: index === 0 ? null : variables[index - 1].variableId,
      to: variable.variableId,
      min: index === 0 ? '0' : '1',
      max: index === 0 ? '0' : '1',
    }));
    const result = solveConstraints({ variables, constraints });
    expect(result.status).toBe('feasible');
    if (result.status !== 'feasible') throw new Error('Expected bounded maximum fixture');
    expect(result.bounds[63].range).toEqual({ lower: '63', upper: '63' });
    expect(result.work).toBeGreaterThan(200000);
    expect(result.work).toBeLessThanOrEqual(1000000);
    expect(
      solveConstraints({ variables, constraints }, { maxWork: result.work - 1 }),
    ).toMatchObject({ status: 'limit', work: result.work - 1 });
  });
  it('validates every constraint identity before returning a conflict', () => {
    expect(
      solveConstraints({
        variables: [{ variableId: 'a', domain }],
        constraints: [
          { constraintId: 'a-conflict', from: 'a', to: 'a', min: '1' },
          { constraintId: 'z-invalid', from: 'missing', to: 'a', min: '0' },
        ],
      }).status,
    ).toBe('invalid');
  });
});
