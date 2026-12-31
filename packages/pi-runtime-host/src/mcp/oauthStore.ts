// ── MR-2 M2_BINDING：MCP OAuth 凭据存储（shell 安全存储策略的落盘承载）──
//
// 新模块（无机械候选对应物；mechanical fixture 用 Map，生产 store 按
// production-adoption-map 要求换成 shell 安全存储）。实现 oauthProvider.ts 的
// McpCredentialStore seam：每个键一个 JSON 文件，payload 经 **现有** shell
// safeStorage 加密出口（ipc/configIpc.ts export encrypt/decrypt——与
// research/searchConfig.ts 同一先例；不建第二套凭据系统）。
//
// codec 是**必填注入**（生产 codec = service.ts 装配点静态 import configIpc 的
// encrypt/decrypt，对齐 searchConfig 先例）：oauthStore 本体保持可在
// ELECTRON_RUN_AS_NODE / vi.mock electron 测试环境加载（safeStorage 只在完整
// Electron main 可用）。
//
// 布局：<rootDir>/auth/<sha256(key)>.json = { v:1, key, payload }
// - key 字段是 store 键（projectPath/serverId/configRevision/issuer——路径级
//   元数据，本身非凭据材料，本就落在用户磁盘的配置里）。
// - payload = codec.encrypt(JSON.stringify(value))——token/verifier/state 等
//   凭据材料只在加密 payload 内。
// - 写入 temp+rename 原子替换；删除幂等；读不到 = undefined（非错误）。
// - 磁盘 I/O 故障向上抛（oauthProvider 转 McpOAuthStoreError fail closed）。
import { createHash } from 'node:crypto';
import * as fsPromises from 'node:fs/promises';
import path from 'node:path';
import type { McpCredentialStore } from './oauthProvider';
import {
  assertSafeVaultFilePath,
  decryptSecret,
  encryptSecret,
  readVaultFile,
  writeVaultFile,
} from '@closure/shell-core/security/strictSecretVault';

/** shell 安全存储出口的最小形状（统一由 StrictSecretVault 驱动）。 */
export interface McpSecretCodec {
  encrypt(value: string): string;
  decrypt(value: string): string;
}

/** 生产默认严格 Fail-Closed MCP OAuth 凭据编解码器（统一接入 StrictSecretVault）。 */
export function createStrictMcpSecretCodec(): McpSecretCodec {
  return {
    encrypt: (value: string) => encryptSecret(value),
    decrypt: (value: string) => decryptSecret(value),
  };
}

/** 测试用 passthrough codec（不落任何真实加密——只用于验证布局/原子写语义）。 */
export const PLAINTEXT_TEST_CODEC: McpSecretCodec = { encrypt: (v) => v, decrypt: (v) => v };

export interface FileBackedCredentialStoreOptions {
  /** 存储根目录（生产：~/.orison/mcp；测试：临时目录）。 */
  rootDir: string;
  /** shell 安全存储 codec（默认严格 Fail-Closed StrictSecretVault codec）。 */
  codec?: McpSecretCodec;
  /** 文件系统注入（测试/私验程序可用内存实现；默认带 lstat+0o600 守卫的 vault fs）。 */
  fsImpl?: McpCredentialFs;
}

/** 最小 fs 面（生产 = node:fs/promises 的这六个函数）。 */
export interface McpCredentialFs {
  mkdir(dir: string, options: { recursive: boolean }): Promise<void>;
  readFile(file: string): Promise<string>;
  writeFile(file: string, data: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  readdir(dir: string): Promise<string[]>;
  rm(target: string, options: { force: boolean; recursive?: boolean }): Promise<void>;
}

const NODE_FS: McpCredentialFs = {
  mkdir: (dir, options) => fsPromises.mkdir(dir, options).then(() => undefined),
  readFile: (file) => fsPromises.readFile(file, 'utf8'),
  writeFile: (file, data) => fsPromises.writeFile(file, data, 'utf8'),
  rename: (from, to) => fsPromises.rename(from, to).then(() => undefined),
  readdir: (dir) => fsPromises.readdir(dir) as Promise<string[]>,
  rm: (target, options) => fsPromises.rm(target, options),
};

interface StoredFile {
  v: 1;
  key: string;
  payload: string;
}

export class FileBackedCredentialStore implements McpCredentialStore {
  private readonly dir: string;
  private readonly fs: McpCredentialFs;
  private readonly usesCustomFs: boolean;
  private readonly codec: McpSecretCodec;

