import { useMemo, useState } from 'react';
import {
  DEFAULT_ENABLED_SLOP_FAMILIES,
  mergeAntiClicheWordbanks,
  type CameraDisciplineConfig,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  FluentIcon,
  Input,
  ProgressBar,
  Select,
  Switch,
  Tag,
  TagGroup,
  ToggleButton,
} from '../../shared/components/fluent';
import {
  arbitrateWritingRules,
  estimateHotLayerTokens,
  isR18UnlockedProfile,
} from './builtInSuites';
import { StatusIndicator } from '../../shared/components/feedback';

export interface CameraDisciplineSectionProps {
  config: WritingRulesConfig;
  onChange: (next: WritingRulesConfig) => void;
  onSaveWordbankPack?: () => Promise<void> | void;
  locale: string;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export function CameraDisciplineSection({
  config,
  onChange,
  onSaveWordbankPack,
  locale,
  t,
}: CameraDisciplineSectionProps) {
  const [newLexiconTerm, setNewLexiconTerm] = useState('');
  const [savingWordbank, setSavingWordbank] = useState(false);
  const cam = config.cameraDiscipline;
  const r18Unlocked = isR18UnlockedProfile(config.bookDistributionProfile);
  const budget = estimateHotLayerTokens(config);
  const warnings = arbitrateWritingRules(config);
  const visibleWarnings = r18Unlocked
    ? warnings
    : warnings.filter((w) => w.id !== 'L1-public-track-overrides-unrestricted');
  const effectiveD7Intimacy =
    !r18Unlocked && cam.contextualSubPacks.intimacyWelfare === 'raw_direct'
      ? 'platform_safe_edge'
      : cam.contextualSubPacks.intimacyWelfare;

  const effectiveWordbank = useMemo(
    () => mergeAntiClicheWordbanks(undefined, cam.rhetoric.projectCustomLexicon),
    [cam.rhetoric.projectCustomLexicon],
  );

  const patchCam = (partial: Partial<CameraDisciplineConfig>) => {
    onChange({
      ...config,
      cameraDiscipline: {
        ...cam,
        ...partial,
      },
    });
  };

  const handleToggleSlopFamily = (familyId: string) => {
    const current = cam.rhetoric.enabledSlopFamilies;
    const next = current.includes(familyId)
      ? current.filter((item) => item !== familyId)
      : [...current, familyId];
    patchCam({
      rhetoric: {
        ...cam.rhetoric,
        enabledSlopFamilies: next,
      },
    });
  };

  const handleAddLexiconTerm = () => {
    const trimmed = newLexiconTerm.trim();
    if (!trimmed) return;
    if (!cam.rhetoric.projectCustomLexicon.includes(trimmed)) {
      patchCam({
        rhetoric: {
          ...cam.rhetoric,
          projectCustomLexicon: [...cam.rhetoric.projectCustomLexicon, trimmed],
        },
      });
    }
    setNewLexiconTerm('');
  };

  const handleRemoveLexiconTerm = (term: string) => {
    patchCam({
      rhetoric: {
        ...cam.rhetoric,
        projectCustomLexicon: cam.rhetoric.projectCustomLexicon.filter((item) => item !== term),
      },
    });
  };

  const handleSaveWordbank = async () => {
    if (!onSaveWordbankPack || savingWordbank) return;
    setSavingWordbank(true);
    try {
      await onSaveWordbankPack();
    } finally {
      setSavingWordbank(false);
    }
  };

  return (
    <section className="wr-section" data-testid="camera-discipline-section">
      <div className="wr-section-header">
        <div>
          <h2 className="wr-section-title">{t('writingRulesStudio.camera.sectionTitle')}</h2>
        </div>
      </div>

      <div className="wr-budget-bar" data-testid="hot-layer-budget-bar">
        <div className="wr-budget-top">
          <span className="wr-budget-label">{t('writingRulesStudio.camera.budgetLabel')}</span>
          <div className="wr-budget-meta">
            <span className="wr-budget-numbers">
              {t('writingRulesStudio.camera.budgetTokens', {
                used: budget.usedTokens,
                limit: budget.budgetCap,
              })}
            </span>
            <Badge size="small" appearance="tint" color={budget.nearCap ? 'warning' : 'success'}>
              {budget.nearCap
                ? t('writingRulesStudio.camera.budgetWarning')
                : t('writingRulesStudio.camera.budgetHealthy')}
            </Badge>
          </div>
        </div>
        <ProgressBar
          value={budget.ratio}
          thickness="large"
          color={budget.nearCap ? 'warning' : 'brand'}
        />
      </div>

      {visibleWarnings.length > 0 && (
        <div className="wr-conflict-banner" data-testid="conflict-arbitration-banner">
          <div className="wr-conflict-header">
            <StatusIndicator
              status="warning"
              visual="icon"
              role="status"
              aria-label={t('writingRulesStudio.camera.conflictBannerTitle')}
            />
            <span>{t('writingRulesStudio.camera.conflictBannerTitle')}</span>
          </div>
          <ul className="wr-conflict-list">
            {visibleWarnings.map((w) => (
              <li key={w.id} data-conflict-id={w.id} className="wr-conflict-item">
                <Badge size="small" appearance="tint" color="warning">
                  {t('writingRulesStudio.camera.conflictLevelBadge')}
                </Badge>
                <span className="wr-conflict-text">{t(w.messageKey, w.messageVars)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="wr-camera-grid">
        {/* D1: POV & Camera Distance */}
        <div className="wr-domain-card" data-domain="D1">
          <h3 className="wr-domain-title">{t('writingRulesStudio.camera.d1Title')}</h3>
          <div className="wr-field-row">
            <label className="wr-field-label">{t('writingRulesStudio.camera.d1ModeLabel')}</label>
            <Select
              size="small"
              aria-label={t('writingRulesStudio.camera.d1ModeLabel')}
              data-testid="d1-pov-mode"
              value={cam.pov.mode}
              onChange={(_, data) =>
                patchCam({
                  pov: {
                    ...cam.pov,
                    mode: data.value as CameraDisciplineConfig['pov']['mode'],
                  },
                })
              }
            >
              <option value="third_person_single">
                {t('writingRulesStudio.camera.d1Modes.third_person_single')}
              </option>
              <option value="first_person_limited">
                {t('writingRulesStudio.camera.d1Modes.first_person_limited')}
              </option>
              <option value="third_person_rotating">
                {t('writingRulesStudio.camera.d1Modes.third_person_rotating')}
              </option>
              <option value="omniscient_observer">
                {t('writingRulesStudio.camera.d1Modes.omniscient_observer')}
              </option>
              <option value="second_person_immersive">
                {t('writingRulesStudio.camera.d1Modes.second_person_immersive')}
              </option>
            </Select>
          </div>
          <div className="wr-field-row">
            <label className="wr-field-label">
              {t('writingRulesStudio.camera.d1DistanceLabel')}
            </label>
            <Select
              size="small"
              aria-label={t('writingRulesStudio.camera.d1DistanceLabel')}
              data-testid="d1-camera-distance"
              value={cam.pov.cameraDistance}
              onChange={(_, data) =>
                patchCam({
                  pov: {
                    ...cam.pov,
                    cameraDistance: data.value as CameraDisciplineConfig['pov']['cameraDistance'],
                  },
                })
              }
            >
              <option value="close_somatic">
                {t('writingRulesStudio.camera.d1Distances.close_somatic')}
              </option>
              <option value="medium_natural">
                {t('writingRulesStudio.camera.d1Distances.medium_natural')}
              </option>
              <option value="wide_dispatch">
                {t('writingRulesStudio.camera.d1Distances.wide_dispatch')}
              </option>
            </Select>
          </div>
          <Switch
            label={t('writingRulesStudio.camera.d1HardLock')}
            checked={cam.pov.hardLockForAutoRevise}
            onChange={(_, data) =>
              patchCam({ pov: { ...cam.pov, hardLockForAutoRevise: data.checked } })
            }
          />
        </div>

        {/* D2: Mind & Epistemic */}
        <div className="wr-domain-card" data-domain="D2">
          <h3 className="wr-domain-title">{t('writingRulesStudio.camera.d2Title')}</h3>
          <div className="wr-field-row">
            <label className="wr-field-label">
              {t('writingRulesStudio.camera.d2IntrospectionLabel')}
            </label>
            <Select
              size="small"
              aria-label={t('writingRulesStudio.camera.d2IntrospectionLabel')}
              data-testid="d2-introspection-mode"
              value={cam.mind.introspectionMode}
              onChange={(_, data) =>
                patchCam({
                  mind: {
                    ...cam.mind,
                    introspectionMode:
                      data.value as CameraDisciplineConfig['mind']['introspectionMode'],
                  },
                })
              }
            >
              <option value="strict_behavior_blackbox">
                {t('writingRulesStudio.camera.d2Introspections.strict_behavior_blackbox')}
              </option>
              <option value="anchor_introspection_only">
                {t('writingRulesStudio.camera.d2Introspections.anchor_introspection_only')}
              </option>
              <option value="marked_inner_monologue">
                {t('writingRulesStudio.camera.d2Introspections.marked_inner_monologue')}
              </option>
            </Select>
          </div>
          <Switch
            label={t('writingRulesStudio.camera.d2EpistemicLock')}
            checked={cam.mind.epistemicBoundaryLock}
            onChange={(_, data) =>
              patchCam({ mind: { ...cam.mind, epistemicBoundaryLock: data.checked } })
            }
          />
          <Switch
            label={t('writingRulesStudio.camera.d2MilestoneLock')}
            checked={cam.mind.relationshipMilestoneLock}
            onChange={(_, data) =>
              patchCam({ mind: { ...cam.mind, relationshipMilestoneLock: data.checked } })
            }
          />
        </div>

        {/* D3: Pacing & Ending */}
        <div className="wr-domain-card" data-domain="D3">
          <h3 className="wr-domain-title">{t('writingRulesStudio.camera.d3Title')}</h3>
          <div className="wr-field-row">
            <label className="wr-field-label">{t('writingRulesStudio.camera.d3SpeedLabel')}</label>
            <Select
              size="small"
              aria-label={t('writingRulesStudio.camera.d3SpeedLabel')}
              data-testid="d3-event-speed"
              value={cam.pacing.eventSpeed}
              onChange={(_, data) =>
                patchCam({
                  pacing: {
                    ...cam.pacing,
                    eventSpeed: data.value as CameraDisciplineConfig['pacing']['eventSpeed'],
                  },
                })
              }
            >
              <option value="rapid_dense">
                {t('writingRulesStudio.camera.d3Speeds.rapid_dense')}
              </option>
              <option value="steady_advance">
                {t('writingRulesStudio.camera.d3Speeds.steady_advance')}
              </option>
              <option value="slow_linger">
                {t('writingRulesStudio.camera.d3Speeds.slow_linger')}
              </option>
            </Select>
          </div>
          <div className="wr-field-row">
            <label className="wr-field-label">
              {t('writingRulesStudio.camera.d3ExpansionLabel')}
            </label>
            <Select
              size="small"
              aria-label={t('writingRulesStudio.camera.d3ExpansionLabel')}
              data-testid="d3-expansion"
              value={cam.pacing.expansion}
              onChange={(_, data) =>
                patchCam({
                  pacing: {
                    ...cam.pacing,
                    expansion: data.value as CameraDisciplineConfig['pacing']['expansion'],
                  },
                })
              }
            >
              <option value="lean_whitespace">
                {t('writingRulesStudio.camera.d3Expansions.lean_whitespace')}
              </option>
              <option value="standard_unfold">
                {t('writingRulesStudio.camera.d3Expansions.standard_unfold')}
              </option>
              <option value="rich_elaboration">
                {t('writingRulesStudio.camera.d3Expansions.rich_elaboration')}
              </option>
            </Select>
          </div>
          <div className="wr-field-row">
            <label className="wr-field-label">{t('writingRulesStudio.camera.d3EndingLabel')}</label>
            <Select
              size="small"
              aria-label={t('writingRulesStudio.camera.d3EndingLabel')}
              value={cam.pacing.endingDiscipline}
              onChange={(_, data) =>
                patchCam({
                  pacing: {
                    ...cam.pacing,
                    endingDiscipline:
                      data.value as CameraDisciplineConfig['pacing']['endingDiscipline'],
                  },
                })
              }
            >
              <option value="concrete_image_freeze">
                {t('writingRulesStudio.camera.d3Endings.concrete_image_freeze')}
              </option>
              <option value="cliffhanger_cut">
                {t('writingRulesStudio.camera.d3Endings.cliffhanger_cut')}
              </option>
              <option value="natural_cadence">
                {t('writingRulesStudio.camera.d3Endings.natural_cadence')}
              </option>
            </Select>
          </div>
        </div>

        {/* D4: Dialogue */}
        <div className="wr-domain-card" data-domain="D4">
          <h3 className="wr-domain-title">{t('writingRulesStudio.camera.d4Title')}</h3>
          <div className="wr-field-row">
            <label className="wr-field-label">{t('writingRulesStudio.camera.d4RatioLabel')}</label>
            <Select
              size="small"
              aria-label={t('writingRulesStudio.camera.d4RatioLabel')}
              data-testid="d4-dialogue-ratio"
              value={cam.dialogue.dialogueRatioTier}
              onChange={(_, data) =>
                patchCam({
                  dialogue: {
                    ...cam.dialogue,
                    dialogueRatioTier:
                      data.value as CameraDisciplineConfig['dialogue']['dialogueRatioTier'],
                  },
                })
              }
            >
              <option value="sparse">{t('writingRulesStudio.camera.d4Ratios.sparse')}</option>
              <option value="balanced">{t('writingRulesStudio.camera.d4Ratios.balanced')}</option>
              <option value="dialogue_driven">
                {t('writingRulesStudio.camera.d4Ratios.dialogue_driven')}
              </option>
              <option value="pure_dialogue_stage">
                {t('writingRulesStudio.camera.d4Ratios.pure_dialogue_stage')}
              </option>
            </Select>
          </div>
          <Switch
            label={t('writingRulesStudio.camera.d4DistinctVoice')}
            checked={cam.dialogue.distinctVoiceTest}
            onChange={(_, data) =>
              patchCam({ dialogue: { ...cam.dialogue, distinctVoiceTest: data.checked } })
            }
          />
          <Switch
            label={t('writingRulesStudio.camera.d4BanEmDash')}
            checked={cam.dialogue.banNarrativeEmDash}
            onChange={(_, data) =>
              patchCam({ dialogue: { ...cam.dialogue, banNarrativeEmDash: data.checked } })
            }
          />
          <Switch
            label={t('writingRulesStudio.camera.d4RestraintParticles')}
            checked={cam.dialogue.restraintModalParticles}
            onChange={(_, data) =>
              patchCam({ dialogue: { ...cam.dialogue, restraintModalParticles: data.checked } })
            }
          />
        </div>

        {/* D5: Grounding */}
        <div className="wr-domain-card" data-domain="D5">
          <h3 className="wr-domain-title">{t('writingRulesStudio.camera.d5Title')}</h3>
          <Switch
            label={t('writingRulesStudio.camera.d5Mundane')}
            checked={cam.grounding.mundaneAdaptability}
            onChange={(_, data) =>
              patchCam({ grounding: { ...cam.grounding, mundaneAdaptability: data.checked } })
            }
          />
          <Switch
            label={t('writingRulesStudio.camera.d5BanStatReciting')}
            checked={cam.grounding.banProfileStatReciting}
            onChange={(_, data) =>
              patchCam({ grounding: { ...cam.grounding, banProfileStatReciting: data.checked } })
            }
          />
          <Switch
            label={t('writingRulesStudio.camera.d5MicroAction')}
            checked={cam.grounding.somaticMicroActionChain}
            onChange={(_, data) =>
              patchCam({ grounding: { ...cam.grounding, somaticMicroActionChain: data.checked } })
            }
          />
          <Switch
            label={t('writingRulesStudio.camera.d5RigidBody')}
            checked={cam.grounding.rigidBodyKinematicsLock}
            onChange={(_, data) =>
              patchCam({ grounding: { ...cam.grounding, rigidBodyKinematicsLock: data.checked } })
            }
          />
        </div>

        {/* D6: Rhetoric */}
        <div className="wr-domain-card" data-domain="D6">
          <h3 className="wr-domain-title">{t('writingRulesStudio.camera.d6Title')}</h3>
          <Switch
            label={t('writingRulesStudio.camera.d6StructuralRewrite')}
            checked={cam.rhetoric.structuralRewriteOverSynonym}
            onChange={(_, data) =>
              patchCam({
                rhetoric: { ...cam.rhetoric, structuralRewriteOverSynonym: data.checked },
              })
            }
          />
          <Switch
            label={t('writingRulesStudio.camera.d6BanFinanceMetaphor')}
            checked={cam.rhetoric.banReportAndFinanceMetaphor}
            onChange={(_, data) =>
              patchCam({
                rhetoric: { ...cam.rhetoric, banReportAndFinanceMetaphor: data.checked },
              })
            }
          />
          <Switch
            label={t('writingRulesStudio.camera.d6ModifierAusterity')}
            checked={cam.rhetoric.modifierAusterity}
            onChange={(_, data) =>
              patchCam({
                rhetoric: { ...cam.rhetoric, modifierAusterity: data.checked },
              })
            }
          />
          <div className="wr-field-row">
            <label className="wr-field-label">
              {t('writingRulesStudio.camera.d6MetaphorQuotaLabel')}
            </label>
            <Input
              size="small"
              type="number"
              aria-label={t('writingRulesStudio.camera.d6MetaphorQuotaLabel')}
              data-testid="d6-metaphor-quota"
              value={String(cam.rhetoric.inSceneMetaphorQuota)}
              onChange={(_, data) => {
                const n = Number.parseInt(data.value, 10);
                if (Number.isFinite(n) && n >= 0 && n <= 10) {
                  patchCam({
                    rhetoric: {
                      ...cam.rhetoric,
                      inSceneMetaphorQuota: n,
                    },
                  });
                }
              }}
            />
          </div>
          <div className="wr-field-row">
            <label className="wr-field-label">
              {t('writingRulesStudio.camera.d6RegisterLabel')}
            </label>
            <Select
              size="small"
              aria-label={t('writingRulesStudio.camera.d6RegisterLabel')}
              value={cam.rhetoric.registerPurityMode}
              onChange={(_, data) =>
                patchCam({
                  rhetoric: {
                    ...cam.rhetoric,
                    registerPurityMode:
                      data.value as CameraDisciplineConfig['rhetoric']['registerPurityMode'],
                  },
                })
              }
            >
              <option value="modern_clean">
                {t('writingRulesStudio.camera.d6Registers.modern_clean')}
              </option>
              <option value="ancient_vernacular">
                {t('writingRulesStudio.camera.d6Registers.ancient_vernacular')}
              </option>
              <option value="light_acg">
                {t('writingRulesStudio.camera.d6Registers.light_acg')}
              </option>
              <option value="unconstrained">
                {t('writingRulesStudio.camera.d6Registers.unconstrained')}
              </option>
            </Select>
          </div>
          <div className="wr-field-row">
            <label className="wr-field-label">{t('writingRulesStudio.camera.d6WindowLabel')}</label>
            <Input
              size="small"
              type="number"
              aria-label={t('writingRulesStudio.camera.d6WindowLabel')}
              value={String(cam.rhetoric.crossChapterRepetitionWindow)}
              onChange={(_, data) => {
                const n = Number.parseInt(data.value, 10);
                if (Number.isFinite(n) && n >= 0 && n <= 10) {
                  patchCam({
                    rhetoric: { ...cam.rhetoric, crossChapterRepetitionWindow: n },
                  });
                }
              }}
            />
          </div>
        </div>

        {/* D7: Contextual Sub-Packs */}
        <div className="wr-domain-card" data-domain="D7">
          <h3 className="wr-domain-title">{t('writingRulesStudio.camera.d7Title')}</h3>
          <div className="wr-field-row">
            <label className="wr-field-label">
              {t('writingRulesStudio.camera.d7BasePackLabel')}
            </label>
            <Select
              size="small"
              aria-label={t('writingRulesStudio.camera.d7BasePackLabel')}
              value={cam.contextualSubPacks.baseStylePack}
              onChange={(_, data) =>
                patchCam({
                  contextualSubPacks: {
                    ...cam.contextualSubPacks,
                    baseStylePack:
                      data.value as CameraDisciplineConfig['contextualSubPacks']['baseStylePack'],
                  },
                })
              }
            >
              <option value="cold_sketch">
                {t('writingRulesStudio.camera.d7BasePacks.cold_sketch')}
              </option>
              <option value="web_momentum">
                {t('writingRulesStudio.camera.d7BasePacks.web_momentum')}
              </option>
              <option value="cinematic_tension">
                {t('writingRulesStudio.camera.d7BasePacks.cinematic_tension')}
              </option>
              <option value="light_ensemble">
                {t('writingRulesStudio.camera.d7BasePacks.light_ensemble')}
              </option>
              <option value="classical_vernacular">
                {t('writingRulesStudio.camera.d7BasePacks.classical_vernacular')}
              </option>
            </Select>
          </div>
          <Switch
            label={t('writingRulesStudio.camera.d7Combat')}
            checked={cam.contextualSubPacks.combatChoreography}
            onChange={(_, data) =>
              patchCam({
                contextualSubPacks: {
                  ...cam.contextualSubPacks,
                  combatChoreography: data.checked,
                },
              })
            }
          />
          <Switch
            label={t('writingRulesStudio.camera.d7Suspense')}
            checked={cam.contextualSubPacks.suspenseSensory}
            onChange={(_, data) =>
              patchCam({
                contextualSubPacks: {
                  ...cam.contextualSubPacks,
                  suspenseSensory: data.checked,
                },
              })
            }
          />
          <Switch
            label={t('writingRulesStudio.camera.d7Mundane')}
            checked={cam.contextualSubPacks.mundaneFireworks}
            onChange={(_, data) =>
              patchCam({
                contextualSubPacks: {
                  ...cam.contextualSubPacks,
                  mundaneFireworks: data.checked,
                },
              })
            }
          />
          <div className="wr-field-row">
            <label className="wr-field-label">
              {t('writingRulesStudio.camera.d7IntimacyLabel')}
            </label>
            <Select
              size="small"
              aria-label={t('writingRulesStudio.camera.d7IntimacyLabel')}
              data-testid="d7-intimacy-select"
              value={effectiveD7Intimacy}
              onChange={(_, data) =>
                patchCam({
                  contextualSubPacks: {
                    ...cam.contextualSubPacks,
                    intimacyWelfare:
                      data.value as CameraDisciplineConfig['contextualSubPacks']['intimacyWelfare'],
                  },
                })
              }
            >
              <option value="platform_safe_edge">
                {t('writingRulesStudio.camera.d7IntimacyOptions.platform_safe_edge')}
              </option>
              <option value="natural_plain">
                {t('writingRulesStudio.camera.d7IntimacyOptions.natural_plain')}
              </option>
              <option value="sensory_literary">
                {t('writingRulesStudio.camera.d7IntimacyOptions.sensory_literary')}
              </option>
              {r18Unlocked && (
                <option value="raw_direct">
                  {t('writingRulesStudio.camera.d7IntimacyOptions.raw_direct')}
                </option>
              )}
            </Select>
          </div>
        </div>

        {/* D8: Preflight */}
        <div className="wr-domain-card" data-domain="D8">
          <h3 className="wr-domain-title">{t('writingRulesStudio.camera.d8Title')}</h3>
          <Switch
            label={t('writingRulesStudio.camera.d8PairedCheck')}
            checked={cam.preflight.pairedPhase1SelfCheck}
            onChange={(_, data) =>
              patchCam({
                preflight: { ...cam.preflight, pairedPhase1SelfCheck: data.checked },
              })
            }
          />
          <Switch
            label={t('writingRulesStudio.camera.d8CadenceAntiClone')}
            checked={cam.preflight.crossChapterCadenceAntiClone}
            onChange={(_, data) =>
              patchCam({
                preflight: { ...cam.preflight, crossChapterCadenceAntiClone: data.checked },
              })
            }
          />
          <Switch
            label={t('writingRulesStudio.camera.d8ForbidFullDraftInThink')}
            checked={cam.preflight.forbidPrematureFullDraftInThink}
            onChange={(_, data) =>
              patchCam({
                preflight: {
                  ...cam.preflight,
                  forbidPrematureFullDraftInThink: data.checked,
                },
              })
            }
          />
        </div>
      </div>

      {/* Wave 10.2: 统一反套话 / 去味词库微调面板（驱动写前禁词 + 写后 stylometry/lint 单源合流） */}
      <div className="wr-Subpanel wr-wordbank-panel" data-testid="anti-cliche-wordbank-panel">
        <div className="wr-subpanel-header">
          <div>
            <span className="wr-subpanel-title">{t('writingRulesStudio.wordbank.title')}</span>
            <p className="wr-muted-hint">{t('writingRulesStudio.wordbank.desc')}</p>
          </div>
          {onSaveWordbankPack && (
            <Button
              size="small"
              appearance="secondary"
              icon={<FluentIcon name="save" />}
              disabled={savingWordbank}
              data-testid="save-wordbank-pack-btn"
              onClick={() => {
                void handleSaveWordbank();
              }}
            >
              {t('writingRulesStudio.wordbank.savePackBtn')}
            </Button>
          )}
        </div>

        <p className="wr-wordbank-stats" data-testid="wordbank-stats">
          {[
            t('writingRulesStudio.wordbank.clicheCount', {
              count: effectiveWordbank.cliches.length,
            }),
            t('writingRulesStudio.wordbank.crutchCount', {
              count: effectiveWordbank.crutchAll.length,
            }),
            t('writingRulesStudio.wordbank.filterCount', {
              count: effectiveWordbank.filterWords.length,
            }),
            t('writingRulesStudio.wordbank.preWriteCount', {
              count: effectiveWordbank.allPreWriteBannedTerms.length,
            }),
          ].join(' · ')}
        </p>

        <div className="wr-wordbank-block">
          <span className="wr-field-label">{t('writingRulesStudio.wordbank.familiesLabel')}</span>
          <div
            className="wr-wordbank-families"
            role="group"
            aria-label={t('writingRulesStudio.wordbank.familiesLabel')}
          >
            {DEFAULT_ENABLED_SLOP_FAMILIES.map((familyId) => {
              const active = cam.rhetoric.enabledSlopFamilies.includes(familyId);
              return (
                <ToggleButton
                  key={familyId}
                  size="small"
                  appearance={active ? 'primary' : 'subtle'}
                  checked={active}
                  data-slop-family={familyId}
                  onClick={() => handleToggleSlopFamily(familyId)}
                >
                  {t(`writingRulesStudio.wordbank.families.${familyId}`)}
                </ToggleButton>
              );
            })}
          </div>
        </div>

        <div className="wr-wordbank-block">
          <span className="wr-field-label">
            {t('writingRulesStudio.wordbank.customLexiconLabel')}
          </span>
          <div className="wr-wordbank-input-row">
            <Input
              size="small"
              className="wr-preset-name-input"
              aria-label={t('writingRulesStudio.wordbank.customLexiconLabel')}
              placeholder={t('writingRulesStudio.wordbank.customLexiconPlaceholder')}
              data-testid="wordbank-custom-term-input"
              value={newLexiconTerm}
              onChange={(_, data) => setNewLexiconTerm(data.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  handleAddLexiconTerm();
                }
              }}
            />
            <Button
              size="small"
              appearance="secondary"
              disabled={!newLexiconTerm.trim()}
              data-testid="wordbank-add-term-btn"
              onClick={handleAddLexiconTerm}
            >
              {t('writingRulesStudio.wordbank.addTermBtn')}
            </Button>
          </div>

          {cam.rhetoric.projectCustomLexicon.length > 0 ? (
            <TagGroup
              className="wr-wordbank-tags"
              aria-label={t('writingRulesStudio.wordbank.customLexiconLabel')}
              onDismiss={(_, data) => handleRemoveLexiconTerm(String(data.value))}
            >
              {cam.rhetoric.projectCustomLexicon.map((term) => (
                <Tag
                  key={term}
                  value={term}
                  size="small"
                  dismissible
                  appearance="outline"
                  data-wordbank-custom-term={term}
                >
                  {term}
                </Tag>
              ))}
            </TagGroup>
          ) : null}
        </div>
      </div>
    </section>
  );
}
