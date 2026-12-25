import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';
import type { NormalizedSkill } from '../../skill/types';
import { renderSkillPayload } from '../../skill/payload';
import type { ResolvedReferencePayload } from '../../skill/runtime/referenceResolver';
import { type SessionMessage } from '../../types';
import type { MessageAttachment } from './types/sessionInputTypes';

/**
 * Construct the user message for a send/stream turn. 导出面 = 纯构造测试锚点
 * （mirror renderAttachmentsIntoContent / formatAttachmentTimestamp 的导出先例——
 * task 09-01 B2 钉 images 指针提取行为）。
 */
export function createUserMessage(
  content: string,
  attachments?: MessageAttachment[],
  /** dogfood R2 #93：系统事件回注盖章（chain_completed_event）；缺省无 kind（既有调用零变化）。 */
  kind?: SessionMessage['kind'],
  /**
   * CR-001 决议 b（BMad CR 2026-09-01）：指针所在项目根（调用点从所在 session 拿
   * session.projectPath 透传）——填入每条 image 指针，shell generate 缝据此精确定位
   * 读盘根。可选入参：缺省（含既有两参/三参调用）不产 projectPath 字段，逐字节零变化。
   */
  projectPath?: string,
): SessionMessage {
  // task 09-01 B 波（R2.3）：image 附件提取进 `images` 指针字段（不内嵌 b64——jsonl
  // 防膨胀；字节已落盘 inbox/images/，shell generate 缝按指针读回）。name 取附件
  // label（展示名）。非 image 附件零影响；无 image 附件时字段缺席（additive optional）。
  const images = attachments?.filter(
    (att): att is Extract<MessageAttachment, { type: 'image' }> => att.type === 'image',
  );
  return {
    id: randomUUID(),
    role: 'user',
    content: renderAttachmentsIntoContent(content, attachments),
    createdAt: Date.now(),
    ...(kind !== undefined ? { kind } : {}),
    ...(images && images.length > 0
      ? {
          images: images.map((img) => ({
            path: img.path,
            b64hash: img.b64hash,
            name: img.label,
            ...(projectPath ? { projectPath } : {}),
          })),
        }
      : {}),
  };
}

/**
 * Render resolved skill reference files into a prompt block so the model can
 * actually read the _reference / references material the workflow loaded.
 * Returns undefined when there is nothing to inject.
 */
export function buildReferenceBlock(references?: ResolvedReferencePayload[]): string | undefined {
  if (!references || references.length === 0) {
    return undefined;
  }
  const sections = references.map((ref) => {
    const label = path.basename(ref.path);
    return `--- Reference: ${label} (${ref.path}) ---\n${ref.content}`;
  });
  return `Reference materials:\n${sections.join('\n\n')}`;
}

/**
 * Prepend structured attachment blocks to the user content so the LLM can see
 * the passages the user is discussing along with their provenance and anchor.
 * Selection attachments are rendered as quoted blocks with source + anchor hints;
 * chapter/file attachments are rendered as lightweight context pointers.
 *
 * 上传附件语义自证分支（task 09-01 agent-chat-attachments R1.2b/R1.2c，2026-09-01）：
 * 带 preview/description 的 file 附件（上传路径 set）额外渲染「描述 + 预览 + 引导行」，
 * 防「凭文件名猜内容」幻觉——文件名乱码/正文不提时模型第一眼即知附件性质。
 *
 * 图片附件指针行（task 09-01 B 波 R2.3 / dogfood #45）：image 变体渲染
 * `[图片引用 · label] (path: …)` 一行——字节走 SessionMessage.images 结构化指针
 * （messagesToPayload 组 image part），本行只保文本连续性。
 */
