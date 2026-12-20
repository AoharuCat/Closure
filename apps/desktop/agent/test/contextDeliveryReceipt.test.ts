import { describe, expect, it } from 'vitest';
import {
  createDefaultWritingRulesConfig,
  episodeOutlineSchema,
  type SceneGraph,
} from '@closure/shared-contracts';
import {
  buildContextDeliveryReceipt,
  estimateContextBlockTokens,
} from '../src/runtime/contextDeliveryReceipt';
import { compileChapterStoryContext } from '../src/runtime/storyContextCompiler';

function makeSceneGraph(): SceneGraph {
  return {
    nodes: [
      {
        id: 'sc-1',
        episodeId: 'ep-1',
        title: '雨夜码头的试探',
        summary: '林昭与掌柜在雾气中对质',
        storyTime: 1,
        presentationOrder: { chapter: 0, pos: 0 },
        role: 'core-anchor',
        lineTags: ['main'],
        assetRefs: ['char-lin'],
        location_refs: [],
      },
    ],
    edges: [],
    lines: [],
    art_overrides: [],
    version: 1,
    updatedBy: 'user',
  };
}

describe('C3.2 ContextDeliveryReceipt & storyContextCompiler integration', () => {
  it('estimates tokens deterministically for empty, Latin, and CJK text', () => {
    expect(estimateContextBlockTokens('')).toBe(0);
    expect(estimateContextBlockTokens('   ')).toBe(0);
    expect(estimateContextBlockTokens(null)).toBe(0);
    expect(estimateContextBlockTokens('hello world')).toBeGreaterThan(0);
    expect(estimateContextBlockTokens('雨夜码头上的铁链声回荡在海雾之中')).toBeGreaterThan(5);
  });

  it('produces deeply frozen receipts covering selected, compressed, dropped, muted slots, and missing_required blocks', () => {
    const receipt = buildContextDeliveryReceipt({
      episodeId: 'ep-1',
      effectiveEpisodeIds: ['ep-1'],
      chapterNodes: [],
      spatialAndWorldSimContext: `${'甲'.repeat(2198)}…`,
      writingRulesAndContractContext: 'bookDistributionProfile: public_serialized',
      climaxDirectiveContext: '',
      activeDecisions: [{ id: 'd1', summary: '保留盐司暗线' }],
      mutedClosureSlots: ['prose_order', 'camera.D6'],
      initialArtifacts: {
        story_decisions: [
          { id: 'd1', summary: '保留盐司暗线' },
          { id: 'd2', summary: '已裁掉的旧决策' },
        ],
        required_context_blocks: ['character_bible'],
      },
    });

    expect(Object.isFrozen(receipt)).toBe(true);
    expect(Object.isFrozen(receipt.blocks)).toBe(true);
    expect(Object.isFrozen(receipt.effectiveEpisodeIds)).toBe(true);
    expect(Object.isFrozen(receipt.mutedClosureSlots)).toBe(true);
    for (const block of receipt.blocks) {
      expect(Object.isFrozen(block)).toBe(true);
    }

    const byId = new Map(receipt.blocks.map((b) => [b.blockId, b]));
    expect(byId.get('chapter_nodes')?.status).toBe('missing_required');
    expect(byId.get('spatial_world_sim')?.status).toBe('compressed');
    expect(byId.get('writing_rules_contract')?.status).toBe('selected');
    expect(byId.get('climax_directive')?.status).toBe('dropped');
    expect(byId.get('active_decisions')?.status).toBe('compressed');
    expect(byId.get('muted_slot:prose_order')?.status).toBe('dropped');
    expect(byId.get('muted_slot:camera.D6')?.status).toBe('dropped');
    expect(byId.get('character_bible')?.status).toBe('missing_required');

    expect(receipt.selectedCount).toBe(1);
    expect(receipt.compressedCount).toBe(2);
    expect(receipt.droppedCount).toBe(3);
    expect(receipt.missingRequiredCount).toBe(2);
    expect(receipt.totalEstimatedTokens).toBeGreaterThan(0);
  });

  it('does not misclassify short prose ending with Chinese or ASCII ellipsis as compressed', () => {
    const receipt = buildContextDeliveryReceipt({
      episodeId: 'ep-2',
      effectiveEpisodeIds: ['ep-2'],
      chapterNodes: [{ id: 'sc-2' }],
      spatialAndWorldSimContext: '码头雾气渐浓，远处灯塔若隐若现……',
      writingRulesAndContractContext: 'previousChapterTail: 她合上账本，轻声道：“再等等……”',
      climaxDirectiveContext: '留白收束...',
      activeDecisions: [],
    });

    const byId = new Map(receipt.blocks.map((b) => [b.blockId, b]));
    expect(byId.get('spatial_world_sim')?.status).toBe('selected');
    expect(byId.get('writing_rules_contract')?.status).toBe('selected');
    expect(byId.get('climax_directive')?.status).toBe('selected');
    expect(receipt.compressedCount).toBe(0);
  });

  it('attaches read-only deliveryReceipt to compileChapterStoryContext without altering legacy fields', () => {
    const rules = createDefaultWritingRulesConfig({ bookDistributionProfile: 'public_serialized' });
    const episodes = [
      episodeOutlineSchema.parse({
        id: 'ep-1',
        index: 0,
        title: '第一集',
        purpose: '交锋',
        hook: '停步声',
        sceneRefs: ['sc-1'],
      }),
    ];

    const compiled = compileChapterStoryContext({
      projectPath: '',
      episodeId: 'ep-1',
      episodeOutlines: episodes,
      sceneGraph: makeSceneGraph(),
      initialArtifacts: {
        writing_rules: rules,
        creative_brief: { commitments: ['守住人物动机'] },
        story_decisions: [
          {
            id: 'dec-1',
            summary: '第一章不暴露幕后黑手',
            status: 'decided',
            source: 'author',
          },
        ],
      },
      tavernSovereignty: {
        enabled: true,
        styleSovereignty: 'tavern_auto_yield',
        replacedSlots: ['prose_order'],
        relaxedAuditDimensions: [],
        pureProsePhase2: false,
      },
    });

    // Legacy fields preserved identically
    expect(compiled.effectiveEpisodeIds).toEqual(['ep-1']);
    expect(compiled.chapterNodes).toHaveLength(1);
    expect(compiled.writingRulesAndContractContext).toContain('public_serialized');
    expect(compiled.activeDecisions).toHaveLength(1);
    expect(compiled.mutedClosureSlots).toEqual(['prose_order']);

    // Additive frozen deliveryReceipt
    expect(compiled.deliveryReceipt).toBeDefined();
    expect(Object.isFrozen(compiled.deliveryReceipt)).toBe(true);
    expect(compiled.deliveryReceipt?.schemaVersion).toBe(1);
    expect(compiled.deliveryReceipt?.missingRequiredCount).toBe(0);
    expect(compiled.deliveryReceipt?.mutedClosureSlots).toEqual(['prose_order']);
    const blockIds = compiled.deliveryReceipt?.blocks.map((b) => b.blockId) ?? [];
    expect(blockIds).toEqual([
      'chapter_nodes',
      'spatial_world_sim',
      'writing_rules_contract',
      'climax_directive',
      'active_decisions',
      'muted_slot:prose_order',
    ]);
  });
});
