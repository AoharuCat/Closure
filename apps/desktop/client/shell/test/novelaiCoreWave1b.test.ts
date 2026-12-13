import { describe, expect, it } from 'vitest';
import {
  MAX_PRECISE_REFERENCES,
  PRECISE_REFERENCE_ANLAS_COST,
  buildPreciseReferenceParameters,
  computeStructuredVersionDiff,
  createVersionTree,
  deduplicateSections,
  detectSectionDuplicates,
  detectTextDuplicates,
  layoutVersionTree,
  normalizePreciseReferences,
  parsePreciseReferencesFromMetadata,
  removeTextDuplicates,
  singleTagCore,
  summarizeVersionDiff,
  tagKey,
  type VersionTreeNodeInput,
} from '@closure/novelai-core';

describe('@closure/novelai-core Wave 1B v2.0.10+main pure algorithms', () => {
  describe('versionTree.ts horizontal swimlane layout', () => {
    const sampleNodes: VersionTreeNodeInput[] = [
      {
        id: 'v1',
        parentId: null,
        branchId: 'main',
        branchName: '主线',
        imageCount: 2,
        tags: ['1girl', 'sword'],
      },
      {
        id: 'v2',
        parentId: 'v1',
        branchId: 'main',
        branchName: '主线',
        imageCount: 1,
        tags: ['1girl', 'sword', 'rain'],
      },
      {
        id: 'v3',
        parentId: 'v2',
        branchId: 'main',
        branchName: '主线',
        imageCount: 3,
        tags: ['1girl', 'sword', 'moonlight'],
      },
      {
        id: 'b1',
        parentId: 'v1',
        branchId: 'alt-1',
        branchName: '雪夜分支',
        imageCount: 2,
        tags: ['1girl', 'snow'],
      },
      {
        id: 'b2',
        parentId: 'b1',
        branchId: 'alt-1',
        branchName: '雪夜分支',
        imageCount: 1,
        tags: ['1girl', 'snow', 'lantern'],
      },
      {
        id: 'b3',
        parentId: 'v2',
        branchId: 'alt-2',
        branchName: '黄昏分支',
        imageCount: 1,
        tags: ['1girl', 'sunset'],
      },
    ];

    it('lays out main trunk on row 0, branches on new rows, same generation strictly same column, with SVG elbows & ancestor chain', () => {
      const tree = createVersionTree(sampleNodes);
      expect(tree.descendants.get('v1')?.map((n) => n.id)).toHaveLength(6);

      const layout = layoutVersionTree(sampleNodes, { activeNodeId: 'b2' });
      const byId = new Map(layout.nodes.map((n) => [n.id, n]));

      // Row 0 main trunk extends rightward
      expect(byId.get('v1')?.row).toBe(0);
      expect(byId.get('v2')?.row).toBe(0);
      expect(byId.get('v3')?.row).toBe(0);

      // Same generation strictly same column (depth === col)
      expect(byId.get('v1')?.col).toBe(0);
      expect(byId.get('v2')?.col).toBe(1);
      expect(byId.get('b1')?.col).toBe(1);
      expect(byId.get('v3')?.col).toBe(2);
      expect(byId.get('b2')?.col).toBe(2);
      expect(byId.get('b3')?.col).toBe(2);

      // Branch children allocate distinct non-overlapping rows
      expect(byId.get('b1')?.row).toBeGreaterThan(0);
      expect(byId.get('b3')?.row).toBeGreaterThan(0);
      expect(byId.get('b1')?.row).not.toBe(byId.get('b3')?.row);

      // Active node to root ancestor chain highlighted
      expect(layout.ancestorPathIds).toEqual(['b2', 'b1', 'v1']);
      expect(layout.ancestorEdgeIds).toEqual(['b1->b2', 'v1->b1']);
      expect(byId.get('b2')?.isActive).toBe(true);
      expect(byId.get('b1')?.isOnAncestorChain).toBe(true);
      expect(byId.get('v2')?.isOnAncestorChain).toBe(false);

      // SVG elbow connectors generated
      const branchEdge = layout.edges.find((e) => e.id === 'v1->b1');
      expect(branchEdge?.pathD).toMatch(/^M \d+ \d+ H \d+ V \d+ H \d+$/);
      expect(branchEdge?.isAncestorEdge).toBe(true);

      // Stats
      expect(layout.stats.totalNodes).toBe(6);
      expect(layout.stats.branchCount).toBe(3);
      expect(layout.stats.totalImages).toBe(10);
      expect(layout.stats.maxDepth).toBe(2);
    });

    it('supports subtree folding and tag search filtering preserving ancestors', () => {
      const folded = layoutVersionTree(sampleNodes, { collapsedIds: ['b1'] });
      expect(folded.nodes.some((n) => n.id === 'b2')).toBe(false);
      expect(folded.hiddenIds).toContain('b2');
      expect(folded.nodes.find((n) => n.id === 'b1')?.hiddenDescendantCount).toBe(1);

      const searched = layoutVersionTree(sampleNodes, { searchQuery: 'lantern' });
      expect(searched.matchedIds).toEqual(['b2']);
      expect(searched.nodes.map((n) => n.id).sort()).toEqual(['b1', 'b2', 'v1']);
    });

    it('P1-7: places pure-cycle graphs (A->B->A and self-loop A->A) without dropping any nodes', () => {
      const twoCycle: VersionTreeNodeInput[] = [
        { id: 'a', parentId: 'b', branchId: 'cyc', branchName: '循环分支', imageCount: 1 },
        { id: 'b', parentId: 'a', branchId: 'cyc', branchName: '循环分支', imageCount: 2 },
      ];
      const twoLayout = layoutVersionTree(twoCycle);
      expect(twoLayout.nodes.map((n) => n.id).sort()).toEqual(['a', 'b']);
      expect(twoLayout.stats.visibleNodes).toBe(2);
      expect(twoLayout.edges.every((e) => e.parentId !== e.childId)).toBe(true);

      const selfLoop: VersionTreeNodeInput[] = [
        { id: 'solo', parentId: 'solo', branchId: 'self', branchName: '自环', imageCount: 1 },
      ];
      const selfLayout = layoutVersionTree(selfLoop);
      expect(selfLayout.nodes.map((n) => n.id)).toEqual(['solo']);
      expect(selfLayout.edges).toHaveLength(0);
    });
  });

  describe('versionDiff.ts structured diff and summary', () => {
    it('detects base/character/negative tag diffs, parameter/resolution/seed/preciseRef/op changes, and builds single-line summary', () => {
      const diff = computeStructuredVersionDiff(
        {
          prompt: '1girl, long hair, 1.2::blue eyes::',
          negativePrompt: 'lowres, bad hands',
          characters: [
            {
              id: 'c1',
              label: '林晚照',
              prompt: 'black cloak, katana',
              negativePrompt: '',
              position: 'B3',
            },
          ],
          width: 832,
          height: 1216,
          steps: 28,
          cfgScale: 5.5,
          sampler: 'k_euler_ancestral',
          seed: 1001,
          preciseReferences: [
            { id: 'p1', type: 'character', strength: 1, fidelity: 1, keepOriginalOutfit: false },
          ],
          operationKind: 'generate',
        },
        {
          prompt: '1girl, long hair, 1.5::blue eyes::, rain',
          negativePrompt: 'lowres, watermark',
          characters: [
            {
              id: 'c1',
              label: '林晚照',
              prompt: 'black cloak, glowing blade',
              negativePrompt: '',
              position: 'C3',
            },
            {
              id: 'c2',
              label: '沈砚',
              prompt: '1boy, silver hair',
              negativePrompt: '',
              position: 'D3',
            },
          ],
          width: 768,
          height: 1344,
          steps: 23,
          cfgScale: 6.5,
          sampler: 'k_dpmpp_2m',
          seed: 2002,
          preciseReferences: [
            {
              id: 'p1',
              type: 'character_mainoutfit',
              strength: 3.5,
              fidelity: 1,
              keepOriginalOutfit: true,
            },
            { id: 'p2', type: 'style', strength: 2.0, fidelity: 1 },
          ],
          operationKind: 'img2img',
        },
      );

      expect(diff.empty).toBe(false);
      expect(diff.basePositiveChanges.some((c) => c.kind === 'added' && c.tag === 'rain')).toBe(
        true,
      );
      expect(
        diff.basePositiveChanges.some((c) => c.kind === 'weight_changed' && c.tag === 'blue eyes'),
      ).toBe(true);
      expect(
        diff.baseNegativeChanges.some((c) => c.kind === 'removed' && c.tag === 'bad hands'),
      ).toBe(true);
      expect(
        diff.baseNegativeChanges.some((c) => c.kind === 'added' && c.tag === 'watermark'),
      ).toBe(true);
      expect(
        diff.characterSlotChanges.some((c) => c.characterId === 'c2' && c.kind === 'added'),
      ).toBe(true);
      expect(diff.resolutionChange).toEqual({ from: [832, 1216], to: [768, 1344] });
      expect(diff.operationChange).toEqual({ from: 'generate', to: 'img2img' });
      expect(diff.preciseReferenceSummary.changed).toBe(true);
      expect(diff.preciseReferenceSummary.fromCount).toBe(1);
      expect(diff.preciseReferenceSummary.toCount).toBe(2);

      const summary = summarizeVersionDiff(diff);
      expect(summary).toContain('768×1344');
      expect(summary.length).toBeGreaterThan(5);
    });
  });

  describe('duplicateTags.ts v2.0.9 section duplicate detection & dedup', () => {
    it('normalizes case/underscores/braces, distinguishes redundant vs weight_conflict, and isolates across sections', () => {
      expect(singleTagCore('1.3::Long_Hair::')).toBe('Long_Hair');
      expect(tagKey('{{Long_Hair}}')).toBe('long hair');

      const textDups = detectTextDuplicates(
        '1girl, long_hair, Long Hair, 1.3::long hair::, blue eyes',
      );
      expect(textDups).toHaveLength(2);
      expect(textDups[0]?.kind).toBe('redundant');
      expect(textDups[0]?.removable).toBe(true);
      expect(textDups[1]?.kind).toBe('weight_conflict');
      expect(textDups[1]?.removable).toBe(false);

      const cleaned = removeTextDuplicates(
        '1girl, long_hair, Long Hair, 1.3::long hair::, blue eyes',
      );
      expect(cleaned.removedCount).toBe(1);
      expect(cleaned.conflictCount).toBe(1);
      expect(cleaned.text).toContain('long_hair');
      expect(cleaned.text).toContain('1.3::long hair::');
      expect(cleaned.text).not.toContain('Long Hair');

      // Cross-section same tags are NOT flagged as duplicates
      const reports = detectSectionDuplicates([
        { sectionId: 'base:prompt', text: '1girl, blue eyes, BLUE_EYES' },
        { sectionId: 'character:c1:prompt', text: 'blue eyes, sword' },
        { sectionId: 'base:undesired', text: 'lowres, Lowres, 1.4::lowres::' },
      ]);
      expect(reports[0]?.removableCount).toBe(1);
      expect(reports[1]?.removableCount).toBe(0);
      expect(reports[2]?.removableCount).toBe(1);
      expect(reports[2]?.conflictCount).toBe(1);

      const deduped = deduplicateSections([
        { sectionId: 'base:prompt', text: '1girl, blue eyes, BLUE_EYES' },
        { sectionId: 'character:c1:prompt', text: 'blue eyes, sword' },
      ]);
      expect(deduped.totalRemoved).toBe(1);
      expect(deduped.sections[1]?.text).toBe('blue eyes, sword');
    });
  });

  describe('preciseReference.ts v2.0.10 V5 Full Precise Reference', () => {
    it('supports character+keepOriginalOutfit, style, character&style, outfit/costume, up to 16 items, strength 0..5, and PNG metadata recovery', () => {
      const normalized = normalizePreciseReferences(
        [
          {
            id: 'r1',
            kind: 'character',
            keepOriginalOutfit: true,
            strength: 4.5,
            imageBase64: 'AAAA',
          },
          { id: 'r2', kind: 'outfit', strength: 6.5, imageBase64: 'BBBB' }, // clamped to 5 on V5
          { id: 'r3', kind: 'style', strength: 2.2, imageBase64: 'CCCC' },
          {
            id: 'r4',
            kind: 'character&style',
            keepOriginalOutfit: false,
            strength: 1.5,
            imageBase64: 'DDDD',
          },
        ],
        'nai-diffusion-5-full',
      );
      expect(normalized.map((r) => r.wireType)).toEqual([
        'character_mainoutfit',
        'costume',
        'style',
        'character&style_anyoutfit',
      ]);
      expect(normalized[1]?.strength).toBe(5);

      const built = buildPreciseReferenceParameters(
        [
          {
            id: 'r1',
            kind: 'character',
            keepOriginalOutfit: true,
            strength: 3.5,
            imageBase64: 'AAAA',
          },
          { id: 'r2', kind: 'outfit', strength: 2.0, imageBase64: 'BBBB' },
          { id: 'r3', kind: 'style', strength: 1.0 }, // missing image -> skipped, not billed
        ],
        'nai-diffusion-5-full',
      );
      expect(built.activeCount).toBe(2);
      expect(built.skippedCount).toBe(1);
      expect(built.estimatedExtraAnlas).toBe(2 * PRECISE_REFERENCE_ANLAS_COST);
      expect(built.forcedEffort).toBe('High');
      expect(built.director_reference_descriptions.map((d) => d.caption.base_caption)).toEqual([
        'character_mainoutfit',
        'costume',
      ]);
      expect(built.director_reference_secondary_strength_values).toEqual([0, 0]);

      // Reject > 16
      const seventeen = Array.from({ length: MAX_PRECISE_REFERENCES + 1 }, (_, i) => ({
        id: `ref-${i}`,
        kind: 'style' as const,
        strength: 1,
        imageBase64: 'AAAA',
      }));
      expect(() => buildPreciseReferenceParameters(seventeen, 'nai-diffusion-5-full')).toThrow(
        /exceeds maximum/,
      );

      // PNG metadata recovery (without embedded reference pixels -> missingImage: true)
      const restored = parsePreciseReferencesFromMetadata({
        director_reference_descriptions: [
          { caption: { base_caption: 'character_mainoutfit', char_captions: [] } },
          { caption: { base_caption: 'costume', char_captions: [] } },
        ],
        director_reference_strengths: [3.2, 4.0],
        director_reference_secondary_strengths: [0, 0],
      });
      expect(restored).toHaveLength(2);
      expect(restored[0]?.uiKind).toBe('character');
      expect(restored[0]?.keepOriginalOutfit).toBe(true);
      expect(restored[0]?.strength).toBe(3.2);
      expect(restored[0]?.missingImage).toBe(true);
      expect(restored[1]?.uiKind).toBe('outfit');
    });
  });
});
