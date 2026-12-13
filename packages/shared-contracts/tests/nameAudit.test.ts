import { describe, expect, it } from 'vitest';
import {
  CHARACTER_NAMING_TIERS,
  applyAssetCardActionsWithGuard,
  assetCardSchema,
  characterAddressEntrySchema,
  characterNamingProfileSchema,
  type AssetCard,
  type CharacterNamingProfile,
} from '../src/index';
import {
  CHARACTER_NAMING_REFERENCE_FILES,
  auditCandidateCharacterName,
  buildExistingCastNamesDigest,
  extractChineseSurname,
  selectNamingReferencesForProject,
} from '../src/agent-tools';

describe('CharacterNamingProfile schema & backward compatibility', () => {
  it('accepts legacy character cards without namingProfile', () => {
    const parsed = assetCardSchema.safeParse({
      id: 'char-legacy',
      type: 'character',
      name: '周明远',
    });
    expect(parsed.success).toBe(true);
    if (parsed.success && parsed.data.type === 'character') {
      expect(parsed.data.namingProfile).toBeUndefined();
    }
  });

  it('validates a complete CharacterNamingProfile with all fields', () => {
    const profile: CharacterNamingProfile = {
      tier: 'S',
      paradigm: '棱镜四层命名 + 封闭序列',
      cultureLock: '古希腊 / 拉丁天文词根',
      originLanguageName: 'Aurelia Noctis',
      etymology: '取拉丁语 aureus（鎏金）与 noctis（夜之），象征白昼失落后的星辉守望者。',
      phoneticNote: '三音节舒展收尾，去声落定，与同队短促音节形成声韵反差。',
      destinyAnchor: '以己身为灯塔，却注定最先熄灭。',
      closedSetName: '黄道十二裁定官',
      closedSetSeat: '第七席 · 天秤',
      deprecatedNames: ['林曦', '白夜'],
      addressMatrix: [
        {
          speakerId: 'char-ally',
          speakerLabel: '师妹苏禾',
          address: '阿璃姐',
          context: '私下独处',
        },
        {
          speakerLabel: '敌方统帅',
          address: '第七席',
          context: '正式谈判',
        },
      ],
      derivedTerms: ['星冕裁决（终结技）', '白昼余烬（专武）'],
    };

    expect(CHARACTER_NAMING_TIERS).toEqual(['S', 'A', 'B', 'C']);
    expect(characterNamingProfileSchema.parse(profile)).toEqual(profile);

    const cardParsed = assetCardSchema.safeParse({
      id: 'char-s1',
      type: 'character',
      name: '奥蕾莉亚',
      namingProfile: profile,
    });
    expect(cardParsed.success).toBe(true);
  });

  it('rejects invalid tier, empty address entries, and oversized arrays', () => {
    expect(characterNamingProfileSchema.safeParse({ tier: 'SS' }).success).toBe(false);
    expect(
      characterAddressEntrySchema.safeParse({ speakerLabel: '   ', address: '大人' }).success,
    ).toBe(false);
    expect(
      characterNamingProfileSchema.safeParse({
        deprecatedNames: Array.from({ length: 13 }, (_, i) => `旧名${i}`),
      }).success,
    ).toBe(false);
    expect(
      characterNamingProfileSchema.safeParse({
        derivedTerms: Array.from({ length: 17 }, (_, i) => `招式${i}`),
      }).success,
    ).toBe(false);
  });

  it('partial update_card via agent_tool deep-merges namingProfile without clobbering sibling keys', () => {
    const existing: AssetCard[] = [
      assetCardSchema.parse({
        id: 'char-1',
        type: 'character',
        name: '祁照野',
        namingProfile: {
          tier: 'S',
          paradigm: '古典声韵',
          destinyAnchor: '照见荒野孤火',
        },
      }),
    ];
    const guard = applyAssetCardActionsWithGuard(
      existing,
      [
        {
          op: 'update_card',
          cardId: 'char-1',
          patch: {
            namingProfile: {
              etymology: '取自《诗经》“彼黍离离”与“照野”，隐喻乱世守望。',
              deprecatedNames: ['祁阿野'],
            },
          },
        },
      ],
      { actor: 'agent_tool' },
    );

    expect(guard.hasBlocked).toBe(false);
    const updated = guard.cards[0];
    expect(updated.type).toBe('character');
    if (updated.type === 'character') {
      expect(updated.namingProfile).toMatchObject({
        tier: 'S',
        paradigm: '古典声韵',
        destinyAnchor: '照见荒野孤火',
        etymology: '取自《诗经》“彼黍离离”与“照野”，隐喻乱世守望。',
        deprecatedNames: ['祁阿野'],
      });
    }
  });
});

