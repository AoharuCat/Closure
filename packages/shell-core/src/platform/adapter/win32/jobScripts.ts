/**
 * Encoded PowerShell P/Invoke scripts for Windows Job Object guardian and
 * kernel process identity inspection — ZERO Electron imports, ZERO `Add-Type` /
 * `csc.exe` disk compilation (uses in-memory `.NET Reflection.Emit` so attach
 * stays fast and never spawns `csc.exe` or writes temp DLLs under CI load).
 *
 * All dynamic arguments are passed strictly through environment variables
 * (`CLOSURE_JOB_CHILD_PID`, `CLOSURE_JOB_PARENT_PID`, `CLOSURE_JOB_EXPECTED_EXE`,
 * `CLOSURE_INSPECT_PID`) with zero string interpolation.
 */

const REFLECTION_EMIT_PREAMBLE = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  '$OutputEncoding = [System.Text.Encoding]::UTF8',
  'function Escape-Json([string]$s) {',
  "  if ($null -eq $s) { return '' }",
  '  return $s.Replace("\\", "\\\\").Replace(\'"\', \'\\"\').Replace("`r", "").Replace("`n", "")',
  '}',
  '$ab = [AppDomain]::CurrentDomain.DefineDynamicAssembly((New-Object Reflection.AssemblyName "ClosureWin32Native"), [Reflection.Emit.AssemblyBuilderAccess]::Run)',
  '$mb = $ab.DefineDynamicModule("M")',
  '$tb = $mb.DefineType("ClosureK32", "Public,Abstract,Sealed")',
  '$dllCtor = [Runtime.InteropServices.DllImportAttribute].GetConstructor([type[]]@([string]))',
  '$fSetErr = [Runtime.InteropServices.DllImportAttribute].GetField("SetLastError")',
  '$fCharSet = [Runtime.InteropServices.DllImportAttribute].GetField("CharSet")',
  '$k32Attr = New-Object Reflection.Emit.CustomAttributeBuilder($dllCtor, [object[]]@("kernel32.dll"), [Reflection.FieldInfo[]]@($fSetErr, $fCharSet), [object[]]@($true, [Runtime.InteropServices.CharSet]::Unicode))',
  'function Add-K32([string]$name, [type]$ret, [type[]]$params) {',
  '  $m = $tb.DefineMethod($name, "Public,Static,PinvokeImpl", $ret, $params)',
  '  $m.SetImplementationFlags("PreserveSig")',
  '  $m.SetCustomAttribute($k32Attr)',
  '}',
  'Add-K32 "OpenProcess" ([IntPtr]) @([uint32], [bool], [uint32])',
  'Add-K32 "QueryFullProcessImageNameW" ([bool]) @([IntPtr], [uint32], [Text.StringBuilder], [uint32].MakeByRefType())',
  'Add-K32 "GetProcessTimes" ([bool]) @([IntPtr], [int64].MakeByRefType(), [int64].MakeByRefType(), [int64].MakeByRefType(), [int64].MakeByRefType())',
  'Add-K32 "CloseHandle" ([bool]) @([IntPtr])',
];

