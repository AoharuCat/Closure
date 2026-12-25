import { describe, expect, it } from 'vitest';
import { vulkanPrecheckStatusSchema } from '@closure/shared-contracts';
import {
  checkLinuxVulkanPrecheck,
  DEFAULT_LINUX_LIBVULKAN_PATHS,
  DEFAULT_LINUX_VULKAN_ICD_DIRS,
} from '@closure/media-research/imageStudio/linuxVulkanPrecheck';

function makeFsMocks(
  files: ReadonlySet<string>,
  dirs: Readonly<Record<string, readonly string[]>> = {},
  unreadable?: ReadonlySet<string>,
) {
  return {
    readdirSync: (dirPath: string) => {
      if (!(dirPath in dirs)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return dirs[dirPath]!;
    },
    statSync: (filePath: string) => {
      if (filePath in dirs) return { isFile: () => false };
      if (!files.has(filePath)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return { isFile: () => true };
    },
    accessSync: (filePath: string) => {
      if (unreadable?.has(filePath) || !files.has(filePath)) {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      }
    },
  };
}

describe('linuxVulkanPrecheck (pure read-only Linux Vulkan availability check)', () => {
  it('returns { available: true, skipped: true } on non-Linux platforms without touching FS', () => {
    const boom = () => {
      throw new Error('FS should never be touched on non-Linux');
    };
    for (const platform of ['win32', 'darwin'] as const) {
      const result = checkLinuxVulkanPrecheck({
        platform,
        readdirSync: boom,
        statSync: boom,
        accessSync: boom,
      });
      expect(result).toEqual({ available: true, skipped: true });
      expect(vulkanPrecheckStatusSchema.safeParse(result).success).toBe(true);
    }
  });

  it('detects available Vulkan from /usr/share/vulkan/icd.d/*.json and x86_64 libvulkan.so.1', () => {
    const icd = '/usr/share/vulkan/icd.d/radeon_icd.x86_64.json';
    const lib = '/usr/lib/x86_64-linux-gnu/libvulkan.so.1';
    const result = checkLinuxVulkanPrecheck({
      platform: 'linux',
      env: {},
      ...makeFsMocks(new Set([icd, lib]), {
        '/usr/share/vulkan/icd.d': ['radeon_icd.x86_64.json', 'README.txt'],
      }),
    });
    expect(result).toEqual({
      available: true,
      skipped: false,
      icdFiles: [icd],
      hasLibVulkan: true,
      libVulkanPath: lib,
    });
    expect(result.reasonCode).toBeUndefined();
    expect(vulkanPrecheckStatusSchema.safeParse(result).success).toBe(true);
  });

  it('detects /etc/vulkan/icd.d/*.json and aarch64 libvulkan.so.1', () => {
    const icd = '/etc/vulkan/icd.d/nvidia_icd.json';
    const lib = '/usr/lib/aarch64-linux-gnu/libvulkan.so.1';
    const result = checkLinuxVulkanPrecheck({
      platform: 'linux',
      env: {},
      ...makeFsMocks(new Set([icd, lib]), {
        '/etc/vulkan/icd.d': ['nvidia_icd.json'],
      }),
    });
    expect(result.available).toBe(true);
    expect(result.icdFiles).toEqual([icd]);
    expect(result.hasLibVulkan).toBe(true);
    expect(result.libVulkanPath).toBe(lib);
  });

  it('parses colon-separated VK_DRIVER_FILES and VK_ICD_FILENAMES, ignoring missing/unreadable/dirs and deduplicating', () => {
    const icdA = '/opt/gpu/icd-a.json';
    const icdB = '/opt/gpu/icd-b.json';
    const unreadable = '/opt/gpu/secret.json';
    const lib = '/custom/vulkan/lib/libvulkan.so.1';
    const result = checkLinuxVulkanPrecheck({
      platform: 'linux',
      env: {
        VK_DRIVER_FILES: `${icdA}:/opt/gpu/missing.json::${unreadable}`,
        VK_ICD_FILENAMES: `${icdA}:${icdB}:/opt/gpu/dir-not-file`,
        LD_LIBRARY_PATH: '/custom/vulkan/lib:/other/lib',
      },
      ...makeFsMocks(
        new Set([icdA, icdB, unreadable, lib]),
        { '/opt/gpu/dir-not-file': [] },
        new Set([unreadable]),
      ),
    });
    expect(result.available).toBe(true);
    expect(result.icdFiles).toEqual([icdA, icdB]);
    expect(result.hasLibVulkan).toBe(true);
    expect(result.libVulkanPath).toBe(lib);
  });

  it('reports reasonCode=missing_icd when libvulkan.so.1 exists but no readable ICD manifests exist', () => {
    const lib = DEFAULT_LINUX_LIBVULKAN_PATHS[0]!;
    const result = checkLinuxVulkanPrecheck({
      platform: 'linux',
      env: {},
      ...makeFsMocks(new Set([lib]), {
        [DEFAULT_LINUX_VULKAN_ICD_DIRS[0]!]: [],
      }),
    });
    expect(result.available).toBe(false);
    expect(result.hasLibVulkan).toBe(true);
    expect(result.icdFiles).toEqual([]);
    expect(result.reasonCode).toBe('missing_icd');
    expect(vulkanPrecheckStatusSchema.safeParse(result).success).toBe(true);
  });

  it('reports reasonCode=missing_libvulkan when ICD exists but libvulkan.so.1 is missing', () => {
    const icd = '/usr/share/vulkan/icd.d/intel_icd.x86_64.json';
    const result = checkLinuxVulkanPrecheck({
      platform: 'linux',
      env: {},
      ...makeFsMocks(new Set([icd]), {
        '/usr/share/vulkan/icd.d': ['intel_icd.x86_64.json'],
      }),
    });
    expect(result.available).toBe(false);
    expect(result.hasLibVulkan).toBe(false);
    expect(result.libVulkanPath).toBeNull();
    expect(result.icdFiles).toEqual([icd]);
    expect(result.reasonCode).toBe('missing_libvulkan');
    expect(vulkanPrecheckStatusSchema.safeParse(result).success).toBe(true);
  });

  it('reports reasonCode=missing_both when neither ICD manifests nor libvulkan.so.1 are present', () => {
    const result = checkLinuxVulkanPrecheck({
      platform: 'linux',
      env: {},
      ...makeFsMocks(new Set()),
    });
    expect(result.available).toBe(false);
    expect(result.hasLibVulkan).toBe(false);
    expect(result.icdFiles).toEqual([]);
    expect(result.reasonCode).toBe('missing_both');
    expect(vulkanPrecheckStatusSchema.safeParse(result).success).toBe(true);
  });
});