  constructor(options: FileBackedCredentialStoreOptions) {
    this.dir = path.join(options.rootDir, 'auth');
    this.usesCustomFs = options.fsImpl !== undefined;
    this.fs = options.fsImpl ?? NODE_FS;
    this.codec = options.codec ?? createStrictMcpSecretCodec();
  }

  async get(key: string): Promise<unknown | undefined> {
    const file = await this.readFileForKey(key);
    if (file === undefined) return undefined;
    const json = this.codec.decrypt(file.payload);
    return JSON.parse(json) as unknown;
  }

  async set(key: string, value: unknown): Promise<void> {
    const serialized = JSON.stringify(value);
    const payload = this.codec.encrypt(serialized);
    if (this.codec !== PLAINTEXT_TEST_CODEC && (!payload || payload === serialized)) {
      throw new Error(
        'MCP OAuth credential codec refused to encrypt payload; aborting plaintext persistence.',
      );
    }
    const record: StoredFile = { v: 1, key, payload };
    const target = this.fileFor(key);
    if (!this.usesCustomFs) {
      await writeVaultFile(target, JSON.stringify(record));
      return;
    }
    await this.fs.mkdir(this.dir, { recursive: true });
    const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
    await this.fs.writeFile(temp, JSON.stringify(record));
    await this.fs.rename(temp, target);
  }

  async delete(key: string): Promise<void> {
    // 幂等：不存在也算成功（invalidate 的保守多删依赖此语义）。
    await this.fs.rm(this.fileFor(key), { force: true }).catch(() => undefined);
  }

  async list(prefix: string): Promise<string[]> {
    let names: string[];
    try {
      names = await this.fs.readdir(this.dir);
    } catch {
      return []; // 目录不存在 = 空（不是错误）
    }
    const keys: string[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      let parsed: StoredFile;
      try {
        const filePath = path.join(this.dir, name);
        if (!this.usesCustomFs) {
          const text = await readVaultFile(filePath);
          if (text === null) continue;
          parsed = JSON.parse(text) as StoredFile;
        } else {
          parsed = JSON.parse(await this.fs.readFile(filePath)) as StoredFile;
        }
      } catch {
        continue; // 损坏或非法符号链接文件：跳过枚举（get/delete 仍按精确 key 可达）
      }
      if (typeof parsed.key === 'string' && parsed.key.startsWith(prefix)) keys.push(parsed.key);
    }
    return keys;
  }

  private fileFor(key: string): string {
    const hash = createHash('sha256').update(key, 'utf8').digest('hex');
    return path.join(this.dir, `${hash}.json`);
  }

  private async readFileForKey(key: string): Promise<StoredFile | undefined> {
    const target = this.fileFor(key);
    let text: string;
    if (!this.usesCustomFs) {
      const stat = await assertSafeVaultFilePath(target, {
        allowMissing: true,
        checkParentDir: true,
      });
      if (stat === null) return undefined;
      text = await fsPromises.readFile(target, 'utf8');
    } else {
      try {
        text = await this.fs.readFile(target);
      } catch {
        return undefined; // 不存在 = undefined（store.get 合同）
      }
    }
    const parsed = JSON.parse(text) as StoredFile;
    if (parsed?.v !== 1 || typeof parsed.payload !== 'string') {
      throw new Error(`凭据文件损坏（v/payload 无效）：${target}`);
    }
    return parsed;
  }
}
