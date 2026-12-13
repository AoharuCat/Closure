import type {
  BookDistributionProfile,
  CanonMemoryPolicy,
  ChapterKind,
  DistributionMode,
  RatingCeilingPair,
} from '@closure/shared-contracts';

export type ChapterStatus = 'draft' | 'generating' | 'revised' | 'final';

export type SectionMeta = {
  id: string;
  title?: string;
  sortOrder: number;
  contentFile: string;
  wordCount?: number;
};

export type NovelChapterMeta = {
  id: string;
  title: string;
  sortOrder: number;
  status: ChapterStatus;
  summary?: string;
  summarySource?: 'ai' | 'user';
  sections: SectionMeta[];
  /** 章节序列归属：正篇主线章 / 12.5 内部间章 / 番外特典（缺省按 'mainline' 处理） */
  chapterKind?: ChapterKind;
  /** 独立展示章号（如 "12"、"12.5"、"番外1"）；间章不挤占正篇第 13 章序号 */
  displayNumber?: string;
  /** 章节分发轨道：公开平台合规章 vs 内部解限观赏章 */
  distributionMode?: DistributionMode;
  /** 内部解限章专属尺度上限 */
  unlockedRatingCeiling?: RatingCeilingPair;
  /** 跨章记忆与设定回流策略：脱敏事实同步 / IF 平行隔离 / 全量原生贯通 */
  canonMemoryPolicy?: CanonMemoryPolicy;
  /** 衍生间章（如 12.5）所锚定的源主线章 ID */
  sourceMainlineChapterId?: string;
  /** 多候选备选章名（供工作台一键切换主标题） */
  candidateTitles?: string[];
  /** 供后续公开正篇消费的 S0/S1 脱敏关系与剧情事实摘要 */
  sanitizedFactSummary?: string;
  /** 本章关联的分集/章纲 ID 列表（全链持久化与水合） */
  episodeRefs?: string[];
};

export type NovelChapterNumberingEntry = {
  id: string;
  chapterKind: ChapterKind;
  mainlineOrdinal: number | null;
  displayNumber: string;
};

export type NovelCrossChapterContextView = {
  bookDistributionProfile: BookDistributionProfile;
  previousChapterTail: string;
  tailSourceChapterId: string | null;
  sanitizedBridgeFacts: string[];
  isolatedChapterIds: string[];
  visibleMemoryEntries: Array<{ id: string; chapterId?: string; content: string }>;
};
