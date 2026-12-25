import { lstatSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type { PiNativeSettingSource } from '@closure/shared-contracts';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { readNativeConsumedFile } from '../fs/nativeConsumedFiles';
import { deriveSettingId, parseSettingMd } from './settingMd';

/** Complete bounded settings inventory; absence is factual only for this exact original capture. */
export function captureNativeSettingSources(projectPath: string): readonly PiNativeSettingSource[] {
  const result: PiNativeSettingSource[] = [];
  const ids = new Set<string>();
  let total = 0;
  const visit = (directory: string, depth: number) => {
    assertWithinProject(projectPath, directory);
    if (depth > 16) throw new Error('native-setting-source-depth-unsupported');
    let stat: ReturnType<typeof lstatSync>;
    try {
      // sync-fs-allow: moved-security-guard
      stat = lstatSync(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && depth === 0) return;
      throw error;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new Error('native-setting-source-directory-unsupported');
    // sync-fs-allow: moved-security-guard
    for (const name of readdirSync(directory).sort()) {
      const filePath = path.join(directory, name);
      assertWithinProject(projectPath, filePath);
      // sync-fs-allow: moved-security-guard
      const child = lstatSync(filePath);
      if (child.isSymbolicLink()) throw new Error('native-setting-source-link-unsupported');
      if (child.isDirectory()) {
        visit(filePath, depth + 1);
        continue;
      }
      if (!name.toLowerCase().endsWith('.md')) continue;
      if (result.length >= 4096) throw new Error('native-setting-source-window-unsupported');
      const read = readNativeConsumedFile(filePath, projectPath);
      if (read.bytes === null) throw new Error('native-setting-source-disappeared');
      total += read.bytes.length;
      if (total > 64 * 1024 * 1024) throw new Error('native-setting-source-window-unsupported');
      const settingId = deriveSettingId(
        name,
        parseSettingMd(read.bytes.toString('utf8')).frontmatter,
      );
      if (!settingId || ids.has(settingId))
        throw new Error('native-setting-source-identity-ambiguous');
      ids.add(settingId);
      result.push({
        settingId,
        relativePath: path.relative(projectPath, filePath).replace(/\\/g, '/'),
        source: read.source,
      });
    }
  };
  visit(path.join(projectPath, 'settings'), 0);
  return result;
}
