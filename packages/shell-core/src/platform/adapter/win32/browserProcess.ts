import { spawn } from 'node:child_process';
import path from 'node:path';

export class BrowserTerminationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'BrowserTerminationError';
  }
}

export function resolveWindowsPowerShellExecutable(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(
    env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
}

/** Windows owns the tree from suspended CreateProcess through final job close.
 * No daily browser is enumerated or killed. The helper accepts no executable code. */
export async function spawnOwnedWindowsBrowser(
  executable: string,
  args: string[],
): Promise<{
  pid: number;
  readonly exitCode: number | null;
  attach(rootPid: number, pids: number[]): Promise<void>;
  close(): Promise<void>;
}> {
  const helper = spawn(
    resolveWindowsPowerShellExecutable(),
    [
      '-NoProfile',
      '-NonInteractive',
      '-MTA',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ],
    {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, CLOSURE_BROWSER_PROCESS: JSON.stringify({ executable, args }) },
    },
  );
  let stderr = '',
    output = '',
    closed: Promise<void> | undefined;
  let attachment: { resolve(): void; reject(error: Error): void } | undefined;
  let resolveReady!: (pid: number) => void, rejectReady!: (error: Error) => void;
  const ready = new Promise<number>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const exited = new Promise<void>((resolve, reject) => {
    helper.once('error', (error) => {
      rejectReady(error);
      reject(error);
    });
    helper.once('close', (code) => {
      if (code === 0) resolve();
      else
        reject(
          new BrowserTerminationError(`Owned Windows browser job failed (${code}): ${stderr}`),
        );
      rejectReady(new Error(`Owned browser job exited before readiness (${code}): ${stderr}`));
      attachment?.reject(
        new BrowserTerminationError(
          `Owned browser job exited while attaching (${code}): ${stderr}`,
        ),
      );
    });
  });
  void exited.catch(() => undefined);
  helper.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk.toString()).slice(-16384);
  });
  helper.stdout.on('data', (chunk) => {
    output += chunk.toString();
    if (output.length > 16384) {
      rejectReady(new Error('Owned browser job output exceeded limit'));
      return;
    }
    let newline: number;
    while ((newline = output.indexOf('\n')) >= 0) {
      const line = output.slice(0, newline);
      output = output.slice(newline + 1);
      try {
        const data = JSON.parse(line);
        if (data.attached === true && attachment) {
          attachment.resolve();
          continue;
        }
        if (!Number.isSafeInteger(data.pid) || data.pid <= 0)
          throw new Error('Owned browser job PID unavailable');
        resolveReady(data.pid);
      } catch (error) {
        rejectReady(error as Error);
        attachment?.reject(error as Error);
      }
    }
  });
  // Observe pipe failure immediately; the retained exit result remains the barrier.
  helper.stdin.on('error', (error) => {
    rejectReady(error);
  });
  const close = () =>
    (closed ??= (async () => {
      if (helper.exitCode === null && !helper.stdin.destroyed) helper.stdin.end('close\n');
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          exited,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              // Only this retained helper is killed. Its job has KILL_ON_JOB_CLOSE;
              // a hung helper is a reported failure, never fabricated termination.
              helper.kill();
              reject(
                new BrowserTerminationError(
                  'Owned browser job helper did not finish before shutdown deadline',
                ),
              );
            }, 35000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    })());
  const timer = setTimeout(
    () => rejectReady(new Error('Owned Windows browser job launch deadline')),
    30000,
  );
  try {
    const pid = await ready;
    return {
      pid,
      get exitCode() {
        return helper.exitCode;
      },
      close,
      async attach(rootPid, pids) {
        if (![rootPid, ...pids].every((value) => Number.isSafeInteger(value) && value > 0))
          throw new Error('Owned browser process identity invalid');
        const pending = new Promise<void>((resolve, reject) => {
          attachment = { resolve, reject };
        });
        const deadline = setTimeout(
          () =>
            attachment?.reject(
              new BrowserTerminationError('Owned browser job attachment deadline'),
            ),
          20000,
        );
        helper.stdin.write(
          JSON.stringify({ kind: 'attach', rootPid, pids: [...new Set([rootPid, ...pids])] }) +
            '\n',
        );
        try {
          await pending;
        } finally {
          clearTimeout(deadline);
          attachment = undefined;
        }
      },
    };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new BrowserTerminationError('Owned Windows browser job launch cleanup failed', {
        cause: new AggregateError([error, cleanupError]),
      });
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// This fixed helper creates a suspended child, assigns its job BEFORE any child
// code runs, and uses KILL_ON_JOB_CLOSE even if the owning host disappears.
const script = String.raw`
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Collections.Generic;
public sealed class ClosureBrowserJob : IDisposable {
 [StructLayout(LayoutKind.Sequential)] struct BasicLimits {
  public long ProcessTime, JobTime; public uint Flags;
  public UIntPtr MinWorkingSet, MaxWorkingSet; public uint ActiveLimit;
  public UIntPtr Affinity; public uint Priority, Scheduling;
 }
 [StructLayout(LayoutKind.Sequential)] struct IoCounters { public ulong ReadOps,WriteOps,OtherOps,ReadBytes,WriteBytes,OtherBytes; }
 [StructLayout(LayoutKind.Sequential)] struct ExtendedLimits {
  public BasicLimits Basic; public IoCounters Io;
  public UIntPtr ProcessMemory,JobMemory,PeakProcessMemory,PeakJobMemory;
 }
 [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] struct Startup {
  public int Size; public string Reserved,Desktop,Title;
  public int X,Y,Width,Height,CharsX,CharsY,Fill,Flags;
  public short Show,ReservedSize; public IntPtr ReservedPointer,Input,Output,Error;
 }
 [StructLayout(LayoutKind.Sequential)] struct ProcessInfo { public IntPtr Process,Thread; public uint Pid,Tid; }
 [DllImport("kernel32.dll",SetLastError=true,CharSet=CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr attrs,string name);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job,int kind,ref ExtendedLimits data,uint size);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool TerminateJobObject(IntPtr job,uint code);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool TerminateProcess(IntPtr process,uint code);
 [DllImport("kernel32.dll",SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool CloseHandle(IntPtr handle);
 [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr OpenProcess(uint access,bool inherit,uint pid);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool IsProcessInJob(IntPtr process,IntPtr job,out bool inJob);
 [DllImport("kernel32.dll",SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle,uint milliseconds);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process,out uint code);
 [DllImport("kernel32.dll",SetLastError=true,CharSet=CharSet.Unicode)] static extern bool CreateProcess(string executable,StringBuilder command,IntPtr processAttrs,IntPtr threadAttrs,bool inherit,uint flags,IntPtr environment,string cwd,ref Startup startup,out ProcessInfo info);
 IntPtr job,process,root; readonly Dictionary<uint,IntPtr> attached=new Dictionary<uint,IntPtr>(); public uint Pid {get;private set;}
 static void Check(bool ok) {if(!ok)throw new Win32Exception(Marshal.GetLastWin32Error());}
 static string Quote(string value) {
  var result=new StringBuilder("\"");int slashes=0;
  foreach(char c in value){if(c=='\\'){slashes++;continue;}if(c=='\"'){result.Append('\\',slashes*2+1).Append(c);}else{result.Append('\\',slashes).Append(c);}slashes=0;}
  return result.Append('\\',slashes*2).Append('"').ToString();
 }
 public static ClosureBrowserJob Start(string executable,string[] args) {
  var owned=new ClosureBrowserJob();ProcessInfo info=new ProcessInfo();
  try {
   owned.job=CreateJobObject(IntPtr.Zero,null);if(owned.job==IntPtr.Zero)throw new Win32Exception(Marshal.GetLastWin32Error());
   var limits=new ExtendedLimits();limits.Basic.Flags=0x2000;
   Check(SetInformationJobObject(owned.job,9,ref limits,(uint)Marshal.SizeOf(typeof(ExtendedLimits))));
   var command=new StringBuilder(Quote(executable));foreach(string arg in args)command.Append(' ').Append(Quote(arg));
   var startup=new Startup();startup.Size=Marshal.SizeOf(typeof(Startup));startup.Flags=1;startup.Show=0;
   Check(CreateProcess(executable,command,IntPtr.Zero,IntPtr.Zero,false,0x08000004,IntPtr.Zero,null,ref startup,out info));
   owned.process=info.Process;owned.Pid=info.Pid;
   if(!AssignProcessToJobObject(owned.job,info.Process)){int error=Marshal.GetLastWin32Error();TerminateProcess(info.Process,1);throw new Win32Exception(error);}
   if(ResumeThread(info.Thread)==0xffffffff)throw new Win32Exception(Marshal.GetLastWin32Error());
   return owned;
  }catch{owned.Dispose();throw;}finally{if(info.Thread!=IntPtr.Zero)CloseHandle(info.Thread);}
 }
 public bool Attach(uint pid,bool isRoot) {
  if(attached.ContainsKey(pid)){if(isRoot)root=attached[pid];return true;}
  IntPtr handle=OpenProcess(0x101501,false,pid);
  if(handle==IntPtr.Zero){int error=Marshal.GetLastWin32Error();if(error==87)return false;throw new Win32Exception(error);}
  try {bool inJob;Check(IsProcessInJob(handle,job,out inJob));if(!inJob)Check(AssignProcessToJobObject(job,handle));attached.Add(pid,handle);if(isRoot)root=handle;return true;}
  catch{CloseHandle(handle);throw;}
 }
 static void Join(IntPtr handle,uint pid,DateTime deadline) {
  uint result=WaitForSingleObject(handle,(uint)Math.Max(0,(deadline-DateTime.UtcNow).TotalMilliseconds));
  if(result==258){
   uint code;Check(GetExitCodeProcess(handle,out code));
   // Exit status can be set before the object becomes signaled. Only a final
   // zero-time wait on THIS retained handle can resolve that observation race.
   result=WaitForSingleObject(handle,0);
   if(result==258)throw new TimeoutException("Owned browser process did not finish termination: "+pid+" (exit code "+code+")");
  }
  if(result!=0)throw new Win32Exception(Marshal.GetLastWin32Error());
 }
 public void Dispose() {
  if(job==IntPtr.Zero)return;
  try {
   // Browser.close acknowledges before its asynchronous profile shutdown has
   // drained. Give that exact root a bounded normal exit before forcing the job.
   if(root!=IntPtr.Zero){uint graceful=WaitForSingleObject(root,15000);if(graceful!=0 && graceful!=258)throw new Win32Exception(Marshal.GetLastWin32Error());}
   // Terminate even when the direct accounting count is zero: Chromium can
   // create nested sandbox jobs, whose members must be stopped as well.
   Check(TerminateJobObject(job,1));
   // Release the last job handle as well: KILL_ON_JOB_CLOSE covers descendants
   // and sandbox child jobs before joining the retained native process handles.
   CloseHandle(job);job=IntPtr.Zero;
   var deadline=DateTime.UtcNow.AddSeconds(15);
   // Termination is asynchronous. Keep the actual CDP process handles until
   // signaled; a zero job count alone is not a per-process completion wait.
   // Join/release children before the root as a fixed cleanup order. Retaining
   // a child process handle does not itself prevent the root from signaling.
   foreach(var member in new Dictionary<uint,IntPtr>(attached)) {
    if(member.Value==root)continue;
    Join(member.Value,member.Key,deadline);CloseHandle(member.Value);attached.Remove(member.Key);
   }
   foreach(var member in attached)Join(member.Value,member.Key,deadline);
   if(process!=IntPtr.Zero)Join(process,Pid,deadline);
   foreach(var handle in attached.Values)CloseHandle(handle);attached.Clear();
   if(process!=IntPtr.Zero){CloseHandle(process);process=IntPtr.Zero;}
  }finally{foreach(var handle in attached.Values)CloseHandle(handle);attached.Clear();if(process!=IntPtr.Zero){CloseHandle(process);process=IntPtr.Zero;}if(job!=IntPtr.Zero)CloseHandle(job);job=IntPtr.Zero;}
 }
}
'@
$request=$env:CLOSURE_BROWSER_PROCESS | ConvertFrom-Json
$ownedBrowserJob=$null
try {
 $ownedBrowserJob=[ClosureBrowserJob]::Start($request.executable,[string[]]$request.args)
 [Console]::Out.WriteLine('{"pid":'+$ownedBrowserJob.Pid+'}')
 [Console]::Out.Flush()
 while($true) {
  $line=[Console]::In.ReadLine()
  if($null -eq $line -or $line -eq 'close'){break}
  $command=$line | ConvertFrom-Json
  if($command.kind -ne 'attach'){throw 'Unsupported owned browser job command'}
  foreach($ownedPid in $command.pids){$attached=$ownedBrowserJob.Attach([uint32]$ownedPid,($ownedPid -eq $command.rootPid));if(-not $attached -and $ownedPid -eq $command.rootPid){throw 'Owned browser root exited before job attachment'}}
  [Console]::Out.WriteLine('{"attached":true}')
  [Console]::Out.Flush()
 }
} finally { if($null -ne $ownedBrowserJob){$ownedBrowserJob.Dispose()} }
`;
