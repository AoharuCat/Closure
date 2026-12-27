/**
 * Unit tests for `scripts/quality/check-closeout-sync.mjs` (`node:test`).
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateCloseoutSync,
  parseCliArgs,
  parseNameStatusZ,
  parseNumstatZ,
  parseSyncTrailer,
  probeSiblingPrivateRepo,
} from './check-closeout-sync.mjs';

const makeChange = (status, filePath, oldPath = null) => {
  const code = status[0];
  return {
    status,
    code,
    oldPath,
    path: filePath,
    isAddOrDelete: code === 'A' || code === 'D' || code === 'C',
    isAddOrDeleteOrRename: code === 'A' || code === 'D' || code === 'R' || code === 'C',
  };
};

test('Tier 0: empty staging area passes silently', () => {
  const res = evaluateCloseoutSync({ changes: [], mode: 'commit-msg', message: 'chore: empty' });
  assert.equal(res.ok, true);
  assert.equal(res.exempt, true);
  assert.equal(res.exemptReason, 'empty-staging');
});

test('Tier 0: Merge and Revert commits pass automatically', () => {
  const structural = [makeChange('M', 'apps/desktop/agent/src/nodes/brief-compiler-node.ts')];

  const mergeRes = evaluateCloseoutSync({
    changes: structural,
    mode: 'commit-msg',
    message: 'Merge branch main into feature/x',
  });
  assert.equal(mergeRes.ok, true);
  assert.equal(mergeRes.exemptReason, 'merge-or-revert');

  const revertRes = evaluateCloseoutSync({
    changes: structural,
    mode: 'commit-msg',
    message: 'Revert "feat: change node logic"\n\nThis reverts commit 1234.',
  });
  assert.equal(revertRes.ok, true);
  assert.equal(revertRes.exemptReason, 'merge-or-revert');
});

test('Tier 0: test-only changes pass automatically', () => {
  const res = evaluateCloseoutSync({
    changes: [
      makeChange('A', 'apps/desktop/client/shell/test/sample.test.ts'),
      makeChange('M', 'packages/shared-contracts/tests/contract.ts'),
      makeChange('M', 'apps/desktop/agent/src/nodes/fixtures/data.json'),
    ],
    numstat: { added: 120, deleted: 4, total: 124 },
    mode: 'commit-msg',
    message: 'test: add coverage',
  });
  assert.equal(res.ok, true);
  assert.equal(res.exemptReason, 'tests-only');
});

test('Tier 0: docs, logs, i18n, and style-only changes pass automatically', () => {
  const res = evaluateCloseoutSync({
    changes: [
      makeChange('M', 'docs/guides/getting-started.md'),
      makeChange('M', 'apps/desktop/client/ui/src/shared/i18n/en-US/common.yaml'),
      makeChange('M', 'apps/desktop/client/ui/src/features/editor/editor.css'),
      makeChange('A', 'CHANGELOG.md'),
    ],
    numstat: { added: 40, deleted: 10, total: 50 },
    mode: 'commit-msg',
    message: 'docs: tweak copy and styles',
  });
  assert.equal(res.ok, true);
  assert.equal(res.exemptReason, 'docs-or-tweaks-only');
});

test('Tier 0: <= 15 lines non-structural edit with 0 add/delete passes', () => {
  const res = evaluateCloseoutSync({
    changes: [makeChange('M', 'apps/desktop/client/ui/src/shared/utils/text.ts')],
    numstat: { added: 10, deleted: 5, total: 15 },
    mode: 'commit-msg',
    message: 'fix: minor typo in helper',
  });
  assert.equal(res.ok, true);
  assert.equal(res.exemptReason, 'small-non-structural-diff');
});

test('Tier 1: <= 15 lines structural edit is still blocked', () => {
  const res = evaluateCloseoutSync({
    changes: [makeChange('M', 'packages/shared-contracts/src/ipc/channelRegistry.ts')],
    numstat: { added: 2, deleted: 1, total: 3 },
    mode: 'commit-msg',
    message: 'feat: tweak ipc channel',
  });
  assert.equal(res.ok, false);
  assert.equal(res.missingRules.length, 1);
  assert.equal(res.missingRules[0].id, 'capability-inventory');
});

test('Tier 1: capability-inventory triggers on IPC, bootstrap, tool, and added/deleted views', () => {
  const triggers = [
    makeChange('M', 'packages/shared-contracts/src/ipc/manifests/projectAndFiles.manifest.ts'),
    makeChange('M', 'apps/desktop/client/shell/main/bootstrap/mainFeatureModules.ts'),
    makeChange('M', 'apps/desktop/agent/src/tool/ask-author.ts'),
    makeChange('A', 'apps/desktop/client/ui/src/features/demo/DemoPage.tsx'),
  ];

  for (const ch of triggers) {
    const blocked = evaluateCloseoutSync({
      changes: [ch],
      numstat: { added: 20, deleted: 0, total: 20 },
      mode: 'commit-msg',
      message: 'feat: structural update',
    });
    assert.equal(blocked.ok, false, `expected block for ${ch.path}`);
    assert.equal(blocked.missingRules[0].id, 'capability-inventory');

    const synced = evaluateCloseoutSync({
      changes: [ch, makeChange('M', 'docs/architecture/capability-inventory.md')],
      numstat: { added: 22, deleted: 0, total: 22 },
      mode: 'commit-msg',
      message: 'feat: structural update with inventory',
    });
    assert.equal(synced.ok, true, `expected pass for ${ch.path} when inventory is staged`);
  }
});

test('Tier 1: modifying an existing feature view without add/delete does not force inventory sync', () => {
  const res = evaluateCloseoutSync({
    changes: [makeChange('M', 'apps/desktop/client/ui/src/features/demo/DemoPage.tsx')],
    numstat: { added: 30, deleted: 5, total: 35 },
    mode: 'commit-msg',
    message: 'fix: adjust layout spacing',
  });
  assert.equal(res.ok, true);
  assert.equal(res.triggeredRules.length, 0);
});

test('Tier 1: architecture-spec triggers on contracts, db, security, deepInquiry, nodes, prompts', () => {
  const triggers = [
    'packages/shared-contracts/src/contracts/agent-contract.ts',
    'apps/desktop/client/shell/main/db/derivedIndexBus.ts',
    'packages/storage-engine/src/db/projectDatabase.ts',
    'apps/desktop/client/shell/main/security/domainAction.ts',
    'packages/shell-core/src/security/strictSecretVault.ts',
    'apps/desktop/client/shell/main/runtime/deepInquiry/branchMergeCoordinator.ts',
    'packages/creative-domains/src/runtime/deepInquiry/branchShadowWorkspace.ts',
    'apps/desktop/agent/src/nodes/multi-review-node.ts',
    'apps/desktop/agent/prompts/adjudicator-agent.yaml',
  ];
  const validTargets = [
    'docs/architecture/architecture-map.md',
    'docs/architecture/modules/04-chapter-chain-worldsim-review.md',
    '.trellis/spec/core/data-flow.md',
  ];

  for (let i = 0; i < triggers.length; i += 1) {
    const ch = makeChange('M', triggers[i]);
    const blocked = evaluateCloseoutSync({
      changes: [ch],
      numstat: { added: 25, deleted: 5, total: 30 },
      mode: 'commit-msg',
      message: 'refactor: update core module',
    });
    assert.equal(blocked.ok, false, `expected block for ${ch.path}`);
    assert.equal(blocked.missingRules[0].id, 'architecture-spec');

    const target = validTargets[i % validTargets.length];
    const synced = evaluateCloseoutSync({
      changes: [ch, makeChange('M', target)],
      numstat: { added: 27, deleted: 5, total: 32 },
      mode: 'commit-msg',
      message: 'refactor: update core module with spec',
    });
    assert.equal(synced.ok, true, `expected pass for ${ch.path} with ${target}`);
  }
});

test('Trailer: accepts valid Docs-Sync and Closeout-Sync reasons >= 6 non-whitespace chars', () => {
  const ch = [makeChange('M', 'apps/desktop/agent/src/nodes/brief-compiler-node.ts')];

  const docsSync = evaluateCloseoutSync({
    changes: ch,
    numstat: { added: 20, deleted: 5, total: 25 },
    mode: 'commit-msg',
    message: 'refactor: clean helper\n\nDocs-Sync: n/a (内部函数拆分无契约变化)',
  });
  assert.equal(docsSync.ok, true);
  assert.equal(docsSync.exemptReason, 'valid-trailer');

  const closeoutSync = evaluateCloseoutSync({
    changes: ch,
    numstat: { added: 20, deleted: 5, total: 25 },
    mode: 'commit-msg',
    message: 'refactor: rename local var\n\nCloseout-Sync: n/a (internal-refactor)',
  });
  assert.equal(closeoutSync.ok, true);
  assert.equal(closeoutSync.exemptReason, 'valid-trailer');
});

test('Trailer: rejects empty, whitespace-padded, and < 6 char reasons', () => {
  const ch = [makeChange('M', 'apps/desktop/agent/src/nodes/brief-compiler-node.ts')];
  const badMessages = [
    'refactor: x\n\nDocs-Sync: n/a ()',
    'refactor: x\n\nDocs-Sync: n/a (   )',
    'refactor: x\n\nDocs-Sync: n/a (short)',
    'refactor: x\n\nCloseout-Sync: n/a (无变更)',
    'refactor: x\n\nCloseout-Sync: n/a (a b c d e)',
  ];

  for (const message of badMessages) {
    const res = evaluateCloseoutSync({
      changes: ch,
      numstat: { added: 20, deleted: 5, total: 25 },
      mode: 'commit-msg',
      message,
    });
    assert.equal(res.ok, false, `expected reject for trailer in: ${message}`);
    assert.equal(res.trailer.valid, false);
    assert.equal(res.trailer.invalidAttempt, true);
  }
});

test('Trailer: ignores commented git commit lines and scissors section', () => {
  const trailer = parseSyncTrailer(
    'feat: demo\n# Docs-Sync: n/a (commented out reason)\n# ------------------------ >8 ------------------------\nDocs-Sync: n/a (ignored below scissors)',
  );
  assert.equal(trailer.valid, false);
  assert.equal(trailer.invalidAttempt, false);
});

test('Partial sync across multiple triggered rules stays blocked until all rules are satisfied', () => {
  const changes = [
    makeChange('M', 'apps/desktop/agent/src/tool/ask-author.ts'),
    makeChange('M', 'apps/desktop/agent/src/nodes/brief-compiler-node.ts'),
    makeChange('M', 'docs/architecture/capability-inventory.md'),
  ];
  const res = evaluateCloseoutSync({
    changes,
    numstat: { added: 30, deleted: 10, total: 40 },
    mode: 'commit-msg',
    message: 'feat: add tool and node logic',
  });
  assert.equal(res.ok, false);
  assert.equal(res.triggeredRules.length, 2);
  assert.equal(res.missingRules.length, 1);
  assert.equal(res.missingRules[0].id, 'architecture-spec');
});

test('Tier 1: nested 3+ level feature main views trigger capability-inventory on add/delete', () => {
  const nestedViews = [
    makeChange(
      'A',
      'apps/desktop/client/ui/src/features/deep-creative/v2/DeepInquiryWorkbench.tsx',
    ),
    makeChange(
      'D',
      'apps/desktop/client/ui/src/features/structure/stream/StreamPlotlineDrawer.tsx',
    ),
    makeChange(
      'A',
      'apps/desktop/client/ui/src/features/atlas/editor/AtlasEditorWorkbenchView.tsx',
    ),
  ];

  for (const ch of nestedViews) {
    const blocked = evaluateCloseoutSync({
      changes: [ch],
      numstat: { added: 10, deleted: 0, total: 10 },
      mode: 'commit-msg',
      message: 'feat: nested main view update',
    });
    assert.equal(blocked.ok, false, `expected block for ${ch.path}`);
    assert.equal(blocked.missingRules[0].id, 'capability-inventory');
  }
});

test('Tier 1: rename (R) moving structural file out and copy (C) creating main view are caught', () => {
  const movedOutToDocs = evaluateCloseoutSync({
    changes: [
      makeChange(
        'R100',
        'docs/archive/old-contract.md',
        'packages/shared-contracts/src/contracts/old-contract.ts',
      ),
    ],
    numstat: { added: 0, deleted: 0, total: 0 },
    mode: 'commit-msg',
    message: 'chore: archive contract',
  });
  assert.equal(movedOutToDocs.ok, false);
  assert.equal(movedOutToDocs.exempt, false);
  assert.equal(movedOutToDocs.missingRules[0].id, 'architecture-spec');

  const movedViewOut = evaluateCloseoutSync({
    changes: [
      makeChange(
        'R100',
        'apps/desktop/client/ui/src/shared/Legacy.tsx',
        'apps/desktop/client/ui/src/features/deep-creative/v2/DeepInquiryWorkbench.tsx',
      ),
    ],
    numstat: { added: 2, deleted: 2, total: 4 },
    mode: 'commit-msg',
    message: 'refactor: move workbench out of features',
  });
  assert.equal(movedViewOut.ok, false);
  assert.equal(movedViewOut.missingRules[0].id, 'capability-inventory');

  const copiedMainView = evaluateCloseoutSync({
    changes: [
      makeChange(
        'C100',
        'apps/desktop/client/ui/src/features/demo/CopiedModal.tsx',
        'apps/desktop/client/ui/src/shared/Template.tsx',
      ),
    ],
    numstat: { added: 5, deleted: 0, total: 5 },
    mode: 'commit-msg',
    message: 'feat: duplicate view',
  });
  assert.equal(copiedMainView.ok, false);
  assert.equal(copiedMainView.missingRules[0].id, 'capability-inventory');
});

test('Parsers handle NUL-delimited rename records and CLI args cleanly', () => {
  const changes = parseNameStatusZ(
    'R100\x00old/a.tsx\x00new/b.tsx\x00C100\x00src/t.tsx\x00src/t2.tsx\x00M\x00src/c.ts\x00',
  );
  assert.equal(changes.length, 3);
  assert.equal(changes[0].oldPath, 'old/a.tsx');
  assert.equal(changes[0].path, 'new/b.tsx');
  assert.equal(changes[0].isAddOrDelete, false);
  assert.equal(changes[0].isAddOrDeleteOrRename, true);
  assert.equal(changes[1].code, 'C');
  assert.equal(changes[1].isAddOrDelete, true);
  assert.equal(changes[1].isAddOrDeleteOrRename, true);
  assert.equal(changes[2].path, 'src/c.ts');

  const stats = parseNumstatZ(
    '10\t2\t\x00old/a.tsx\x00new/b.tsx\x00-\t-\tbin.png\x004\t1\tsrc/c.ts\x00',
  );
  assert.deepEqual(stats, { added: 14, deleted: 3, total: 17 });

  const cli = parseCliArgs(['--mode', 'commit-msg', '--msg-file', 'msg.txt', '--json']);
  assert.equal(cli.mode, 'commit-msg');
  assert.equal(cli.msgFile, 'msg.txt');
  assert.equal(cli.json, true);
  assert.throws(() => parseCliArgs(['--mode', 'commit-msg']));
});

test('probeSiblingPrivateRepo handles missing sibling directory without throwing', () => {
  const res = probeSiblingPrivateRepo('/nonexistent-sandbox-root/sample-repo');
  assert.equal(res.exists, false);
  assert.equal(res.dirName, 'sample-repo-private');
  assert.equal(res.dirtyCount, 0);
});
