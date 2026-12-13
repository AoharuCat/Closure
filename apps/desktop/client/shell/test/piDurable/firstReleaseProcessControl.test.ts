import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import {
  observeFirstReleaseChild,
  type FirstReleaseProcessRecord,
} from './firstReleaseProcessControl';

function run(code: string, lifecycleMs?: number) {
  const configured = process.env.NATIVE_OWNER_FOUNDATION_TEST_ROOT;
  const parent =
    configured && path.isAbsolute(configured)
      ? configured
      : process.getBuiltinModule('node:os').tmpdir();
  const root = mkdtempSync(path.join(parent, 'first-release-process-control-'));
  const argv = [process.execPath, '--no-global-search-paths', '--input-type=module', '-e', code];
  const launched = spawn(argv[0], argv.slice(1), {
    cwd: process.cwd(),
    env: process.env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const record: FirstReleaseProcessRecord = {
    role: 'negative-lifecycle-fixture',
    argv,
    messages: [],
    exit: null,
    signal: null,
    stdout: '',
    stderr: '',
  };
  const observation = observeFirstReleaseChild(launched, record, lifecycleMs);
  return {
    ...observation,
    launched,
    record,
    async finish() {
      try {
        await observation.finish();
      } finally {
        writeFileSync(
          path.join(root, 'PROCESS-CONTROL-RESULTS.json'),
          JSON.stringify(
            {
              cwd: process.cwd(),
              environment: { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE },
              record,
            },
            null,
            2,
          ),
        );
      }
    },
  };
}

it('CR194 a late event observes a retained real child failure after complete EOF', async () => {
  const control = run(
    "process.send({kind:'failed',error:'retained-child-failure'}); process.exitCode=1; process.disconnect();",
  );
  try {
    await expect(control.ended).rejects.toThrow('retained-child-failure');
    await expect(control.event('never-sent')).rejects.toThrow('retained-child-failure');
    await expect(control.finish()).rejects.toThrow('retained-child-failure');
    expect(control.record.exit).toBe(1);
    expect(control.record.signal).toBeNull();
  } finally {
    await expect(control.finish()).rejects.toThrow('retained-child-failure');
  }
  expect(control.record.forcedCleanup).not.toBe(true);
});

it('CR194 a late missing event observes a real already terminated child', async () => {
  const control = run("process.send({kind:'ready',pid:process.pid}); process.disconnect();");
  try {
    await control.ended;
    expect((await control.event('ready')).pid).toBeTruthy();
    await expect(control.event('never-sent')).rejects.toThrow('before requested event');
    expect(control.record.exit).toBe(0);
    expect(control.record.signal).toBeNull();
  } finally {
    await control.finish();
  }
  expect(control.record.forcedCleanup).not.toBe(true);
});

it('CR194 an actual child deadline rejects current and late waits then joins cooperative natural EOF', async () => {
  const control = run(
    "const timer=setInterval(()=>{},100); process.on('message',()=>{clearInterval(timer);process.disconnect();}); process.send({kind:'ready'});",
    1_000,
  );
  try {
    await expect(control.event('never-sent')).rejects.toThrow('fixture-lifecycle-deadline');
    await expect(control.event('also-never-sent')).rejects.toThrow('fixture-lifecycle-deadline');
    await expect(control.ended).rejects.toThrow('fixture-lifecycle-deadline');
  } finally {
    if (control.launched.connected) control.launched.send('finish-negative-fixture');
    await expect(control.finish()).rejects.toThrow('fixture-lifecycle-deadline');
  }
  expect(control.record.exit).toBe(0);
  expect(control.record.signal).toBeNull();
  expect(control.record.forcedCleanup).not.toBe(true);
});
