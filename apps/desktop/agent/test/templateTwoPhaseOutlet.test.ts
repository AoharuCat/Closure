import { describe, expect, it, vi } from 'vitest';
import { logger } from '../src/logger';
import { renderTemplate, resolveDeferredOutlets } from '../src/prompt/template';

describe('template two-phase deferred Outlet compiler (P1-12A)', () => {
  it('preserves zero-overhead fast path when no outlet syntax or options are present', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    expect(renderTemplate('Hello {{who}}! {{missing}}', { who: 'Closure' })).toBe(
      'Hello Closure! ',
    );
    expect(warnSpy).toHaveBeenCalledTimes(1);
    warnSpy.mockRestore();
  });

  it('collects later {{#outlet:name}} blocks and backfills earlier {{outlet:name}} / {{outlet::name}} slots in order', () => {
    const template = [
      'HEADER:\n{{outlet::rules}}',
      'BODY: {{scene}}',
      '{{#outlet:rules}}Rule 1 for {{hero}}{{/outlet}}',
      'TAIL: {{outlet:notes}}',
      '{{#outlet::rules}}Rule 2{{/outlet}}',
      '{{#outlet:notes}}Note A{{/outlet}}',
    ].join('\n');

    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const out = renderTemplate(template, { scene: 'Harbor', hero: 'Lin' });
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();

    expect(out).toContain('HEADER:\nRule 1 for Lin\nRule 2');
    expect(out).toContain('BODY: Harbor');
    expect(out).toContain('TAIL: Note A');
    expect(out).not.toContain('{{#outlet');
    expect(out).not.toContain('{{/outlet}}');
    expect(out).not.toContain('{{outlet:');
  });

  it('merges pre-seeded options.outlets before inline blocks and silently collapses unfilled outlets', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const out = renderTemplate(
      '[{{outlet::lead}}]|[{{outlet:unfilled}}]{{#outlet:lead}}Inline{{/outlet}}',
      {},
      { outlets: { lead: ['Seed-1', 'Seed-2'] }, joinSeparator: ' | ' },
    );
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
    expect(out).toBe('[Seed-1 | Seed-2 | Inline]|[]');
  });

  it('blocks forged sentinel injection via unique per-call random nonces', () => {
    const forged = '\u0000__CLOSURE_OUTLET_000000000000000000000000_0__\u0000';
    const out = resolveDeferredOutlets(
      `BEFORE ${forged} SLOT={{outlet:safe}}{{#outlet:safe}}PAYLOAD{{/outlet}}`,
    );
    expect(out).toBe(`BEFORE ${forged} SLOT=PAYLOAD`);
  });

  it('caps recursive nested/cyclic outlet expansion at maxDepth <= 2 without hanging or leaking syntax', () => {
    const cyclic = [
      'ROOT={{outlet:a}}',
      '{{#outlet:a}}A->{{outlet:b}}{{/outlet}}',
      '{{#outlet:b}}B->{{outlet:a}}{{/outlet}}',
    ].join('\n');

    const out = resolveDeferredOutlets(cyclic, { maxDepth: 99 });
    expect(out.trim()).toBe('ROOT=A->B->');
    expect(out).not.toContain('{{outlet:');
    expect(out).not.toContain('{{#outlet:');
  });
});
