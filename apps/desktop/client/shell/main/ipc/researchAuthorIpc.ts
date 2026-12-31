// ── MR-6 R5 exact author application IPC（MR-3 唯一集成 owner：renderer 只经 preload 拿 DTO）──
//
// Native IPC is registered on every normal installation. Registration creates no host or provider effects.
//   - detail（只读）：提案版本/决策/回执/stale 披露视图。
//   - stage：不可变提案版本铸造（append-only；同 payload 幂等 replay）。
//   - decide：真实用户动作 → 既有 closure_pi_decisions native 权威决策（renderer
//     载荷只是签发请求，不是权限——renderer approved 直通不存在）。
//   - apply：逐目标 leaf occurrence + 一次项目锁内精确 baseline equality +
//     既有 bounded writer（typed union 结果）。
//   - repair-index：仅派生索引修复（绝不重复文件 mutation）。
//
// Every request validates the live sender/project association before host construction.

import type {
  AuthorApplyInput,
  AuthorApplyResult,
  AuthorDecideInput,
  AuthorDecideResult,
  AuthorDetailResult,
  AuthorRepairIndexInput,
  AuthorRepairIndexResult,
  AuthorStageInput,
  AuthorStageResult,
  AuthorReviseChoicesInput,
  AuthorSessionPendingResult,
} from '@closure/shared-contracts';
import { defineGuardedIpcDomain } from '../security/guardedIpc';
import { authorizedNativeProject } from '../core/nativeProjectAuthority';
import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { ensureDialogueHost } from '../runtime/piDurable/dialogueHostRegistry';
import { readAuthorSessionPresentation } from '@closure/pi-runtime-host/runtime/researchAuthor/authorSessionPresentation';

export function registerResearchAuthorIpc(): void {
  const domain = defineGuardedIpcDomain({ domain: 'research', idempotent: false });

  domain.handle(
    'research-author:session-pending',
    async (event, projectPath: string, sessionId: string): Promise<AuthorSessionPendingResult> => {
      const authorized = authorizedNativeProject(event, projectPath);
      if (isShowcaseSandboxTarget({ projectDir: authorized, event })) {
        return {
          status: 'accepted',
          candidates: [],
          historicalQualification: 'pre-adapter-outcomes-unrecorded',
        };
      }
      return readAuthorSessionPresentation(authorized, sessionId);
    },
  );
  domain.handle(
    'research-author:revise-choices',
    async (event, input: AuthorReviseChoicesInput): Promise<AuthorStageResult> => {
      const projectPath = authorizedNativeProject(event, input.projectPath);
      const host = await ensureDialogueHost(projectPath);
      return (await host.ensureAuthorApplicationLane()).reviseChoices({ ...input, projectPath });
    },
  );
  domain.handle(
    'research-author:detail',
    async (
      _event,
      projectPath: string,
      proposalId: string,
    ): Promise<AuthorDetailResult | undefined> => {
      const authorized = authorizedNativeProject(_event, projectPath);
      if (isShowcaseSandboxTarget({ projectDir: authorized, event: _event })) return undefined;
      const host = await ensureDialogueHost(authorized);
      const lane = host.authorApplication;
      if (lane === undefined) return undefined;
      return lane.detail(projectPath, proposalId);
    },
  );

  domain.handle(
    'research-author:stage',
    async (_event, input: AuthorStageInput): Promise<AuthorStageResult> => {
      if (
        input.payload?.targets?.some(
          (target) =>
            target.targetKind === 'setting-md' || target.targetKind === 'author-profile-note',
        )
      )
        return { status: 'rejected', reason: 'native-author-trusted-producer-required' };
      const projectPath = authorizedNativeProject(_event, input.projectPath);
      const host = await ensureDialogueHost(projectPath);
      const lane = await host.ensureAuthorApplicationLane();
      return lane.stage({ ...input, projectPath });
    },
  );

  domain.handle(
    'research-author:decide',
    async (_event, input: AuthorDecideInput): Promise<AuthorDecideResult> => {
      const projectPath = authorizedNativeProject(_event, input.projectPath);
      const host = await ensureDialogueHost(projectPath);
      const lane = await host.ensureAuthorApplicationLane();
      return lane.decide({ ...input, projectPath });
    },
  );

  domain.handle(
    'research-author:apply',
    async (_event, input: AuthorApplyInput): Promise<AuthorApplyResult> => {
      const projectPath = authorizedNativeProject(_event, input.projectPath);
      const host = await ensureDialogueHost(projectPath);
      const lane = await host.ensureAuthorApplicationLane();
      return lane.apply({ ...input, projectPath });
    },
  );

  domain.handle(
    'research-author:repair-index',
    async (_event, input: AuthorRepairIndexInput): Promise<AuthorRepairIndexResult> => {
      const projectPath = authorizedNativeProject(_event, input.projectPath);
      const host = await ensureDialogueHost(projectPath);
      const lane = await host.ensureAuthorApplicationLane();
      return lane.repairIndex({ ...input, projectPath });
    },
  );

  // MR-6 R6 followup：当前活动 deep-research producer 提案列表（normal consumer 列表
  // 读；lane.latestProducerProposals 行真值投影——替代 renderer 手填 proposalId）。
  domain.handle(
    'research-author:latest-producer-proposals',
    async (
      _event,
      projectPath: string,
      activityId: string,
    ): Promise<
      readonly { proposalId: string; version: number; manifestHash: string; payloadJson: string }[]
    > => {
      const authorized = authorizedNativeProject(_event, projectPath);
      if (isShowcaseSandboxTarget({ projectDir: authorized, event: _event })) return [];
      const host = await ensureDialogueHost(authorized);
      const lane = host.authorApplication;
      if (lane === undefined) return [];
      return lane.latestProducerProposals(projectPath, activityId);
    },
  );
}
