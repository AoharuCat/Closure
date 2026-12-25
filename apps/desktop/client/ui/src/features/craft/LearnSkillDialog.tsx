/**
 * Wave 18D · `/learn` 技能结晶弹窗（统一走 AppDialog + modalStackStore + Fluent 2 原语）。
 * 调用 `window.closureDesktop.craft.crystallizeLearnedSkill(...)` 将创作复盘经验沉淀为项目级技能，
 * 并即时反馈落盘路径或 Hermes 安全告警/拦截明细。
 */
import { useEffect, useRef, useState } from 'react';
import type {
  CraftCrystallizeLearnedSkillInput,
  CraftCrystallizeLearnedSkillResult,
} from '@closure/shared-contracts/renderer';
import {
  Button,
  Checkbox,
  Field,
  FluentIcon,
  Input,
  Select,
  Textarea,
  makeStyles,
} from '../../shared/components/fluent';
import { AppDialog } from '../../shared/components/shells';
import { AlertBanner, FieldError, InlineNotice } from '../../shared/components/feedback';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useToastStore } from '../../shared/store/toastStore';
import { getDesktopNamespace } from '../../shared/api/callDesktop';

export interface LearnSkillDialogProps {
  open: boolean;
  projectPath: string | null;
  isSandboxShowcase: boolean;
  onClose: () => void;
  onCrystallized: (result: CraftCrystallizeLearnedSkillResult) => void;
}

type LearnedSkillPermission = NonNullable<CraftCrystallizeLearnedSkillInput['permission']>;

const PERMISSION_OPTIONS: readonly LearnedSkillPermission[] = [
  'discussion',
  'execution',
  'readonly',
  'suggest',
  'auto',
];

const useLearnSkillStyles = makeStyles({
  form: {
    display: 'flex',
    flexDirection: 'column',
    gap: 'var(--space-sm)',
    minWidth: 0,
  },
  row: {
    display: 'grid',
    gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
    columnGap: 'var(--space-md)',
    rowGap: 'var(--space-sm)',
    minWidth: 0,
    width: '100%',
    '@media (max-width: 520px)': {
      gridTemplateColumns: 'minmax(0, 1fr)',
    },
  },
  field: {
    minWidth: 0,
  },
  control: {
    minWidth: 0,
    width: '100%',
    maxWidth: '100%',
    boxSizing: 'border-box',
  },
  reasonList: {
    margin: 'var(--space-2xs) 0 0',
    paddingInlineStart: 'var(--space-lg)',
    display: 'flex',
    flexDirection: 'column',
    gap: 'var(--space-3xs)',
  },
  pathCode: {
    fontFamily: 'var(--font-mono)',
    fontSize: 'var(--fontSizeBase200)',
    overflowWrap: 'anywhere',
  },
  footerActions: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 'var(--space-xs)',
    width: '100%',
  },
});

const REASON_I18N_KEY: Record<NonNullable<CraftCrystallizeLearnedSkillResult['reason']>, string> = {
  'invalid-slug': 'craft.hub.learn.reasonInvalidSlug',
  'empty-body': 'craft.hub.learn.reasonEmptyBody',
  'security-blocked': 'craft.hub.learn.reasonSecurityBlocked',
  'already-exists': 'craft.hub.learn.reasonAlreadyExists',
  'sandbox-readonly': 'craft.hub.learn.reasonSandboxReadonly',
  'path-escape': 'craft.hub.learn.reasonPathEscape',
  'rating-track-blocked': 'craft.hub.learn.reasonRatingTrackBlocked',
  'invalid-input': 'craft.hub.learn.reasonInvalidInput',
};

