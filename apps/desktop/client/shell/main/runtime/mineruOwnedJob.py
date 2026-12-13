"""Private stdlib Windows Job owner. Only stdin commands can create a child.

The Job handle, not a PID, owns descendants. No breakaway is enabled. A sealed
Job with ActiveProcesses == 0 plus the retained root's signaled handle proves
emptiness, including when that root exited before its descendants.
"""
import ctypes
from ctypes import wintypes as w
import json
import msvcrt
import os
import queue
import subprocess
import sys
import threading
import time
import _winapi

k = ctypes.WinDLL('kernel32', use_last_error=True)
for name, args, result in [
    ('CreateJobObjectW', [ctypes.c_void_p, w.LPCWSTR], w.HANDLE),
    ('SetInformationJobObject', [w.HANDLE, ctypes.c_int, ctypes.c_void_p, w.DWORD], w.BOOL),
    ('QueryInformationJobObject', [w.HANDLE, ctypes.c_int, ctypes.c_void_p, w.DWORD, ctypes.c_void_p], w.BOOL),
    ('AssignProcessToJobObject', [w.HANDLE, w.HANDLE], w.BOOL),
    ('TerminateJobObject', [w.HANDLE, w.UINT], w.BOOL),
    ('ResumeThread', [w.HANDLE], w.DWORD),
    ('CloseHandle', [w.HANDLE], w.BOOL),
]:
    function = getattr(k, name)
    function.argtypes, function.restype = args, result


class Basic(ctypes.Structure):
    _fields_ = [('processTime', ctypes.c_int64), ('jobTime', ctypes.c_int64),
                ('flags', w.DWORD), ('minimumWorkingSet', ctypes.c_size_t),
                ('maximumWorkingSet', ctypes.c_size_t), ('activeProcesses', w.DWORD),
                ('affinity', ctypes.c_size_t), ('priority', w.DWORD), ('scheduling', w.DWORD)]


class Io(ctypes.Structure):
    _fields_ = [(name, ctypes.c_uint64) for name in
                ['readOps', 'writeOps', 'otherOps', 'readBytes', 'writeBytes', 'otherBytes']]


class Extended(ctypes.Structure):
    _fields_ = [('basic', Basic), ('io', Io), ('processMemory', ctypes.c_size_t),
                ('jobMemory', ctypes.c_size_t), ('peakProcessMemory', ctypes.c_size_t),
                ('peakJobMemory', ctypes.c_size_t)]


class Accounting(ctypes.Structure):
    _fields_ = [(name, ctypes.c_int64) for name in ['user', 'kernel', 'periodUser', 'periodKernel']] + [
        (name, w.DWORD) for name in ['faults', 'total', 'active', 'terminated']]


def checked(value):
    if not value:
        raise ctypes.WinError(ctypes.get_last_error())
    return value


def emit(value):
    sys.stdout.write(json.dumps(value, separators=(',', ':')) + '\n')
    sys.stdout.flush()


