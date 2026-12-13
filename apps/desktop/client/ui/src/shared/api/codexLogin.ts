import {
  cliDiscoveryResultSchema,
  codexDeviceVerificationUrlSchema,
  codexLoginViewSchema,
  type CodexLoginOperationInput,
  type CodexLoginStartInput,
  type CodexLoginView,
  type ModelConfig,
} from '@closure/shared-contracts';
import { bindDesktop, callDesktopOptional } from './callDesktop';

const discoverRaw = bindDesktop('models', 'discoverCodexImageModels', 'codex-image-unavailable');
const startRaw = bindDesktop('models', 'startCodexImageLogin', 'codex-login-unavailable');
const statusRaw = bindDesktop('models', 'getCodexImageLoginStatus', 'codex-login-unavailable');
const cancelRaw = bindDesktop('models', 'cancelCodexImageLogin', 'codex-login-unavailable');

function readView(value: unknown, input: { providerId: string; handle?: string }): CodexLoginView {
  const parsed = codexLoginViewSchema.safeParse(value);
  if (
    !parsed.success ||
    parsed.data.providerId !== input.providerId ||
    (input.handle !== undefined && parsed.data.handle !== input.handle)
  ) {
    throw new Error('codex-login-invalid-operation');
  }
  return parsed.data;
}

/** Explicit image-connection catalog only; never a general-purpose Codex model source. */
export const discoverCodexImageModels = async (input: { providerId: string }) =>
  cliDiscoveryResultSchema.parse(await discoverRaw(input));
export const startCodexImageLogin = async (input: CodexLoginStartInput): Promise<CodexLoginView> =>
  readView(await startRaw(input), input);
export const getCodexImageLoginStatus = async (
  input: CodexLoginOperationInput,
): Promise<CodexLoginView> => readView(await statusRaw(input), input);
export const cancelCodexImageLogin = async (
  input: CodexLoginOperationInput,
): Promise<CodexLoginView> => readView(await cancelRaw(input), input);
export const openCodexSecuritySettings = (): void => {
  callDesktopOptional('system', 'openExternal', 'https://chatgpt.com/settings/security');
};
export function openCodexDeviceVerification(view: CodexLoginView): void {
  if (view.state !== 'authorizing' || view.expiresAt <= Date.now()) return;
  callDesktopOptional(
    'system',
    'openExternal',
    codexDeviceVerificationUrlSchema.parse(view.verificationUrl),
  );
}
export const readSavedCodexModelConfig = async (): Promise<ModelConfig | undefined> =>
  callDesktopOptional('settings', 'loadModelConfig');
