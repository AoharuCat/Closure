import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CloudSyncGitAuthInput,
  CloudSyncGitAuthMode,
  CloudSyncGitOAuthPollStatus,
  CloudSyncGitOAuthStartResult,
  CloudSyncGitVerifyRepoResult,
  CloudSyncSettingsCommand,
  CloudSyncSettingsCommandResult,
  CloudSyncSettingsDto,
} from '@closure/shared-contracts';
import { openCloudSyncExternalUrl, runCloudSyncSettingsCommand } from '../../shared/api/cloudSync';
import {
  buildCloudSyncGitAuthInput,
  CLOUD_SYNC_EMPTY_GIT_AUTH,
  type CloudSyncFailure,
} from './cloudSyncFormHelpers';

interface OAuthState {
  session: CloudSyncGitOAuthStartResult | null;
  status: CloudSyncGitOAuthPollStatus | 'idle' | 'starting';
  login: string | null;
  error: CloudSyncFailure | null;
  copied: boolean;
}
const IDLE_OAUTH: OAuthState = {
  session: null,
  status: 'idle',
  login: null,
  error: null,
  copied: false,
};
const toFail = (errorCode: CloudSyncFailure['errorCode'], errorMessage: string) => ({
  errorCode,
  errorMessage,
});

export interface UseCloudSyncGitStateOptions {
  runCommand: (command: CloudSyncSettingsCommand) => Promise<CloudSyncSettingsCommandResult>;
  onAuthorized?: (accountLogin?: string, settings?: CloudSyncSettingsDto) => void;
  onRepoCreated?: (repoUrl: string, settings?: CloudSyncSettingsDto) => void;
}

