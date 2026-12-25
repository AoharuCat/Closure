/**
 * Windows private directory ACL verification (`Get-Acl`) and WinRT offline OCR
 * (`Windows.Media.Ocr`) — ZERO Electron imports, ZERO sync fs.
 */

import { randomBytes } from 'node:crypto';
import { lstat, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { NativeOcrCapability } from '@closure/shared-contracts';
import type { NativeOcrOptions, PrivateAclOptions, ProbeNativeOcrOptions } from '../types';
import {
  defaultWin32ExecFile,
  resolveWindowsPowerShellExecutable,
  type Win32ExecFileFn,
} from './processJob';

const WINDOWS_ACL_HELPER_TIMEOUT_MS = 45_000;
const WINDOWS_OCR_TIMEOUT_MS = 15_000;
const WINDOWS_OCR_PROBE_TIMEOUT_MS = 5_000;
const MAX_CONCURRENT_ACL_HELPERS = 2;

const WINDOWS_OCR_SUPPORTED_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp']);

let activeAclHelpers = 0;
const aclWaiters: Array<() => void> = [];

export interface Win32AclAndOcrDeps {
  readonly execFileFn?: Win32ExecFileFn;
  readonly env?: NodeJS.ProcessEnv;
  readonly fileExistsFn?: (filePath: string) => Promise<boolean>;
}

const WINDOWS_OCR_PROBE_PS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  '$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]',
  '$langs = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | ForEach-Object { $_.LanguageTag }',
  '[Console]::Out.Write(($langs -join "`n"))',
].join('\n');

const WINDOWS_NATIVE_OCR_PS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  '$OutputEncoding = [System.Text.Encoding]::UTF8',
  '$imgPath = $env:CLOSURE_OCR_IMAGE_PATH',
  'if ([string]::IsNullOrWhiteSpace($imgPath) -or -not (Test-Path -LiteralPath $imgPath -PathType Leaf)) { exit 2 }',
  'Add-Type -AssemblyName System.Runtime.WindowsRuntime',
  '$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]',
  '$null = [Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]',
  '$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]',
  '$null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType = WindowsRuntime]',
  '$null = [Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime]',
  '$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]',
  '$null = [Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType = WindowsRuntime]',
  "$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]",
  'function Await-WinRt($op, [Type]$resultType) {',
  '  $netTask = $asTaskGeneric.MakeGenericMethod($resultType).Invoke($null, @($op))',
  '  $netTask.Wait(-1) | Out-Null',
  '  return $netTask.Result',
  '}',
  '$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()',
  'if ($null -eq $engine) {',
  "  foreach ($tag in @('zh-Hans-CN', 'zh-CN', 'en-US')) {",
  '    try {',
  '      $lang = New-Object Windows.Globalization.Language($tag)',
  '      if ([Windows.Media.Ocr.OcrEngine]::IsLanguageSupported($lang)) {',
  '        $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)',
  '        if ($null -ne $engine) { break }',
  '      }',
  '    } catch {}',
  '  }',
  '}',
  'if ($null -eq $engine) { exit 3 }',
  '$fullPath = [System.IO.Path]::GetFullPath($imgPath)',
  '$file = Await-WinRt ([Windows.Storage.StorageFile]::GetFileFromPathAsync($fullPath)) ([Windows.Storage.StorageFile])',
  '$stream = Await-WinRt ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])',
  'try {',
  '  $decoder = Await-WinRt ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])',
  '  $bitmap = Await-WinRt ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])',
  '  try {',
  '    $ocrResult = Await-WinRt ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])',
  '    if ($null -ne $ocrResult -and $null -ne $ocrResult.Lines) {',
  '      $lines = @()',
  '      foreach ($line in $ocrResult.Lines) {',
  '        if (-not [string]::IsNullOrWhiteSpace($line.Text)) { $lines += $line.Text.Trim() }',
  '      }',
  '      [Console]::Out.Write(($lines -join "`n"))',
  '    }',
  '  } finally { if ($null -ne $bitmap) { $bitmap.Dispose() } }',
  '} finally { if ($null -ne $stream) { $stream.Dispose() } }',
].join('\n');

