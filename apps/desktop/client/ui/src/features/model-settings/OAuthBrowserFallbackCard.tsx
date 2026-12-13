import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  Badge,
  Button,
  FluentIcon,
  Input,
  MessageBar,
  MessageBarBody,
  Text,
  makeStyles,
  shorthands,
  tokens,
} from '../../shared/components/fluent';
import { CopyIconButton, FadeRise, useCopyFeedback } from '../../shared/components/motion';

export type OAuthBrowserFallbackData = {
  readonly reasonCode: string;
  readonly authorizeUrl: string;
};

export type KnownOAuthBrowserFallbackReasonCode =
  | 'EXTERNAL_OPEN_LINUX_HEADLESS'
  | 'EXTERNAL_OPEN_XDG_OPEN_MISSING'
  | 'EXTERNAL_OPEN_LINUX_FAILED'
  | 'EXTERNAL_OPEN_FAILED';

const FORBIDDEN_SECRET_QUERY_PARAMS = new Set([
  'code_verifier',
  'client_secret',
  'access_token',
  'refresh_token',
]);

const REASON_I18N_KEYS: Record<KnownOAuthBrowserFallbackReasonCode, string> = {
  EXTERNAL_OPEN_LINUX_HEADLESS: 'oauthBrowserFallback.reasons.EXTERNAL_OPEN_LINUX_HEADLESS',
  EXTERNAL_OPEN_XDG_OPEN_MISSING: 'oauthBrowserFallback.reasons.EXTERNAL_OPEN_XDG_OPEN_MISSING',
  EXTERNAL_OPEN_LINUX_FAILED: 'oauthBrowserFallback.reasons.EXTERNAL_OPEN_LINUX_FAILED',
  EXTERNAL_OPEN_FAILED: 'oauthBrowserFallback.reasons.EXTERNAL_OPEN_FAILED',
};

const COPIED_RESET_MS = 2500;
const MAX_AUTHORIZE_URL_LENGTH = 4096;

/**
 * Renderer-side fail-closed guard matching shared-contracts OAuth fallback schemas:
 * only allow public `https:` URLs without embedded credentials or secret query params.
 */
export function isSafeOAuthAuthorizeUrl(url: string | null | undefined): url is string {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > MAX_AUTHORIZE_URL_LENGTH) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || !parsed.hostname) return false;
    if (parsed.username || parsed.password) return false;
    for (const key of parsed.searchParams.keys()) {
      if (FORBIDDEN_SECRET_QUERY_PARAMS.has(key.toLowerCase())) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function resolveOAuthFallbackReasonKey(reasonCode: string): string {
  if (Object.prototype.hasOwnProperty.call(REASON_I18N_KEYS, reasonCode)) {
    return REASON_I18N_KEYS[reasonCode as KnownOAuthBrowserFallbackReasonCode];
  }
  return REASON_I18N_KEYS.EXTERNAL_OPEN_FAILED;
}

/**
 * Wayland unfocused-window safe clipboard writer:
 * guards missing `navigator.clipboard?.writeText`, wraps both sync throw and async rejection,
 * and returns a strict boolean so callers never falsely report "copied".
 */
export async function copyTextSafelyToClipboard(text: string): Promise<boolean> {
  if (typeof navigator === 'undefined' || typeof navigator.clipboard?.writeText !== 'function') {
    return false;
  }
  try {
    await Promise.resolve(navigator.clipboard.writeText(text));
    return true;
  } catch (err) {
    console.warn('OAuthBrowserFallbackCard: clipboard write failed', err);
    return false;
  }
}

const useStyles = makeStyles({
  card: {
    display: 'flex',
    flexDirection: 'column',
    rowGap: tokens.spacingVerticalS,
    minWidth: 0,
    width: '100%',
    boxSizing: 'border-box',
    ...shorthands.padding(tokens.spacingVerticalM, tokens.spacingHorizontalL),
    ...shorthands.border(
      '1px',
      'solid',
      `var(--settings-card-stroke, ${tokens.colorNeutralStroke1})`,
    ),
    borderLeftWidth: '3px',
    borderLeftStyle: 'solid',
    borderLeftColor: tokens.colorStatusWarningBorderActive,
    ...shorthands.borderRadius(`var(--radius-sm, ${tokens.borderRadiusMedium})`),
    backgroundColor: `var(--settings-surface, ${tokens.colorNeutralBackground2})`,
  },
  header: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: tokens.spacingHorizontalS,
    rowGap: tokens.spacingVerticalXS,
    minWidth: 0,
  },
  headerIcon: {
    display: 'inline-flex',
    alignItems: 'center',
    flexShrink: 0,
    color: tokens.colorStatusWarningForeground1,
    fontSize: '18px',
  },
  title: {
    color: tokens.colorNeutralForeground1,
    fontSize: tokens.fontSizeBase300,
    lineHeight: tokens.lineHeightBase300,
    fontWeight: tokens.fontWeightSemibold,
    overflowWrap: 'anywhere',
  },
  body: {
    display: 'flex',
    flexDirection: 'column',
    rowGap: tokens.spacingVerticalXS,
    minWidth: 0,
  },
  reason: {
    margin: 0,
    color: tokens.colorNeutralForeground1,
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    overflowWrap: 'anywhere',
  },
  waitingHint: {
    margin: 0,
    color: tokens.colorNeutralForeground2,
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    overflowWrap: 'anywhere',
  },
  urlBlock: {
    display: 'flex',
    flexDirection: 'column',
    rowGap: tokens.spacingVerticalXXS,
    minWidth: 0,
  },
  urlLabel: {
    color: tokens.colorNeutralForeground2,
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    fontWeight: tokens.fontWeightMedium,
  },
  urlInput: {
    width: '100%',
    minWidth: 0,
    '& input': {
      fontFamily: `var(--font-mono, ${tokens.fontFamilyMonospace})`,
      fontSize: tokens.fontSizeBase200,
    },
  },
  actions: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: tokens.spacingHorizontalS,
    rowGap: tokens.spacingVerticalXS,
    minWidth: 0,
  },
  feedback: {
    minWidth: 0,
  },
});

