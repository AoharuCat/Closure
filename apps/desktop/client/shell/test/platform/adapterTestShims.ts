import {
  MACOS_QUARANTINE_ATTR,
  inspectDarwinQuarantine,
  resolveDarwinSystemProxy,
} from '@closure/shell-core/platform/adapter/darwin/shellAndProxy';
import { probeDarwinExternalCliCredentials } from '@closure/shell-core/platform/adapter/darwin/keychainAndPath';

export function formatMacosQuarantineGuidance(targetPath: string, toolLabel?: string) {
  const quoted = `'${targetPath.replace(/'/g, `'\\''`)}'`;
  const command = `xattr -dr ${MACOS_QUARANTINE_ATTR} ${quoted}`;
  const subject = toolLabel ? `${toolLabel}（${targetPath}）` : targetPath;
  return {
    command,
    guidance: `macOS Gatekeeper 已隔离 ${subject}（存在 ${MACOS_QUARANTINE_ATTR} 扩展属性），系统阻止了该可执行文件启动。请在确认文件来源可信后，于「终端」运行以下命令解除隔离并重试：${command}`,
  };
}

export function inspectMacosQuarantineAsync(
  targetPath: string,
  deps?: {
    platform?: NodeJS.Platform;
    execFileAsyncFn?: (
      file: string,
      args: readonly string[],
      options: { timeout: number; encoding: 'utf8' },
    ) => Promise<{ stdout: string; stderr: string }>;
  },
) {
  if (deps?.platform && deps.platform !== 'darwin') {
    return Promise.resolve({ quarantined: false as const });
  }
  return inspectDarwinQuarantine(targetPath, {
    ...(deps?.execFileAsyncFn
      ? {
          execFileFn: (file, args, opts) =>
            deps.execFileAsyncFn!(file, args, {
              timeout: opts.timeout ?? 2_000,
              encoding: 'utf8',
            }),
        }
      : {}),
  });
}

export const probeClaudeCodeKeychainCredentials = (deps?: {
  platform?: NodeJS.Platform;
  execFileAsync?: (
    file: string,
    args: readonly string[],
    options: { timeout: number; maxBuffer: number; encoding: 'utf8' },
  ) => Promise<{ stdout: string; stderr: string }>;
}) =>
  probeDarwinExternalCliCredentials('claude-code', {
    ...(deps?.execFileAsync ? { execFileFn: deps.execFileAsync } : {}),
  });

export const probeCodexKeychainCredentials = (deps?: {
  platform?: NodeJS.Platform;
  execFileAsync?: (
    file: string,
    args: readonly string[],
    options: { timeout: number; maxBuffer: number; encoding: 'utf8' },
  ) => Promise<{ stdout: string; stderr: string }>;
}) =>
  probeDarwinExternalCliCredentials('codex', {
    ...(deps?.execFileAsync ? { execFileFn: deps.execFileAsync } : {}),
  });

export const hasActiveSystemProxyForUrl = async (
  targetUrl: string,
  opts?: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    bypassCache?: boolean;
    resolveElectronProxy?: (url: string) => Promise<string | undefined>;
    execFileAsync?: (
      file: string,
      args: readonly string[],
      options: { timeout?: number; maxBuffer?: number; env?: NodeJS.ProcessEnv },
    ) => Promise<{ stdout: string; stderr: string }>;
  },
) =>
  Boolean(
    await resolveDarwinSystemProxy(
      targetUrl,
      {
        env: opts?.env,
        bypassCache: opts?.bypassCache,
        resolveSessionProxy: opts?.resolveElectronProxy,
      },
      opts?.execFileAsync ? { execFileFn: opts.execFileAsync } : {},
    ),
  );
