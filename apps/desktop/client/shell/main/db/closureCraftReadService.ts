/** Read-only Craft KB catalog & document read service (extracted from closureCraftHandlers). */
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import {
  craftCatalogReadInputSchema,
  craftDocReadInputSchema,
  detectConservativeRatingScope,
  foldPathForDenyOrKey,
} from '@closure/shared-contracts';
import {
  getActiveCraftKbLocale,
  getBundledCraftRatingScopes,
  getCraftKbBundledDir,
  getCraftKbUserDir,
  isBundledSkillsDirOverriddenForTest,
  isCraftKbBundledDirOverriddenForTest,
  listBundledSkillReferenceDocs,
  listCraftMdFiles,
  normalizeCraftKbLocale,
} from '@closure/storage-engine/db/craftKbPaths';
import { normalizeCraftRatingScope, parseCraftMd } from '@closure/storage-engine/db/craftMd';
import { resolveProjectEffectiveRatingTrack } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { isSafePath } from '@closure/shell-core/core/pathGuard';
import { stripRestrictedTextBlocks } from '@closure/shell-core/core/restrictedBlockSanitizer';
import { getLogger } from '@closure/shell-core/logger';
import type { ToolHandler } from '../ipc/toolHandlers/types';

export function refuseNonAuthorCraftPov(
  toolId: string,
  readContext: Parameters<ToolHandler>[0]['readContext'],
  extraMeta?: Record<string, unknown>,
): Awaited<ReturnType<ToolHandler>> | null {
  const pov = readContext?.pov?.kind;
  if (pov !== 'character' && pov !== 'reader') return null;
  return {
    title: toolId,
    output: `当前视角为「${pov}」，无权读取作者维度的 ${toolId} 内容；请通过 ask_author 切换为作者视角后再查询。`,
    metadata: {
      ok: false,
      reason: 'author-plan-scope-required',
      readContextStatus: 'unavailable',
      pov,
      ...extraMeta,
    },
  };
}

function isFileWithinAllowedRootDir(filePath: string, root: string | null): boolean {
  // sync-fs-allow: moved-security-guard
  if (!root || !existsSync(filePath)) return false;
  try {
    if (!isSafePath(root, filePath)) return false;
    // sync-fs-allow: moved-security-guard
    const st = lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink()) return false;
    // sync-fs-allow: moved-security-guard
    const realRoot = realpathSync(root);
    // sync-fs-allow: moved-security-guard
    const realFile = realpathSync(filePath);
    const normRoot = foldPathForDenyOrKey(realRoot);
    const normFile = foldPathForDenyOrKey(realFile);
    const prefix = normRoot.endsWith('/') ? normRoot : `${normRoot}/`;
    return normFile === normRoot || normFile.startsWith(prefix);
  } catch {
    return false;
  }
}

function isCraftFileWithinAllowedRoot(filePath: string, sourceKind: 'bundled' | 'user'): boolean {
  const root = sourceKind === 'bundled' ? getCraftKbBundledDir() : getCraftKbUserDir();
  return isFileWithinAllowedRootDir(filePath, root);
}

