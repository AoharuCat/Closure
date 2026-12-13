import './atlasNativeCoherentArchiveAgent.transport';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, afterAll, expect, it } from 'vitest';
import { captureOriginal } from './atlasAgentPublicReplay.support';
import { runOperation, operationParams, operationState } from './atlasAgentOperation.support';
import {
  operationFixture,
  closeCoherentFixture,
  type OperationFixture,
} from './atlasNativeCoherentArchiveAgent.support';

let f: OperationFixture | undefined;
beforeAll(async () => {
  f = await operationFixture();
});
afterAll(() => closeCoherentFixture(f));

it('COHERENT-02 the actual approved Atlas design child refuses a changed current chapter source before creating an Atlas original or receipt', async () => {
  if (!f) throw new Error('TEST registered coherent fixture required');
  const current = f,
    chapter = path.join(current.root, 'chapters/chapter-a.md');
  const params = await operationParams(current, 'Must not overwrite after source drift');
  const before = operationState(current),
    bytes = current.bytes(),
    chapterBefore = readFileSync(chapter);
  let mainCalls = 0;
  try {
    const run = await runOperation(current, 'coherent-source-drift', params, {
      tool: 'atlas_edit',
      expectedRefusal: 'native-chapter-source-prior-chapter-drift',
      beforeMain: async (ctx) => {
        // The fixture reached the genuine accepted child and inherited author
        // grant. Change the consumed file, not its stored original or validator.
        expect(ctx.nativeTurnReference?.sessionId?.startsWith('atlas-child:')).toBe(true);
        const original = captureOriginal(current, ctx);
        original.assertCurrent();
        mainCalls++;
        writeFileSync(chapter, 'The author changed the already consumed back-door source.');
      },
    });
    expect(mainCalls).toBe(1);
    expect(run.childEmitted).toBe(true);
    expect(run.childInput?.operation).toMatchObject({
      source: 'atlas-authoring',
      role: 'atlas-design',
      localRoot: true,
      attempt: 1,
    });
    expect(run.responses).toEqual([]);
    expect(current.bytes()).toBe(bytes);
    const after = operationState(current);
    expect(after.originals).toEqual(before.originals);
    expect(after.occurrences).toEqual(before.occurrences);
    expect(after.decisions).toEqual(before.decisions);
  } finally {
    // runOperation joins the actual stream and child before restoring its
    // provider/remote seam. Restore source bytes only after that join.
    writeFileSync(chapter, chapterBefore);
  }
});
