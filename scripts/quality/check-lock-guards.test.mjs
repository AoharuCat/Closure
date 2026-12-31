import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_LOCK_BASELINE_REL,
  LOCK_ERROR_REGISTRY_REL,
  PARALLEL_LOCK_REMEDIATION,
  PARALLEL_LOCK_RULE,
  analyzeLockGuardsText,
  analyzeParallelLockText,
  checkLockIntegrityGuards,
  loadRegisteredProjectEditLockCodes,
  writeLockBaseline,
} from './check-lock-guards.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('lock-explicit-actor-required: catches direct and aliased calls missing explicit actor', () => {
  const registered = loadRegisteredProjectEditLockCodes(ROOT);
  const bad = analyzeLockGuardsText(
    'packages/storage-engine/src/sync/sample.ts',
    `
      import { prepareAuthorDomainField as prep } from './authorDomainField';
      const localPrep = prep;
      const { prepareAuthorDomainField: destructuredPrep } = mod;
      prepareAuthorDomainField(doc, 'asset_cards', next);
      prepareAuthorDomainField(doc, 'asset_cards', next, { replaceAssetCardIds: ['c1'] });
      prepareAuthorDomainField(doc, 'asset_cards', next, opts);
      prep(doc, 'asset_cards', next);
      localPrep(doc, 'asset_cards', next, { replaceAssetCardIds: ['c1'] });
      destructuredPrep(doc, 'asset_cards', next);
      prep(doc, 'asset_cards', next, { actor: 'author_ui' });
      localPrep(doc, 'asset_cards', next, { actor });
      destructuredPrep(doc, 'asset_cards', next, { actor: 'agent_tool' });
    `,
    registered,
  ).filter((f) => f.rule === 'lock-explicit-actor-required');
  assert.equal(bad.length, 6);
});

test('no-unregistered-project-edit-lock-code: catches literals, underscores, cross-interpolation templates, and requireDomain ternaries', () => {
  const registered = loadRegisteredProjectEditLockCodes(ROOT);
  const findings = analyzeLockGuardsText(
    'packages/storage-engine/src/sync/sample.ts',
    `
      const ok1 = 'project-edit/card-locked';
      const ok2 = \`project-edit/field-locked:\${field}\`;
      const ok3 = \`project-edit/\${reason}\`;
      const bad1 = 'project-edit/secret-mystery-locked';
      const bad2 = 'project-edit/foo_locked';
      const bad3 = \`project-edit/rogue-lock-code:\${id}\`;
      const bad4 = \`project-edit/\${kind}-locked\`;
      const bad5 = \`project-edit/foo-\${x}-locked\`;
      requireDomain(ok, 'card-locked');
      requireDomain(ok, flag ? 'card-locked' : 'unlisted-ternary-locked');
      requireDomain(ok, a ? 'unlisted-left-locked' : (b ? 'card-locked' : 'unlisted-right-locked'));
    `,
    registered,
  ).filter((f) => f.rule === 'no-unregistered-project-edit-lock-code');
  assert.deepEqual(
    findings.map((f) => f.symbol),
    [
      'project-edit/secret-mystery-locked',
      'project-edit/foo_locked',
      'project-edit/rogue-lock-code',
      'project-edit/${...}-locked',
      'project-edit/foo-${...}-locked',
      'project-edit/unlisted-ternary-locked',
      'project-edit/unlisted-left-locked',
      'project-edit/unlisted-right-locked',
    ],
  );
});

