import { describe, expect, it } from 'vitest';
import { applyCliLine, createCliTurnAccumulator, stripAntigravityPlaceholderTags } from '../src';

describe('Wave 10A BUG-P2-01: Antigravity CLI placeholder tag sanitization', () => {
  it('strips <tool_call_placeholder> from text_delta and result.response while preserving story angle-bracket markup', () => {
    expect(stripAntigravityPlaceholderTags('你好\n\n<tool_call_placeholder>')).toBe('你好\n\n');
    expect(stripAntigravityPlaceholderTags('正文<系统提示>尖括号保留</系统提示>')).toBe(
      '正文<系统提示>尖括号保留</系统提示>',
    );

    let acc = createCliTurnAccumulator();
    const stepLine = JSON.stringify({
      type: 'step_update',
      step_type: 'agent_response',
      state: 'ACTIVE',
      text_delta: '请确认范围\n<tool_call_placeholder>',
    });
    const applied1 = applyCliLine(acc, stepLine);
    acc = applied1.acc;
    expect(applied1.effect?.textDelta).toBe('请确认范围\n');
    expect(applied1.effect?.textDelta).not.toContain('tool_call_placeholder');

    const onlyPlaceholder = JSON.stringify({
      type: 'step_update',
      step_type: 'agent_response',
      state: 'ACTIVE',
      text_delta: '<tool_call_placeholder>',
    });
    const appliedEmpty = applyCliLine(acc, onlyPlaceholder);
    expect(appliedEmpty.effect?.textDelta).toBeUndefined();

    const resultLine = JSON.stringify({
      type: 'result',
      status: 'SUCCESS',
      response: '请确认范围\n\n<tool_call_placeholder>',
    });
    const applied2 = applyCliLine(acc, resultLine);
    expect(applied2.acc.result?.response).not.toContain('tool_call_placeholder');
    expect(applied2.acc.result?.response).toContain('请确认范围');
  });

  it('NIT-1: strips cross-chunk <tool_call_placeholder /> with spaces and flushes benign trailing <t on DONE/result', () => {
    let acc = createCliTurnAccumulator();
    const emitted: string[] = [];

    const chunk1 = applyCliLine(
      acc,
      JSON.stringify({
        type: 'step_update',
        step_type: 'agent_response',
        state: 'ACTIVE',
        text_delta: '你好<tool_call_',
      }),
    );
    acc = chunk1.acc;
    if (chunk1.effect?.textDelta) emitted.push(chunk1.effect.textDelta);

    const chunk2 = applyCliLine(
      acc,
      JSON.stringify({
        type: 'step_update',
        step_type: 'agent_response',
        state: 'ACTIVE',
        text_delta: 'placeholder />世界，比较 a <t',
      }),
    );
    acc = chunk2.acc;
    if (chunk2.effect?.textDelta) emitted.push(chunk2.effect.textDelta);

    // Benign trailing `<t` should be flushed back on DONE
    const chunk3 = applyCliLine(
      acc,
      JSON.stringify({
        type: 'step_update',
        step_type: 'agent_response',
        state: 'DONE',
      }),
    );
    acc = chunk3.acc;
    if (chunk3.effect?.textDelta) emitted.push(chunk3.effect.textDelta);

    expect(emitted.join('')).toBe('你好世界，比较 a <t');
    expect(emitted.join('')).not.toContain('tool_call_placeholder');
  });
});