const WINDOWS_JOB_GUARDIAN_SCRIPT = [
  ...REFLECTION_EMIT_PREAMBLE,
  'Add-K32 "CreateJobObjectW" ([IntPtr]) @([IntPtr], [IntPtr])',
  'Add-K32 "SetInformationJobObject" ([bool]) @([IntPtr], [int], [IntPtr], [uint32])',
  'Add-K32 "AssignProcessToJobObject" ([bool]) @([IntPtr], [IntPtr])',
  'Add-K32 "TerminateJobObject" ([bool]) @([IntPtr], [uint32])',
  'Add-K32 "WaitForMultipleObjects" ([uint32]) @([uint32], [IntPtr[]], [bool], [uint32])',
  '$k32 = $tb.CreateType()',
  '$childPid = [uint32]$env:CLOSURE_JOB_CHILD_PID',
  '$parentPid = [uint32]$env:CLOSURE_JOB_PARENT_PID',
  '$expectedExe = $env:CLOSURE_JOB_EXPECTED_EXE',
  '$child = [IntPtr]::Zero',
  '$parent = [IntPtr]::Zero',
  '$job = [IntPtr]::Zero',
  '$infoBuf = [IntPtr]::Zero',
  '$code = 0',
  'try {',
  '  $child = $k32::OpenProcess([uint32]0x00101101, $false, $childPid)',
  '  if ($child -eq [IntPtr]::Zero) {',
  '    $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()',
  '    [Console]::Out.WriteLine("{`"attached`":false,`"reason`":`"open-child-failed:$err`"}")',
  '    [Console]::Out.Flush()',
  '    $code = 2',
  '  } else {',
  '    $sb = New-Object Text.StringBuilder 32768',
  '    $len = [uint32]$sb.Capacity',
  '    if (-not $k32::QueryFullProcessImageNameW($child, [uint32]0, $sb, [ref]$len)) {',
  '      $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()',
  '      [Console]::Out.WriteLine("{`"attached`":false,`"reason`":`"query-image-failed:$err`"}")',
  '      [Console]::Out.Flush()',
  '      $code = 3',
  '    } else {',
  '      $actualExe = $sb.ToString()',
  '      if (-not [string]::IsNullOrEmpty($expectedExe) -and -not [string]::Equals([IO.Path]::GetFullPath($actualExe), [IO.Path]::GetFullPath($expectedExe), [StringComparison]::OrdinalIgnoreCase)) {',
  '        [Console]::Out.WriteLine("{`"attached`":false,`"reason`":`"executable-mismatch`"}")',
  '        [Console]::Out.Flush()',
  '        $code = 4',
  '      } else {',
  '        $createFt = [int64]0; $exitFt = [int64]0; $kernelFt = [int64]0; $userFt = [int64]0',
  '        if (-not $k32::GetProcessTimes($child, [ref]$createFt, [ref]$exitFt, [ref]$kernelFt, [ref]$userFt)) {',
  '          $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()',
  '          [Console]::Out.WriteLine("{`"attached`":false,`"reason`":`"query-times-failed:$err`"}")',
  '          [Console]::Out.Flush()',
  '          $code = 5',
  '        } else {',
  '          $createStr = $createFt.ToString([Globalization.CultureInfo]::InvariantCulture)',
  '          $escExe = Escape-Json $actualExe',
  '          $parent = $k32::OpenProcess([uint32]0x00100000, $false, $parentPid)',
  '          if ($parent -eq [IntPtr]::Zero) {',
  '            $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()',
  '            [Console]::Out.WriteLine("{`"attached`":false,`"executablePath`":`"$escExe`",`"createTime`":`"$createStr`",`"reason`":`"open-parent-failed:$err`"}")',
  '            [Console]::Out.Flush()',
  '            $code = 6',
  '          } else {',
  '            $job = $k32::CreateJobObjectW([IntPtr]::Zero, [IntPtr]::Zero)',
  '            if ($job -eq [IntPtr]::Zero) {',
  '              $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()',
  '              [Console]::Out.WriteLine("{`"attached`":false,`"executablePath`":`"$escExe`",`"createTime`":`"$createStr`",`"reason`":`"create-job-failed:$err`"}")',
  '              [Console]::Out.Flush()',
  '              $code = 7',
  '            } else {',
  '              # JOBOBJECT_EXTENDED_LIMIT_INFORMATION: 144B on 64-bit (x64/arm64), 112B on 32-bit; LimitFlags at offset 16',
  '              $infoSize = if ([IntPtr]::Size -eq 8) { 144 } else { 112 }',
  '              $infoBuf = [Runtime.InteropServices.Marshal]::AllocHGlobal($infoSize)',
  '              [Runtime.InteropServices.Marshal]::Copy((New-Object byte[] $infoSize), 0, $infoBuf, $infoSize)',
  '              [Runtime.InteropServices.Marshal]::WriteInt32($infoBuf, 16, 0x00002000)',
  '              if (-not $k32::SetInformationJobObject($job, 9, $infoBuf, [uint32]$infoSize)) {',
  '                $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()',
  '                [Console]::Out.WriteLine("{`"attached`":false,`"executablePath`":`"$escExe`",`"createTime`":`"$createStr`",`"reason`":`"set-job-info-failed:$err`"}")',
  '                [Console]::Out.Flush()',
  '                $code = 8',
  '              } elseif (-not $k32::AssignProcessToJobObject($job, $child)) {',
  '                $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()',
  '                [Console]::Out.WriteLine("{`"attached`":false,`"executablePath`":`"$escExe`",`"createTime`":`"$createStr`",`"reason`":`"assign-job-failed:$err`"}")',
  '                [Console]::Out.Flush()',
  '                $code = 9',
  '              } else {',
  '                [Console]::Out.WriteLine("{`"attached`":true,`"pid`":$childPid,`"executablePath`":`"$escExe`",`"createTime`":`"$createStr`"}")',
  '                [Console]::Out.Flush()',
  '                $waitRes = $k32::WaitForMultipleObjects([uint32]2, [IntPtr[]]@($parent, $child), $false, [uint32]0xFFFFFFFF)',
  '                if ($waitRes -eq [uint32]0) { [void]$k32::TerminateJobObject($job, [uint32]1) }',
  '                $code = 0',
  '              }',
  '            }',
  '          }',
  '        }',
  '      }',
  '    }',
  '  }',
  '} finally {',
  '  if ($infoBuf -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::FreeHGlobal($infoBuf) }',
  '  if ($job -ne [IntPtr]::Zero) { [void]$k32::CloseHandle($job) }',
  '  if ($parent -ne [IntPtr]::Zero) { [void]$k32::CloseHandle($parent) }',
  '  if ($child -ne [IntPtr]::Zero) { [void]$k32::CloseHandle($child) }',
  '}',
  'exit $code',
].join('\n');

