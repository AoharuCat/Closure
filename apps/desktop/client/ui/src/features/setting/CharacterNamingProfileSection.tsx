import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  CHARACTER_NAMING_TIERS,
  type CharacterAddressEntry,
  type CharacterNamingProfile,
  type CharacterNamingTier,
} from '@closure/shared-contracts';
import { Badge, Button, FluentIcon, Input, Textarea } from '../../shared/components/fluent';
import { CollapseMotion } from '../../shared/components/motion';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import { registerCloseSaveParticipant } from '../../shared/hooks/closeSaveParticipants';
import type { CharacterOption } from './MasqueradeIdentitySection';
import type { Translate } from './fieldSpec';
import './characterNamingProfile.css';

const NAMING_PROFILE_DEBOUNCE_MS = 350;
const MAX_DEPRECATED_NAMES = 12;
const MAX_ADDRESS_MATRIX = 20;
const MAX_DERIVED_TERMS = 16;

type TierSelectValue = '__unset__' | CharacterNamingTier;

export interface CharacterNamingProfileSectionProps {
  profile: unknown;
  cardId: string;
  otherCharacterCards?: readonly CharacterOption[];
  readOnly?: boolean;
  onChange: (next: CharacterNamingProfile | undefined) => void;
  t: Translate;
}

function isNamingTier(raw: unknown): raw is CharacterNamingTier {
  return typeof raw === 'string' && (CHARACTER_NAMING_TIERS as readonly string[]).includes(raw);
}

function cleanOptionalText(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLen);
}

function cleanStringList(raw: unknown, maxItems: number, maxLen: number): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim().slice(0, maxLen);
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= maxItems) break;
  }
  return out.length > 0 ? out : undefined;
}

function cleanAddressMatrix(raw: unknown): CharacterAddressEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: CharacterAddressEntry[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const speakerLabel = cleanOptionalText(rec.speakerLabel, 80);
    const address = cleanOptionalText(rec.address, 80);
    if (!speakerLabel || !address) continue;
    const speakerId = cleanOptionalText(rec.speakerId, 80);
    const context = cleanOptionalText(rec.context, 160);
    out.push({
      ...(speakerId ? { speakerId } : {}),
      speakerLabel,
      address,
      ...(context ? { context } : {}),
    });
    if (out.length >= MAX_ADDRESS_MATRIX) break;
  }
  return out.length > 0 ? out : undefined;
}

export function coerceCharacterNamingProfile(raw: unknown): CharacterNamingProfile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const rec = raw as Record<string, unknown>;
  const out: CharacterNamingProfile = {};
  if (isNamingTier(rec.tier)) out.tier = rec.tier;
  const paradigm = cleanOptionalText(rec.paradigm, 120);
  if (paradigm) out.paradigm = paradigm;
  const cultureLock = cleanOptionalText(rec.cultureLock, 120);
  if (cultureLock) out.cultureLock = cultureLock;
  const originLanguageName = cleanOptionalText(rec.originLanguageName, 160);
  if (originLanguageName) out.originLanguageName = originLanguageName;
  const etymology = cleanOptionalText(rec.etymology, 800);
  if (etymology) out.etymology = etymology;
  const phoneticNote = cleanOptionalText(rec.phoneticNote, 300);
  if (phoneticNote) out.phoneticNote = phoneticNote;
  const destinyAnchor = cleanOptionalText(rec.destinyAnchor, 300);
  if (destinyAnchor) out.destinyAnchor = destinyAnchor;
  const closedSetName = cleanOptionalText(rec.closedSetName, 120);
  if (closedSetName) out.closedSetName = closedSetName;
  const closedSetSeat = cleanOptionalText(rec.closedSetSeat, 80);
  if (closedSetSeat) out.closedSetSeat = closedSetSeat;
  const deprecatedNames = cleanStringList(rec.deprecatedNames, MAX_DEPRECATED_NAMES, 80);
  if (deprecatedNames) out.deprecatedNames = deprecatedNames;
  const addressMatrix = cleanAddressMatrix(rec.addressMatrix);
  if (addressMatrix) out.addressMatrix = addressMatrix;
  const derivedTerms = cleanStringList(rec.derivedTerms, MAX_DERIVED_TERMS, 120);
  if (derivedTerms) out.derivedTerms = derivedTerms;
  return out;
}

