// ── MR-3 D5 leaf C 独立验证：normal bootstrap 私有档隔离缝契约（不修改 production）──
//
// 被验对象：main/bootstrap/privateProfile.ts 的 applyPrivateProfileBootstrap() + 模块体
// 执行位（文件尾 `export const privateProfileBootstrapResult = applyPrivateProfileBootstrap()`，
// 且本模块是 main/index.ts 全文件首个 import——加载即先于一切其他 import 的模块级代码）。
// 契约（frozen，以源码为准）：
// - ORISON_PRIVATE_PROFILE 缺失/空白 → 立即返回 {active:false}，零 app.setPath、零 env 改动、
//   零文件写（normal default 字节等价路径）。
// - 已设（本测试只指向 mkdtemp 临时目录，绝不指向真实用户目录）→ active:true +
//   APP_PATH_KEYS（userData/sessionData/appData/home/documents/logs/crashDumps/temp）逐 key
//   mkdir + app.setPath；ENV_KEYS（USERPROFILE/HOME/APPDATA/LOCALAPPDATA/TEMP/TMP）重定向
//   （USERPROFILE/HOME → <profile>/home，其余 → <profile>/<lowercase key>）；
//   <profile>/bootstrap-admission.json 同步写就（调用返回后 readFileSync 立即可读）。
// - 模块体执行位：vi.resetModules() 后动态 import 重执行模块体——env 缺失时零副作用 +
//   result const = {active:false}；env 已设时加载即完成 bootstrap（admission 落盘 + env
//   重定向 + 8 键 setPath）。
//
// electron mock 姿态参照 test/securitySurface.test.ts（vi.mock('electron', ...) 工厂内
// 自含全部状态，规避 hoisting 陷阱）：setPath 记录调用 + 存 Map，getPath 从 Map 取值——
// 未先 setPath 即 getPath 视为契约违规直接抛错（fail-loud）。
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const savedHarnessEnv = vi.hoisted(() => {
  const prevClosure = process.env.CLOSURE_PRIVATE_PROFILE;
  const prevOrison = process.env.ORISON_PRIVATE_PROFILE;
  delete process.env.CLOSURE_PRIVATE_PROFILE;
  delete process.env.ORISON_PRIVATE_PROFILE;
  return { prevClosure, prevOrison };
});
afterAll(() => {
  if (savedHarnessEnv.prevClosure === undefined) delete process.env.CLOSURE_PRIVATE_PROFILE;
  else process.env.CLOSURE_PRIVATE_PROFILE = savedHarnessEnv.prevClosure;
  if (savedHarnessEnv.prevOrison === undefined) delete process.env.ORISON_PRIVATE_PROFILE;
  else process.env.ORISON_PRIVATE_PROFILE = savedHarnessEnv.prevOrison;
});

vi.mock('electron', () => {
  const pathStore = new Map<string, string>();
  return {
    app: {
      setPath: vi.fn((key: string, value: string) => {
        pathStore.set(key, value);
      }),
      getPath: vi.fn((key: string) => {
        const value = pathStore.get(key);
        if (value === undefined) {
          throw new Error(`mock app.getPath(${key}) called before setPath — contract violation`);
        }
        return value;
      }),
      getName: vi.fn(() => 'closure-test'),
      setName: vi.fn(),
    },
    shell: {
      openPath: vi.fn(),
      showItemInFolder: vi.fn(),
      openExternal: vi.fn(),
      trashItem: vi.fn(),
    },
  };
});

import { EventEmitter } from 'node:events';
import { app, shell } from 'electron';
import {
  applyPrivateProfileBootstrap,
  buildExternalOpenCommand,
  createPrivateProfileOpenExternal,
  validateExternalOpenUrl,
  type ExternalOpenSpawner,
} from '../../main/bootstrap/privateProfile';