export function useCloudSyncGitState({
  runCommand,
  onAuthorized,
  onRepoCreated,
}: UseCloudSyncGitStateOptions) {
  const [gitAuth, setGitAuth] = useState(CLOUD_SYNC_EMPTY_GIT_AUTH);
  const [oauth, setOauth] = useState<OAuthState>(IDLE_OAUTH);
  const [newRepoName, setNewRepoName] = useState('');
  const [creatingRepo, setCreatingRepo] = useState(false);
  const [createRepoError, setCreateRepoError] = useState<CloudSyncFailure | null>(null);
  const [verifyingRepo, setVerifyingRepo] = useState(false);
  const [verifyResult, setVerifyResult] = useState<CloudSyncGitVerifyRepoResult | null>(null);
  const [verifyError, setVerifyError] = useState<CloudSyncFailure | null>(null);

  const aliveRef = useRef(true);
  const pollRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sidRef = useRef<string | null>(null);
  const startSeqRef = useRef(0);
  const cbRef = useRef({ onAuthorized, onRepoCreated });
  cbRef.current = { onAuthorized, onRepoCreated };

  const stopPoll = useCallback(() => {
    if (pollRef.current !== null) clearTimeout(pollRef.current);
    pollRef.current = null;
  }, []);
  const clearCopy = useCallback(() => {
    if (copyRef.current !== null) clearTimeout(copyRef.current);
    copyRef.current = null;
  }, []);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      startSeqRef.current += 1;
      stopPoll();
      clearCopy();
      const sid = sidRef.current;
      sidRef.current = null;
      if (sid) void runCloudSyncSettingsCommand({ action: 'git-oauth-cancel', sessionId: sid });
    };
  }, [clearCopy, stopPoll]);

  const schedulePoll = useCallback(
    (sessionId: string, intervalSec: number) => {
      stopPoll();
      const delayMs = Math.max(1, Number.isFinite(intervalSec) ? intervalSec : 5) * 1000;
      pollRef.current = setTimeout(() => {
        pollRef.current = null;
        if (!aliveRef.current || sidRef.current !== sessionId) return;
        void runCommand({ action: 'git-oauth-poll', sessionId }).then((res) => {
          if (!aliveRef.current || sidRef.current !== sessionId) return;
          if (!res.ok || res.action !== 'git-oauth-poll') {
            sidRef.current = null;
            setOauth({
              ...IDLE_OAUTH,
              error: res.ok ? null : toFail(res.errorCode, res.errorMessage),
            });
            return;
          }
          const { status, intervalSec: nextSec, accountLogin, settings } = res.oauth;
          if (status === 'pending' || status === 'slow-down') {
            setOauth((p) => ({ ...p, status }));
            schedulePoll(sessionId, nextSec);
            return;
          }
          sidRef.current = null;
          if (status === 'authorized') {
            setOauth({ ...IDLE_OAUTH, status, login: accountLogin ?? null });
            cbRef.current.onAuthorized?.(accountLogin, settings);
          } else {
            const code =
              status === 'expired' ? 'oauth-expired' : status === 'denied' ? 'oauth-denied' : null;
            setOauth({ ...IDLE_OAUTH, status, error: code ? toFail(code, code) : null });
          }
        });
      }, delayMs);
    },
    [stopPoll, runCommand],
  );

  const startOAuth = useCallback(
    async (clientId?: string) => {
      const seq = ++startSeqRef.current;
      stopPoll();
      const prevSid = sidRef.current;
      sidRef.current = null;
      if (prevSid) void runCommand({ action: 'git-oauth-cancel', sessionId: prevSid });
      setOauth({ ...IDLE_OAUTH, status: 'starting' });
      const cid = clientId?.trim();
      const res = await runCommand({ action: 'git-oauth-start', ...(cid && { clientId: cid }) });
      if (!aliveRef.current || seq !== startSeqRef.current) {
        if (res.ok && res.action === 'git-oauth-start') {
          const cancel = aliveRef.current ? runCommand : runCloudSyncSettingsCommand;
          void cancel({ action: 'git-oauth-cancel', sessionId: res.oauth.sessionId });
        }
        return;
      }
      if (!res.ok || res.action !== 'git-oauth-start') {
        setOauth({ ...IDLE_OAUTH, error: res.ok ? null : toFail(res.errorCode, res.errorMessage) });
        return;
      }
      sidRef.current = res.oauth.sessionId;
      setOauth({ ...IDLE_OAUTH, session: res.oauth, status: 'pending' });
      schedulePoll(res.oauth.sessionId, res.oauth.intervalSec);
    },
    [stopPoll, runCommand, schedulePoll],
  );

  const cancelOAuth = useCallback(() => {
    startSeqRef.current += 1;
    stopPoll();
    const sid = sidRef.current;
    sidRef.current = null;
    setOauth((prev) =>
      prev.session ||
      prev.status === 'starting' ||
      prev.status === 'pending' ||
      prev.status === 'slow-down'
        ? { ...IDLE_OAUTH, status: 'cancelled' }
        : prev,
    );
    if (sid) void runCommand({ action: 'git-oauth-cancel', sessionId: sid });
  }, [stopPoll, runCommand]);

  const copyUserCode = useCallback(async () => {
    const code = oauth.session?.userCode;
    if (!code) return;
    try {
      await navigator.clipboard?.writeText(code);
      if (!aliveRef.current) return;
      setOauth((p) => ({ ...p, copied: true }));
      clearCopy();
      copyRef.current = setTimeout(() => {
        copyRef.current = null;
        if (aliveRef.current) setOauth((p) => ({ ...p, copied: false }));
      }, 2000);
    } catch {
      /* Clipboard unavailable. */
    }
  }, [clearCopy, oauth.session]);

  const openVerificationUrl = useCallback(
    () =>
      oauth.session?.verificationUri
        ? openCloudSyncExternalUrl(oauth.session.verificationUri)
        : false,
    [oauth.session],
  );

  const verifyRepo = useCallback(
    async (
      repoUrl: string,
      authMode: CloudSyncGitAuthMode,
      overrideAuth?: CloudSyncGitAuthInput,
    ) => {
      const trimmedUrl = repoUrl.trim();
      if (!trimmedUrl) {
        setVerifyResult(null);
        setVerifyError(null);
        return null;
      }
      setVerifyingRepo(true);
      setVerifyError(null);
      const res = await runCommand({
        action: 'git-verify-repo',
        repoUrl: trimmedUrl,
        authMode,
        ...(overrideAuth && { gitAuthInput: overrideAuth }),
      });
      if (!aliveRef.current) return null;
      setVerifyingRepo(false);
      if (res.ok && res.action === 'git-verify-repo') {
        setVerifyResult(res.repo);
        return res.repo;
      }
      setVerifyResult(null);
      if (!res.ok) setVerifyError(toFail(res.errorCode, res.errorMessage));
      return null;
    },
    [runCommand],
  );

  const createPrivateRepo = useCallback(
    async (nameOverride?: string, authOverride?: CloudSyncGitAuthInput) => {
      const repoName = (nameOverride ?? newRepoName).trim();
      if (!repoName) return null;
      setCreatingRepo(true);
      setCreateRepoError(null);
      const ai = authOverride ?? buildCloudSyncGitAuthInput(gitAuth);
      const res = await runCommand({
        action: 'git-create-private-repo',
        repoName,
        ...(ai && { gitAuthInput: ai }),
      });
      if (!aliveRef.current) return null;
      setCreatingRepo(false);
      if (res.ok && res.action === 'git-create-private-repo') {
        const { repo } = res;
        setNewRepoName('');
        setVerifyError(null);
        setVerifyResult({
          exists: true,
          visibility: 'private',
          canPush: true,
          repoFullName: repo.fullName,
        });
        cbRef.current.onRepoCreated?.(repo.repoUrl, repo.settings);
        return repo;
      }
      if (!res.ok) setCreateRepoError(toFail(res.errorCode, res.errorMessage));
      return null;
    },
    [gitAuth, newRepoName, runCommand],
  );

  const resetGitAuth = useCallback(() => setGitAuth(CLOUD_SYNC_EMPTY_GIT_AUTH), []);
  const resetVerifyState = useCallback(() => {
    setVerifyResult(null);
    setVerifyError(null);
  }, []);
  const { session, status, login, error, copied } = oauth;
  return {
    gitAuth,
    setGitAuth,
    resetGitAuth,
    oauthSession: session,
    oauthStatus: status,
    oauthLogin: login,
    oauthError: error,
    codeCopied: copied,
    startOAuth,
    cancelOAuth,
    copyUserCode,
    openVerificationUrl,
    newRepoName,
    setNewRepoName,
    creatingRepo,
    createRepoError,
    createPrivateRepo,
    verifyingRepo,
    verifyResult,
    verifyError,
    verifyRepo,
    resetVerifyState,
  };
}