describe('extractChineseSurname', () => {
  it('recognizes compound surnames (复姓)', () => {
    const cases: Array<[string, string]> = [
      ['欧阳锋', '欧阳'],
      ['上官婉儿', '上官'],
      ['司徒南', '司徒'],
      ['慕容复', '慕容'],
      ['诸葛亮', '诸葛'],
      ['端木蓉', '端木'],
      ['公孙策', '公孙'],
      ['皇甫嵩', '皇甫'],
      ['夏侯惇', '夏侯'],
      ['长孙无忌', '长孙'],
      ['东方不败', '东方'],
      ['南宫问天', '南宫'],
      ['西门吹雪', '西门'],
      ['独孤求败', '独孤'],
      ['司马懿', '司马'],
      ['轩辕敬城', '轩辕'],
      ['令狐冲', '令狐'],
      ['宇文拓', '宇文'],
      ['尉迟恭', '尉迟'],
      ['百里屠苏', '百里'],
    ];
    for (const [name, expected] of cases) {
      expect(extractChineseSurname(name)).toBe(expected);
    }
  });

  it('recognizes common single surnames and returns null for non-Chinese / prefixed / single-char names', () => {
    expect(extractChineseSurname('林昭')).toBe('林');
    expect(extractChineseSurname('沈清秋')).toBe('沈');
    expect(extractChineseSurname('陈安')).toBe('陈');
    expect(extractChineseSurname('  周明远  ')).toBe('周');

    expect(extractChineseSurname('阿米娅')).toBeNull();
    expect(extractChineseSurname('阿米娅·罗德')).toBeNull();
    expect(extractChineseSurname('Arthur Pendragon')).toBeNull();
    expect(extractChineseSurname('老船长')).toBeNull();
    expect(extractChineseSurname('白夜行者')).toBeNull();
    expect(extractChineseSurname('林')).toBeNull();
    expect(extractChineseSurname('')).toBeNull();
  });
});