const ENV_VAR = 'CLOSURE_PRIVATE_PROFILE';
const LEGACY_ENV_VAR = 'ORISON_PRIVATE_PROFILE';
const APP_PATH_KEYS = [
  'userData',
  'sessionData',
  'appData',
  'home',
  'documents',
  'logs',
  'crashDumps',
  'temp',
] as const;
const ENV_KEYS = [
  'USERPROFILE',
  'HOME',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
  'TMPDIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
] as const;
/** 各 ENV_KEY 的重定向目标（USERPROFILE/HOME → home 子目录，其余 → 小写 key 子目录）。 */
const expectedEnvTarget = (profileDir: string, key: (typeof ENV_KEYS)[number]): string =>
  join(profileDir, key === 'USERPROFILE' || key === 'HOME' ? 'home' : key.toLowerCase());

/** admission 日志的契约形状（typed 收窄：tsc 不允许在 Record<string, unknown> 上直接下钻）。 */
interface AdmissionEnvRedirectEntry {
  from: string | null;
  to: string | null;
}
interface AdmissionLog {
  kind: string;
  pid: number;
  timestamp: string;
  envVar: string;
  profileDir: string;
  appPaths: Record<string, string>;
  envRedirect: Record<string, AdmissionEnvRedirectEntry>;
}

/** 文件加载期（任何测试跑动前）的原 env 快照——收尾恢复基准。 */
const pristineEnv: Record<string, string | undefined> = {};
for (const key of [ENV_VAR, LEGACY_ENV_VAR, ...ENV_KEYS]) {
  pristineEnv[key] = process.env[key];
}

const snapshotEnv = (): Record<string, string | undefined> => {
  const snap: Record<string, string | undefined> = {};
  for (const key of [ENV_VAR, LEGACY_ENV_VAR, ...ENV_KEYS]) {
    snap[key] = process.env[key];
  }
  return snap;
};

beforeEach(() => {
  delete process.env[ENV_VAR];
  delete process.env[LEGACY_ENV_VAR];
});

/** 本文件创建的临时 profile 根，afterEach 统一清理。 */
const profileRoots: string[] = [];

const makeProfileRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'orison-pp-bootstrap-'));
  profileRoots.push(root);
  return root;
};

const readAdmission = (admissionLogPath: string): AdmissionLog =>
  JSON.parse(readFileSync(admissionLogPath, 'utf8')) as AdmissionLog;

