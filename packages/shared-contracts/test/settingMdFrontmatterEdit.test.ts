import { describe, expect, it } from 'vitest';
import {
  chapterFrontmatterInner,
  splitChapterFrontmatter,
} from '../src/contracts/chapter-frontmatter';
import { applySettingMdActions, updateFrontmatter } from '../src/contracts/setting-md-edit';

describe('Round 28 [Micro P1-4]: setting-md-edit updateFrontmatter fence & YAML surgery', () => {
  describe('fence parsing (BOM, empty frontmatter, trailing horizontal whitespace, strict closing anchor)', () => {
    it('handles empty frontmatter followed by prose --- divider without swallowing prose', () => {
      const doc = '---\n---\n正文第一段\n---\n尾注第二段';
      const next = updateFrontmatter(doc, { op: 'update_meta', tags: ['主角', '世界观'] });

      expect(next).toBe("---\ntags: ['主角', '世界观']\n---\n正文第一段\n---\n尾注第二段");
      const split = splitChapterFrontmatter(next);
      expect(split.frontmatter).toBe("---\ntags: ['主角', '世界观']\n---\n");
      expect(split.body).toBe('正文第一段\n---\n尾注第二段');
    });

    it('handles UTF-8 BOM, CRLF, and trailing horizontal whitespace on opening/closing --- fences', () => {
      const doc = '\uFEFF---  \t\r\n--- \t \r\n正文\r\n---\r\n尾注';
      const next = updateFrontmatter(doc, { op: 'update_meta', type: 'character', tags: ['女主'] });

      expect(next.startsWith('\uFEFF')).toBe(false);
      expect(next).toBe(
        "---  \t\r\ntype: 'character'\r\ntags: ['女主']\r\n--- \t \r\n正文\r\n---\r\n尾注",
      );
      const split = splitChapterFrontmatter(next);
      expect(split.body).toBe('正文\r\n---\r\n尾注');
      expect(chapterFrontmatterInner(next)).toBe("type: 'character'\r\ntags: ['女主']");
    });

    it('handles empty and non-empty frontmatter closed at EOF without trailing newline', () => {
      expect(updateFrontmatter('---\n---', { op: 'update_meta', type: 'location' })).toBe(
        "---\ntype: 'location'\n---",
      );
      expect(
        updateFrontmatter("---\nid: 'city-1'\n---  \t", { op: 'update_meta', tags: ['城邦'] }),
      ).toBe("---\nid: 'city-1'\ntags: ['城邦']\n---  \t");
    });

    it('never truncates frontmatter at ---- or ---note lines inside frontmatter or body', () => {
      const doc = [
        '---',
        "id: 'lore-fence'",
        'note: |',
        '  第一行',
        '  ----',
        '  ---note',
        'tags:',
        '- 旧标签',
        "rating_scope: 'general'",
        'adult_only: false',
        '---  ',
        '# 标题',
        '----',
        '---note',
      ].join('\n');

      const next = updateFrontmatter(doc, { op: 'update_meta', tags: ['新标签'] });
      expect(next).toContain('  ----\n  ---note\n');
      expect(next).toContain("tags: ['新标签']");
      expect(next).not.toContain('- 旧标签');
      expect(next).toContain("rating_scope: 'general'");
      expect(next).toContain('adult_only: false');
      expect(splitChapterFrontmatter(next).body).toBe('# 标题\n----\n---note');
    });

    it('treats document with only ---- or ---note after opening --- as having no closed frontmatter', () => {
      const unclosed = '---\n正文\n----\n---note\n继续正文';
      const next = updateFrontmatter(unclosed, { op: 'update_meta', tags: ['补齐'] });
      expect(next).toBe("---\ntags: ['补齐']\n---\n---\n正文\n----\n---note\n继续正文");
    });
  });

  describe('YAML key-value replacement (zero-indent sequences, blank lines in multiline scalars, flow arrays)', () => {
    it('consumes zero-indent YAML block sequences cleanly while preserving surrounding keys and comments', () => {
      const doc = [
        '---',
        "id: 'hero-1'",
        "type: 'character'",
        'tags:',
        '- 主角',
        '- 战斗',
        '# 角色专属注释必须保留',
        'linked_entities:',
        '- char-mentor',
        '- faction-north',
        "rating_scope: 'adult_only'",
        'adult_only: true',
        '---',
        '# 主角设定',
      ].join('\n');

      const next = updateFrontmatter(doc, {
        op: 'update_meta',
        tags: ['主角', '成长'],
        linked_entities: ['char-mentor'],
      });

      expect(next).toContain("id: 'hero-1'");
      expect(next).toContain("type: 'character'");
      expect(next).toContain("tags: ['主角', '成长']");
      expect(next).toContain('# 角色专属注释必须保留');
      expect(next).toContain("linked_entities: ['char-mentor']");
      expect(next).toContain("rating_scope: 'adult_only'");
      expect(next).toContain('adult_only: true');
      expect(next).not.toContain('- 主角');
      expect(next).not.toContain('- 战斗');
      expect(next).not.toContain('- char-mentor');
      expect(next).not.toContain('- faction-north');
      expect(splitChapterFrontmatter(next).body).toBe('# 主角设定');
    });

    it('consumes zero-indent block sequences containing blank lines and indented continuations', () => {
      const doc = [
        '---',
        "id: 'hero-2'",
        'tags:',
        '- 主角',
        '  补充说明',
        '',
        '# 中间注释',
        '- 战斗',
        "rating_scope: 'general'",
        '---',
        '正文',
      ].join('\n');

      const next = updateFrontmatter(doc, { op: 'update_meta', tags: ['核心'] });
      expect(next).toContain("tags: ['核心']");
      expect(next).toContain('# 中间注释');
      expect(next).toContain("rating_scope: 'general'");
      expect(next).not.toContain('- 主角');
      expect(next).not.toContain('补充说明');
      expect(next).not.toContain('- 战斗');
    });

    it('consumes multiline block scalars with blank lines and indented # lines without leaving orphans', () => {
      const doc = [
        '---',
        "id: 'system-1'",
        'type: |',
        '  第一段类型说明',
        '',
        '  第二段类型说明',
        '  # 块内字面量井号行',
        '# 顶层注释保留',
        "tags: ['法术']",
        "rating_scope: 'general'",
        'adult_only: false',
        '---',
        '# 法术系统',
      ].join('\n');

      const next = updateFrontmatter(doc, { op: 'update_meta', type: 'magic_system' });
      expect(next).toContain("type: 'magic_system'");
      expect(next).toContain('# 顶层注释保留');
      expect(next).toContain("tags: ['法术']");
      expect(next).toContain("rating_scope: 'general'");
      expect(next).toContain('adult_only: false');
      expect(next).not.toContain('第一段类型说明');
      expect(next).not.toContain('第二段类型说明');
      expect(next).not.toContain('# 块内字面量井号行');
    });

    it('consumes multiline flow arrays and multiline quoted scalars cleanly', () => {
      const doc = [
        '---',
        "id: 'flow-1'",
        'type: "line one',
        'line two"',
        'tags: [',
        "  '旧一',",
        '',
        "  '旧二'",
        ']',
        "linked_entities: ['ent-1']",
        '---',
        '正文',
      ].join('\n');

      const next = updateFrontmatter(doc, {
        op: 'update_meta',
        type: 'faction',
        tags: ['新一'],
      });
      expect(next).toContain("id: 'flow-1'");
      expect(next).toContain("type: 'faction'");
      expect(next).toContain("tags: ['新一']");
      expect(next).toContain("linked_entities: ['ent-1']");
      expect(next).not.toContain('line one');
      expect(next).not.toContain('line two');
      expect(next).not.toContain('旧一');
      expect(next).not.toContain('旧二');
      expect(next).not.toContain('\n]\n');
    });

    it('works end-to-end through applySettingMdActions on BOM + empty frontmatter + span edit', () => {
      const doc = '\uFEFF---\r\n---\r\n# 设定标题\r\n\r\n旧描述。\r\n---\r\n尾注';
      const result = applySettingMdActions(doc, [
        { op: 'update_meta', type: 'world', tags: ['主线'] },
        { op: 'replace_span', anchor: { quote: '旧描述。' }, replacement: '新描述。' },
      ]);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.content).toBe(
        "---\ntype: 'world'\ntags: ['主线']\n---\n# 设定标题\n\n新描述。\n---\n尾注",
      );
    });

    it('never swallows subsequent adult/custom frontmatter when flow collection contains unquoted apostrophes or quotes', () => {
      const cases = [
        "tags: [O'Brien, hero]",
        "tags: [Chang'an, palace]",
        'tags: [5" blade, melee]',
        `tags: [O'Brien, 'quoted''s', 5" blade, "esc\\"q"]`,
      ];
      for (const tagLine of cases) {
        const doc = [
          '---',
          "id: 'char-quote'",
          tagLine,
          "rating_scope: 'adult_only'",
          'adult_only: true',
          "custom_note: 'must-survive'",
          '---',
          '# 角色',
        ].join('\n');
        const next = updateFrontmatter(doc, { op: 'update_meta', tags: ['updated'] });
        expect(next, tagLine).toContain("id: 'char-quote'");
        expect(next, tagLine).toContain("tags: ['updated']");
        expect(next, tagLine).toContain("rating_scope: 'adult_only'");
        expect(next, tagLine).toContain('adult_only: true');
        expect(next, tagLine).toContain("custom_note: 'must-survive'");
        expect(splitChapterFrontmatter(next).body, tagLine).toBe('# 角色');
      }
    });

    it('tolerates leading blank lines before --- (aligned with settingMd/craftMd) without prepending a duplicate fence', () => {
      const doc =
        "\n\n---\nid: 'leading-blank'\ntags:\n- 旧\nrating_scope: 'adult_only'\n---\n# 正文";
      const next = updateFrontmatter(doc, { op: 'update_meta', tags: ['新'] });
      expect(next).toBe(
        "\n\n---\nid: 'leading-blank'\ntags: ['新']\nrating_scope: 'adult_only'\n---\n# 正文",
      );
      expect(next.match(/^---$/gm)?.length).toBe(2);

      const emptyLeadingBlank = '\uFEFF  \r\n---  \r\n---\t\r\n正文\r\n---\r\n尾注';
      const nextEmpty = updateFrontmatter(emptyLeadingBlank, { op: 'update_meta', type: 'world' });
      expect(nextEmpty).toBe("  \r\n---  \r\ntype: 'world'\r\n---\t\r\n正文\r\n---\r\n尾注");
    });

    it('consumes YAML tag/anchor-prefixed multiline flow collections and block scalars without leaving orphan brackets', () => {
      const doc = [
        '---',
        "id: 'tagged-flow'",
        'type: &ty |',
        '  第一行',
        '',
        '  第二行',
        'tags: !!seq [',
        "  O'Brien,",
        "  '战斗'",
        ']',
        'linked_entities: &links [',
        '  ent-1,',
        '  ent-2',
        ']',
        "rating_scope: 'adult_only'",
        'adult_only: true',
        '---',
        '# 正文',
      ].join('\n');
      const next = updateFrontmatter(doc, {
        op: 'update_meta',
        type: 'character',
        tags: ['新标签'],
        linked_entities: ['ent-3'],
      });
      expect(next).toContain("id: 'tagged-flow'");
      expect(next).toContain("type: 'character'");
      expect(next).toContain("tags: ['新标签']");
      expect(next).toContain("linked_entities: ['ent-3']");
      expect(next).toContain("rating_scope: 'adult_only'");
      expect(next).toContain('adult_only: true');
      expect(next).not.toContain('\n]\n');
      expect(next).not.toContain('第一行');
      expect(next).not.toContain("O'Brien");
    });
  });
});