export function normalizeNamingProfileForEmit(
  draft: CharacterNamingProfile,
): CharacterNamingProfile | undefined {
  const cleaned = coerceCharacterNamingProfile(draft);
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

export function countNamingProfileFields(profile: CharacterNamingProfile): number {
  let count = 0;
  if (profile.tier) count += 1;
  if (profile.paradigm) count += 1;
  if (profile.cultureLock) count += 1;
  if (profile.originLanguageName) count += 1;
  if (profile.etymology) count += 1;
  if (profile.phoneticNote) count += 1;
  if (profile.destinyAnchor) count += 1;
  if (profile.closedSetName || profile.closedSetSeat) count += 1;
  if (profile.deprecatedNames && profile.deprecatedNames.length > 0) count += 1;
  if (profile.addressMatrix && profile.addressMatrix.length > 0) count += 1;
  if (profile.derivedTerms && profile.derivedTerms.length > 0) count += 1;
  return count;
}

function tierBadgeColor(
  tier: CharacterNamingTier,
): 'brand' | 'important' | 'informative' | 'subtle' {
  switch (tier) {
    case 'S':
      return 'brand';
    case 'A':
      return 'important';
    case 'B':
      return 'informative';
    case 'C':
    default:
      return 'subtle';
  }
}

export function CharacterNamingProfileSection({
  profile: rawProfile,
  cardId,
  otherCharacterCards = [],
  readOnly = false,
  onChange,
  t,
}: CharacterNamingProfileSectionProps) {
  const incomingProfile = useMemo(() => coerceCharacterNamingProfile(rawProfile), [rawProfile]);
  const incomingCanonical = useMemo(() => JSON.stringify(incomingProfile), [incomingProfile]);

  const [draft, setDraft] = useState<CharacterNamingProfile>(() => incomingProfile);
  const [expanded, setExpanded] = useState<boolean>(
    () => countNamingProfileFields(incomingProfile) > 0,
  );
  const [deprecatedInput, setDeprecatedInput] = useState('');
  const [derivedInput, setDerivedInput] = useState('');
  const [matrixSpeaker, setMatrixSpeaker] = useState('');
  const [matrixAddress, setMatrixAddress] = useState('');
  const [matrixContext, setMatrixContext] = useState('');

  const draftRef = useRef<CharacterNamingProfile>(draft);
  draftRef.current = draft;
  const lastSyncedCanonicalRef = useRef<string>(incomingCanonical);
  const dirtyRef = useRef(false);
  const composingCountRef = useRef(0);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;

  const participantId = useId();
  const collapseBodyId = `${participantId}-body`;
  const speakerListId = `${participantId}-speakers`;

  const clearDebounce = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  }, []);

  const flushPending = useCallback(() => {
    clearDebounce();
    if (!dirtyRef.current || readOnlyRef.current) return;
    dirtyRef.current = false;
    const emitted = normalizeNamingProfileForEmit(draftRef.current);
    const nextCanonical = JSON.stringify(emitted ?? {});
    if (nextCanonical === lastSyncedCanonicalRef.current) return;
    lastSyncedCanonicalRef.current = nextCanonical;
    onChangeRef.current(emitted);
  }, [clearDebounce]);

  const scheduleFlush = useCallback(() => {
    clearDebounce();
    if (composingCountRef.current > 0) return;
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      if (composingCountRef.current > 0) return;
      flushPending();
    }, NAMING_PROFILE_DEBOUNCE_MS);
  }, [clearDebounce, flushPending]);

  // Reset local state when switching character cards.
  useEffect(() => {
    clearDebounce();
    dirtyRef.current = false;
    composingCountRef.current = 0;
    draftRef.current = incomingProfile;
    lastSyncedCanonicalRef.current = incomingCanonical;
    setDraft(incomingProfile);
    setExpanded(countNamingProfileFields(incomingProfile) > 0);
    setDeprecatedInput('');
    setDerivedInput('');
    setMatrixSpeaker('');
    setMatrixAddress('');
    setMatrixContext('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cardId]);

  // Adopt external updates when not locally dirty/composing.
  useEffect(() => {
    if (incomingCanonical === lastSyncedCanonicalRef.current) return;
    if (dirtyRef.current || composingCountRef.current > 0) return;
    lastSyncedCanonicalRef.current = incomingCanonical;
    draftRef.current = incomingProfile;
    setDraft(incomingProfile);
    if (countNamingProfileFields(incomingProfile) > 0) {
      setExpanded(true);
    }
  }, [incomingCanonical, incomingProfile]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (readOnlyRef.current) return;
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
        flushPending();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    const unregister = registerCloseSaveParticipant(`naming-profile:${participantId}`, {
      labelKey: 'settingPage.title',
      prepare: async () => {
        flushPending();
      },
      discard: () => {
        clearDebounce();
        dirtyRef.current = false;
      },
    });
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      unregister();
      flushPending();
    };
  }, [clearDebounce, flushPending, participantId]);

  const applyPatch = (patch: Partial<CharacterNamingProfile>, mode: 'immediate' | 'debounced') => {
    if (readOnly) return;
    const next: CharacterNamingProfile = { ...draftRef.current, ...patch };
    draftRef.current = next;
    setDraft(next);
    dirtyRef.current = true;
    if (mode === 'immediate') {
      flushPending();
    } else {
      scheduleFlush();
    }
  };

  const handleCompositionStart = () => {
    composingCountRef.current += 1;
    clearDebounce();
  };

  const handleCompositionEnd = () => {
    composingCountRef.current = Math.max(0, composingCountRef.current - 1);
    if (dirtyRef.current) {
      scheduleFlush();
    }
  };

  const handleTextFieldChange = (
    key:
      | 'paradigm'
      | 'cultureLock'
      | 'originLanguageName'
      | 'etymology'
      | 'phoneticNote'
      | 'destinyAnchor'
      | 'closedSetName'
      | 'closedSetSeat',
    rawValue: string,
    isComposing: boolean,
  ) => {
    const next: CharacterNamingProfile = { ...draftRef.current, [key]: rawValue };
    draftRef.current = next;
    setDraft(next);
    dirtyRef.current = true;
    if (!isComposing && composingCountRef.current === 0) {
      scheduleFlush();
    }
  };

  const handleAddDeprecatedName = () => {
    if (readOnly) return;
    const trimmed = deprecatedInput.trim().slice(0, 80);
    if (!trimmed) return;
    const current = draftRef.current.deprecatedNames ?? [];
    if (current.includes(trimmed) || current.length >= MAX_DEPRECATED_NAMES) {
      setDeprecatedInput('');
      return;
    }
    setDeprecatedInput('');
    applyPatch({ deprecatedNames: [...current, trimmed] }, 'immediate');
  };

  const handleRemoveDeprecatedName = (name: string) => {
    if (readOnly) return;
    const current = draftRef.current.deprecatedNames ?? [];
    const next = current.filter((item) => item !== name);
    applyPatch({ deprecatedNames: next.length > 0 ? next : undefined }, 'immediate');
  };

  const handleAddDerivedTerm = () => {
    if (readOnly) return;
    const trimmed = derivedInput.trim().slice(0, 120);
    if (!trimmed) return;
    const current = draftRef.current.derivedTerms ?? [];
    if (current.includes(trimmed) || current.length >= MAX_DERIVED_TERMS) {
      setDerivedInput('');
      return;
    }
    setDerivedInput('');
    applyPatch({ derivedTerms: [...current, trimmed] }, 'immediate');
  };

  const handleRemoveDerivedTerm = (term: string) => {
    if (readOnly) return;
    const current = draftRef.current.derivedTerms ?? [];
    const next = current.filter((item) => item !== term);
    applyPatch({ derivedTerms: next.length > 0 ? next : undefined }, 'immediate');
  };

  const candidateSpeakers = useMemo(
    () => otherCharacterCards.filter((c) => c.id !== cardId),
    [otherCharacterCards, cardId],
  );

  const handleAddAddressEntry = () => {
    if (readOnly) return;
    const speakerLabel = matrixSpeaker.trim().slice(0, 80);
    const address = matrixAddress.trim().slice(0, 80);
    const context = matrixContext.trim().slice(0, 160);
    if (!speakerLabel || !address) return;
    const current = draftRef.current.addressMatrix ?? [];
    if (current.length >= MAX_ADDRESS_MATRIX) return;
    const matchedSpeaker = candidateSpeakers.find((c) => c.name.trim() === speakerLabel);
    const newEntry: CharacterAddressEntry = {
      ...(matchedSpeaker ? { speakerId: matchedSpeaker.id } : {}),
      speakerLabel,
      address,
      ...(context ? { context } : {}),
    };
    setMatrixSpeaker('');
    setMatrixAddress('');
    setMatrixContext('');
    applyPatch({ addressMatrix: [...current, newEntry] }, 'immediate');
  };

  const handleRemoveAddressEntry = (index: number) => {
    if (readOnly) return;
    const current = draftRef.current.addressMatrix ?? [];
    const next = current.filter((_, idx) => idx !== index);
    applyPatch({ addressMatrix: next.length > 0 ? next : undefined }, 'immediate');
  };

  const filledCount = countNamingProfileFields(draft);
  const hasAnyData = filledCount > 0;
  const tierSelectValue: TierSelectValue = draft.tier ?? '__unset__';
  const deprecatedNames = draft.deprecatedNames ?? [];
  const addressMatrix = draft.addressMatrix ?? [];
  const derivedTerms = draft.derivedTerms ?? [];

  const summaryBits = [
    draft.originLanguageName?.trim() || null,
    draft.paradigm?.trim() || null,
    draft.cultureLock?.trim() || null,
  ].filter(Boolean);

  return (
    <section className="card-form-sect card-form-sect-naming" data-card-form-naming-profile>
      <div className="naming-profile-header-row">
        <button
          type="button"
          className={`card-form-sect-header naming-profile-toggle${expanded ? ' is-open' : ''}`}
          aria-expanded={expanded}
          aria-controls={expanded ? collapseBodyId : undefined}
          data-naming-profile-toggle
          onClick={() => setExpanded((prev) => !prev)}
        >
          <FluentIcon name="chevronRight" className="card-form-sect-chevron" />
          <span className="card-form-sect-title">
            {t('settingLocksTimeline.namingProfile.sectionTitle')}
          </span>
          <span className="naming-profile-header-badges">
            {draft.tier && (
              <Badge
                size="small"
                appearance="tint"
                color={tierBadgeColor(draft.tier)}
                data-naming-profile-header-tier={draft.tier}
              >
                {draft.tier}
              </Badge>
            )}
            {hasAnyData && (
              <Badge size="small" appearance="outline" color="subtle" data-naming-profile-count>
                {t('settingLocksTimeline.namingProfile.filledCount', { count: filledCount })}
              </Badge>
            )}
          </span>
          {!expanded && summaryBits.length > 0 && (
            <span className="naming-profile-header-summary">{summaryBits.join(' · ')}</span>
          )}
        </button>
      </div>

      {!expanded && !hasAnyData && (
        <div className="naming-profile-empty-strip" data-naming-profile-empty>
          <p className="naming-profile-empty-hint">
            {t('settingLocksTimeline.namingProfile.emptyHint')}
          </p>
          {!readOnly && (
            <Button
              size="small"
              appearance="secondary"
              icon={<FluentIcon name="add" />}
              data-naming-profile-init
              onClick={() => setExpanded(true)}
            >
              {t('settingLocksTimeline.namingProfile.emptyAddCta')}
            </Button>
          )}
        </div>
      )}

      <CollapseMotion visible={expanded}>
        <div id={collapseBodyId} className="card-form-collapse-motion">
          <div className="naming-profile-surface" data-naming-profile-body>
            {/* 1. 顶部身份条：阶梯档位 + 范式 + 语源锁 + 母语原名 */}
            <div className="naming-profile-block" data-naming-profile-block="identity">
              <div className="naming-profile-block-head">
                <span className="naming-profile-block-title">
                  <FluentIcon
                    name="globe"
                    width={14}
                    height={14}
                    className="naming-profile-block-title-icon"
                  />
                  <span>{t('settingLocksTimeline.namingProfile.identityBlockTitle')}</span>
                </span>
              </div>

              <div className="naming-profile-tier-row">
                <span className="naming-profile-field-label">
                  {t('settingLocksTimeline.namingProfile.tierLabel')}
                </span>
                <SegmentedControl<TierSelectValue>
                  size="sm"
                  variant="compact"
                  aria-label={t('settingLocksTimeline.namingProfile.tierLabel')}
                  disabled={readOnly}
                  value={tierSelectValue}
                  data-naming-profile-tier-control
                  onChange={(nextVal) => {
                    applyPatch(
                      { tier: nextVal === '__unset__' ? undefined : nextVal },
                      'immediate',
                    );
                  }}
                  options={[
                    {
                      value: '__unset__',
                      label: t('settingLocksTimeline.namingProfile.tierUnset'),
                      buttonProps: { 'data-naming-tier-option': 'unset' },
                    },
                    ...CHARACTER_NAMING_TIERS.map((tier) => ({
                      value: tier as TierSelectValue,
                      label: tier,
                      title: t(`settingLocksTimeline.namingProfile.tierHint.${tier}`),
                      buttonProps: { 'data-naming-tier-option': tier },
                    })),
                  ]}
                />
              </div>

              <div className="naming-profile-identity-grid">
                <div className="naming-profile-field">
                  <span className="naming-profile-field-label">
                    {t('settingLocksTimeline.namingProfile.paradigmLabel')}
                  </span>
                  <Input
                    size="small"
                    aria-label={t('settingLocksTimeline.namingProfile.paradigmLabel')}
                    placeholder={t('settingLocksTimeline.namingProfile.paradigmPlaceholder')}
                    value={draft.paradigm ?? ''}
                    disabled={readOnly}
                    data-naming-field="paradigm"
                    onCompositionStart={handleCompositionStart}
                    onCompositionEnd={handleCompositionEnd}
                    onChange={(e) => {
                      handleTextFieldChange(
                        'paradigm',
                        e.target.value,
                        Boolean((e.nativeEvent as InputEvent).isComposing),
                      );
                    }}
                    onBlur={flushPending}
                  />
                </div>

                <div className="naming-profile-field">
                  <span className="naming-profile-field-label">
                    {t('settingLocksTimeline.namingProfile.cultureLockLabel')}
                  </span>
                  <Input
                    size="small"
                    aria-label={t('settingLocksTimeline.namingProfile.cultureLockLabel')}
                    placeholder={t('settingLocksTimeline.namingProfile.cultureLockPlaceholder')}
                    value={draft.cultureLock ?? ''}
                    disabled={readOnly}
                    data-naming-field="cultureLock"
                    onCompositionStart={handleCompositionStart}
                    onCompositionEnd={handleCompositionEnd}
                    onChange={(e) => {
                      handleTextFieldChange(
                        'cultureLock',
                        e.target.value,
                        Boolean((e.nativeEvent as InputEvent).isComposing),
                      );
                    }}
                    onBlur={flushPending}
                  />
                </div>

                <div className="naming-profile-field">
                  <span className="naming-profile-field-label">
                    {t('settingLocksTimeline.namingProfile.originLanguageNameLabel')}
                  </span>
                  <Input
                    size="small"
                    aria-label={t('settingLocksTimeline.namingProfile.originLanguageNameLabel')}
                    placeholder={t(
                      'settingLocksTimeline.namingProfile.originLanguageNamePlaceholder',
                    )}
                    value={draft.originLanguageName ?? ''}
                    disabled={readOnly}
                    data-naming-field="originLanguageName"
                    onCompositionStart={handleCompositionStart}
                    onCompositionEnd={handleCompositionEnd}
                    onChange={(e) => {
                      handleTextFieldChange(
                        'originLanguageName',
                        e.target.value,
                        Boolean((e.nativeEvent as InputEvent).isComposing),
                      );
                    }}
                    onBlur={flushPending}
                  />
                </div>
              </div>
            </div>

            {/* 2. 核心考据区：命运判词 + 语源与典故拆解 + 声韵/平仄说明 */}
            <div className="naming-profile-block" data-naming-profile-block="lore">
              <div className="naming-profile-block-head">
                <span className="naming-profile-block-title">
                  <FluentIcon
                    name="book"
                    width={14}
                    height={14}
                    className="naming-profile-block-title-icon"
                  />
                  <span>{t('settingLocksTimeline.namingProfile.loreBlockTitle')}</span>
                </span>
              </div>

              <div className="naming-profile-destiny-wrap">
                <span className="naming-profile-field-label">
                  {t('settingLocksTimeline.namingProfile.destinyAnchorLabel')}
                </span>
                <Input
                  size="small"
                  aria-label={t('settingLocksTimeline.namingProfile.destinyAnchorLabel')}
                  placeholder={t('settingLocksTimeline.namingProfile.destinyAnchorPlaceholder')}
                  value={draft.destinyAnchor ?? ''}
                  disabled={readOnly}
                  data-naming-field="destinyAnchor"
                  onCompositionStart={handleCompositionStart}
                  onCompositionEnd={handleCompositionEnd}
                  onChange={(e) => {
                    handleTextFieldChange(
                      'destinyAnchor',
                      e.target.value,
                      Boolean((e.nativeEvent as InputEvent).isComposing),
                    );
                  }}
                  onBlur={flushPending}
                />
              </div>

              <div className="naming-profile-field">
                <span className="naming-profile-field-label">
                  {t('settingLocksTimeline.namingProfile.etymologyLabel')}
                </span>
                <Textarea
                  size="small"
                  rows={3}
                  textarea={{ className: 'naming-profile-textarea' }}
                  aria-label={t('settingLocksTimeline.namingProfile.etymologyLabel')}
                  placeholder={t('settingLocksTimeline.namingProfile.etymologyPlaceholder')}
                  value={draft.etymology ?? ''}
                  disabled={readOnly}
                  data-naming-field="etymology"
                  onCompositionStart={handleCompositionStart}
                  onCompositionEnd={handleCompositionEnd}
                  onChange={(e) => {
                    handleTextFieldChange(
                      'etymology',
                      e.target.value,
                      Boolean((e.nativeEvent as InputEvent).isComposing),
                    );
                  }}
                  onBlur={flushPending}
                />
              </div>

              <div className="naming-profile-field">
                <span className="naming-profile-field-label">
                  {t('settingLocksTimeline.namingProfile.phoneticNoteLabel')}
                </span>
                <Input
                  size="small"
                  aria-label={t('settingLocksTimeline.namingProfile.phoneticNoteLabel')}
                  placeholder={t('settingLocksTimeline.namingProfile.phoneticNotePlaceholder')}
                  value={draft.phoneticNote ?? ''}
                  disabled={readOnly}
                  data-naming-field="phoneticNote"
                  onCompositionStart={handleCompositionStart}
                  onCompositionEnd={handleCompositionEnd}
                  onChange={(e) => {
                    handleTextFieldChange(
                      'phoneticNote',
                      e.target.value,
                      Boolean((e.nativeEvent as InputEvent).isComposing),
                    );
                  }}
                  onBlur={flushPending}
                />
              </div>
            </div>

            {/* 3. 封闭序列与曾用/弃用名 */}
            <div className="naming-profile-block" data-naming-profile-block="closed-set">
              <div className="naming-profile-block-head">
                <span className="naming-profile-block-title">
                  <FluentIcon
                    name="grid"
                    width={14}
                    height={14}
                    className="naming-profile-block-title-icon"
                  />
                  <span>{t('settingLocksTimeline.namingProfile.closedSetBlockTitle')}</span>
                </span>
              </div>

              <div className="naming-profile-two-col">
                <div className="naming-profile-field">
                  <span className="naming-profile-field-label">
                    {t('settingLocksTimeline.namingProfile.closedSetNameLabel')}
                  </span>
                  <Input
                    size="small"
                    aria-label={t('settingLocksTimeline.namingProfile.closedSetNameLabel')}
                    placeholder={t('settingLocksTimeline.namingProfile.closedSetNamePlaceholder')}
                    value={draft.closedSetName ?? ''}
                    disabled={readOnly}
                    data-naming-field="closedSetName"
                    onCompositionStart={handleCompositionStart}
                    onCompositionEnd={handleCompositionEnd}
                    onChange={(e) => {
                      handleTextFieldChange(
                        'closedSetName',
                        e.target.value,
                        Boolean((e.nativeEvent as InputEvent).isComposing),
                      );
                    }}
                    onBlur={flushPending}
                  />
                </div>

                <div className="naming-profile-field">
                  <span className="naming-profile-field-label">
                    {t('settingLocksTimeline.namingProfile.closedSetSeatLabel')}
                  </span>
                  <Input
                    size="small"
                    aria-label={t('settingLocksTimeline.namingProfile.closedSetSeatLabel')}
                    placeholder={t('settingLocksTimeline.namingProfile.closedSetSeatPlaceholder')}
                    value={draft.closedSetSeat ?? ''}
                    disabled={readOnly}
                    data-naming-field="closedSetSeat"
                    onCompositionStart={handleCompositionStart}
                    onCompositionEnd={handleCompositionEnd}
                    onChange={(e) => {
                      handleTextFieldChange(
                        'closedSetSeat',
                        e.target.value,
                        Boolean((e.nativeEvent as InputEvent).isComposing),
                      );
                    }}
                    onBlur={flushPending}
                  />
                </div>
              </div>

              <div className="naming-profile-field">
                <span className="naming-profile-field-label">
                  {t('settingLocksTimeline.namingProfile.deprecatedNamesLabel')}
                </span>
                {deprecatedNames.length > 0 && (
                  <div className="naming-profile-tag-list" data-naming-deprecated-list>
                    {deprecatedNames.map((name) => (
                      <Badge
                        key={name}
                        size="medium"
                        appearance="tint"
                        color="subtle"
                        className="naming-profile-badge-chip naming-profile-badge-chip--deprecated"
                        data-naming-deprecated-item={name}
                      >
                        <span className="naming-profile-badge-label">{name}</span>
                        {!readOnly && (
                          <Button
                            appearance="transparent"
                            size="small"
                            type="button"
                            className="naming-profile-tag-remove"
                            aria-label={t(
                              'settingLocksTimeline.namingProfile.removeDeprecatedAria',
                              { name },
                            )}
                            onClick={() => handleRemoveDeprecatedName(name)}
                          >
                            <FluentIcon name="close" width={11} height={11} />
                          </Button>
                        )}
                      </Badge>
                    ))}
                  </div>
                )}
                {!readOnly && deprecatedNames.length < MAX_DEPRECATED_NAMES && (
                  <div className="naming-profile-inline-add">
                    <Input
                      size="small"
                      aria-label={t('settingLocksTimeline.namingProfile.deprecatedNamesInputAria')}
                      placeholder={t(
                        'settingLocksTimeline.namingProfile.deprecatedNamesPlaceholder',
                      )}
                      value={deprecatedInput}
                      data-naming-deprecated-input
                      onChange={(e) => setDeprecatedInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          handleAddDeprecatedName();
                        }
                      }}
                    />
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<FluentIcon name="add" />}
                      disabled={!deprecatedInput.trim()}
                      data-naming-deprecated-add
                      onClick={handleAddDeprecatedName}
                    >
                      {t('settingLocksTimeline.namingProfile.addBtn')}
                    </Button>
                  </div>
                )}
              </div>
            </div>

            {/* 4. 称谓矩阵（谁 → 怎么称呼 → 场合备注） */}
            <div className="naming-profile-block" data-naming-profile-block="address-matrix">
              <div className="naming-profile-block-head">
                <span className="naming-profile-block-title">
                  <FluentIcon
                    name="chat"
                    width={14}
                    height={14}
                    className="naming-profile-block-title-icon"
                  />
                  <span>{t('settingLocksTimeline.namingProfile.addressMatrixTitle')}</span>
                </span>
                <span className="naming-profile-block-hint">
                  {t('settingLocksTimeline.namingProfile.addressMatrixHint')}
                </span>
              </div>

              {candidateSpeakers.length > 0 && (
                <datalist id={speakerListId}>
                  {candidateSpeakers.map((c) => (
                    <option key={c.id} value={c.name} />
                  ))}
                </datalist>
              )}

              {addressMatrix.length > 0 ? (
                <ul className="naming-profile-matrix-list" data-naming-address-list>
                  {addressMatrix.map((entry, idx) => (
                    <li
                      key={`${entry.speakerLabel}-${entry.address}-${idx}`}
                      className="naming-profile-matrix-row"
                      data-naming-address-row={idx}
                    >
                      <span className="naming-profile-matrix-speaker" title={entry.speakerLabel}>
                        {entry.speakerLabel}
                      </span>
                      <span className="naming-profile-matrix-arrow" aria-hidden="true">
                        →
                      </span>
                      <span className="naming-profile-matrix-address" title={entry.address}>
                        {entry.address}
                      </span>
                      <span className="naming-profile-matrix-context" title={entry.context ?? ''}>
                        {entry.context || '—'}
                      </span>
                      {!readOnly && (
                        <Button
                          size="small"
                          appearance="subtle"
                          icon={<FluentIcon name="delete" width={13} height={13} />}
                          aria-label={t('settingLocksTimeline.namingProfile.removeAddressAria', {
                            speaker: entry.speakerLabel,
                            address: entry.address,
                          })}
                          data-naming-address-remove={idx}
                          onClick={() => handleRemoveAddressEntry(idx)}
                        />
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="naming-profile-empty-note">
                  {t('settingLocksTimeline.namingProfile.addressMatrixEmpty')}
                </p>
              )}

              {!readOnly && addressMatrix.length < MAX_ADDRESS_MATRIX && (
                <div className="naming-profile-matrix-add" data-naming-address-add-row>
                  <Input
                    size="small"
                    input={{ list: candidateSpeakers.length > 0 ? speakerListId : undefined }}
                    aria-label={t('settingLocksTimeline.namingProfile.addressSpeakerLabel')}
                    placeholder={t('settingLocksTimeline.namingProfile.addressSpeakerPlaceholder')}
                    value={matrixSpeaker}
                    data-naming-address-speaker-input
                    onChange={(e) => setMatrixSpeaker(e.target.value)}
                  />
                  <Input
                    size="small"
                    aria-label={t('settingLocksTimeline.namingProfile.addressValueLabel')}
                    placeholder={t('settingLocksTimeline.namingProfile.addressValuePlaceholder')}
                    value={matrixAddress}
                    data-naming-address-value-input
                    onChange={(e) => setMatrixAddress(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === 'Enter' && matrixSpeaker.trim() && matrixAddress.trim()) {
                        e.preventDefault();
                        handleAddAddressEntry();
                      }
                    }}
                  />
                  <Input
                    size="small"
                    aria-label={t('settingLocksTimeline.namingProfile.addressContextLabel')}
                    placeholder={t('settingLocksTimeline.namingProfile.addressContextPlaceholder')}
                    value={matrixContext}
                    data-naming-address-context-input
                    onChange={(e) => setMatrixContext(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === 'Enter' && matrixSpeaker.trim() && matrixAddress.trim()) {
                        e.preventDefault();
                        handleAddAddressEntry();
                      }
                    }}
                  />
                  <Button
                    size="small"
                    appearance="subtle"
                    icon={<FluentIcon name="add" />}
                    disabled={!matrixSpeaker.trim() || !matrixAddress.trim()}
                    data-naming-address-add-btn
                    onClick={handleAddAddressEntry}
                  >
                    {t('settingLocksTimeline.namingProfile.addBtn')}
                  </Button>
                </div>
              )}
            </div>

            {/* 5. 衍生命名（招式 / 专武 / 称号 / 组织衍生名） */}
            <div className="naming-profile-block" data-naming-profile-block="derived-terms">
              <div className="naming-profile-block-head">
                <span className="naming-profile-block-title">
                  <FluentIcon
                    name="sparkle"
                    width={14}
                    height={14}
                    className="naming-profile-block-title-icon"
                  />
                  <span>{t('settingLocksTimeline.namingProfile.derivedTermsTitle')}</span>
                </span>
                <span className="naming-profile-block-hint">
                  {t('settingLocksTimeline.namingProfile.derivedTermsHint')}
                </span>
              </div>

              {derivedTerms.length > 0 && (
                <div className="naming-profile-tag-list" data-naming-derived-list>
                  {derivedTerms.map((term) => (
                    <Badge
                      key={term}
                      size="medium"
                      appearance="tint"
                      color="brand"
                      className="naming-profile-badge-chip"
                      data-naming-derived-item={term}
                    >
                      <span className="naming-profile-badge-label">{term}</span>
                      {!readOnly && (
                        <Button
                          appearance="transparent"
                          size="small"
                          type="button"
                          className="naming-profile-tag-remove"
                          aria-label={t('settingLocksTimeline.namingProfile.removeDerivedAria', {
                            term,
                          })}
                          onClick={() => handleRemoveDerivedTerm(term)}
                        >
                          <FluentIcon name="close" width={11} height={11} />
                        </Button>
                      )}
                    </Badge>
                  ))}
                </div>
              )}

              {!readOnly && derivedTerms.length < MAX_DERIVED_TERMS && (
                <div className="naming-profile-inline-add">
                  <Input
                    size="small"
                    aria-label={t('settingLocksTimeline.namingProfile.derivedTermsInputAria')}
                    placeholder={t('settingLocksTimeline.namingProfile.derivedTermsPlaceholder')}
                    value={derivedInput}
                    data-naming-derived-input
                    onChange={(e) => setDerivedInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleAddDerivedTerm();
                      }
                    }}
                  />
                  <Button
                    size="small"
                    appearance="subtle"
                    icon={<FluentIcon name="add" />}
                    disabled={!derivedInput.trim()}
                    data-naming-derived-add
                    onClick={handleAddDerivedTerm}
                  >
                    {t('settingLocksTimeline.namingProfile.addBtn')}
                  </Button>
                </div>
              )}
            </div>
          </div>
        </div>
      </CollapseMotion>
    </section>
  );
}