class Owner:
    def __init__(self):
        self.job = checked(k.CreateJobObjectW(None, None))
        self.root = self.thread = None
        self.assigned = self.sealed = self.entered = self.empty = False
        self.root_notified = False
        limits = Extended()
        limits.basic.flags = 0x2000  # KILL_ON_JOB_CLOSE, no breakaway
        try:
            checked(k.SetInformationJobObject(self.job, 9, ctypes.byref(limits), ctypes.sizeof(limits)))
        except BaseException:
            checked(k.CloseHandle(self.job))
            raise

    def root_exited(self):
        if self.root is None:
            return True
        status = _winapi.WaitForSingleObject(self.root, 0)
        if status not in (0, 258):
            raise RuntimeError('unexpected-root-wait:' + str(status))
        return status == 0

    def active(self):
        info = Accounting()
        checked(k.QueryInformationJobObject(self.job, 1, ctypes.byref(info), ctypes.sizeof(info), None))
        return info.active

    def observe_root(self):
        if self.root is not None and not self.root_notified and self.root_exited():
            self.root_notified = True
            emit({'event': 'root-exit'})

    def start(self, command):
        if self.sealed or self.entered:
            raise RuntimeError('launch-sealed-or-already-entered')
        self.entered = True
        # No inherited Python/Node IPC handles. The target gets NUL stdio only.
        with open('NUL', 'rb') as source, open('NUL', 'wb') as sink:
            hin = msvcrt.get_osfhandle(source.fileno())
            hout = msvcrt.get_osfhandle(sink.fileno())
            startup = subprocess.STARTUPINFO()
            startup.dwFlags = subprocess.STARTF_USESTDHANDLES | subprocess.STARTF_USESHOWWINDOW
            startup.wShowWindow = subprocess.SW_HIDE
            startup.hStdInput, startup.hStdOutput, startup.hStdError = hin, hout, hout
            startup.lpAttributeList = {'handle_list': [hin, hout]}
            os.set_handle_inheritable(hin, True)
            os.set_handle_inheritable(hout, True)
            try:
                self.root, self.thread, _, _ = _winapi.CreateProcess(
                    command['executable'], subprocess.list2cmdline([command['executable'], *command['args']]),
                    None, None, True, 0x08000000 | 4 | 0x80000 | 0x400,
                    command['environment'], command['cwd'], startup)
            finally:
                os.set_handle_inheritable(hin, False)
                os.set_handle_inheritable(hout, False)
        # Retain even an unassigned suspended root on failure: stop/join own it.
        checked(k.AssignProcessToJobObject(self.job, self.root))
        self.assigned = True
        if k.ResumeThread(self.thread) == 0xFFFFFFFF:
            raise ctypes.WinError(ctypes.get_last_error())
        checked(k.CloseHandle(self.thread))
        self.thread = None
        return {'started': True}

    def stop(self):
        self.sealed = True
        checked(k.TerminateJobObject(self.job, 1))
        if self.root is not None and not self.assigned and not self.root_exited():
            _winapi.TerminateProcess(self.root, 1)
        return {'sealed': True}

    def join(self, milliseconds):
        if not self.sealed:
            raise RuntimeError('join-requires-sealed-launch')
        deadline = time.monotonic() + milliseconds / 1000
        while True:
            # Query the retained Job, not a process census or a root-exit guess.
            active = self.active()
            root_empty = self.root_exited()
            if active == 0 and root_empty:
                self.empty = True
                return {'empty': True, 'activeProcesses': 0, 'rootExited': True}
            if time.monotonic() >= deadline:
                return {'empty': False, 'activeProcesses': active, 'rootExited': root_empty}
            time.sleep(0.01)

    def close(self):
        if not self.empty or not self.sealed or self.active() != 0 or not self.root_exited():
            raise RuntimeError('close-requires-positive-tree-empty')
        for name in ['thread', 'root', 'job']:
            handle = getattr(self, name)
            if handle is not None:
                checked(k.CloseHandle(handle))
                setattr(self, name, None)
        return {'closed': True}


def main():
    owner = Owner()
    incoming = queue.Queue()

    def read_commands():
        while True:
            raw = sys.stdin.buffer.readline(131073)
            if not raw:
                incoming.put(None)
                return
            if len(raw) > 131072 or not raw.endswith(b'\n'):
                incoming.put(None)
                return
            incoming.put(raw)

    reader = threading.Thread(target=read_commands)
    reader.start()
    emit({'event': 'ready'})
    while True:
        owner.observe_root()
        try:
            raw = incoming.get(timeout=0.05)
        except queue.Empty:
            continue
        if raw is None:
            # Parent pipe loss is a stop, never a release acknowledgement.
            owner.stop()
            while not owner.join(1000)['empty']:
                pass
            owner.close()
            return
        command = json.loads(raw)
        try:
            op = command['op']
            if op == 'start':
                value = owner.start(command)
            elif op == 'stop':
                value = owner.stop()
            elif op == 'join':
                value = owner.join(command['timeoutMs'])
            elif op == 'close':
                value = owner.close()
            else:
                raise RuntimeError('unknown-owner-command')
            emit({'id': command['id'], 'ok': True, 'value': value})
            if op == 'close':
                # Parent ends stdin after the close acknowledgement. Join its
                # reader before Python finalization; no buffered daemon at exit.
                reader.join()
                return
        except Exception as error:
            emit({'id': command['id'], 'ok': False,
                  'error': type(error).__name__ + ':' + str(error)})


if __name__ == '__main__':
    main()