function computeCraftDocSlug(filePath: string, sourceKind: 'bundled' | 'user'): string {
  const root = sourceKind === 'bundled' ? getCraftKbBundledDir() : getCraftKbUserDir();
  if (!root) return path.basename(filePath, '.md');
  let rel = path.relative(root, filePath).replace(/\\/g, '/');
  if (sourceKind === 'bundled') {
    rel = rel.replace(/^locales\/[^/]+\//i, '');
  }
  return rel.replace(/\.md$/i, '');
}

function extractCraftDocTitle(
  body: string,
  frontmatter: Record<string, unknown>,
  fallbackId: string,
): string {
  const fmTitle =
    typeof frontmatter.title === 'string' && frontmatter.title.trim()
      ? frontmatter.title.trim()
      : typeof frontmatter.name === 'string' && frontmatter.name.trim()
        ? frontmatter.name.trim()
        : undefined;
  if (fmTitle) return fmTitle;
  const heading = /^\s{0,3}#\s+(.+?)\s*$/m.exec(body);
  return heading?.[1]?.trim() || fallbackId;
}

function isCraftDocAdultOnly(
  craftId: string,
  filePath: string,
  sourceKind: 'bundled' | 'user',
  frontmatter: Record<string, unknown>,
  rawContent: string,
  title: string,
  bundledScopes: ReadonlyMap<string, 'general' | 'adult_only'>,
): boolean {
  if (bundledScopes.get(craftId) === 'adult_only') return true;
  if (normalizeCraftRatingScope(frontmatter.rating_scope) === 'adult_only') return true;
  if (sourceKind !== 'user') return false;
  const tags = Array.isArray(frontmatter.tags)
    ? frontmatter.tags.filter((t): t is string => typeof t === 'string')
    : undefined;
  return (
    detectConservativeRatingScope({
      explicitScope:
        typeof frontmatter.rating_scope === 'string' ? frontmatter.rating_scope : undefined,
      title,
      name: craftId,
      filePath,
      tags,
      text: rawContent,
    }) === 'adult_only'
  );
}

export const craftCatalogReadHandler: ToolHandler = async (ctx) => {
  const povRefusal = refuseNonAuthorCraftPov('craft_catalog_read', ctx.readContext, {
    count: 0,
    docs: [],
  });
  if (povRefusal) return povRefusal;
  const parsed = craftCatalogReadInputSchema.safeParse(ctx.params ?? {});
  if (!parsed.success) {
    return {
      title: 'craft_catalog_read',
      output: `参数无效：${parsed.error.issues.map((i) => i.message).join('; ')}`,
      metadata: { ok: false, reason: 'invalid-params', count: 0, docs: [] },
    };
  }
  try {
    const targetLocale = parsed.data.locale
      ? normalizeCraftKbLocale(parsed.data.locale)
      : getActiveCraftKbLocale();
    const ratingTrack = resolveProjectEffectiveRatingTrack(ctx.projectDir, {
      readContext: ctx.readContext,
    });
    const allowAdult = ratingTrack.allowAdult;
    const bundledScopes = getBundledCraftRatingScopes();
    const files = listCraftMdFiles(targetLocale);
    const queryLower = parsed.data.query?.trim().toLowerCase() ?? '';
    const craftTypeLower = parsed.data.craftType?.trim().toLowerCase() ?? '';
    const filterTags = (parsed.data.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean);
    const limit = parsed.data.limit ?? 30;
    const docs: Array<{
      docId: string;
      slug: string;
      title: string;
      locale: string;
      source: 'bundled' | 'user';
      craftType?: string;
      tags: string[];
    }> = [];
    for (const item of files) {
      if (!isCraftFileWithinAllowedRoot(item.filePath, item.sourceKind)) continue;
      let raw: string;
      try {
        // sync-fs-allow: moved-security-guard
        raw = readFileSync(item.filePath, 'utf-8');
      } catch {
        continue;
      }
      const { frontmatter, body } = parseCraftMd(raw);
      const fmRec = frontmatter as Record<string, unknown>;
      const title = extractCraftDocTitle(body, fmRec, item.craftId);
      if (
        !allowAdult &&
        isCraftDocAdultOnly(
          item.craftId,
          item.filePath,
          item.sourceKind,
          fmRec,
          raw,
          title,
          bundledScopes,
        )
      )
        continue;
      const slug = computeCraftDocSlug(item.filePath, item.sourceKind);
      const craftType =
        typeof fmRec.craft_type === 'string' && fmRec.craft_type.trim()
          ? fmRec.craft_type.trim()
          : slug.includes('/')
            ? slug.split('/')[0]
            : undefined;
      const tags = Array.isArray(fmRec.tags)
        ? fmRec.tags
            .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
            .map((t) => t.trim())
        : [];

      if (craftTypeLower && !(craftType ?? '').toLowerCase().includes(craftTypeLower)) continue;
      if (filterTags.length > 0 && !tags.some((t) => filterTags.includes(t.toLowerCase())))
        continue;
      if (queryLower) {
        const haystack =
          `${item.craftId} ${slug} ${title} ${craftType ?? ''} ${tags.join(' ')}`.toLowerCase();
        if (!haystack.includes(queryLower)) continue;
      }

      docs.push({
        docId: item.craftId,
        slug,
        title,
        locale: targetLocale,
        source: item.sourceKind,
        ...(craftType ? { craftType } : {}),
        tags,
      });
      if (docs.length >= limit) break;
    }

    if (
      docs.length < limit &&
      (!isCraftKbBundledDirOverriddenForTest() || isBundledSkillsDirOverriddenForTest())
    ) {
      for (const ref of listBundledSkillReferenceDocs()) {
        if (!isFileWithinAllowedRootDir(ref.filePath, ref.skillsRoot)) continue;
        if (
          craftTypeLower &&
          !ref.craftType.toLowerCase().includes(craftTypeLower) &&
          !ref.skillId.toLowerCase().includes(craftTypeLower)
        ) {
          continue;
        }
        if (filterTags.length > 0 && !ref.tags.some((t) => filterTags.includes(t.toLowerCase())))
          continue;
        if (queryLower) {
          const haystack =
            `${ref.craftId} ${ref.slug} ${ref.skillId} ${ref.title} ${ref.craftType} ${ref.tags.join(' ')} ${ref.summary}`.toLowerCase();
          if (!haystack.includes(queryLower)) continue;
        }
        docs.push({
          docId: ref.craftId,
          slug: ref.slug,
          title: `${ref.title}（${ref.skillId}）`,
          locale: targetLocale,
          source: 'bundled',
          craftType: ref.craftType,
          tags: [...ref.tags],
        });
        if (docs.length >= limit) break;
      }
    }

    const output =
      docs.length === 0
        ? `当前语言（${targetLocale}）与分级轨道下未找到符合条件的 craft-kb 手艺指南。`
        : [
            `# 手艺指南目录（locale=${targetLocale}，共 ${docs.length} 篇）`,
            ...docs.map(
              (d) =>
                `- \`${d.docId}\`（slug: \`${d.slug}\`）— **${d.title}**${d.craftType ? ` [${d.craftType}]` : ''}${d.tags.length > 0 ? ` ${d.tags.map((t) => `#${t}`).join(' ')}` : ''} (${d.source})`,
            ),
            '',
            '提示：调用 `search_craft(mode="read", docId="...", locale="...")` 可整篇回读对应手艺指南全文。',
          ].join('\n');

    return {
      title: `craft_catalog_read (${docs.length})`,
      output,
      metadata: { ok: true, count: docs.length, locale: targetLocale, allowAdult, docs },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    getLogger().warn({ err: msg }, 'craft_catalog_read failed');
    return {
      title: 'craft_catalog_read',
      output: `手艺指南目录读取失败：${msg}`,
      metadata: { ok: false, count: 0, docs: [], error: msg },
    };
  }
};

export const craftDocReadHandler: ToolHandler = async (ctx) => {
  const povRefusal = refuseNonAuthorCraftPov('craft_doc_read', ctx.readContext, { found: false });
  if (povRefusal) return povRefusal;
  const parsed = craftDocReadInputSchema.safeParse(ctx.params ?? {});
  if (!parsed.success) {
    return {
      title: 'craft_doc_read',
      output: `参数无效：${parsed.error.issues.map((i) => i.message).join('; ')}`,
      metadata: { ok: false, found: false, reason: 'invalid-params' },
    };
  }
  const rawLookup = (parsed.data.docId ?? parsed.data.slug ?? '').trim();
  if (!rawLookup) {
    return {
      title: 'craft_doc_read',
      output:
        '请提供要回读的手艺指南 docId 或 slug（可先调用 search_craft(mode="catalog") 查看目录）。',
      metadata: { ok: false, found: false, reason: 'doc-id-or-slug-required' },
    };
  }
  if (
    rawLookup.includes('..') ||
    rawLookup.includes('\0') ||
    rawLookup.startsWith('/') ||
    rawLookup.startsWith('\\') ||
    /^[a-zA-Z]:/.test(rawLookup)
  ) {
    return {
      title: 'craft_doc_read',
      output: '手艺指南标识包含非法路径字符，已拦截读取。',
      metadata: { ok: false, found: false, reason: 'path-traversal-rejected' },
    };
  }

  try {
    const targetLocale = parsed.data.locale
      ? normalizeCraftKbLocale(parsed.data.locale)
      : getActiveCraftKbLocale();
    const ratingTrack = resolveProjectEffectiveRatingTrack(ctx.projectDir, {
      readContext: ctx.readContext,
    });
    const allowAdult = ratingTrack.allowAdult;
    const bundledScopes = getBundledCraftRatingScopes();
    const normalizedLookup = rawLookup
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
      .replace(/\.md$/i, '')
      .toLowerCase();

    const files = listCraftMdFiles(targetLocale);
    let matched:
      | { filePath: string; craftId: string; sourceKind: 'bundled' | 'user'; slug: string }
      | undefined;
    for (const item of files) {
      const slug = computeCraftDocSlug(item.filePath, item.sourceKind);
      const baseName = path.basename(item.filePath, '.md');
      if (
        item.craftId.toLowerCase() === normalizedLookup ||
        slug.toLowerCase() === normalizedLookup ||
        baseName.toLowerCase() === normalizedLookup
      ) {
        matched = { ...item, slug };
        break;
      }
    }

    if (!matched) {
      const skillRef = listBundledSkillReferenceDocs().find((ref) => {
        const stem = ref.fileName.replace(/\.md$/i, '');
        const skillRel = `${ref.skillId}/${stem}`;
        return (
          ref.craftId.toLowerCase() === normalizedLookup ||
          ref.slug.toLowerCase() === normalizedLookup ||
          skillRel.toLowerCase() === normalizedLookup ||
          stem.toLowerCase() === normalizedLookup
        );
      });
      if (skillRef) {
        if (!isFileWithinAllowedRootDir(skillRef.filePath, skillRef.skillsRoot)) {
          return {
            title: `craft_doc_read: ${rawLookup}`,
            output: '目标技能参考文档未通过路径安全守卫校验（疑似越界或软链接），已拒绝读取。',
            metadata: {
              ok: false,
              found: false,
              reason: 'path-guard-rejected',
              docId: skillRef.craftId,
              slug: skillRef.slug,
            },
          };
        }
        // sync-fs-allow: moved-security-guard
        const raw = readFileSync(skillRef.filePath, 'utf-8');
        const safeBody = allowAdult
          ? raw
          : stripRestrictedTextBlocks(raw, { stripAuthorOnly: false, stripAdultOnly: true });
        return {
          title: `craft_doc_read: ${skillRef.title}`,
          output: safeBody,
          metadata: {
            ok: true,
            found: true,
            docId: skillRef.craftId,
            slug: skillRef.slug,
            title: skillRef.title,
            locale: targetLocale,
            source: 'bundled',
            skillId: skillRef.skillId,
            allowAdult,
            craftType: skillRef.craftType,
            tags: [...skillRef.tags],
          },
        };
      }
      return {
        title: `craft_doc_read: ${rawLookup}`,
        output: `未找到标识为「${rawLookup}」的手艺指南（locale=${targetLocale}）。可先调用 search_craft(mode="catalog") 查询可用目录。`,
        metadata: { ok: false, found: false, reason: 'doc-not-found', locale: targetLocale },
      };
    }

    if (!isCraftFileWithinAllowedRoot(matched.filePath, matched.sourceKind)) {
      return {
        title: `craft_doc_read: ${rawLookup}`,
        output: '目标手艺指南未通过路径安全守卫校验（疑似越界或软链接），已拒绝读取。',
        metadata: {
          ok: false,
          found: false,
          reason: 'path-guard-rejected',
          docId: matched.craftId,
          slug: matched.slug,
        },
      };
    }

    // sync-fs-allow: moved-security-guard
    const raw = readFileSync(matched.filePath, 'utf-8');
    const { frontmatter, body } = parseCraftMd(raw);
    const fmRec = frontmatter as Record<string, unknown>;
    const title = extractCraftDocTitle(body, fmRec, matched.craftId);

    if (
      !allowAdult &&
      isCraftDocAdultOnly(
        matched.craftId,
        matched.filePath,
        matched.sourceKind,
        fmRec,
        raw,
        title,
        bundledScopes,
      )
    ) {
      return {
        title: `craft_doc_read: ${matched.craftId}`,
        output: '目标手艺指南属于限制级（adult_only）手艺内容，当前全龄/公开轨道禁止读取。',
        metadata: {
          ok: false,
          found: false,
          reason: 'rating-track-restricted',
          docId: matched.craftId,
          slug: matched.slug,
          locale: targetLocale,
          allowAdult: false,
        },
      };
    }

    const craftType = typeof fmRec.craft_type === 'string' ? fmRec.craft_type.trim() : undefined;
    const tags = Array.isArray(fmRec.tags)
      ? fmRec.tags
          .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
          .map((t) => t.trim())
      : [];
    const safeBody = allowAdult
      ? raw
      : stripRestrictedTextBlocks(raw, { stripAuthorOnly: false, stripAdultOnly: true });

    return {
      title: `craft_doc_read: ${title}`,
      output: safeBody,
      metadata: {
        ok: true,
        found: true,
        docId: matched.craftId,
        slug: matched.slug,
        title,
        locale: targetLocale,
        source: matched.sourceKind,
        allowAdult,
        ...(craftType ? { craftType } : {}),
        tags,
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    getLogger().warn({ err: msg, rawLookup }, 'craft_doc_read failed');
    return {
      title: 'craft_doc_read',
      output: `手艺指南整篇回读失败：${msg}`,
      metadata: { ok: false, found: false, error: msg },
    };
  }
};
