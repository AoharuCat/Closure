import { z } from 'zod';

export const sceneInfoGapHookSchema = z.object({
  readerKnows: z.string().max(600).optional(),
  characterBlinds: z.string().max(600).optional(),
  dramaticIrony: z.string().max(600).optional(),
});
export type SceneInfoGapHook = z.infer<typeof sceneInfoGapHookSchema>;

export const RELATION_ADVANCE_CAP_VALUES = [
  'hold',
  'probe_only',
  'leave_door_ajar',
  'breakthrough_allowed',
] as const;
export const relationAdvanceCapSchema = z.enum(RELATION_ADVANCE_CAP_VALUES);
export type RelationAdvanceCap = z.infer<typeof relationAdvanceCapSchema>;

export const RELATION_ADVANCE_CAP_LABELS: Readonly<Record<RelationAdvanceCap, string>> = {
  hold: '稳住不进（严禁提前破冰/泄压）',
  probe_only: '仅限试探（只准微距试探与拉扯，禁告白或实质跃迁）',
  leave_door_ajar: '虚掩留缝（允许卸防一线但须留钩不彻底挑明）',
  breakthrough_allowed: '允许破局（准许本场正面推进或情绪释放）',
};
