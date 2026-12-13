import type { SessionPermissionMode } from '../runtime/toolPolicy';
import type { ExecutionPlan } from './runtime/executionPlan';
import type { SkillSecurityFinding, SkillSecurityVerdict } from './skillSecurityGuard';

export interface SkillInfo {
  name: string;
  description?: string;
  location: string;
  content: string;
  priority?: 'required' | 'optional';
  allowedTools?: string[];
  visibility?: 'visible' | 'hidden';
  permission?: SessionPermissionMode;
  /** 分类标记（E9.2）：methodology = 提问程序方法论；非枚举值解析期丢弃（mirror priority）。 */
  kind?: 'methodology';
  /** 适用场景自由描述（9.5 动态选方法论的语义元数据；语义判读归 LLM，catalog 不按它过滤）。 */
  appliesTo?: string;
  /** 目标 creative-element 声明（落地路由键；词表先验见 skill/methodology.ts，自由值容忍）。 */
  produces?: string;
  /** Wave 18C: Hermes 分级静态安全扫描结论。 */
  securityVerdict?: SkillSecurityVerdict;
  /** Wave 18C: 静态安全扫描告警/拦截明细。 */
  securityFindings?: SkillSecurityFinding[];
  /** Wave 18C: Frontmatter 描述是否触发 SKILL_PROMPT_DESC_LIMIT 截断。 */
  descriptionTruncated?: boolean;
  /** Wave 18D: 显式标记由 `/learn` 技能结晶落盘的技能（frontmatter `learned: true`）。 */
  learned?: boolean;
}

export type SkillFormat = 'directory' | 'manifest';
export type SkillWorkflowMode = 'prompt' | 'inline' | 'workflow';

export type WorkflowStep =
  | { id: string; type: 'prompt'; content: string }
  | { id: string; type: 'tool'; toolName: string; input?: unknown }
  | { id: string; type: 'skill'; skill: string; input?: string }
  | { id: string; type: 'checkpoint'; label: string }
  | { id: string; type: 'confirm'; toolName: string; input?: unknown };

export interface WorkflowDefinition {
  steps: WorkflowStep[];
}

export interface NormalizedSkillAssets {
  references: string[];
  scripts: string[];
  assets?: string[];
}

export interface NormalizedSkill {
  format: SkillFormat;
  name: string;
  description?: string;
  location: string;
  source?: 'project' | 'external' | 'bundled';
  entryPath: string;
  prompt: string;
  workflowMode: SkillWorkflowMode;
  assets: NormalizedSkillAssets;
  workflow?: WorkflowDefinition;
  compiledPlan?: ExecutionPlan;
  capabilities?: string[];
  rawSource?: string;
  priority?: 'required' | 'optional';
  allowedTools?: string[];
  visibility?: 'visible' | 'hidden';
  permission?: SessionPermissionMode;
  kind?: 'methodology';
  appliesTo?: string;
  produces?: string;
  /** Wave 18C: Hermes 分级静态安全扫描结论。 */
  securityVerdict?: SkillSecurityVerdict;
  /** Wave 18C: 静态安全扫描告警/拦截明细。 */
  securityFindings?: SkillSecurityFinding[];
  /** Wave 18C: Frontmatter 描述是否触发 SKILL_PROMPT_DESC_LIMIT 截断。 */
  descriptionTruncated?: boolean;
  /** Wave 18D: 显式标记由 `/learn` 技能结晶落盘的技能（frontmatter `learned: true`）。 */
  learned?: boolean;
}
