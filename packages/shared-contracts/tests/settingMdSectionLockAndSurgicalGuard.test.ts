import { describe, expect, it } from 'vitest';
import type { SettingMdAction } from '../src/contracts/setting-md-edit';
import {
  BLIND_REF_TOKEN_PREFIX,
  BLIND_REF_TOKEN_SUFFIX,
  parseSettingMdLockedSegments,
  restoreBlindRefTokens,
  sealSettingMdLockedSections,
  stripSettingMdLockMarkersForIndex,
} from '../src/contracts/setting-md-section-lock';
import {
  SURGICAL_PATCH_MAX_OLD_TEXT_CHARS,
  SURGICAL_PATCH_MAX_OPS_PER_DOC,
  validateAndApplySurgicalSettingMdActions,
} from '../src/contracts/setting-md-surgical-guard';

const MIXED_DOC = [
  '---',
  "id: 'world-laws'",
  "type: 'world_rule'",
  "tags: ['法则']",
  "visibility: 'public'",
  "rating_scope: 'general'",
  "custom_key: 'keep-verbatim'",
  '---',
  '# 世界铁律',
  '',
  '<!-- LOCKED: core-law -->',
  '死者不可复生，代价用 $& 与 $1 记账。',
  '<!-- /LOCKED -->',
  '',
  '## 公开设定',
  '',
  '北方群山终年积雪，商队只在夏季通行。',
  '南方港口海风湿热，常年有远洋船队停泊。',
  '中部平原沃野千里，是帝国最主要的产粮区。',
  '',
  '## 隐秘史诗 <!-- locked -->',
  '第一纪元曾有双月凌空。',
  '### 子条目',
  '```bash',
  '# 代码块内井号不提前终止标题锁',
  'echo locked',
  '```',
  '双月坠落引发大灾变。',
  '',
  '## 后续演进',
  '',
  '当前纪元历法以城邦建城为元年。',
  '<!-- AUTHOR_ONLY -->',
  '作者私密伏笔：主角真实身份是前朝遗孤。',
  '<!-- /AUTHOR_ONLY -->',
  '普通公开结语保持可编辑状态。',
].join('\n');