export type OAuthBrowserFallbackCardProps = {
  browserFallback?: OAuthBrowserFallbackData | null;
  t: (key: string, vars?: Record<string, string | number>) => string;
  /** Optional cancel callback when the host does not already render its own cancel button. */
  onCancel?: () => void;
  cancelLabel?: string;
  cancelDisabled?: boolean;
};

type FeedbackState = {
  intent: 'success' | 'info' | 'warning' | 'error';
  text: string;
};

export function OAuthBrowserFallbackCard({
  browserFallback,
  t,
  onCancel,
  cancelLabel,
  cancelDisabled = false,
}: OAuthBrowserFallbackCardProps) {
  const styles = useStyles();
  const titleId = useId();
  const urlInputId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const copySeqRef = useRef(0);
  const openSeqRef = useRef(0);

  const copyFeedback = useCopyFeedback(COPIED_RESET_MS);
  const [opening, setOpening] = useState(false);
  const [feedback, setFeedback] = useState<FeedbackState | null>(null);

  const safeUrl =
    browserFallback && isSafeOAuthAuthorizeUrl(browserFallback.authorizeUrl)
      ? browserFallback.authorizeUrl.trim()
      : null;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    copySeqRef.current += 1;
    openSeqRef.current += 1;
    copyFeedback.reset();
    setOpening(false);
    setFeedback(null);
  }, [safeUrl, copyFeedback.reset]);

  const handleCopy = useCallback(async (): Promise<boolean> => {
    if (!safeUrl) return false;
    const seq = ++copySeqRef.current;

    const copied = await copyTextSafelyToClipboard(safeUrl);
    if (!mountedRef.current || seq !== copySeqRef.current) return false;

    if (copied) {
      copyFeedback.trigger();
      setFeedback({
        intent: 'success',
        text: t('oauthBrowserFallback.copySuccessHint'),
      });
      return true;
    } else {
      copyFeedback.reset();
      setFeedback({
        intent: 'error',
        text: t('oauthBrowserFallback.copyFailedHint'),
      });
      try {
        inputRef.current?.focus();
        inputRef.current?.select();
      } catch {
        /* best-effort selection for manual Ctrl+C */
      }
      return false;
    }
  }, [copyFeedback.reset, copyFeedback.trigger, safeUrl, t]);

  const handleRetryOpenBrowser = useCallback(async () => {
    if (!safeUrl || opening) return;
    const seq = ++openSeqRef.current;
    setOpening(true);
    try {
      const opener =
        typeof window !== 'undefined' ? window.closureDesktop?.system?.openExternal : undefined;
      if (typeof opener !== 'function') {
        if (mountedRef.current && seq === openSeqRef.current) {
          setFeedback({
            intent: 'warning',
            text: t('oauthBrowserFallback.reopenFailed'),
          });
        }
        return;
      }
      await Promise.resolve(opener(safeUrl));
      if (!mountedRef.current || seq !== openSeqRef.current) return;
      setFeedback({
        intent: 'info',
        text: t('oauthBrowserFallback.reopenTriggered'),
      });
    } catch (err) {
      console.warn('OAuthBrowserFallbackCard: openExternal retry failed', err);
      if (!mountedRef.current || seq !== openSeqRef.current) return;
      setFeedback({
        intent: 'warning',
        text: t('oauthBrowserFallback.reopenFailed'),
      });
    } finally {
      if (mountedRef.current && seq === openSeqRef.current) {
        setOpening(false);
      }
    }
  }, [opening, safeUrl, t]);

  if (!browserFallback || !safeUrl) {
    return null;
  }

  const reasonKey = resolveOAuthFallbackReasonKey(browserFallback.reasonCode);

  return (
    <FadeRise distance={4}>
      <section
        className={styles.card}
        aria-labelledby={titleId}
        data-oauth-browser-fallback="true"
        data-reason-code={browserFallback.reasonCode}
      >
        <div className={styles.header}>
          <span className={styles.headerIcon} aria-hidden="true">
            <FluentIcon name="warning" />
          </span>
          <Text as="span" id={titleId} className={styles.title}>
            {t('oauthBrowserFallback.title')}
          </Text>
          <Badge appearance="tint" color="warning" size="medium">
            {t('oauthBrowserFallback.listeningBadge')}
          </Badge>
        </div>

        <div className={styles.body}>
          <p className={styles.reason}>{t(reasonKey)}</p>
          <p className={styles.waitingHint}>{t('oauthBrowserFallback.waitingHint')}</p>
        </div>

        <div className={styles.urlBlock}>
          <label htmlFor={urlInputId} className={styles.urlLabel}>
            {t('oauthBrowserFallback.urlInputLabel')}
          </label>
          <Input
            id={urlInputId}
            ref={inputRef}
            className={styles.urlInput}
            readOnly
            value={safeUrl}
            spellCheck={false}
            autoComplete="off"
            aria-label={t('oauthBrowserFallback.urlInputLabel')}
            contentBefore={<FluentIcon name="link" />}
            onFocus={(event) => event.currentTarget.select()}
            onClick={(event) => event.currentTarget.select()}
          />
        </div>

        <div className={styles.actions}>
          <CopyIconButton
            iconOnly={false}
            tooltip={false}
            appearance="primary"
            size="small"
            copied={copyFeedback.copied}
            label={t('oauthBrowserFallback.copyUrl')}
            copiedLabel={t('oauthBrowserFallback.copiedUrl')}
            onCopy={handleCopy}
          />
          <Button
            type="button"
            appearance="secondary"
            size="small"
            icon={<FluentIcon name="openInNew" />}
            disabled={opening}
            onClick={() => void handleRetryOpenBrowser()}
          >
            {t('oauthBrowserFallback.retryOpenBrowser')}
          </Button>
          {onCancel && cancelLabel ? (
            <Button
              type="button"
              appearance="subtle"
              size="small"
              disabled={cancelDisabled}
              onClick={onCancel}
            >
              {cancelLabel}
            </Button>
          ) : null}
        </div>

        {feedback ? (
          <MessageBar
            layout="multiline"
            intent={feedback.intent}
            role={feedback.intent === 'error' ? 'alert' : 'status'}
            className={styles.feedback}
          >
            <MessageBarBody>{feedback.text}</MessageBarBody>
          </MessageBar>
        ) : null}
      </section>
    </FadeRise>
  );
}
