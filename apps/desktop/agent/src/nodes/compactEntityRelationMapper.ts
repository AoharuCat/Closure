import { createHash } from 'node:crypto';
import { assetCardTypeSchema, relationTypeSchema, type AssetCard } from '@closure/shared-contracts';

export type CompactAssetCardType = AssetCard['type'];
export type CompactRelationType = ReturnType<typeof relationTypeSchema.parse>;

const CARD_ID_PREFIX_BY_TYPE: Record<CompactAssetCardType, string> = {
  character: 'char',
  location: 'loc',
  prop: 'prop',
  organization: 'org',
  rule: 'rule',
  visual_motif: 'motif',
  lore: 'lore',
  golden_finger: 'gf',
};

const trimStr = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const normalizeLookupName = (v: string): string => v.trim().toLowerCase();
export const sha256Hex = (v: string): string =>
  createHash('sha256').update(v, 'utf8').digest('hex');

export function mapCompactEntityTypeToAssetCardType(rawType: unknown): CompactAssetCardType {
  const norm = trimStr(rawType).toLowerCase();
  if (norm === 'faction') return 'organization';
  if (norm === 'item') return 'prop';
  if (norm === 'concept') return 'lore';
  const parsed = assetCardTypeSchema.safeParse(norm);
  return parsed.success ? parsed.data : 'lore';
}

export function makeStableCompactCardId(type: CompactAssetCardType, name: string): string {
  return `${CARD_ID_PREFIX_BY_TYPE[type] ?? 'lore'}-${sha256Hex(`${type}:${normalizeLookupName(name)}`).slice(0, 10)}`;
}

const RELATION_PATTERNS: readonly [RegExp, CompactRelationType][] = [
  [/亲属|家人|父子|母女|兄妹|姐弟|兄弟|姐妹|血亲|家族|宗亲|family|sibling|parent|kin/, 'family'],
  [/同盟|结盟|盟友|伙伴|合作|战友|协助|搭档|ally|alliance|partner/, 'alliance'],
  [/恋人|爱人|情侣|暗恋|夫妻|道侣|婚约|挚爱|romance|lover|crush|spouse/, 'romance'],
  [/敌对|宿敌|仇敌|竞争|对手|敌手|仇恨|敌视|死敌|rival|rivalry|enemy|hostile/, 'rivalry'],
  [/师徒|师父|导师|徒弟|弟子|师兄|师姐|师尊|mentor|master|apprentice|teacher|student/, 'mentor'],
  [/秘密|暗中|隐秘|密谋|私交|secret|covert/, 'secret'],
  [/欠债|恩情|因果|债务|救命|亏欠|debt|owe|favor/, 'debt'],
  [
    /组织|势力|宗门|隶属|下属|上级|成员|效忠|organization|faction|member|subordinate|leader/,
    'organization',
  ],
];

export function mapCompactRelationToRelationType(rawRelation: unknown): CompactRelationType {
  const norm = trimStr(rawRelation).toLowerCase();
  const exact = relationTypeSchema.safeParse(norm);
  if (exact.success) return exact.data;
  return RELATION_PATTERNS.find(([re]) => re.test(norm))?.[1] ?? 'custom';
}

export function makeStableRelationshipEdgeId(
  fromNodeId: string,
  toNodeId: string,
  relationType: CompactRelationType,
  rawRelation: string,
): string {
  return `rel-${sha256Hex(`${fromNodeId}->${toNodeId}:${relationType}:${normalizeLookupName(rawRelation)}`).slice(0, 12)}`;
}