describe('setting-md-section-lock', () => {
  it('parses comment fences, heading locks, and inline AUTHOR_ONLY with exact offsets', () => {
    const parsed = parseSettingMdLockedSegments(MIXED_DOC);
    expect(parsed.frontmatterEnd).toBeGreaterThan(0);
    expect(parsed.segments.map((s) => s.kind)).toEqual([
      'comment_fence',
      'heading_section',
      'inline_author_only',
    ]);
    expect(parsed.segments[0]!.rawText).toContain('死者不可复生');
    expect(parsed.segments[1]!.rawText).toContain('## 隐秘史诗 <!-- locked -->');
    expect(parsed.segments[1]!.rawText).toContain('双月坠落引发大灾变。');
    expect(parsed.segments[1]!.rawText).not.toContain('## 后续演进');
    expect(parsed.segments[2]!.rawText).toContain('作者私密伏笔');
  });

  it('tracks nested <!-- LOCKED --> depth without premature unlock', () => {
    const doc = [
      '前段可写。',
      '<!-- LOCKED -->',
      '外层起点',
      '<!-- CLOSURE_LOCKED: nested -->',
      '内层内容',
      '<!-- /CLOSURE_LOCKED -->',
      '外层仍在锁内',
      '<!-- /LOCKED -->',
      '尾段可写。',
    ].join('\n');
    const parsed = parseSettingMdLockedSegments(doc);
    expect(parsed.segments).toHaveLength(1);
    expect(parsed.segments[0]!.rawText).toContain('外层仍在锁内');
    expect(parsed.segments[0]!.rawText).not.toContain('尾段可写');
  });

  it('fails closed to EOF on unclosed <!-- LOCKED --> and unclosed AUTHOR_ONLY', () => {
    const unclosedLock = '开头可写。\n<!-- LOCKED -->\n永不闭合的正文\n后续全锁';
    const lockParsed = parseSettingMdLockedSegments(unclosedLock);
    expect(lockParsed.segments).toHaveLength(1);
    expect(lockParsed.segments[0]!.end).toBe(unclosedLock.length);
    expect(lockParsed.segments[0]!.rawText).toContain('后续全锁');

    const unclosedAuthor = '开头可写。\n<author_only>\n未闭合隐私\n后续全锁';
    const authorParsed = parseSettingMdLockedSegments(unclosedAuthor);
    expect(authorParsed.segments).toHaveLength(1);
    expect(authorParsed.segments[0]!.kind).toBe('inline_author_only');
    expect(authorParsed.segments[0]!.end).toBe(unclosedAuthor.length);
  });

  it('ignores literal lock markers inside fenced code blocks (backticks and tildes)', () => {
    const doc = [
      '# 教程',
      '```markdown',
      '<!-- LOCKED -->',
      '示例不会锁住下文',
      '```',
      '~~~md',
      '## 示例标题 <!-- locked -->',
      '~~~',
      '正文完全可写。',
    ].join('\n');
    const parsed = parseSettingMdLockedSegments(doc);
    expect(parsed.segments).toHaveLength(0);
  });

  it('locks whole body on frontmatter locked: true or ai_editable: false', () => {
    const docA = '---\nid: a\nlocked: true\n---\n# 标题\n正文不可动。';
    const docB = '---\nid: b\nai_editable: false\n---\n# 标题\n正文不可动。';
    const handleA = sealSettingMdLockedSections(docA, { docId: 'a' });
    const handleB = sealSettingMdLockedSections(docB, { docId: 'b' });
    expect(handleA.tokenCount).toBe(1);
    expect(handleA.writableCharCount).toBe(0);
    expect(handleA.maskedDocument).not.toContain('正文不可动');
    expect(handleB.tokenCount).toBe(1);
    expect(handleB.writableCharCount).toBe(0);
  });

  it('stores raw locked text privately in WeakMap with unique 64-bit CSPRNG nonces and lossless restore', () => {
    const handle1 = sealSettingMdLockedSections(MIXED_DOC, { docId: 'world-laws' });
    const handle2 = sealSettingMdLockedSections(MIXED_DOC, { docId: 'world-laws' });
    expect(handle1.tokenCount).toBe(3);
    expect(handle1.maskedTokenSpans[0]!.token).not.toBe(handle2.maskedTokenSpans[0]!.token);

    const serialized = JSON.stringify(handle1);
    expect(serialized).not.toContain('死者不可复生');
    expect(serialized).not.toContain('双月凌空');
    expect(serialized).not.toContain('前朝遗孤');

    const editedMasked = handle1.maskedDocument.replace(
      '北方群山终年积雪，商队只在夏季通行。',
      '北方群山终年积雪，仅盛夏两月可通行商队。',
    );
    const restored = restoreBlindRefTokens(handle1, editedMasked);
    expect(restored.ok).toBe(true);
    if (!restored.ok) return;
    expect(restored.verifiedTokenCount).toBe(3);
    expect(restored.restoredDocument).toContain('死者不可复生，代价用 $& 与 $1 记账。');
    expect(restored.restoredDocument).toContain('作者私密伏笔：主角真实身份是前朝遗孤。');
    expect(restored.restoredDocument).toContain('北方群山终年积雪，仅盛夏两月可通行商队。');
  });

  it('rejects invalid handles and deleted, duplicated, reordered, forged, or corrupted tokens', () => {
    const handle = sealSettingMdLockedSections(MIXED_DOC, { docId: 'world-laws' });
    const [t0, t1] = handle.maskedTokenSpans.map((s) => s.token);
    expect(t0).toBeTruthy();
    expect(t1).toBeTruthy();

    const clonedHandle = { ...handle };
    const invalidRes = restoreBlindRefTokens(clonedHandle, handle.maskedDocument);
    expect(invalidRes.ok).toBe(false);
    if (!invalidRes.ok) expect(invalidRes.code).toBe('vault_handle_invalid');

    const deletedRes = restoreBlindRefTokens(handle, handle.maskedDocument.replace(t0!, ''));
    expect(deletedRes.ok).toBe(false);
    if (!deletedRes.ok) expect(deletedRes.code).toBe('token_deleted');

    const dupRes = restoreBlindRefTokens(
      handle,
      handle.maskedDocument.replace(t0!, `${t0!}\n${t0!}`),
    );
    expect(dupRes.ok).toBe(false);
    if (!dupRes.ok) expect(dupRes.code).toBe('token_duplicated');

    const swapped = handle.maskedDocument
      .replace(t0!, '__TMP_SWAP__')
      .replace(t1!, t0!)
      .replace('__TMP_SWAP__', t1!);
    const reorderRes = restoreBlindRefTokens(handle, swapped);
    expect(reorderRes.ok).toBe(false);
    if (!reorderRes.ok) expect(reorderRes.code).toBe('token_reordered');

    const forged = `${handle.maskedDocument}\n${BLIND_REF_TOKEN_PREFIX}deadbeef01234567:9${BLIND_REF_TOKEN_SUFFIX}`;
    const forgedRes = restoreBlindRefTokens(handle, forged);
    expect(forgedRes.ok).toBe(false);
    if (!forgedRes.ok) expect(forgedRes.code).toBe('token_forged_or_tampered');

    const truncated = handle.maskedDocument.replace(t0!, t0!.slice(0, -1));
    const fragmentRes = restoreBlindRefTokens(handle, truncated);
    expect(fragmentRes.ok).toBe(false);
    if (!fragmentRes.ok) expect(fragmentRes.code).toBe('token_fragment_corrupted');
  });

  it('rejects post-restore boundary tampering and injected lock/restricted markers', () => {
    const handle = sealSettingMdLockedSections(MIXED_DOC, { docId: 'world-laws' });
    const t1 = handle.maskedTokenSpans[1]!.token;

    const swallowed = handle.maskedDocument.replace(
      '北方群山终年积雪，商队只在夏季通行。',
      '<!-- LOCKED -->\n北方群山终年积雪，商队只在夏季通行。',
    );
    const swallowRes = restoreBlindRefTokens(handle, swallowed);
    expect(swallowRes.ok).toBe(false);
    if (!swallowRes.ok) expect(swallowRes.code).toBe('locked_boundary_tampered');

    const prefixHeading = handle.maskedDocument.replace(t1, `破坏前缀${t1}`);
    const prefixRes = restoreBlindRefTokens(handle, prefixHeading);
    expect(prefixRes.ok).toBe(false);
    if (!prefixRes.ok) expect(prefixRes.code).toBe('locked_boundary_tampered');

    const injectedClosed = handle.maskedDocument.replace(
      '普通公开结语保持可编辑状态。',
      '<!-- LOCKED -->新锁<!-- /LOCKED -->',
    );
    const injectRes = restoreBlindRefTokens(handle, injectedClosed);
    expect(injectRes.ok).toBe(false);
    if (!injectRes.ok) expect(injectRes.code).toBe('injected_lock_or_restricted_marker');

    const injectedAdult = handle.maskedDocument.replace(
      '普通公开结语保持可编辑状态。',
      '<!-- ADULT_ONLY -->隐藏文本<!-- /ADULT_ONLY -->',
    );
    const adultRes = restoreBlindRefTokens(handle, injectedAdult);
    expect(adultRes.ok).toBe(false);
    if (!adultRes.ok) expect(adultRes.code).toBe('injected_lock_or_restricted_marker');
  });

  it('stripSettingMdLockMarkersForIndex strips only LOCKED tags while preserving prose and code blocks', () => {
    const body = [
      '<!-- LOCKED: core -->',
      '核心铁律正文必须被检索到。',
      '<!-- /LOCKED -->',
      '## 隐秘章 <!-- locked -->',
      '隐秘章正文。',
      '```md',
      '<!-- LOCKED -->',
      '```',
      '<!-- AUTHOR_ONLY -->私密<!-- /AUTHOR_ONLY -->',
    ].join('\n');
    const stripped = stripSettingMdLockMarkersForIndex(body);
    expect(stripped).toContain('核心铁律正文必须被检索到。');
    expect(stripped).toContain('## 隐秘章');
    expect(stripped).not.toContain('<!-- LOCKED: core -->');
    expect(stripped).not.toContain('<!-- /LOCKED -->');
    expect(stripped).not.toContain('<!-- locked -->');
    expect(stripped).toContain('```md\n<!-- LOCKED -->\n```');
    expect(stripped).toContain('<!-- AUTHOR_ONLY -->私密<!-- /AUTHOR_ONLY -->');
  });
});