test('no-new-parallel-lock-mechanism: catches new lock class/function/map/file and ignores canonical anchors, wrappers, and predicates', () => {
  const newMechanisms = analyzeParallelLockText(
    'packages/creative-domains/src/demo/customStore.ts',
    `
      const customLocks = new Map<string, Promise<void>>();
      export class TaskMutex {}
      export function createWorkSemaphore() {}
      export const withCustomLock = async <T>(fn: () => Promise<T>) => fn();
      export const acquireJobLease = () => {};
      // Predicates, readers, UI props, types, and constants must NOT trigger:
      export function isCardLocked() { return false; }
      export function hasProjectLock() { return false; }
      export function formatLockError() { return ''; }
      export function parseLockHeader() { return null; }
      export function resolveLockScope() { return 'core_identity'; }
      export function canReleaseLock() { return true; }
      export function inspectAuthorLocks() { return []; }
      export function installSecurityLocks() {}
      export function saveDocUnderLock() {}
      export const LOCK_TIMEOUT_MS = 5000;
      export interface FooLock { id: string; }
      export type BarMutex = { locked: boolean };
    `,
  );
  assert.deepEqual(
    newMechanisms.map((f) => [f.symbol, f.kind]),
    [
      ['customLocks', 'map'],
      ['TaskMutex', 'class'],
      ['createWorkSemaphore', 'function'],
      ['withCustomLock', 'function'],
      ['acquireJobLease', 'function'],
    ],
  );
  assert.ok(newMechanisms.every((f) => f.message === PARALLEL_LOCK_REMEDIATION));

  // Standalone lock filename caught; clock/block/release/unlock/UI banner ignored
  assert.deepEqual(
    analyzeParallelLockText(
      'packages/creative-domains/src/demo/myMutex.ts',
      'export const x = 1;',
    ).map((f) => f.symbol),
    ['<file>'],
  );
  assert.deepEqual(
    analyzeParallelLockText(
      'packages/creative-domains/src/demo/worldClockEngine.ts',
      'export const x = 1;',
    ),
    [],
  );
  assert.deepEqual(
    analyzeParallelLockText(
      'packages/creative-domains/src/demo/infoReleaseGuard.ts',
      'export const x = 1;',
    ),
    [],
  );
  assert.deepEqual(
    analyzeParallelLockText(
      'apps/desktop/client/ui/src/features/demo/LockBanner.tsx',
      'export const LockBanner = () => null;',
    ),
    [],
  );

  // Canonical anchor exempted completely
  assert.deepEqual(
    analyzeParallelLockText(
      'packages/storage-engine/src/fs/projectWriteLock.ts',
      'export function withProjectLock() {} export const lockChains = new Map();',
    ),
    [],
  );

  // Thin wrapper delegating exclusively to canonical `withProjectLock` is allowed
  assert.deepEqual(
    analyzeParallelLockText(
      'apps/desktop/client/shell/main/demo/caller.ts',
      `
        import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
        export function runWithProjectLock<T>(dir: string, fn: () => Promise<T>) {
          return withProjectLock(dir, fn);
        }
      `,
    ),
    [],
  );

  // Wrapper that secretly owns its own lock Map is NOT exempted
  const sneaky = analyzeParallelLockText(
    'apps/desktop/client/shell/main/demo/sneaky.ts',
    `
      import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
      const extraLocks = new Map<string, Promise<void>>();
      export function runWithProjectLock<T>(dir: string, fn: () => Promise<T>) {
        return extraLocks.get(dir) ? withProjectLock(dir, fn) : withProjectLock(dir, fn);
      }
    `,
  );
  assert.deepEqual(
    sneaky.map((f) => f.symbol),
    ['extraLocks', 'runWithProjectLock'],
  );

  // Lowercase-initial lock/mutex/semaphore/lease symbols are caught while non-lock trackers stay ignored
  const lowercase = analyzeParallelLockText(
    'packages/creative-domains/src/demo/lowercase.ts',
    `
      const lockChains = new Map<string, Promise<void>>();
      const lockQueue = new Map<string, Promise<void>>();
      const mutexMap = new Map<string, Promise<void>>();
      export function lockProject() {}
      // Non-lock trackers must NOT trigger:
      const lockToggleSeq = new Map<string, number>();
      const lockedCards = new Set<string>();
      const lockStatusMap = new Map<string, string>();
      export function lockLabel() { return ''; }
    `,
  );
  assert.deepEqual(
    lowercase.map((f) => [f.symbol, f.kind]),
    [
      ['lockChains', 'map'],
      ['lockQueue', 'map'],
      ['mutexMap', 'map'],
      ['lockProject', 'function'],
    ],
  );

  // ClassDeclaration and ClassExpression members (map fields + lock methods) are inspected
  const classMembers = analyzeParallelLockText(
    'packages/creative-domains/src/demo/chapterService.ts',
    `
      import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
      export class ChapterService {
        private readonly lockMap = new Map<string, Promise<void>>();
        async withChapterLock() {}
        async isChapterLocked() { return false; }
      }
      export class ThinDelegateService {
        async withChapterLock<T>(dir: string, fn: () => Promise<T>) {
          return withProjectLock(dir, fn);
        }
      }
      export const ExprService = class {
        private readonly mutexMap = new Map<string, Promise<void>>();
        async lockChapter() {}
      };
    `,
  );
  assert.deepEqual(
    classMembers.map((f) => [f.symbol, f.kind]),
    [
      ['ChapterService.lockMap', 'map'],
      ['ChapterService.withChapterLock', 'method'],
      ['ExprService.mutexMap', 'map'],
      ['ExprService.lockChapter', 'method'],
    ],
  );
});