export function renderAttachmentsIntoContent(
  content: string,
  attachments?: MessageAttachment[],
): string {
  if (!attachments || attachments.length === 0) {
    return content;
  }

  const blocks: string[] = [];
  for (const att of attachments) {
    if (att.type === 'selection') {
      const source =
        att.sourceType === 'chapter'
          ? `章节 ${att.chapterId ?? att.label}`
          : `文件 ${att.filePath ?? att.label}`;
      const quote = att.text.trim();
      blocks.push(
        [
          `[选段引用 · ${att.label}]`,
          `来源: ${source}`,
          `位置提示: 字符 ${att.anchor.rangeHint.from}-${att.anchor.rangeHint.to}`,
          '正文:',
          '"""',
          quote,
          '"""',
          '(用户正在讨论这段正文。)',
        ].join('\n'),
      );
    } else if (att.type === 'chapter') {
      blocks.push(`[引用章节: ${att.label}] (chapterId: ${att.id})`);
    } else if (att.type === 'file' && att.id.startsWith('pattern:')) {
      blocks.push(
        `[结构 pattern: ${att.label}] (作者选定此结构骨架作起步方向；据此塑造主线，非逐字套用)`,
      );
    } else if (att.type === 'file' && att.id.startsWith('material:')) {
      const materialId = att.id.slice('material:'.length).trim();
      const lines: string[] = [
        `[引用参考材料: ${att.label}] (materialId: ${materialId || att.id})`,
      ];
      if (att.description !== undefined) lines.push(`描述: ${att.description}`);
      if (att.preview !== undefined) lines.push(`预览: ${att.preview}`);
      lines.push(
        `(这是参考材料虚拟引用，非磁盘文件路径；请使用 recall_story(mode="materials", query="${materialId || att.label}") 检索正文与摘录)`,
      );
      blocks.push(lines.join('\n'));
    } else if (att.type === 'file' && att.id.startsWith('craft-kb:')) {
      const docId = att.id.slice('craft-kb:'.length).trim();
      const lines: string[] = [`[引用手艺指南: ${att.label}] (craftKbDocId: ${docId || att.id})`];
      if (att.description !== undefined) lines.push(`描述: ${att.description}`);
      if (att.preview !== undefined) lines.push(`预览: ${att.preview}`);
      lines.push(
        `(这是内置手艺指南虚拟引用，非磁盘文件路径；请使用 search_craft(mode="read", docId="${docId || att.label}") 整篇回读指南正文)`,
      );
      blocks.push(lines.join('\n'));
    } else if (att.type === 'file' && att.id.startsWith('craft:')) {
      const cardId = att.id.slice('craft:'.length).trim();
      const lines: string[] = [`[引用手艺卡: ${att.label}] (craftCardId: ${cardId || att.id})`];
      if (att.description !== undefined) lines.push(`描述: ${att.description}`);
      if (att.preview !== undefined) lines.push(`预览: ${att.preview}`);
      lines.push(
        `(这是手艺卡片虚拟引用，非磁盘文件路径；请使用 search_craft(mode="craft", query="${att.label}") 检索该手艺卡正文与技法要点)`,
      );
      blocks.push(lines.join('\n'));
    } else if (
      att.type === 'file' &&
      (att.preview !== undefined || att.description !== undefined)
    ) {
      // R1.2b/R1.2c 语义自证：字段门控——仅上传路径 set 的附件带 preview/description，
      // 描述行/预览行随字段存在渲染；staleness 由 fileMtime > describedAt 推断（时间字段
      // 缺失不推断）；无四字段的既有 file 附件（open files / 资产图片）不进此分支，
      // 走下方原 else 渲染零变化（pattern 附件 id 前缀门控在前，亦不受影响）。
      const lines: string[] = [`[引用文件: ${att.label}] (path: ${att.id})`];
      if (att.description !== undefined) {
        lines.push(
          att.describedAt !== undefined
            ? `描述(生成于 ${formatAttachmentTimestamp(att.describedAt)}): ${att.description}`
            : `描述: ${att.description}`,
        );
      }
      if (att.preview !== undefined) {
        lines.push(`预览: ${att.preview}`);
      }
      // staleness 严格大于才成立（早于/等于不算晚于）；时间字段缺失不推断。
      if (
        att.fileMtime !== undefined &&
        att.describedAt !== undefined &&
        att.fileMtime > att.describedAt
      ) {
        lines.push(
          `(文件最后改动 ${formatAttachmentTimestamp(att.fileMtime)}，晚于描述生成——请改用 recall_story(mode="materials") / parse_document / read_chapters 实读为准；随消息上传的文件，请先阅读后再依据它回应，勿凭文件名猜测内容)`,
        );
      } else {
        lines.push('(随消息上传的文件，请先阅读后再依据它回应，勿凭文件名猜测内容)');
      }
      blocks.push(lines.join('\n'));
    } else if (att.type === 'image') {
      // task 09-01 B 波（R2.3）：图片附件指针行——字节不进消息（结构化指针走
      // SessionMessage.images 字段 + messagesToPayload image part）；本行保 agent
      // 历史文本连续性（压缩后指针行随消息进 summary，路径仍可读/可 read_file）。
      // 分支置于 file 门控分支之后（type 判别互斥，既有 file/chapter/selection/pattern
      // 分支顺序与语义零变化）。
      blocks.push(`[图片引用 · ${att.label}] (path: ${att.path})`);
    } else if (att.type === 'session') {
      const metaBits: string[] = [`sessionId: ${att.id}`];
      if (typeof att.messageCount === 'number' && Number.isFinite(att.messageCount)) {
        metaBits.push(`消息数: ${att.messageCount}`);
      }
      if (
        typeof att.updatedAt === 'number' &&
        Number.isFinite(att.updatedAt) &&
        att.updatedAt > 0
      ) {
        metaBits.push(`更新: ${formatAttachmentTimestamp(att.updatedAt)}`);
      }
      const lines: string[] = [`[引用历史会话 · ${att.label}] (${metaBits.join(' | ')})`];
      if (typeof att.resolvedDigest === 'string' && att.resolvedDigest.trim().length > 0) {
        lines.push(att.resolvedDigest.trim());
      }
      lines.push(
        `(如需查看更多轮次或完整历史细节，可调用 recall_story(mode="sessions", sessionAction="read", sessionIds=["${att.id}"]))`,
      );
      blocks.push(lines.join('\n'));
    } else {
      blocks.push(`[引用文件: ${att.label}] (path: ${att.id})`);
    }
  }

  return `${blocks.join('\n\n')}\n---\n${content}`;
}

