import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import {
  CARD_SCHEMA_RELATIVE_PATH,
  projectDocumentSchema,
  type CardSchemaSpec,
} from '@closure/shared-contracts';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import type { CharacterGraphWriteState } from '../../main/characterGraph/commands';

export function createTempLockProject(tempDirs: string[], name: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `closure-lock-matrix-${name}-`));
  tempDirs.push(dir);
  return dir;
}

export function makeGraphWriteState(
  projectPath: string,
  doc: ReturnType<typeof projectDocumentSchema.parse>,
): CharacterGraphWriteState {
  const graph = doc.relationship_graph ?? { nodes: [], edges: [], version: 1, updatedBy: 'user' };
  return {
    projectId: 'proj-lock-matrix',
    projectPath,
    raw: {
      doc: doc as unknown as Record<string, unknown>,
      sha256: '0'.repeat(64),
      source: {
        work: { namespace: 'project', workId: doc.meta.id, registryId: 'proj-lock-matrix' },
        domain: 'project-document',
        sourceId: 'project.yaml',
        clock: 'project-document-version',
        revision: String(doc.meta.version),
        contentHash: '0'.repeat(64),
      },
      isSharded: false,
      rootSha256: '0'.repeat(64),
      compositeSha256: '0'.repeat(64),
    } as unknown as CharacterGraphWriteState['raw'],
    document: doc,
    graph,
    semanticRevision: doc.field_metadata?.relationship_graph?.version ?? 0,
  };
}

export function seedCardLockProject(dir: string) {
  const schemaSpec: CardSchemaSpec = {
    schemaVersion: 1,
    appliedPresetIds: [],
    customCategories: [],
    customFields: [
      {
        key: 'bloodline',
        label: '血脉根骨',
        control: 'text',
        appliesTo: ['character'],
        promptTier: 'core',
        lockPolicy: 'core_identity',
        secretScope: 'public',
        adultOnly: false,
      },
    ],
  };
  const schemaAbs = path.join(dir, CARD_SCHEMA_RELATIVE_PATH);
  mkdirSync(path.dirname(schemaAbs), { recursive: true });
  writeFileSync(schemaAbs, YAML.stringify(schemaSpec), 'utf8');

  const base = projectDocumentSchema.parse({
    ...createEmptyProjectDocument('Card Lock Matrix'),
    asset_cards: [
      {
        id: 'hero-core',
        type: 'character',
        name: '林渊',
        basics: { gender: '男', age: '19' },
        tags: ['主角'],
        details: { bloodline: '玄霜', note: '初登场' },
        locked: true,
        lockScope: 'core_identity',
        status: 'active',
      },
      {
        id: 'elder-full',
        type: 'character',
        name: '玄机子',
        tags: ['师父'],
        locked: true,
        lockScope: 'full_card',
        status: 'active',
      },
      { id: 'relic-legacy', type: 'prop', name: '镇魂铃', status: 'locked' },
    ],
  });
  saveProject(dir, base);
  return { base, schemaSpec };
}

export function seedGraphLockProject(dir: string) {
  const doc = projectDocumentSchema.parse({
    ...createEmptyProjectDocument('Graph Lock Matrix'),
    narrative_domain: { version: 1, cardNodes: [], issues: [] },
    asset_cards: [
      {
        id: 'c-core',
        type: 'character',
        name: '核心锁主角',
        locked: true,
        lockScope: 'core_identity',
        status: 'active',
      },
      {
        id: 'c-full',
        type: 'character',
        name: '整卡锁反派',
        locked: true,
        lockScope: 'full_card',
        status: 'active',
      },
      { id: 'c-peer', type: 'character', name: '同伴', status: 'active' },
    ],
    relationship_graph: {
      version: 1,
      updatedBy: 'user',
      nodes: [
        {
          id: 'n-core',
          assetCardId: 'c-core',
          label: '核心锁主角',
          type: 'character',
          locked: false,
        },
        {
          id: 'n-full',
          assetCardId: 'c-full',
          label: '整卡锁反派',
          type: 'character',
          locked: false,
        },
        { id: 'n-peer', assetCardId: 'c-peer', label: '同伴', type: 'character', locked: false },
      ],
      edges: [
        {
          id: 'e-open',
          from: 'n-core',
          to: 'n-peer',
          relationType: 'alliance',
          label: '初识',
          locked: false,
          sourceRefs: [],
        },
      ],
    },
  });
  saveProject(dir, doc);
  return doc;
}

export function seedFieldLockProject(dir: string) {
  const doc = projectDocumentSchema.parse({
    ...createEmptyProjectDocument('Field Lock Matrix'),
    asset_cards: [
      { id: 'c1', type: 'character', name: '甲', status: 'active' },
      { id: 'c2', type: 'character', name: '乙', status: 'active' },
    ],
    relationship_graph: {
      version: 1,
      updatedBy: 'user',
      nodes: [
        { id: 'n1', assetCardId: 'c1', label: '甲', type: 'character', locked: false },
        { id: 'n2', assetCardId: 'c2', label: '乙', type: 'character', locked: false },
      ],
      edges: [],
    },
  });
  saveProject(dir, doc);
  return doc;
}

export function seedSingleLockedPropProject(dir: string, lock: 'locked' | 'status') {
  const project = projectDocumentSchema.parse({
    ...createEmptyProjectDocument('Locked synthetic'),
    asset_cards: [
      {
        id: 'card',
        type: 'prop',
        name: '合成物件',
        ...(lock === 'locked' ? { locked: true, lockScope: 'full_card' } : { status: 'locked' }),
      },
    ],
  });
  saveProject(dir, project);
  return project;
}

export function makeDeleteAssetCardsPatch() {
  return {
    runId: 'synthetic',
    createdAt: new Date().toISOString(),
    patches: [
      {
        field: 'asset_cards' as const,
        action: 'delete' as const,
        data: null,
        fieldVersion: 1,
        generatedBy: 'synthetic',
      },
    ],
  };
}

export function seedEpisodeLockProject(dir: string) {
  const doc = projectDocumentSchema.parse({
    ...createEmptyProjectDocument('Episode Lock Matrix'),
    episode_outlines: [
      { id: 'ep-1', index: 0, title: '第一集（定稿锁定）', status: 'locked' },
      { id: 'ep-2', index: 1, title: '第二集（草稿）', status: 'planned' },
    ],
  });
  saveProject(dir, doc);
  return doc;
}
