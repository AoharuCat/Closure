// ── 项目 asset_cards 专名 / 别名 / 马甲名自动提取器（Slice P1 §6.2.2）──
//
// 自动从项目设定卡（角色名、identity.aliases、basics.aliases、shortName、masqueradeIdentities、
// 地点地标、组织派系、功法/道具/金手指名称等）提取豁免专名注入 llmlint ignoreTerms 与复读雷达白名单，
// 防止角色真名/马甲名/招式名命中八股词根（如角色名「沈寒潭」、马甲「深渊行者」）引发误报。

const MASQUERADE_NAME_KEYS = [
  'name',
  'alias',
  'codeName',
  'codename',
  'masqueradeName',
  'personaName',
  'publicName',
  'identityName',
  'displayName',
  'title',
  'label',
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function collectAutoTerm(raw: unknown, out: Set<string>): void {
  if (typeof raw !== 'string') return;
  const trimmed = raw.trim();
  // 自动提取的设定专名要求至少 2 个 Unicode 码点，避免单字简称（如「零」「一」「风」）大面积遮蔽普通正文
  if (Array.from(trimmed).length >= 2) {
    out.add(trimmed);
  }
}

function collectStringArray(raw: unknown, out: Set<string>): void {
  if (!Array.isArray(raw)) return;
  for (const item of raw) {
    collectAutoTerm(item, out);
  }
}

function collectMasqueradeEntries(raw: unknown, out: Set<string>): void {
  if (!Array.isArray(raw)) return;
  for (const entry of raw) {
    if (typeof entry === 'string') {
      collectAutoTerm(entry, out);
      continue;
    }
    if (!isRecord(entry)) continue;
    for (const key of MASQUERADE_NAME_KEYS) {
      collectAutoTerm(entry[key], out);
    }
    collectStringArray(entry.aliases, out);
  }
}

function extractFromSingleCard(card: unknown, out: Set<string>): void {
  if (!isRecord(card)) return;

  // 1. 顶层卡片主名称（角色/地点/道具/组织/规则/母题/设定/金手指）
  collectAutoTerm(card.name, out);

  // 2. identity.aliases & identity.masqueradeIdentities
  if (isRecord(card.identity)) {
    collectStringArray(card.identity.aliases, out);
    collectMasqueradeEntries(card.identity.masqueradeIdentities, out);
  }

  // 3. basics.aliases / basics.shortName / basics.masqueradeIdentities
  if (isRecord(card.basics)) {
    collectStringArray(card.basics.aliases, out);
    collectAutoTerm(card.basics.shortName, out);
    collectMasqueradeEntries(card.basics.masqueradeIdentities, out);
  }

  collectMasqueradeEntries(card.masqueradeIdentities, out);

  // 5. details 自由扩展字段中的常见别名/马甲键（兼容手填或拆书导入卡）
  if (isRecord(card.details)) {
    collectStringArray(card.details.aliases, out);
    collectMasqueradeEntries(card.details.masqueradeIdentities, out);
    collectAutoTerm(card.details.courtesyName, out);
    collectAutoTerm(card.details.nickname, out);
  }

  // 6. 地点卡 landmarks / 组织卡 factions 专名
  collectStringArray(card.landmarks, out);
  if (isRecord(card.structure)) {
    collectStringArray(card.structure.factions, out);
  }
}

/**
 * 从 `asset_cards`（支持直接传卡片数组或含 `asset_cards` / `cards` 的包装对象）与章节/项目附加豁免词中
 * 汇总去重后的 `ignoreTerms`，按字符长度降序排列以确保长专名完整优先匹配。
 */
export function extractAssetCardIgnoreTerms(
  assetCards?: unknown,
  extraIgnoreTerms?: readonly string[],
): string[] {
  const autoSet = new Set<string>();

  const cardList: unknown[] = Array.isArray(assetCards)
    ? assetCards
    : isRecord(assetCards) && Array.isArray(assetCards.asset_cards)
      ? assetCards.asset_cards
      : isRecord(assetCards) && Array.isArray(assetCards.cards)
        ? assetCards.cards
        : [];

  for (const card of cardList) {
    extractFromSingleCard(card, autoSet);
  }

  // 显式传入的 ignoreTerms 原样去空白保留（允许用户显式豁免任意非空词）
  if (Array.isArray(extraIgnoreTerms)) {
    for (const term of extraIgnoreTerms) {
      if (typeof term === 'string') {
        const trimmed = term.trim();
        if (trimmed.length > 0) {
          autoSet.add(trimmed);
        }
      }
    }
  }

  return [...autoSet].sort((a, b) => b.length - a.length || a.localeCompare(b));
}