describe('auditCandidateCharacterName (5-dimension deterministic audit)', () => {
  it('passes cleanly for a distinct, non-cliche name', () => {
    const res = auditCandidateCharacterName('裴渡川', [
      { id: 'c1', name: '谢闻莺' },
      { id: 'c2', name: '宋知微' },
      { id: 'c3', name: '陆停云' },
      { id: 'c4', name: '季逢春' },
    ]);
    expect(res.ok).toBe(true);
    expect(res.warnings).toEqual([]);
    expect(res.summaryLine).toBeUndefined();
  });

  it('detects exact collision & alias/deprecatedNames collision while excluding selfCardId', () => {
    const existing = [
      { id: 'c1', name: '裴渡川', aliases: ['渡船客', '小裴'], deprecatedNames: ['裴阿渡'] },
      { id: 'c2', name: '谢闻莺' },
    ];

    const exact = auditCandidateCharacterName('裴渡川', existing);
    expect(exact.ok).toBe(false);
    expect(exact.warnings.some((w) => w.code === 'exact-collision' && w.severity === 'warn')).toBe(
      true,
    );

    const alias = auditCandidateCharacterName('渡船客', existing);
    expect(alias.ok).toBe(false);
    expect(
      alias.warnings.some(
        (w) => w.code === 'alias-collision' && w.relatedNames?.includes('裴渡川'),
      ),
    ).toBe(true);

    const deprecated = auditCandidateCharacterName('裴阿渡', existing);
    expect(deprecated.ok).toBe(false);
    expect(
      deprecated.warnings.some(
        (w) => w.code === 'alias-collision' && w.relatedNames?.includes('裴渡川'),
      ),
    ).toBe(true);

    const selfUpdate = auditCandidateCharacterName('裴渡川', existing, { selfCardId: 'c1' });
    expect(selfUpdate.ok).toBe(true);
    expect(selfUpdate.warnings).toEqual([]);
  });

  it('detects surname-cluster when same surname >= 2 OR >= 25% of cast', () => {
    // >= 25% (1 of 4 = 25%)
    const fourCast = [
      { id: 'c1', name: '许知节' },
      { id: 'c2', name: '宋扶光' },
      { id: 'c3', name: '陆停云' },
      { id: 'c4', name: '季逢春' },
    ];
    const hitRatio = auditCandidateCharacterName('许南枝', fourCast);
    expect(hitRatio.warnings.some((w) => w.code === 'surname-cluster')).toBe(true);

    // 1 of 5 = 20% (< 25% and < 2) -> should NOT trigger surname-cluster
    const fiveCast = [...fourCast, { id: 'c5', name: '裴渡川' }];
    const noHit = auditCandidateCharacterName('许南枝', fiveCast);
    expect(noHit.warnings.some((w) => w.code === 'surname-cluster')).toBe(false);

    // >= 2 even when ratio < 25% (2 of 10 = 20%)
    const tenCast = [
      { id: 'c1', name: '许知节' },
      { id: 'c2', name: '许长歌' },
      { id: 'c3', name: '宋扶光' },
      { id: 'c4', name: '陆停云' },
      { id: 'c5', name: '季逢春' },
      { id: 'c6', name: '裴渡川' },
      { id: 'c7', name: '谢闻莺' },
      { id: 'c8', name: '孟听竹' },
      { id: 'c9', name: '唐挽舟' },
      { id: 'c10', name: '贺归鸿' },
    ];
    const hitCount = auditCandidateCharacterName('许南枝', tenCast);
    expect(hitCount.warnings.some((w) => w.code === 'surname-cluster')).toBe(true);
  });

  it('detects given-name boundary char-overlap as soft info without blocking ok', () => {
    const res = auditCandidateCharacterName('周明舟', [
      { id: 'c1', name: '宋听舟' },
      { id: 'c2', name: '裴渡川' },
      { id: 'c3', name: '谢闻莺' },
      { id: 'c4', name: '季逢春' },
      { id: 'c5', name: '贺归鸿' },
    ]);
    expect(res.ok).toBe(true);
    const overlap = res.warnings.find((w) => w.code === 'char-overlap');
    expect(overlap).toBeDefined();
    expect(overlap?.severity).toBe('info');
    expect(overlap?.relatedNames).toContain('宋听舟');
  });

  it('detects homophone / visually similar collisions (info across surnames, warn on same surname)', () => {
    const crossSurname = auditCandidateCharacterName('周溪禾', [
      { id: 'c1', name: '宋汐音' },
      { id: 'c2', name: '裴渡川' },
      { id: 'c3', name: '谢闻莺' },
      { id: 'c4', name: '季逢春' },
      { id: 'c5', name: '贺归鸿' },
    ]);
    const crossHit = crossSurname.warnings.find((w) => w.code === 'homophone-collision');
    expect(crossHit).toBeDefined();
    expect(crossHit?.severity).toBe('info');
    expect(crossHit?.relatedNames).toContain('宋汐音');

    const sameSurnameHomophone = auditCandidateCharacterName('周晨', [
      { id: 'c1', name: '周沉' },
      { id: 'c2', name: '裴渡川' },
      { id: 'c3', name: '谢闻莺' },
      { id: 'c4', name: '季逢春' },
      { id: 'c5', name: '贺归鸿' },
    ]);
    const strongHit = sameSurnameHomophone.warnings.find((w) => w.code === 'homophone-collision');
    expect(strongHit).toBeDefined();
    expect(strongHit?.severity).toBe('warn');
    expect(sameSurnameHomophone.ok).toBe(false);
  });

  it('detects AI cliche full names and suppresses ai-cliche-root when etymology is supplied', () => {
    const clicheFull = auditCandidateCharacterName('林辰', []);
    expect(clicheFull.ok).toBe(false);
    expect(clicheFull.warnings.some((w) => w.code === 'ai-cliche-name')).toBe(true);
    expect(clicheFull.warnings.some((w) => w.code === 'ai-cliche-root')).toBe(true);

    const clicheRootNoEtymology = auditCandidateCharacterName('周紫轩', []);
    expect(clicheRootNoEtymology.ok).toBe(false);
    expect(clicheRootNoEtymology.warnings.some((w) => w.code === 'ai-cliche-name')).toBe(false);
    expect(clicheRootNoEtymology.warnings.some((w) => w.code === 'ai-cliche-root')).toBe(true);

    const clicheRootWithEtymology = auditCandidateCharacterName('周紫轩', [], {
      etymology: '出自周氏族谱“紫”字辈与旧居“望星轩”。',
    });
    expect(clicheRootWithEtymology.ok).toBe(true);
    expect(clicheRootWithEtymology.warnings.some((w) => w.code === 'ai-cliche-root')).toBe(false);
  });
});