// 收尾纪律：恢复原 env（重定向绝不泄给同 worker 后续测试文件）+ 清临时目录 + 清 mock 调用记录。
afterEach(() => {
  for (const [key, value] of Object.entries(pristineEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  while (profileRoots.length > 0) {
    const root = profileRoots.pop() as string;
    rmSync(root, { recursive: true, force: true });
  }
  vi.mocked(app.setPath).mockClear();
  vi.mocked(app.getPath).mockClear();
});

describe('applyPrivateProfileBootstrap（MR-3 D5 私有档隔离缝）', () => {
  it('env 缺失 → 立即 {active:false}：零 setPath、零 getPath、零 env 改动、无 admission 产物', () => {
    delete process.env[ENV_VAR];
    const before = snapshotEnv();

    const result = applyPrivateProfileBootstrap();

    expect(result).toEqual({ active: false });
    expect(vi.mocked(app.setPath).mock.calls).toHaveLength(0);
    expect(vi.mocked(app.getPath).mock.calls).toHaveLength(0);
    expect(snapshotEnv()).toEqual(before);
  });

  it('env 为空白串（"  "）→ 同样 {active:false} 零效应（trim 判空分支）', () => {
    process.env[ENV_VAR] = '   ';

    const result = applyPrivateProfileBootstrap();

    expect(result).toEqual({ active: false });
    expect(vi.mocked(app.setPath).mock.calls).toHaveLength(0);
  });

  it('env 指向临时目录 → active:true + admission log 同步存在且字段齐（kind/pid/timestamp/envVar/profileDir/appPaths/envRedirect）', () => {
    const profileRoot = makeProfileRoot();
    process.env[ENV_VAR] = profileRoot;

    const result = applyPrivateProfileBootstrap();

    expect(result.active).toBe(true);
    expect(result.profileDir).toBe(resolve(profileRoot));
    const admissionLogPath = join(resolve(profileRoot), 'bootstrap-admission.json');
    expect(result.admissionLogPath).toBe(admissionLogPath);

    // 同步性：无任何 await / flush，返回后 readFileSync 必须立即读到完整内容。
    const admission = readAdmission(admissionLogPath);
    expect(admission.kind).toBe('closure-private-profile-bootstrap');
    expect(admission.pid).toBe(process.pid);
    expect(Number.isNaN(Date.parse(admission.timestamp))).toBe(false);
    expect(admission.envVar).toBe('CLOSURE_PRIVATE_PROFILE');
    expect(admission.profileDir).toBe(resolve(profileRoot));
    expect(admission.appPaths).toEqual(
      Object.fromEntries(APP_PATH_KEYS.map((key) => [key, join(resolve(profileRoot), key)])),
    );
    for (const key of ENV_KEYS) {
      expect(admission.envRedirect).toHaveProperty(key);
      expect(admission.envRedirect[key].from).toBeDefined();
      expect(admission.envRedirect[key].to).toBeDefined();
    }
  });

  it('8 个 APP_PATH_KEYS 逐一 setPath 恰一次，目标目录真实 mkdir 落盘，resolvedPaths 与之一致', () => {
    const profileRoot = makeProfileRoot();
    process.env[ENV_VAR] = profileRoot;
    const profileDir = resolve(profileRoot);

    const result = applyPrivateProfileBootstrap();

    const calls = vi.mocked(app.setPath).mock.calls;
    // 源码 APP_PATH_KEYS 声明序 = 契约键序；exact-order 断言同时钉死「每键恰一次」。
    expect(calls.map((call) => call[0])).toEqual([...APP_PATH_KEYS]);
    for (const [key, value] of calls) {
      expect(value).toBe(join(profileDir, key));
      expect(existsSync(value)).toBe(true);
      expect(statSync(value).isDirectory()).toBe(true);
    }
    expect(result.resolvedPaths).toEqual(
      Object.fromEntries(APP_PATH_KEYS.map((key) => [key, join(profileDir, key)])),
    );
  });

  it('ENV_KEYS 重定向值正确：USERPROFILE/HOME → <profile>/home，其余 → <profile>/<小写 key>', () => {
    const profileRoot = makeProfileRoot();
    const profileDir = resolve(profileRoot);
    // 全部 6 键先置 sentinel 原值，验证重定向后不残留任何用户真实 env 值。
    for (const key of ENV_KEYS) {
      process.env[key] = `sentinel-${key}`;
    }
    process.env[ENV_VAR] = profileRoot;

    applyPrivateProfileBootstrap();

    for (const key of ENV_KEYS) {
      if (key === 'LOCALAPPDATA') {
        expect(process.env[key]).toBe(`sentinel-${key}`);
      } else {
        expect(process.env[key]).toBe(expectedEnvTarget(profileDir, key));
      }
    }
    // ENV_KEYS 的 6 个目标目录（home/appdata/localappdata/temp——TEMP/TMP 共享 temp）真实存在。
    for (const dir of new Set(ENV_KEYS.map((key) => expectedEnvTarget(profileDir, key)))) {
      expect(existsSync(dir)).toBe(true);
    }
  });

  it('admission envRedirect 的 from/to 与实际重定向逐键一致（原值缺失 → from:null）', () => {
    const profileRoot = makeProfileRoot();
    const profileDir = resolve(profileRoot);
    // APPDATA 删除覆盖「原值缺失 → from:null」分支；其余 5 键 sentinel 覆盖「from=原值」。
    delete process.env.APPDATA;
    for (const key of ENV_KEYS) {
      if (key !== 'APPDATA') {
        process.env[key] = `sentinel-${key}`;
      }
    }
    process.env[ENV_VAR] = profileRoot;

    applyPrivateProfileBootstrap();

    const admission = readAdmission(join(profileDir, 'bootstrap-admission.json'));
    for (const key of ENV_KEYS) {
      expect(admission.envRedirect[key].from).toBe(key === 'APPDATA' ? null : `sentinel-${key}`);
      expect(admission.envRedirect[key].to).toBe(expectedEnvTarget(profileDir, key));
      if (key === 'LOCALAPPDATA') {
        expect(process.env[key]).toBe(`sentinel-${key}`);
      } else {
        expect(admission.envRedirect[key].to).toBe(process.env[key]);
      }
    }
  });

  it('active 用例跑完后 process.env 已恢复文件加载期原快照（afterEach 收尾纪律）', () => {
    // 依赖本文件内声明序（vitest 单文件顺序执行）：前面的 active 用例已各自经 afterEach 恢复。
    expect(snapshotEnv()).toEqual(pristineEnv);
  });
});

describe('模块体执行位（文件尾 privateProfileBootstrapResult = 加载即执行 bootstrap）', () => {
  // vi.resetModules() 清模块缓存后动态 import → 模块体重执行一次，env 状态由本用例当下
  // 控制（vitest 4 语义：resetModules 不动 mock registry——重执行模块 import 的 electron
  // 仍是上方同一 mock 实例，setPath/getPath 调用计数连续可观测）。置于文件末段，不影响
  // 前面用例使用的静态绑定（静态 import 在测试前已求值，resetModules 不回收其绑定）。

  it('env 缺失时重执行模块体 → 零副作用 + privateProfileBootstrapResult = {active:false}', async () => {
    delete process.env[ENV_VAR];
    const envBefore = snapshotEnv();
    const setPathCallsBefore = vi.mocked(app.setPath).mock.calls.length;
    const getPathCallsBefore = vi.mocked(app.getPath).mock.calls.length;

    vi.resetModules();
    const mod = await import('../../main/bootstrap/privateProfile');

    expect(mod.privateProfileBootstrapResult).toEqual({ active: false });
    expect(vi.mocked(app.setPath).mock.calls.length).toBe(setPathCallsBefore);
    expect(vi.mocked(app.getPath).mock.calls.length).toBe(getPathCallsBefore);
    expect(snapshotEnv()).toEqual(envBefore);
  });

  it('env 已设时重执行模块体 → 加载即完成 bootstrap：result const 全量 + 8 键 setPath + admission 落盘 + env 重定向', async () => {
    const profileRoot = makeProfileRoot();
    const profileDir = resolve(profileRoot);
    process.env[ENV_VAR] = profileRoot;
    const setPathCallsBefore = vi.mocked(app.setPath).mock.calls.length;

    vi.resetModules();
    const mod = await import('../../main/bootstrap/privateProfile');

    expect(mod.privateProfileBootstrapResult).toEqual({
      active: true,
      profileDir,
      admissionLogPath: join(profileDir, 'bootstrap-admission.json'),
      resolvedPaths: Object.fromEntries(APP_PATH_KEYS.map((key) => [key, join(profileDir, key)])),
    });
    // 「加载即执行」的直接证据：本次 import 新增的 setPath 调用恰为 8 键、声明序
    //（若模块体未重执行——命中旧缓存——则 result 为 {active:false}，上方断言已先行拦截）。
    const calls = vi.mocked(app.setPath).mock.calls.slice(setPathCallsBefore);
    expect(calls.map((call) => call[0])).toEqual([...APP_PATH_KEYS]);
    // admission 同步写就（无 await/flush，import resolve 后立即可读）+ env 重定向生效。
    const admission = readAdmission(join(profileDir, 'bootstrap-admission.json'));
    expect(admission.kind).toBe('closure-private-profile-bootstrap');
    expect(admission.pid).toBe(process.pid);
    for (const key of ENV_KEYS) {
      if (key === 'LOCALAPPDATA' && pristineEnv.LOCALAPPDATA !== undefined) {
        expect(process.env[key]).toBe(pristineEnv.LOCALAPPDATA);
      } else {
        expect(process.env[key]).toBe(expectedEnvTarget(profileDir, key));
      }
    }
  });
});

describe('privateProfile shell.openExternal 零全局 process.env 篡改与 OS 无 shell 启动器 (P1M3-#4)', () => {
  it('校验 URL 仅放行 http:/https:/mailto:，拦截危险协议、前导短横线、控制字符与引号', () => {
    expect(validateExternalOpenUrl('https://example.com/path?a=1')).toBe(
      'https://example.com/path?a=1',
    );
    expect(validateExternalOpenUrl('http://127.0.0.1:8080/docs')).toBe(
      'http://127.0.0.1:8080/docs',
    );
    expect(validateExternalOpenUrl('mailto:author@example.com')).toBe('mailto:author@example.com');

    expect(() => validateExternalOpenUrl('file:///C:/Windows/System32/calc.exe')).toThrow(
      /disallowed external URL protocol/,
    );
    expect(() => validateExternalOpenUrl('javascript:alert(1)')).toThrow(
      /disallowed external URL protocol/,
    );
    expect(() => validateExternalOpenUrl('ms-msdt:/id PCWDiagnostic')).toThrow(
      /disallowed external URL protocol/,
    );
    expect(() => validateExternalOpenUrl('--flag=https://example.com')).toThrow(
      /refused unsafe external URL/,
    );
    expect(() => validateExternalOpenUrl('https://example.com/\r\nfoo')).toThrow(
      /refused unsafe external URL/,
    );
    expect(() => validateExternalOpenUrl('https://example.com/"&calc')).toThrow(
      /refused unsafe external URL/,
    );
    expect(() => validateExternalOpenUrl('')).toThrow(/refused unsafe external URL/);
  });

  it('按平台构造无 shell 参数命令（win32 rundll32 / darwin open -- / linux xdg-open）', () => {
    expect(buildExternalOpenCommand('https://example.com/', 'win32')).toEqual({
      command: 'rundll32.exe',
      args: ['url.dll,FileProtocolHandler', 'https://example.com/'],
    });
    expect(buildExternalOpenCommand('https://example.com/', 'darwin')).toEqual({
      command: 'open',
      args: ['--', 'https://example.com/'],
    });
    expect(buildExternalOpenCommand('https://example.com/', 'linux')).toEqual({
      command: 'xdg-open',
      args: ['https://example.com/'],
    });
  });

  it('私有档下调用 shell.openExternal 绝不修改全局 process.env，并以局部 hostEnv + shell:false 派生启动器', async () => {
    const profileRoot = makeProfileRoot();
    const profileDir = resolve(profileRoot);
    for (const key of ENV_KEYS) {
      process.env[key] = `host-origin-${key}`;
    }
    process.env[ENV_VAR] = profileRoot;

    const observedProcessEnvDuringSpawn: Record<string, string | undefined> = {};
    const spawnCalls: Array<{
      command: string;
      args: readonly string[];
      options: Record<string, unknown>;
    }> = [];
    const unrefSpy = vi.fn();

    const fakeSpawner: ExternalOpenSpawner = (command, args, options) => {
      for (const key of ENV_KEYS) {
        observedProcessEnvDuringSpawn[key] = process.env[key];
      }
      spawnCalls.push({ command, args, options: options as Record<string, unknown> });
      const emitter = new EventEmitter();
      queueMicrotask(() => emitter.emit('spawn'));
      return {
        once: emitter.once.bind(emitter),
        unref: unrefSpy,
      };
    };

    const origOpenSpy = vi.fn(async () => {});
    shell.openExternal = origOpenSpy;

    applyPrivateProfileBootstrap({ spawnExternal: fakeSpawner, platform: 'win32' });
    const envBeforeOpen = snapshotEnv();

    await shell.openExternal('https://closure.example/docs?lang=zh');

    // Global process.env stayed strictly on redirected private-profile paths before, during, and after!
    for (const key of ENV_KEYS) {
      expect(observedProcessEnvDuringSpawn[key]).toBe(envBeforeOpen[key]);
      expect(process.env[key]).toBe(envBeforeOpen[key]);
      if (key !== 'LOCALAPPDATA') {
        expect(process.env[key]).toBe(expectedEnvTarget(profileDir, key));
      }
    }

    // Spawned OS launcher with shell:false and local hostEnv restoring original host ENV_KEYS
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]!.command).toBe('rundll32.exe');
    expect(spawnCalls[0]!.args).toEqual([
      'url.dll,FileProtocolHandler',
      'https://closure.example/docs?lang=zh',
    ]);
    expect(spawnCalls[0]!.options.shell).toBe(false);
    const childEnv = spawnCalls[0]!.options.env as NodeJS.ProcessEnv;
    for (const key of ENV_KEYS) {
      expect(childEnv[key]).toBe(`host-origin-${key}`);
    }
    expect(unrefSpy).toHaveBeenCalledOnce();
    expect(origOpenSpy).not.toHaveBeenCalled();

    // Disallowed protocol rejects without spawning or touching process.env
    await expect(shell.openExternal('file:///etc/passwd')).rejects.toThrow(
      /disallowed external URL protocol/,
    );
    expect(spawnCalls).toHaveLength(1);
    expect(snapshotEnv()).toEqual(envBeforeOpen);
  });

  it('启动器派生失败时最小化回退原 shell.openExternal，且同样零修改 process.env', async () => {
    const redirected = {
      USERPROFILE: '/private/home',
      HOME: '/private/home',
      APPDATA: '/private/appdata',
      LOCALAPPDATA: '/host/localappdata',
      TEMP: '/private/temp',
      TMP: '/private/tmp',
      TMPDIR: '/private/tmpdir',
      XDG_CONFIG_HOME: '/private/xdg_config_home',
      XDG_DATA_HOME: '/private/xdg_data_home',
      XDG_CACHE_HOME: '/private/xdg_cache_home',
      XDG_STATE_HOME: '/private/xdg_state_home',
    };
    const hostBefore = {
      USERPROFILE: '/host/home',
      HOME: '/host/home',
      APPDATA: '/host/appdata',
      LOCALAPPDATA: '/host/localappdata',
      TEMP: '/host/temp',
      TMP: '/host/tmp',
      TMPDIR: '/host/tmpdir',
      XDG_CONFIG_HOME: '/host/xdg_config_home',
      XDG_DATA_HOME: '/host/xdg_data_home',
      XDG_CACHE_HOME: '/host/xdg_cache_home',
      XDG_STATE_HOME: '/host/xdg_state_home',
    };
    for (const [k, v] of Object.entries(redirected)) process.env[k] = v;

    const observedEnvInFallback: Record<string, string | undefined> = {};
    const origOpen = vi.fn(async () => {
      for (const key of ENV_KEYS) observedEnvInFallback[key] = process.env[key];
    });
    const failingSpawner: ExternalOpenSpawner = () => {
      const emitter = new EventEmitter();
      queueMicrotask(() => emitter.emit('error', new Error('ENOENT')));
      return { once: emitter.once.bind(emitter), unref: vi.fn() };
    };

    const wrapped = createPrivateProfileOpenExternal(hostBefore, origOpen, {
      spawnExternal: failingSpawner,
      platform: 'linux',
      currentEnv: { ...process.env, DISPLAY: ':0' },
    });
    await wrapped('https://example.org/fallback');

    expect(origOpen).toHaveBeenCalledExactlyOnceWith('https://example.org/fallback', undefined);
    for (const [k, v] of Object.entries(redirected)) {
      expect(observedEnvInFallback[k]).toBe(v);
      expect(process.env[k]).toBe(v);
    }
  });
});
