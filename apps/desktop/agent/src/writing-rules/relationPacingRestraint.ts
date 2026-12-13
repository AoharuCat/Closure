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
 * 解析本场关系推进阀门与在场关系心防开合度带来的升温节制指令：
 * 1. 显式场景级 `relationAdvanceCap` 优先于 `unrestricted_erotica`，确保写手与审稿口径一致；
 * 2. 无显式场景阀门时，`unrestricted_erotica` 不受边级 `guarded/closed` 自动收敛；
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
        '【关系推进阀门·稳住不进（hold）】本场严禁提前破冰、告白或升温越界；仅保留潜流张力与克制距离，不得提前泄压。',
    };
  }
  if (input.relationAdvanceCap === 'probe_only') {
    return {
      restrained: true,
      reasonCode: 'cap_probe_only',
      directive:
        '【关系推进阀门·仅限试探（probe_only）】收敛升温节奏：只允许微距试探、眼神/措辞交锋与点到即止的拉扯，严禁越级告白或实质亲密突破。',
    };
  }
  if (input.relationAdvanceCap === 'leave_door_ajar') {
    return {
      restrained: true,
      reasonCode: 'cap_leave_door_ajar',
      directive:
        '【关系推进阀门·留缝未破（leave_door_ajar）】允许心防松动一线与克制温差，但必须保留最后一道未言明留白；严禁直接挑明关系或越级突破亲密边界。',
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