describe('buildExistingCastNamesDigest', () => {
  it('returns empty string for empty cast', () => {
    expect(buildExistingCastNamesDigest([])).toBe('');
    expect(buildExistingCastNamesDigest([{ name: '   ' }])).toBe('');
  });

  it('returns a 2-line digest listing names and clustered surname warning', () => {
    const digest = buildExistingCastNamesDigest(
      [
        { name: '林昭' },
        { name: '林栖' },
        { name: '欧阳烈' },
        { name: '欧阳策' },
        { name: '裴渡川' },
      ],
      { maxListedNames: 3 },
    );
    const lines = digest.split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('林昭、林栖、欧阳烈');
    expect(lines[0]).toContain('省略 2 人');
    expect(lines[1]).toContain('「林」(2人)');
    expect(lines[1]).toContain('「欧阳」(2人)');
  });

  it('compactly annotates aliases and deprecatedNames while preserving primary names under tight budget', () => {
    const digest = buildExistingCastNamesDigest([
      { name: '林照夜', aliases: ['夜鸦', '林照夜'], deprecatedNames: ['林曦'] },
      { name: '沈归舟', aliases: ['孤帆'] },
    ]);
    const lines = digest.split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('林照夜(别:夜鸦;弃:林曦)');
    expect(lines[0]).toContain('沈归舟(别:孤帆)');

    // Under tight maxLine1Chars budget, primary names remain intact without overflowing
    const tight = buildExistingCastNamesDigest(
      Array.from({ length: 10 }, (_, idx) => ({
        name: `周明${idx}`,
        aliases: [`超长代号甲${idx}`, `超长代号乙${idx}`],
        deprecatedNames: [`废弃旧名${idx}`],
      })),
      { maxLine1Chars: 150 },
    );
    const tightLine1 = tight.split('\n')[0]!;
    expect(tightLine1).toContain('周明0');
    expect(tightLine1).toContain('周明9');
    expect(tightLine1.length).toBeLessThanOrEqual(150);
  });
});

describe('selectNamingReferencesForProject', () => {
  it('deterministically selects 1–2 matching reference files across genres and falls back cleanly', () => {
    const validSet = new Set<string>(CHARACTER_NAMING_REFERENCE_FILES);

    const xianxia = selectNamingReferencesForProject({
      genreTags: ['仙侠', '家族修仙'],
      overviewText: '宗门字辈与古史权谋',
    });
    expect(xianxia[0]).toBe('classical-cn-and-global-etymology.md');

    const prism = selectNamingReferencesForProject({
      genreTags: ['二次元', '奇幻'],
      overviewText: '多文明大世界七神封闭序列',
    });
    expect(prism[0]).toBe('cultural-prism-and-closed-sets.md');

    const tactical = selectNamingReferencesForProject({
      genreTags: ['末世', '军事'],
      overviewText: '废土特工干员代号行动组',
    });
    expect(tactical[0]).toBe('tactical-dual-track-and-surnames.md');

    const occult = selectNamingReferencesForProject({
      genreTags: ['规则怪谈', '克苏鲁'],
      overviewText: '神秘学副本与编号觉醒',
    });
    expect(occult[0]).toBe('evolution-awakening-and-occult.md');

    const urbanRomance = selectNamingReferencesForProject({
      genreTags: ['都市言情', '甜宠'],
      overviewText: '现代职场情感拉扯',
    });
    expect(urbanRomance[0]).toBe('intimate-tonal-and-containment.md');

    const hybrid = selectNamingReferencesForProject({
      genreTags: ['赛博', '末世'],
      overviewText: '义体机甲与废土佣兵小队',
    });
    expect(hybrid).toHaveLength(2);
    for (const file of hybrid) {
      expect(validSet.has(file)).toBe(true);
    }

    const fallback = selectNamingReferencesForProject({});
    expect(fallback).toEqual(['anti-cliche-and-audit-checklist.md']);
  });

  it('routes expanded Chinese/English genre keywords (steampunk, grimdark, litrpg, slice of life, etc.)', () => {
    expect(selectNamingReferencesForProject({ genreTags: ['蒸汽朋克', '克系'] })[0]).toBe(
      'evolution-awakening-and-occult.md',
    );
    expect(selectNamingReferencesForProject({ genreTags: ['steampunk', '异能'] })[0]).toBe(
      'evolution-awakening-and-occult.md',
    );
    expect(selectNamingReferencesForProject({ genreTags: ['魔法', '领主', '基建'] })[0]).toBe(
      'cultural-prism-and-closed-sets.md',
    );
    expect(selectNamingReferencesForProject({ genreTags: ['litrpg', 'progression'] })[0]).toBe(
      'cultural-prism-and-closed-sets.md',
    );
    expect(selectNamingReferencesForProject({ genreTags: ['黑深残', 'grimdark'] })[0]).toBe(
      'tactical-dual-track-and-surnames.md',
    );
    expect(selectNamingReferencesForProject({ genreTags: ['slice of life', '日常'] })[0]).toBe(
      'intimate-tonal-and-containment.md',
    );
    expect(selectNamingReferencesForProject({ genreTags: ['群像', '领主'] })[0]).toBe(
      'cultural-prism-and-closed-sets.md',
    );
  });
});
