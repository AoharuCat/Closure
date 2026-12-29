import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  analyzeLockGuardsText,
  checkLockIntegrityGuards,
  loadRegisteredProjectEditLockCodes,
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

test('repository passes checkLockIntegrityGuards with zero issues', () => {
  const res = checkLockIntegrityGuards(ROOT);
  assert.equal(res.issues.length, 0, res.issues.join('\n'));
  assert.ok(res.registeredCount >= 8);
});