const WINDOWS_INSPECT_PROCESS_SCRIPT = [
  ...REFLECTION_EMIT_PREAMBLE,
  '$k32 = $tb.CreateType()',
  '$targetPid = [uint32]$env:CLOSURE_INSPECT_PID',
  '$h = $k32::OpenProcess([uint32]0x1000, $false, $targetPid)',
  'if ($h -eq [IntPtr]::Zero) { [Console]::Out.WriteLine("null"); exit 0 }',
  'try {',
  '  $sb = New-Object Text.StringBuilder 32768',
  '  $len = [uint32]$sb.Capacity',
  '  $createFt = [int64]0; $exitFt = [int64]0; $kernelFt = [int64]0; $userFt = [int64]0',
  '  if (-not $k32::QueryFullProcessImageNameW($h, [uint32]0, $sb, [ref]$len) -or -not $k32::GetProcessTimes($h, [ref]$createFt, [ref]$exitFt, [ref]$kernelFt, [ref]$userFt)) {',
  '    [Console]::Out.WriteLine("null")',
  '  } else {',
  '    $escExe = Escape-Json $sb.ToString()',
  '    $createStr = $createFt.ToString([Globalization.CultureInfo]::InvariantCulture)',
  '    [Console]::Out.WriteLine("{`"pid`":$targetPid,`"executablePath`":`"$escExe`",`"createTime`":`"$createStr`"}")',
  '  }',
  '} finally { [void]$k32::CloseHandle($h) }',
].join('\n');

let cachedGuardianEncoded: string | undefined;
let cachedInspectEncoded: string | undefined;

function encodeUtf16LeBase64(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

export function getWindowsJobGuardianEncodedCommand(): string {
  return (cachedGuardianEncoded ??= encodeUtf16LeBase64(WINDOWS_JOB_GUARDIAN_SCRIPT));
}

export function getWindowsInspectProcessEncodedCommand(): string {
  return (cachedInspectEncoded ??= encodeUtf16LeBase64(WINDOWS_INSPECT_PROCESS_SCRIPT));
}
