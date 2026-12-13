import { createRequire } from 'node:module';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { assertFirstReleaseImportOrder } from './firstReleaseImportOrder';
import * as processControl from './firstReleaseProcessControl';

const modules = ['./bootstrap/privateProfile', './bootstrap/ordinaryGlobalMaterialStartup'];
const erasedImports = {
  empty: 'import {}',
  named: 'import { ordinaryGlobalMaterialStartup }',
  default: 'import startup',
  namespace: 'import * as startup',
  'inline-type': 'import { type Bootstrap }',
};
const sourceFor = (clause: string) => `import '${modules[0]}';\n${clause} from '${modules[1]}';`;
function allocate(prefix: string) {
  const configured = process.env.NATIVE_OWNER_FOUNDATION_TEST_ROOT;
  const parent =
    configured && path.isAbsolute(configured)
      ? configured
      : process.getBuiltinModule('node:os').tmpdir();
  return mkdtempSync(path.join(parent, prefix));
}
function errorTree(error: unknown): unknown {
  return error instanceof AggregateError
    ? { message: error.message, errors: error.errors.map(errorTree) }
    : error instanceof Error
      ? { message: error.message, code: (error as NodeJS.ErrnoException).code }
      : String(error);
}
async function boundedState(promise: Promise<void>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(
        () => ({ kind: 'resolved' as const }),
        (error) => ({ kind: 'rejected' as const, error }),
      ),
      new Promise<{ kind: 'pending' }>((resolve) => {
        timer = setTimeout(() => resolve({ kind: 'pending' }), 30);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function child(holdClose = false) {
  const root = allocate('review04-child-');
  const code =
    "process.on('message',message=>{if(message==='fail')process.send({kind:'failed',error:'retained-late-failure'});process.disconnect();}); process.send({kind:'ready',pid:process.pid});";
  const argv = [process.execPath, '--no-global-search-paths', '--input-type=module', '-e', code];
  const launched = spawn(argv[0], argv.slice(1), {
    cwd: process.cwd(),
    env: process.env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const record: processControl.FirstReleaseProcessRecord = {
    role: 'review04-negative-child',
    argv,
    messages: [],
    exit: null,
    signal: null,
    stdout: '',
    stderr: '',
  };
  let releaseClose: (() => void) | undefined;
  const raw: { closed: boolean; exit: number | null; signal: string | null } = {
    closed: false,
    exit: null,
    signal: null,
  };
  const rawClosed = new Promise<void>((resolve) =>
    launched.on('close', (exit, signal) => {
      raw.closed = true;
      raw.exit = exit;
      raw.signal = signal;
      resolve();
    }),
  );
  if (holdClose) {
    const actualOnce = launched.once.bind(launched);
    // Delay only this actual child's observer notification. The real process,
    // raw close/EOF and exit observer continue, so no live-child force is needed.
    launched.once = ((event: string, listener: (...args: unknown[]) => void) =>
      event === 'close'
        ? actualOnce(event, (...args) => {
            releaseClose = () => listener(...args);
          })
        : actualOnce(event, listener)) as ChildProcess['once'];
  }
  const observation = processControl.observeFirstReleaseChild(
    launched,
    record,
    2_000,
    holdClose ? 20 : 2_000,
    20,
  );
  const stages: unknown[] = [];
  return {
    ...observation,
    launched,
    record,
    raw,
    rawClosed,
    root,
    stages,
    async cleanup() {
      if (launched.connected) launched.send('finish');
      // finish is the bounded join. Releasing a delayed notification here is
      // cleanup after refusal assertions, never evidence of an earlier EOF.
      releaseClose?.();
      try {
        await observation.finish();
      } catch (error) {
        stages.push({ cleanupError: errorTree(error) });
      } finally {
        stages.push({ finalRaw: { ...raw }, finalObservation: { ...record } });
        writeFileSync(
          path.join(root, 'CHILD-RESULT.json'),
          JSON.stringify(
            {
              cwd: process.cwd(),
              environment: { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE },
              record,
              raw,
              stages,
            },
            null,
            2,
          ),
        );
      }
      expect(raw.closed).toBe(true);
      expect(raw.exit).toBe(0);
      expect(raw.signal).toBeNull();
      expect(record.forcedCleanup).not.toBe(true);
    },
  };
}

it.each(Object.entries(erasedImports))(
  'CR199 required %s import erased by current compilation is refused',
  (_name, clause) => {
    expect(() => assertFirstReleaseImportOrder(sourceFor(clause))).toThrow(
      'first-release-import-order',
    );
  },
);

it('CR199 accepted multiline value side effects and actual main survive current compilation', () => {
  for (const source of [
    `/* first */ import '${modules[0]}';\n// second\nimport '${modules[1]}';`,
    sourceFor('import {\n type Bootstrap, ordinaryGlobalMaterialStartup\n}') +
      '\nvoid ordinaryGlobalMaterialStartup;',
    sourceFor('import startup, { type Bootstrap }') + '\nvoid startup;',
    sourceFor('import * as startup') + '\nvoid startup;',
  ])
    expect(() => assertFirstReleaseImportOrder(source)).not.toThrow();
  expect(() =>
    assertFirstReleaseImportOrder(readFileSync(path.resolve('main/index.ts'), 'utf8')),
  ).not.toThrow();
  for (const source of [
    `import './preceding-effect';\nimport '${modules[0]}';\nimport '${modules[1]}';`,
    `runWriter();\nimport '${modules[0]}';\nimport '${modules[1]}';`,
  ]) {
    expect(() => assertFirstReleaseImportOrder(source)).toThrow('first-release-import-order');
  }
});

it('CR199 primary installed TS7 emitter confirms required imports under current shell options', () => {
  const root = allocate('review04-emitter-'),
    bootstrap = path.join(root, 'bootstrap');
  mkdirSync(bootstrap);
  const moduleBody =
    'export const ordinaryGlobalMaterialStartup = {}; export default ordinaryGlobalMaterialStartup; export type Bootstrap = number;';
  for (const name of ['privateProfile', 'ordinaryGlobalMaterialStartup'])
    writeFileSync(path.join(bootstrap, `${name}.ts`), moduleBody);
  const sources = {
    accepted:
      sourceFor('import { ordinaryGlobalMaterialStartup }') +
      '\nvoid ordinaryGlobalMaterialStartup;',
    ...Object.fromEntries(
      Object.entries(erasedImports).map(([name, clause]) => [name, sourceFor(clause)]),
    ),
  };
  for (const [name, source] of Object.entries(sources))
    writeFileSync(path.join(root, `${name}.ts`), source);
  const config = path.join(root, 'tsconfig.json');
  writeFileSync(
    config,
    JSON.stringify({
      extends: path.resolve('tsconfig.json'),
      compilerOptions: {
        outDir: path.join(root, 'emitted'),
        rootDir: root,
        noEmit: false,
        types: [],
      },
      include: [],
      files: [
        ...Object.keys(sources).map((name) => `${name}.ts`),
        'bootstrap/privateProfile.ts',
        'bootstrap/ordinaryGlobalMaterialStartup.ts',
      ],
    }),
  );
  const req = createRequire(import.meta.url);
  const tsPkgPath = req.resolve('typescript/package.json');
  const tsPkg = JSON.parse(readFileSync(tsPkgPath, 'utf8')) as { bin?: Record<string, string> };
  const entry =
    process.env.FIRST_RELEASE_TSC_ENTRY ||
    path.resolve(path.dirname(tsPkgPath), tsPkg.bin?.tsc ?? tsPkg.bin?.tsc6 ?? 'bin/tsc');
  if (!entry || !path.isAbsolute(entry)) throw new Error('pinned TS7 entry required');
  const argv = [
    process.execPath,
    '--no-global-search-paths',
    entry,
    '--project',
    config,
    '--pretty',
    'false',
  ];
  const result = spawnSync(argv[0], argv.slice(1), {
    cwd: process.cwd(),
    env: process.env,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 10_000,
  });
  writeFileSync(
    path.join(root, 'COMPILER-RESULT.json'),
    JSON.stringify(
      {
        argv,
        cwd: process.cwd(),
        status: result.status,
        signal: result.signal,
        error: result.error?.message,
        stdout: result.stdout,
        stderr: result.stderr,
      },
      null,
      2,
    ),
  );
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  expect(result.signal).toBeNull();
  const accepted = readFileSync(path.join(root, 'emitted/accepted.js'), 'utf8');
  expect(accepted.indexOf(modules[0])).toBeLessThan(accepted.indexOf(modules[1]));
  expect(accepted).toContain(modules[0]);
  expect(accepted).toContain(modules[1]);
  for (const name of Object.keys(erasedImports))
    expect(readFileSync(path.join(root, `emitted/${name}.js`), 'utf8')).not.toContain(modules[1]);
  expect(() => assertFirstReleaseImportOrder(sources.accepted)).not.toThrow();
});

it('CR200 retained failure after last awaited event rejects ended and finish despite actual exit zero', async () => {
  const control = child();
  try {
    await control.event('ready');
    control.launched.send('fail');
    await control.rawClosed;
    await expect(control.ended).rejects.toThrow('retained-late-failure');
    await expect(control.finish()).rejects.toThrow('retained-late-failure');
    expect(control.record.exit).toBe(0);
    expect(control.record.failure).toBe('retained-late-failure');
  } finally {
    await control.cleanup();
  }
});

it('CR201 original failure and both actual cleanup deadline errors remain ordered', async () => {
  const control = child(true);
  try {
    await control.event('ready');
    control.launched.send('fail');
    await control.rawClosed;
    const original = await control.event('never-sent').catch((error) => error);
    let failure: unknown;
    try {
      await control.finish();
    } catch (error) {
      failure = error;
    }
    control.stages.push({
      beforeNotificationRelease: { raw: { ...control.raw }, observation: { ...control.record } },
      finishError: errorTree(failure),
    });
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors.map((error) => error.message)).toEqual([
      'retained-late-failure',
      'fixture-cleanup-deadline',
      'fixture-cleanup-deadline',
    ]);
    expect((failure as AggregateError).errors[0]).toBe(original);
    expect(control.record.exit).toBeNull();
    expect(control.raw.closed).toBe(true);
  } finally {
    await control.cleanup();
  }
});

it('CR203 cleanup without observed close settles ended with the retained first failure', async () => {
  const control = child(true);
  try {
    await control.event('ready');
    control.launched.send('finish');
    await control.rawClosed;
    let failure: unknown;
    try {
      await control.finish();
    } catch (error) {
      failure = error;
    }
    const ended = await boundedState(control.ended);
    control.stages.push({
      beforeNotificationRelease: { raw: { ...control.raw }, observation: { ...control.record } },
      finishError: errorTree(failure),
      ended: { kind: ended.kind, error: 'error' in ended ? errorTree(ended.error) : undefined },
    });
    expect(failure).toBeInstanceOf(AggregateError);
    expect(ended.kind).toBe('rejected');
    expect('error' in ended && ended.error).toBe((failure as AggregateError).errors[0]);
    expect(control.record.closeObserved).toBe(false);
    expect(control.raw.closed).toBe(true);
  } finally {
    await control.cleanup();
  }
});

it('CR202 real release write and synchronous start failures still join both actual children', async () => {
  const first = child(),
    second = child(),
    joins = [0, 0];
  try {
    await Promise.all([first.event('ready'), second.event('ready')]);
    const failures = await processControl.collectFirstReleaseChildCleanup(
      [
        () => writeFileSync(path.join(first.root, 'missing-parent/release'), 'release'),
        () => {
          first.launched.send('finish');
          throw new Error('start-failed-after-actual-send');
        },
        () => {
          second.launched.send('finish');
        },
      ],
      [
        {
          finish: () => {
            joins[0]++;
            return first.finish();
          },
        },
        {
          finish: () => {
            joins[1]++;
            return second.finish();
          },
        },
      ],
    );
    first.stages.push({ releaseAndStartErrors: failures.map(errorTree), joins });
    expect(joins).toEqual([1, 1]);
    expect(failures).toHaveLength(2);
    expect((failures[0] as NodeJS.ErrnoException).code).toBe('ENOENT');
    expect((failures[1] as Error).message).toBe('start-failed-after-actual-send');
    expect(first.record.exit).toBe(0);
    expect(second.record.exit).toBe(0);
  } finally {
    await Promise.all([first.cleanup(), second.cleanup()]);
  }
});