function acquireAclSlot(signal?: AbortSignal): Promise<() => void> {
  if (signal?.aborted) {
    return Promise.reject(new Error('win32-private-acl-aborted'));
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    activeAclHelpers = Math.max(0, activeAclHelpers - 1);
    aclWaiters.shift()?.();
  };
  if (activeAclHelpers < MAX_CONCURRENT_ACL_HELPERS) {
    activeAclHelpers += 1;
    return Promise.resolve(release);
  }
  return new Promise((resolve, reject) => {
    const grant = () => {
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) {
        aclWaiters.shift()?.();
        reject(new Error('win32-private-acl-aborted'));
        return;
      }
      activeAclHelpers += 1;
      resolve(release);
    };
    const onAbort = () => {
      const idx = aclWaiters.indexOf(grant);
      if (idx >= 0) aclWaiters.splice(idx, 1);
      reject(new Error('win32-private-acl-aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    aclWaiters.push(grant);
  });
}

function buildWindowsTrustedAclScript(paths: readonly string[]): string {
  const literals = paths.map((value) => `'${value.replaceAll("'", "''")}'`).join(',');
  return `$ErrorActionPreference='Stop';Import-Module Microsoft.PowerShell.Security -Cmdlet Get-Acl;$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;$allowed=@($sid,'S-1-5-18','S-1-5-32-544');foreach($p in @(${literals})){$a=Get-Acl -LiteralPath $p;if($a.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $allowed){Write-Output 'closure-owned-acl-owner-refused';exit};$r=$a.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]);if(@($r|Where-Object{$_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -notin $allowed}).Count -ne 0){Write-Output 'closure-owned-acl-outside-refused';exit};if(@($r|Where-Object{$_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -eq $sid -and ($_.FileSystemRights -band [Security.AccessControl.FileSystemRights]::FullControl) -eq [Security.AccessControl.FileSystemRights]::FullControl}).Count -eq 0){Write-Output 'closure-owned-acl-rights-refused';exit}};Write-Output 'closure-owned-acl-ok'`;
}

/**
 * Verifies that `dirPath` is owned by the current user (or SYSTEM/Administrators) and has no
 * Allow ACEs outside the owner/SYSTEM/Administrators whitelist. Throws on mismatch or failure.
 */
export async function ensureWindowsPrivateDirectoryAcl(
  dirPath: string,
  opts: PrivateAclOptions = {},
  deps: Win32AclAndOcrDeps = {},
): Promise<void> {
  if (opts.signal?.aborted) {
    throw new Error('win32-private-acl-aborted');
  }
  const baseEnv = deps.env ?? process.env;
  const execFn = deps.execFileFn ?? defaultWin32ExecFile;
  const psEnv: NodeJS.ProcessEnv = { ...baseEnv };
  const modulesDir = path.win32.join(
    baseEnv.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'Modules',
  );
  if (!deps.execFileFn) {
    const modStat = await lstat(modulesDir).catch(() => null);
    if (!modStat || !modStat.isDirectory() || modStat.isSymbolicLink()) {
      throw new Error('win32-private-acl-module-path-unsafe');
    }
  }
  for (const key of Object.keys(psEnv)) {
    if (key.toLowerCase() === 'psmodulepath') delete psEnv[key];
  }
  psEnv.PSModulePath = modulesDir;

  const release = await acquireAclSlot(opts.signal);
  try {
    const { stdout } = await execFn(
      resolveWindowsPowerShellExecutable(baseEnv),
      ['-NoProfile', '-NonInteractive', '-Command', buildWindowsTrustedAclScript([dirPath])],
      {
        env: psEnv,
        signal: opts.signal,
        windowsHide: true,
        timeout: WINDOWS_ACL_HELPER_TIMEOUT_MS,
        maxBuffer: 64 * 1024,
      },
    );
    const trimmed = stdout.trim();
    if (trimmed !== 'closure-owned-acl-ok') {
      throw new Error(`win32-private-acl-unverified:${trimmed || 'invalid-acknowledgement'}`);
    }
  } finally {
    release();
  }
}

export function normalizeWindowsOcrText(raw: string): string {
  return raw
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(
      /([\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef])[ \t]+(?=[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef])/g,
      '$1',
    )
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join('\n')
    .trim();
}

export function isWindowsOcrSupportedImagePath(filePath: string): boolean {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  return WINDOWS_OCR_SUPPORTED_EXTS.has(path.extname(filePath.trim()).toLowerCase());
}

async function defaultFileExists(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

export async function probeWindowsNativeOcrCapability(
  opts: ProbeNativeOcrOptions = {},
  deps: Win32AclAndOcrDeps = {},
): Promise<NativeOcrCapability> {
  const execFn = deps.execFileFn ?? defaultWin32ExecFile;
  const env = deps.env ?? process.env;
  const timeout = Math.max(200, Math.min(opts.timeoutMs ?? WINDOWS_OCR_PROBE_TIMEOUT_MS, 15_000));
  try {
    const { stdout } = await execFn(
      resolveWindowsPowerShellExecutable(env),
      [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-Command',
        WINDOWS_OCR_PROBE_PS_SCRIPT,
      ],
      {
        env,
        timeout,
        windowsHide: true,
        maxBuffer: 256 * 1024,
        signal: opts.signal,
      },
    );
    const availableLanguages = stdout
      .replace(/^\uFEFF/, '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^[A-Za-z0-9_-]{2,32}$/.test(line));
    if (availableLanguages.length === 0) {
      return {
        status: 'missing_lang_pack',
        backend: 'windows-winrt',
        platform: 'win32',
        availableLanguages: [],
        missingLanguages: ['zh-Hans-CN', 'en-US'],
        installHint: 'Windows Settings → Time & language → Language & region',
      };
    }
    return {
      status: 'ready',
      backend: 'windows-winrt',
      platform: 'win32',
      availableLanguages,
    };
  } catch {
    return {
      status: 'missing_engine',
      backend: 'windows-winrt',
      platform: 'win32',
    };
  }
}

export async function runWindowsNativeOcr(
  imagePath: string,
  opts: NativeOcrOptions = {},
  deps: Win32AclAndOcrDeps = {},
): Promise<string | null> {
  if (opts.signal?.aborted || !isWindowsOcrSupportedImagePath(imagePath)) return null;
  const resolvedPath = path.resolve(imagePath);
  const existsFn = deps.fileExistsFn ?? defaultFileExists;
  if (!(await existsFn(resolvedPath))) return null;

  const execFn = deps.execFileFn ?? defaultWin32ExecFile;
  const env = deps.env ?? process.env;
  const timeout = Math.max(1_000, Math.min(opts.timeoutMs ?? WINDOWS_OCR_TIMEOUT_MS, 60_000));
  try {
    const { stdout } = await execFn(
      resolveWindowsPowerShellExecutable(env),
      [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-Command',
        WINDOWS_NATIVE_OCR_PS_SCRIPT,
      ],
      {
        env: { ...env, CLOSURE_OCR_IMAGE_PATH: resolvedPath },
        timeout,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
        signal: opts.signal,
      },
    );
    const normalized = normalizeWindowsOcrText(stdout);
    return normalized.length > 0 ? normalized : null;
  } catch {
    return null;
  }
}

export async function runWindowsNativeOcrBuffer(
  bytes: Buffer | Uint8Array,
  ext: string,
  opts: NativeOcrOptions = {},
  deps: Win32AclAndOcrDeps = {},
): Promise<string | null> {
  if (opts.signal?.aborted || !bytes || bytes.byteLength === 0) return null;
  const normalizedExt = WINDOWS_OCR_SUPPORTED_EXTS.has(ext.toLowerCase())
    ? ext.toLowerCase()
    : '.png';
  const tempPath = path.join(
    os.tmpdir(),
    `closure-win-ocr-${Date.now()}-${randomBytes(6).toString('hex')}${normalizedExt}`,
  );
  try {
    await writeFile(tempPath, bytes);
    return await runWindowsNativeOcr(tempPath, opts, deps);
  } catch {
    return null;
  } finally {
    await unlink(tempPath).catch(() => undefined);
  }
}