test('no-new-parallel-lock-mechanism: honors shrink-only baseline and --strict-ratchet', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-lock-guard-'));
  try {
    const regAbs = path.join(tmp, LOCK_ERROR_REGISTRY_REL);
    fs.mkdirSync(path.dirname(regAbs), { recursive: true });
    fs.writeFileSync(
      regAbs,
      "export const PROJECT_EDIT_LOCK_ERROR_CODES = ['project-edit/card-locked'] as const;\n",
      'utf8',
    );
    const legacyRel = 'packages/demo/src/legacyQueue.ts';
    const legacyAbs = path.join(tmp, legacyRel);
    fs.mkdirSync(path.dirname(legacyAbs), { recursive: true });
    fs.writeFileSync(legacyAbs, 'export function withLegacyLock() {}\n', 'utf8');

    const baselinePath = path.join(tmp, DEFAULT_LOCK_BASELINE_REL);
    writeLockBaseline(baselinePath, [
      {
        rule: PARALLEL_LOCK_RULE,
        file: legacyRel,
        symbol: 'withLegacyLock',
        kind: 'function',
      },
    ]);

    // Existing legacy entry passes both normal and strict ratchet
    const ok = checkLockIntegrityGuards(tmp, { baselinePath, strictRatchet: true });
    assert.equal(ok.issues.length, 0, ok.issues.join('\n'));

    // New parallel lock fails loudly
    const rogueAbs = path.join(tmp, 'packages/demo/src/rogue.ts');
    fs.writeFileSync(rogueAbs, 'export class RogueMutex {}\n', 'utf8');
    const bad = checkLockIntegrityGuards(tmp, { baselinePath });
    assert.equal(bad.issues.length, 1);
    assert.match(bad.issues[0], /no-new-parallel-lock-mechanism/);
    assert.match(bad.issues[0], /RogueMutex/);

    // Removing rogue and legacy makes normal pass, but strictRatchet flags stale baseline entry
    fs.unlinkSync(rogueAbs);
    fs.unlinkSync(legacyAbs);
    const loose = checkLockIntegrityGuards(tmp, { baselinePath, strictRatchet: false });
    assert.equal(loose.issues.length, 0);
    assert.equal(loose.resolved.length, 1);
    const strict = checkLockIntegrityGuards(tmp, { baselinePath, strictRatchet: true });
    assert.equal(strict.issues.length, 1);
    assert.match(strict.issues[0], /strict-ratchet/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('repository passes checkLockIntegrityGuards with zero issues under strict ratchet', () => {
  const res = checkLockIntegrityGuards(ROOT, { strictRatchet: true, requireBaseline: true });
  assert.equal(res.issues.length, 0, res.issues.join('\n'));
  assert.ok(res.registeredCount >= 8);
});