export function LearnSkillDialog({
  open,
  projectPath,
  isSandboxShowcase,
  onClose,
  onCrystallized,
}: LearnSkillDialogProps) {
  const styles = useLearnSkillStyles();
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const showToast = useToastStore((s) => s.showToast);

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [body, setBody] = useState('');
  const [appliesTo, setAppliesTo] = useState('');
  const [produces, setProduces] = useState('');
  const [sourceSummary, setSourceSummary] = useState('');
  const [permission, setPermission] = useState<LearnedSkillPermission>('discussion');
  const [overwrite, setOverwrite] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [result, setResult] = useState<CraftCrystallizeLearnedSkillResult | null>(null);
  const [transportError, setTransportError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const wasOpenRef = useRef(false);
  const submitSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      submitSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setValidationError(null);
      setTransportError(null);
      setResult(null);
    }
    wasOpenRef.current = open;
  }, [open]);

  const handleReset = () => {
    setName('');
    setDescription('');
    setBody('');
    setAppliesTo('');
    setProduces('');
    setSourceSummary('');
    setPermission('discussion');
    setOverwrite(false);
    setValidationError(null);
    setTransportError(null);
    setResult(null);
  };

  const handleClose = () => {
    if (submitting) return;
    onClose();
  };

  const canWriteProject = Boolean(projectPath) && !isSandboxShowcase;

  const handleSubmit = async () => {
    if (submitting) return;
    if (!projectPath) {
      setValidationError(t('craft.hub.learn.needsProject'));
      return;
    }
    if (isSandboxShowcase) {
      setValidationError(t('craft.hub.learn.reasonSandboxReadonly'));
      return;
    }
    const cleanName = name.trim();
    const cleanDescription = description.trim();
    const cleanBody = body.trim();
    if (!cleanName || !cleanDescription || !cleanBody) {
      setValidationError(t('craft.hub.learn.requiredFieldsError'));
      return;
    }

    const apiFn = getDesktopNamespace('craft')?.crystallizeLearnedSkill;
    if (typeof apiFn !== 'function') {
      setTransportError(t('craft.hub.learn.bridgeUnavailable'));
      return;
    }

    const seq = ++submitSeqRef.current;
    const capturedPath = projectPath;
    setValidationError(null);
    setTransportError(null);
    setResult(null);
    setSubmitting(true);

    try {
      const payload: CraftCrystallizeLearnedSkillInput = {
        projectPath: capturedPath,
        name: cleanName,
        description: cleanDescription,
        body: cleanBody,
        kind: 'methodology',
        permission,
        overwrite,
        ...(appliesTo.trim() ? { appliesTo: appliesTo.trim() } : {}),
        ...(produces.trim() ? { produces: produces.trim() } : {}),
        ...(sourceSummary.trim() ? { sourceSummary: sourceSummary.trim() } : {}),
      };
      const outcome = await apiFn(payload);
      if (
        !mountedRef.current ||
        submitSeqRef.current !== seq ||
        useAppStore.getState().currentProject?.path !== capturedPath
      ) {
        return;
      }
      setResult(outcome);
      if (outcome.ok) {
        showToast(
          t('craft.hub.learn.savedToast', { slug: outcome.slug }),
          outcome.security.verdict === 'warn' ? 'warning' : 'success',
        );
        onCrystallized(outcome);
      }
    } catch (err) {
      if (!mountedRef.current || submitSeqRef.current !== seq) return;
      setTransportError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && submitSeqRef.current === seq) {
        setSubmitting(false);
      }
    }
  };

  const blockedReasons = result?.security?.blockedReasons ?? [];
  const securityWarnings = result?.security?.warnings ?? [];
  const isSecurityBlocked = Boolean(
    result &&
      !result.ok &&
      (result.reason === 'security-blocked' || result.security?.verdict === 'blocked'),
  );
  const isAlreadyExists = Boolean(result && !result.ok && result.reason === 'already-exists');
  const genericFailureText = (() => {
    if (!result || result.ok || isSecurityBlocked || isAlreadyExists) return null;
    if (result.reason && REASON_I18N_KEY[result.reason]) {
      return t(REASON_I18N_KEY[result.reason]);
    }
    return result.error || t('craft.hub.learn.saveFailedGeneric');
  })();

  const footer = (
    <div className={styles.footerActions}>
      {result?.ok && (
        <Button
          type="button"
          appearance="subtle"
          disabled={submitting}
          onClick={handleReset}
          data-testid="learn-skill-reset-btn"
        >
          {t('craft.hub.learn.createAnother')}
        </Button>
      )}
      <Button
        type="button"
        appearance="secondary"
        disabled={submitting}
        onClick={handleClose}
        data-testid="learn-skill-cancel-btn"
      >
        {result?.ok ? t('craft.hub.learn.doneBtn') : t('craft.hub.learn.cancelBtn')}
      </Button>
      <Button
        type="button"
        appearance="primary"
        icon={<FluentIcon name="sparkle" />}
        disabled={
          submitting || !canWriteProject || !name.trim() || !description.trim() || !body.trim()
        }
        onClick={() => {
          void handleSubmit();
        }}
        data-testid="learn-skill-submit-btn"
      >
        {submitting ? t('craft.hub.learn.submittingBtn') : t('craft.hub.learn.submitBtn')}
      </Button>
    </div>
  );

  return (
    <AppDialog
      modalId="craft-learn-skill-dialog"
      open={open}
      onClose={handleClose}
      title={t('craft.hub.learn.dialogTitle')}
      subtitle={t('craft.hub.learn.dialogSubtitle')}
      iconName="sparkle"
      size="lg"
      closeOnBackdropClick={!submitting}
      closeOnEscape={!submitting}
      footer={footer}
      data-testid="learn-skill-dialog"
    >
      <div className={styles.form}>
        {!projectPath && (
          <InlineNotice intent="info" compact>
            {t('craft.hub.learn.needsProject')}
          </InlineNotice>
        )}
        {projectPath && isSandboxShowcase && (
          <InlineNotice intent="warning" compact>
            {t('craft.hub.learn.reasonSandboxReadonly')}
          </InlineNotice>
        )}

        {validationError && <FieldError>{validationError}</FieldError>}

        {transportError && (
          <AlertBanner intent="error" compact data-testid="learn-skill-transport-error">
            {transportError}
          </AlertBanner>
        )}

        {result?.ok && (
          <AlertBanner
            intent="success"
            title={t('craft.hub.learn.successTitle', { slug: result.slug })}
            data-testid="learn-skill-success-banner"
          >
            <div>
              {t('craft.hub.learn.savedPathLabel')}{' '}
              <span className={styles.pathCode}>
                {result.skillFilePath ?? result.skillDir ?? result.slug}
              </span>
            </div>
            {result.descriptionTruncated && (
              <div>{t('craft.hub.learn.descriptionTruncatedHint')}</div>
            )}
          </AlertBanner>
        )}

        {result?.ok && result.security.verdict === 'warn' && securityWarnings.length > 0 && (
          <AlertBanner
            intent="warning"
            title={t('craft.hub.learn.securityWarningsTitle')}
            data-testid="learn-skill-security-warnings"
          >
            <ul className={styles.reasonList}>
              {securityWarnings.map((warning, idx) => (
                <li key={`${idx}-${warning}`}>{warning}</li>
              ))}
            </ul>
          </AlertBanner>
        )}

        {isSecurityBlocked && (
          <AlertBanner
            intent="error"
            title={t('craft.hub.learn.securityBlockedTitle')}
            data-testid="learn-skill-security-blocked"
          >
            <div>{t('craft.hub.learn.reasonSecurityBlocked')}</div>
            {blockedReasons.length > 0 && (
              <ul className={styles.reasonList}>
                {blockedReasons.map((reason, idx) => (
                  <li key={`${idx}-${reason}`}>{reason}</li>
                ))}
              </ul>
            )}
            {securityWarnings.length > 0 && (
              <ul className={styles.reasonList}>
                {securityWarnings.map((warning, idx) => (
                  <li key={`w-${idx}-${warning}`}>{warning}</li>
                ))}
              </ul>
            )}
          </AlertBanner>
        )}

        {isAlreadyExists && (
          <AlertBanner
            intent="warning"
            title={t('craft.hub.learn.reasonAlreadyExists')}
            data-testid="learn-skill-already-exists"
          >
            {t('craft.hub.learn.alreadyExistsHint', { slug: result?.slug ?? '' })}
          </AlertBanner>
        )}

        {genericFailureText && (
          <AlertBanner intent="error" compact data-testid="learn-skill-generic-error">
            {genericFailureText}
          </AlertBanner>
        )}

        <div className={styles.row}>
          <Field className={styles.field} label={t('craft.hub.learn.fieldName')} required>
            <Input
              size="small"
              className={styles.control}
              value={name}
              disabled={submitting}
              placeholder={t('craft.hub.learn.fieldNamePlaceholder')}
              onChange={(_e, data) => {
                setName(data.value);
                if (validationError) setValidationError(null);
              }}
              input={{ 'data-testid': 'learn-skill-name-input' } as Record<string, string>}
            />
          </Field>

          <Field className={styles.field} label={t('craft.hub.learn.fieldPermission')}>
            <Select
              size="small"
              className={styles.control}
              value={permission}
              disabled={submitting}
              onChange={(_e, data) => setPermission(data.value as LearnedSkillPermission)}
              data-testid="learn-skill-permission-select"
            >
              {PERMISSION_OPTIONS.map((mode) => (
                <option key={mode} value={mode}>
                  {t(`craft.hub.learn.permission_${mode}`)}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        <Field
          label={t('craft.hub.learn.fieldDescription')}
          hint={t('craft.hub.learn.fieldDescriptionHint')}
          required
        >
          <Input
            size="small"
            value={description}
            disabled={submitting}
            placeholder={t('craft.hub.learn.fieldDescriptionPlaceholder')}
            onChange={(_e, data) => {
              setDescription(data.value);
              if (validationError) setValidationError(null);
            }}
            input={{ 'data-testid': 'learn-skill-description-input' } as Record<string, string>}
          />
        </Field>

        <Field label={t('craft.hub.learn.fieldBody')} required>
          <Textarea
            resize="vertical"
            rows={6}
            value={body}
            disabled={submitting}
            placeholder={t('craft.hub.learn.fieldBodyPlaceholder')}
            onChange={(_e, data) => {
              setBody(data.value);
              if (validationError) setValidationError(null);
            }}
            textarea={{ 'data-testid': 'learn-skill-body-input' } as Record<string, string>}
          />
        </Field>

        <div className={styles.row}>
          <Field className={styles.field} label={t('craft.hub.learn.fieldAppliesTo')}>
            <Input
              size="small"
              className={styles.control}
              value={appliesTo}
              disabled={submitting}
              placeholder={t('craft.hub.learn.fieldAppliesToPlaceholder')}
              onChange={(_e, data) => setAppliesTo(data.value)}
              input={{ 'data-testid': 'learn-skill-applies-input' } as Record<string, string>}
            />
          </Field>
          <Field className={styles.field} label={t('craft.hub.learn.fieldProduces')}>
            <Input
              size="small"
              className={styles.control}
              value={produces}
              disabled={submitting}
              placeholder={t('craft.hub.learn.fieldProducesPlaceholder')}
              onChange={(_e, data) => setProduces(data.value)}
              input={{ 'data-testid': 'learn-skill-produces-input' } as Record<string, string>}
            />
          </Field>
        </div>

        <Field label={t('craft.hub.learn.fieldSourceSummary')}>
          <Input
            size="small"
            value={sourceSummary}
            disabled={submitting}
            placeholder={t('craft.hub.learn.fieldSourceSummaryPlaceholder')}
            onChange={(_e, data) => setSourceSummary(data.value)}
            input={{ 'data-testid': 'learn-skill-source-input' } as Record<string, string>}
          />
        </Field>

        <Checkbox
          checked={overwrite}
          disabled={submitting}
          label={t('craft.hub.learn.fieldOverwrite')}
          onChange={(_e, data) => setOverwrite(Boolean(data.checked))}
          data-testid="learn-skill-overwrite-checkbox"
        />
      </div>
    </AppDialog>
  );
}