/**
 * 附件指针块时间戳展示（R1.2b/R1.2c）：epoch ms → 本地时区 `YYYY-MM-DD HH:mm`。
 * 纯函数测试锚点（mirror renderChainCompletedEventMessage 的导出先例）。
 */
export function formatAttachmentTimestamp(epochMs: number): string {
  const d = new Date(epochMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function createSkillPreloadMessages(
  skill: NormalizedSkill,
  input?: string,
): { assistantMsg: SessionMessage; toolMsg: SessionMessage } {
  const toolCallId = randomUUID();
  const output = renderSkillPayload(skill);
  const assistantMsg: SessionMessage = {
    id: randomUUID(),
    role: 'assistant',
    content: '',
    toolCalls: [
      {
        id: toolCallId,
        name: 'skill',
        arguments: JSON.stringify({
          name: skill.name,
          ...(input ? { input } : {}),
        }),
      },
    ],
    createdAt: Date.now(),
  };
  const toolMsg: SessionMessage = {
    id: randomUUID(),
    role: 'tool',
    content: output,
    toolResults: [
      {
        toolCallId,
        toolName: 'skill',
        output,
        metadata: {
          activeSkill: {
            name: skill.name,
            allowedTools: skill.allowedTools,
            permission: skill.permission,
            // 9.3 D13：kind 透传（预载车道纪律段触发判据——与 skill 工具 metadata 同构）。
            kind: skill.kind,
            produces: skill.produces,
          },
        },
      },
    ],
    createdAt: Date.now(),
  };
  return { assistantMsg, toolMsg };
}

export function skillScopeForProject(projectPath: string): string {
  return foldPathForDenyOrKey(path.resolve(projectPath));
}