describe('setting-md-surgical-guard', () => {
  it('applies multiple non-overlapping edits atomically while preserving locked sections and metadata', () => {
    const actions: SettingMdAction[] = [
      {
        op: 'replace_span',
        anchor: { quote: '北方群山终年积雪，商队只在夏季通行。' },
        replacement: '北方群山终年积雪，仅盛夏开放商道。',
      },
      {
        op: 'insert_after',
        anchor: { quote: '当前纪元历法以城邦建城为元年。' },
        insertion: '\n\n历法由议会天文台统一校准。',
      },
      {
        op: 'update_meta',
        tags: ['法则', '地理'],
      },
    ];
    const res = validateAndApplySurgicalSettingMdActions(MIXED_DOC, actions, {
      docId: 'world-laws',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.appliedCount).toBe(3);
    expect(res.stats.verifiedLockedTokens).toBe(3);
    expect(res.content).toContain('北方群山终年积雪，仅盛夏开放商道。');
    expect(res.content).toContain('历法由议会天文台统一校准。');
    expect(res.content).toContain("tags: ['法则', '地理']");
    expect(res.content).toContain("custom_key: 'keep-verbatim'");
    expect(res.content).toContain('死者不可复生，代价用 $& 与 $1 记账。');
    expect(res.content).toContain('作者私密伏笔：主角真实身份是前朝遗孤。');
  });

  it('enforces oldText <= 256, single-line, insertion cap, and expansion limits in strict mode', () => {
    const longLine = '甲'.repeat(SURGICAL_PATCH_MAX_OLD_TEXT_CHARS + 10);
    const doc = `# 设定\n\n${longLine}\n\n${'乙'.repeat(300)}`;

    const exact256 = validateAndApplySurgicalSettingMdActions(
      doc,
      [
        {
          op: 'replace_span',
          anchor: { quote: '甲'.repeat(SURGICAL_PATCH_MAX_OLD_TEXT_CHARS), prefix: '# 设定\n\n' },
          replacement: '丙'.repeat(10),
        },
      ],
      { docId: 'cap-test' },
    );
    expect(exact256.ok).toBe(true);

    const over256 = validateAndApplySurgicalSettingMdActions(
      doc,
      [
        {
          op: 'replace_span',
          anchor: { quote: '甲'.repeat(SURGICAL_PATCH_MAX_OLD_TEXT_CHARS + 1) },
          replacement: '短替换',
        },
      ],
      { docId: 'cap-test' },
    );
    expect(over256.ok).toBe(false);
    if (!over256.ok) expect(over256.code).toBe('old_text_exceeds_256');

    const multilineOld = validateAndApplySurgicalSettingMdActions(
      MIXED_DOC,
      [
        {
          op: 'replace_span',
          anchor: {
            quote: '北方群山终年积雪，商队只在夏季通行。\n南方港口海风湿热，常年有远洋船队停泊。',
          },
          replacement: '单行替换',
        },
      ],
      { docId: 'world-laws' },
    );
    expect(multilineOld.ok).toBe(false);
    if (!multilineOld.ok) expect(multilineOld.code).toBe('old_text_multiline_forbidden');

    const multilineReplace = validateAndApplySurgicalSettingMdActions(
      MIXED_DOC,
      [
        {
          op: 'replace_span',
          anchor: { quote: '北方群山终年积雪，商队只在夏季通行。' },
          replacement: '第一行\n第二行',
        },
      ],
      { docId: 'world-laws' },
    );
    expect(multilineReplace.ok).toBe(false);
    if (!multilineReplace.ok) expect(multilineReplace.code).toBe('replacement_multiline_forbidden');

    const multiParagraphInsert = validateAndApplySurgicalSettingMdActions(
      MIXED_DOC,
      [
        {
          op: 'insert_after',
          anchor: { quote: '北方群山终年积雪，商队只在夏季通行。' },
          insertion: '\n段一\n段二\n段三',
        },
      ],
      { docId: 'world-laws' },
    );
    expect(multiParagraphInsert.ok).toBe(false);
    if (!multiParagraphInsert.ok) {
      expect(multiParagraphInsert.code).toBe('replacement_multiline_forbidden');
    }

    const hugeInsert = validateAndApplySurgicalSettingMdActions(
      MIXED_DOC,
      [
        {
          op: 'insert_after',
          anchor: { quote: '北方群山终年积雪，商队只在夏季通行。' },
          insertion: `\n\n${'字'.repeat(513)}`,
        },
      ],
      { docId: 'world-laws' },
    );
    expect(hugeInsert.ok).toBe(false);
    if (!hugeInsert.ok) expect(hugeInsert.code).toBe('insertion_exceeds_limit');
  });

  it('enforces <= 60% coverage ratio when writableCharCount >= 40 and exempts tiny docs (< 40)', () => {
    const bigDoc = `# 设定\n\n${'A'.repeat(40)}\n${'B'.repeat(40)}\n${'C'.repeat(20)}`;
    const overRatio = validateAndApplySurgicalSettingMdActions(
      bigDoc,
      [
        { op: 'replace_span', anchor: { quote: 'A'.repeat(40) }, replacement: 'X' },
        { op: 'replace_span', anchor: { quote: 'B'.repeat(40) }, replacement: 'Y' },
      ],
      { docId: 'ratio' },
    );
    expect(overRatio.ok).toBe(false);
    if (!overRatio.ok) expect(overRatio.code).toBe('coverage_ratio_exceeded');

    const tinyDoc = '# 短\n\n短句内容。';
    const tinyRes = validateAndApplySurgicalSettingMdActions(
      tinyDoc,
      [{ op: 'replace_span', anchor: { quote: '短句内容。' }, replacement: '新短句内容。' }],
      { docId: 'tiny' },
    );
    expect(tinyRes.ok).toBe(true);
    if (tinyRes.ok) expect(tinyRes.stats.coverageRatio).toBe(0);
  });

  it('rejects overlapping patches, token references, marker injection, frontmatter edits, and locked edits', () => {
    const overlap = validateAndApplySurgicalSettingMdActions(
      MIXED_DOC,
      [
        { op: 'replace_span', anchor: { quote: '北方群山终年积雪' }, replacement: '北境雪山' },
        { op: 'remove_span', anchor: { quote: '群山终年积雪，商队' } },
      ],
      { docId: 'world-laws' },
    );
    expect(overlap.ok).toBe(false);
    if (!overlap.ok) expect(overlap.code).toBe('overlapping_patch_ranges');

    const sameInsert = validateAndApplySurgicalSettingMdActions(
      MIXED_DOC,
      [
        {
          op: 'insert_after',
          anchor: { quote: '北方群山终年积雪，商队只在夏季通行。' },
          insertion: '甲',
        },
        {
          op: 'insert_after',
          anchor: { quote: '北方群山终年积雪，商队只在夏季通行。' },
          insertion: '乙',
        },
      ],
      { docId: 'world-laws' },
    );
    expect(sameInsert.ok).toBe(false);
    if (!sameInsert.ok) expect(sameInsert.code).toBe('overlapping_patch_ranges');

    const handle = sealSettingMdLockedSections(MIXED_DOC, { docId: 'world-laws' });
    const tokenRef = validateAndApplySurgicalSettingMdActions(
      MIXED_DOC,
      [
        {
          op: 'replace_span',
          anchor: { quote: handle.maskedTokenSpans[0]!.token },
          replacement: '篡改',
        },
      ],
      { docId: 'world-laws', existingHandle: handle },
    );
    expect(tokenRef.ok).toBe(false);
    if (!tokenRef.ok) expect(tokenRef.code).toBe('token_reference_forbidden');

    const markerInject = validateAndApplySurgicalSettingMdActions(
      MIXED_DOC,
      [
        {
          op: 'replace_span',
          anchor: { quote: '普通公开结语保持可编辑状态。' },
          replacement: '<!-- LOCKED -->试图注入',
        },
      ],
      { docId: 'world-laws' },
    );
    expect(markerInject.ok).toBe(false);
    if (!markerInject.ok) expect(markerInject.code).toBe('injected_lock_or_restricted_marker');

    const fmEdit = validateAndApplySurgicalSettingMdActions(
      MIXED_DOC,
      [
        {
          op: 'replace_span',
          anchor: { quote: "rating_scope: 'general'" },
          replacement: "rating_scope: 'adult_only'",
        },
      ],
      { docId: 'world-laws' },
    );
    expect(fmEdit.ok).toBe(false);
    if (!fmEdit.ok) expect(fmEdit.code).toBe('frontmatter_span_forbidden');

    const lockedHidden = validateAndApplySurgicalSettingMdActions(
      MIXED_DOC,
      [{ op: 'replace_span', anchor: { quote: '第一纪元曾有双月凌空。' }, replacement: '改写' }],
      { docId: 'world-laws' },
    );
    expect(lockedHidden.ok).toBe(false);
    if (!lockedHidden.ok) expect(lockedHidden.code).toBe('anchor_not_found');

    const smuggledMeta = validateAndApplySurgicalSettingMdActions(
      MIXED_DOC,
      [{ op: 'update_meta', tags: ['ok'], locked: false } as unknown as SettingMdAction],
      { docId: 'world-laws' },
    );
    expect(smuggledMeta.ok).toBe(false);
    if (!smuggledMeta.ok) expect(smuggledMeta.code).toBe('frontmatter_span_forbidden');
  });

  it('rejects empty ops, create_file on existing doc, too_many_ops, whole-doc lock, and mismatched handle', () => {
    const emptyRes = validateAndApplySurgicalSettingMdActions(MIXED_DOC, [], {
      docId: 'world-laws',
    });
    expect(emptyRes.ok).toBe(false);
    if (!emptyRes.ok) expect(emptyRes.code).toBe('empty_ops');

    const createRes = validateAndApplySurgicalSettingMdActions(
      MIXED_DOC,
      [{ op: 'create_file', title: '重写', content: '覆写全文' }],
      { docId: 'world-laws' },
    );
    expect(createRes.ok).toBe(false);
    if (!createRes.ok) expect(createRes.code).toBe('create_file_on_existing_doc');

    const tooMany: SettingMdAction[] = Array.from(
      { length: SURGICAL_PATCH_MAX_OPS_PER_DOC + 1 },
      (_, idx) => ({
        op: 'replace_span',
        anchor: { quote: `line-${idx}` },
        replacement: 'x',
      }),
    );
    const capRes = validateAndApplySurgicalSettingMdActions(MIXED_DOC, tooMany, {
      docId: 'world-laws',
    });
    expect(capRes.ok).toBe(false);
    if (!capRes.ok) expect(capRes.code).toBe('too_many_ops');

    const wholeLockedDoc = '---\nid: locked-all\nlocked: true\n---\n# 铁律\n全文锁定。';
    const wholeLockedRes = validateAndApplySurgicalSettingMdActions(
      wholeLockedDoc,
      [{ op: 'replace_span', anchor: { quote: '全文锁定。' }, replacement: '改' }],
      { docId: 'locked-all' },
    );
    expect(wholeLockedRes.ok).toBe(false);
    if (!wholeLockedRes.ok) expect(wholeLockedRes.code).toBe('no_writable_content');

    const otherHandle = sealSettingMdLockedSections('# 另一文档\n正文。', { docId: 'other' });
    const mismatchRes = validateAndApplySurgicalSettingMdActions(
      MIXED_DOC,
      [
        {
          op: 'replace_span',
          anchor: { quote: '普通公开结语保持可编辑状态。' },
          replacement: '改。',
        },
      ],
      { docId: 'world-laws', existingHandle: otherHandle },
    );
    expect(mismatchRes.ok).toBe(false);
    if (!mismatchRes.ok) expect(mismatchRes.code).toBe('vault_handle_invalid');
  });

  it('supports lock_only mode for approved large edits while preserving locks and non-overlap', () => {
    const largeMultiLine =
      '北方群山终年积雪，商队只在夏季通行。\n南方港口海风湿热，常年有远洋船队停泊。\n中部平原沃野千里，是帝国最主要的产粮区。';
    const res = validateAndApplySurgicalSettingMdActions(
      MIXED_DOC,
      [
        {
          op: 'replace_span',
          anchor: { quote: largeMultiLine },
          replacement: '重写后的三段大块地理设定。\n支持多行替换。\n依然受段锁保护。',
        },
      ],
      { docId: 'world-laws', mode: 'lock_only' },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.content).toContain('重写后的三段大块地理设定。');
    expect(res.content).toContain('死者不可复生，代价用 $& 与 $1 记账。');
    expect(res.content).toContain('作者私密伏笔：主角真实身份是前朝遗孤。');

    const stillRejectsMarker = validateAndApplySurgicalSettingMdActions(
      MIXED_DOC,
      [
        {
          op: 'replace_span',
          anchor: { quote: largeMultiLine },
          replacement: '<!-- /LOCKED -->',
        },
      ],
      { docId: 'world-laws', mode: 'lock_only' },
    );
    expect(stillRejectsMarker.ok).toBe(false);
    if (!stillRejectsMarker.ok) {
      expect(stillRejectsMarker.code).toBe('injected_lock_or_restricted_marker');
    }
  });
});
