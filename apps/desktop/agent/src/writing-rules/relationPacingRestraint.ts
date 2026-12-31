import type {
  EffectiveArousalGate,
  EmotionalOpenness,
  RelationAdvanceCap,
} from '@closure/shared-contracts';

export interface RelationPacingRestraint {
  readonly restrained: boolean;
  readonly reasonCode?:
    | 'cap_hold'
    | 'cap_probe_only'
    | 'cap_leave_door_ajar'
    | 'edge_closed_or_guarded';
  readonly directive: string;
}

/**
 * 解析本场关系节奏上限与在场关系心防状态带来的升温节制指令：
 * 1. 显式场景级 `relationAdvanceCap` 优先于 `unrestricted_erotica`，确保写手与审稿口径一致；
 * 2. 无显式场景上限时，`unrestricted_erotica` 不受边级 `guarded/closed` 自动收敛；
 * 3. 其余轨道若核心在场边为 `guarded/closed`，自动下发克制升温指令。
 */
export function resolveRelationPacingRestraint(input: {
  relationAdvanceCap?: RelationAdvanceCap;
  presentEmotionalOpenness?: readonly EmotionalOpenness[];
  effectiveArousalGate?: EffectiveArousalGate;
}): RelationPacingRestraint {
  if (input.relationAdvanceCap === 'breakthrough_allowed') {
    return { restrained: false, directive: '' };
  }
  if (input.relationAdvanceCap === 'hold') {
    return {
      restrained: true,
      reasonCode: 'cap_hold',
      directive:
        '【关系节奏控制·稳住不进（hold）】本场禁止提前破冰、告白或升温越界；保持克制距离与暗涌张力，不要提前松口。',
    };
  }
  if (input.relationAdvanceCap === 'probe_only') {
    return {
      restrained: true,
      reasonCode: 'cap_probe_only',
      directive:
        '【关系节奏控制·仅限试探（probe_only）】放缓升温节奏：只允许轻度试探、眼神或措辞交锋与点到即止的拉扯，不要越级告白或实质突破关系。',
    };
  }
  if (input.relationAdvanceCap === 'leave_door_ajar') {
    return {
      restrained: true,
      reasonCode: 'cap_leave_door_ajar',
      directive:
        '【关系节奏控制·留有余地（leave_door_ajar）】允许心防稍微松动，但要保留最后一层未挑明的留白；不要直接挑明关系或越级突破亲密边界。',
    };
  }
  if (input.effectiveArousalGate === 'unrestricted_erotica') {
    return { restrained: false, directive: '' };
  }
  const hasGuardedEdge = (input.presentEmotionalOpenness ?? []).some(
    (s) => s === 'closed' || s === 'guarded',
  );
  if (hasGuardedEdge) {
    return {
      restrained: true,
      reasonCode: 'edge_closed_or_guarded',
      directive:
        '【关系心防收敛（guarded/closed）】当前核心在场关系仍处戒备或紧闭态：自动收敛升温节奏，尊重角色防线与阻力摩擦，禁止无铺垫跳级亲密。',
    };
  }
  return { restrained: false, directive: '' };
}
