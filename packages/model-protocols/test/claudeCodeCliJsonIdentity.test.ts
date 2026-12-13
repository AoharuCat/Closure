import { describe, expect, it } from 'vitest';
import { isLosslessClaudeJsonObject } from '../src/claudeCodeCli/jsonIdentity';

describe('lossless Claude visible JSON identity', () => {
  const value = {
    verdict: 'pass',
    summary: 'Space inside 中文😀',
    dimensions: [{ name: 'open', findings: [] }],
    reasons: [],
  };
  it('permits only external JSON whitespace and preserves all nested fields and string contents', () => {
    expect(isLosslessClaudeJsonObject(JSON.stringify(value, null, 2), value)).toBe(true);
    expect(isLosslessClaudeJsonObject(' \t\n' + JSON.stringify(value) + '\r\n', value)).toBe(true);
  });
  it.each([0.1, 0.125, 1.25])(
    'preserves the canonical finite decimal token %s without normalization',
    (x) => {
      expect(isLosslessClaudeJsonObject(JSON.stringify({ x }), { x })).toBe(true);
    },
  );
  it('preserves canonical decimals inside complete nested objects and arrays', () => {
    const decimals = {
      measures: [{ x: 0.1, y: 0.125 }, { z: 1.25 }],
      nested: { values: [-0.5, 0.1] },
    };
    expect(isLosslessClaudeJsonObject(JSON.stringify(decimals, null, 2), decimals)).toBe(true);
  });
  it.each([
    {
      summary: value.summary,
      verdict: value.verdict,
      dimensions: value.dimensions,
      reasons: value.reasons,
    },
    { ...value, dimensions: [{ findings: [], name: 'open' }] },
  ])(
    'ignores only object-key insertion order after the entire raw object proves canonical',
    (other) => {
      expect(isLosslessClaudeJsonObject(JSON.stringify(value, null, 2), other)).toBe(true);
      expect(isLosslessClaudeJsonObject(JSON.stringify(other), value)).toBe(true);
    },
  );
  it('keeps array order and exact key values while allowing object order inside arrays', () => {
    const a = {
      rows: [
        { a: 1, b: 'first' },
        { a: 2, b: 'second' },
      ],
    };
    const b = {
      rows: [
        { b: 'first', a: 1 },
        { b: 'second', a: 2 },
      ],
    };
    expect(isLosslessClaudeJsonObject(JSON.stringify(a), b)).toBe(true);
    expect(isLosslessClaudeJsonObject(JSON.stringify(a), { rows: [...b.rows].reverse() })).toBe(
      false,
    );
    expect(isLosslessClaudeJsonObject('{"a":1,"b":2}', { a: 1, B: 2 })).toBe(false);
  });
  it.each([
    '{"x":1,"x":1}',
    '{"x":9007199254740993}',
    '{"x":9007199254740992}',
    '{"x":0.100000000000000005}',
    '{"x":-0}',
    '{"x":1e0}',
    '{"x":1.0}',
    '{"x":NaN}',
    '{"x":Infinity}',
    '{"x":"\\u0061"}',
    '{"x":"\\ud800"}',
    'prose {"x":1}',
    '{"x":1} prose',
    '```json\n{"x":1}\n```',
    '{"x":1}{"x":1}',
  ])('refuses duplicate/lossy/ambiguous or non-JSON tokens: %s', (text) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { x: 1 };
    }
    expect(isLosslessClaudeJsonObject(text, parsed)).toBe(false);
  });
  it.each([
    { ...value, summary: 'Spaceinside 中文😀' },
    { ...value, extra: true },
    { ...value, reasons: ['changed'] },
    { ...value, dimensions: [{ name: 'open', findings: [{ quote: 'changed' }] }] },
  ])('refuses changed values, extra fields and array contents without projection', (other) => {
    expect(isLosslessClaudeJsonObject(JSON.stringify(value), other)).toBe(false);
  });
  it('bounds proof work and refuses non-JSON objects', () => {
    expect(isLosslessClaudeJsonObject('{"x":1}', { x: 1, hidden: undefined })).toBe(false);
    expect(isLosslessClaudeJsonObject('{"x":1}', new Date())).toBe(false);
    for (const x of [NaN, Infinity, -Infinity, -0])
      expect(isLosslessClaudeJsonObject('{"x":null}', { x })).toBe(false);
    let deep: unknown = 1;
    for (let i = 0; i < 66; i++) deep = { nested: deep };
    expect(isLosslessClaudeJsonObject(JSON.stringify(deep), deep)).toBe(false);
  });
});
