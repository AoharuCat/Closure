import { describe, expect, it } from 'vitest';
import { createRecentSafeLogBuffer } from '../src/logging/recentRecords';
import { safeLogRecordsSchema } from '../src/contracts/observability';
import { LOCAL_LOG_EVENT_NAMES } from '../src/logging/eventNames';

describe('recent diagnostic log projection', () => {
  it('projects only registered event/level/time and safe error fields, excluding raw meta and paths', () => {
    const buffer = createRecentSafeLogBuffer();
    buffer.record(
      {
        time: 1000,
        msg: 'tool:execute',
        level: 50,
        prompt: 'PRIVATE_NOVEL',
        apiKey: 'UNPREFIXED_PRIVATE_KEY',
        projectDir: 'C:/Users/private/project',
        err: {
          type: 'TypeError',
          message: 'PRIVATE_NOVEL',
          stack: [
            'at <app>/apps/desktop/client/shell/main/ipc/toolExecution.ts:12:3',
            'at <app>/resources/app.asar/dist/renderer/assets/index-main.js:9:4',
            'at <app>/Users/private/project/novel.js:8:3',
            'at node:internal/modules/cjs/loader:1:2',
          ],
        },
      },
      'main',
    );
    expect(buffer.read()).toEqual([
      {
        at: '1970-01-01T00:00:01.000Z',
        event: 'tool:execute',
        source: 'main',
        level: 'error',
        error: {
          type: 'TypeError',
          frames: [
            { file: 'main/ipc/toolExecution.ts', line: 12, column: 3 },
            { file: 'renderer/assets/index-main.js', line: 9, column: 4 },
          ],
        },
      },
    ]);
    expect(JSON.stringify(buffer.read())).not.toMatch(
      /PRIVATE|Users|projectDir|prompt|apiKey|message/,
    );
    expect(safeLogRecordsSchema.safeParse(buffer.read()).success).toBe(true);
  });

  it('rejects unknown messages and invalid levels/times and does not upload custom error names', () => {
    const buffer = createRecentSafeLogBuffer();
    buffer.record({ time: 1000, msg: 'PRIVATE_DYNAMIC_MESSAGE', level: 30 }, 'main');
    buffer.record({ time: 1000, msg: 'tool:execute', level: 'PRIVATE_LEVEL' }, 'main');
    buffer.record({ time: NaN, msg: 'tool:execute', level: 30 }, 'main');
    expect(buffer.read()).toEqual([]);
    buffer.record(
      {
        time: 1000,
        msg: 'compaction complete',
        level: 'warn',
        err: { type: 'PRIVATE_NOVEL_Error', stack: [] },
      },
      'agent',
    );
    expect(buffer.read()[0]).toMatchObject({
      source: 'agent',
      level: 'warn',
      error: { type: 'Error', frames: [] },
    });
  });

  it('labels the real desktop bundle as main even for an agent producer and omits unqualified frames', () => {
    const buffer = createRecentSafeLogBuffer();
    const record = {
      time: 1000,
      msg: 'tool:execute',
      level: 50,
      err: { type: 'TypeError', stack: ['at <app>/index.cjs:8:2'] },
    };
    buffer.record(record, 'agent', 'main');
    buffer.record(record, 'main', null);
    expect(buffer.read()[0]).toMatchObject({
      source: 'agent',
      error: { frames: [{ file: 'main/index.cjs', line: 8, column: 2 }] },
    });
    expect(buffer.read()[1]).toMatchObject({ source: 'main', error: { frames: [] } });
  });

  it('bounds records, total frames and UTF-8 bytes and returns detached snapshots', () => {
    const buffer = createRecentSafeLogBuffer();
    for (let index = 0; index < 100; index++)
      buffer.record({ time: 1000 + index, msg: 'tool:execute', level: 30 }, 'main');
    expect(buffer.read()).toHaveLength(64);
    const event = [...LOCAL_LOG_EVENT_NAMES].sort(
      (a, b) => new TextEncoder().encode(b).length - new TextEncoder().encode(a).length,
    )[0];
    for (let index = 0; index < 50; index++)
      buffer.record(
        {
          time: 2000 + index,
          msg: event,
          level: 50,
          err: {
            type: 'Error',
            stack: [`at <app>/apps/desktop/client/shell/main/${'a'.repeat(210)}.js:8:2`],
          },
        },
        'main',
      );
    const snapshot = buffer.read();
    expect(snapshot.length).toBeLessThanOrEqual(64);
    expect(
      snapshot.reduce((total, record) => total + (record.error?.frames.length ?? 0), 0),
    ).toBeLessThanOrEqual(40);
    expect(new TextEncoder().encode(JSON.stringify(snapshot)).length).toBeLessThanOrEqual(
      32 * 1024,
    );
    expect(safeLogRecordsSchema.safeParse(snapshot).success).toBe(true);
    snapshot[0].event = 'CHANGED';
    if (snapshot[0].error?.frames[0]) snapshot[0].error.frames[0].file = 'main/CHANGED.js';
    expect(JSON.stringify(buffer.read())).not.toContain('CHANGED');
  });
});
