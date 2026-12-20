import { closeSync, existsSync, openSync, readdirSync, readSync } from 'node:fs';
import path from 'node:path';
import { isAllowedQuickJsWasiExtensionSo } from './afterPackMacHelpers.mjs';

const NATIVE_BINARY_EXT_RE = /\.(?:node|dll|dylib|so|exe)$/i;
const HEADER_READ_BYTES = 4096;
const WASM_V1_MAGIC = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);

const PE_MACHINE_ARCH = {
  0x014c: 'ia32',
  0x01c0: 'armv7l',
  0x01c4: 'armv7l',
  0x8664: 'x64',
  0xaa64: 'arm64',
};
const ELF_MACHINE_ARCH = { 0x03: 'ia32', 0x28: 'armv7l', 0x3e: 'x64', 0xb7: 'arm64' };
const MACHO_CPUTYPE_ARCH = {
  0x00000007: 'ia32',
  0x0000000c: 'armv7l',
  0x01000007: 'x64',
  0x0100000c: 'arm64',
};
const EXPECTED_FORMATS_BY_PLATFORM = {
  win32: new Set(['pe']),
  darwin: new Set(['macho', 'macho-fat']),
  linux: new Set(['elf']),
};

function mapArch(table, code) {
  return table[code] ?? `unknown-0x${code.toString(16)}`;
}

function parsePeBuffer(buf, readAt) {
  if (buf.length < 64) return { format: 'pe', arches: [], error: 'Truncated PE DOS header' };
  const peOffset = buf.readUInt32LE(0x3c);
  if (peOffset < 4) return { format: 'pe', arches: [], error: `Invalid PE offset: ${peOffset}` };
  const peHeader =
    peOffset + 6 <= buf.length
      ? buf.subarray(peOffset, peOffset + 6)
      : typeof readAt === 'function'
        ? readAt(peOffset, 6)
        : null;
  if (!peHeader || peHeader.length < 6) {
    return { format: 'pe', arches: [], error: 'Truncated PE COFF header' };
  }
  if (peHeader[0] !== 0x50 || peHeader[1] !== 0x45 || peHeader[2] !== 0 || peHeader[3] !== 0) {
    return { format: 'pe', arches: [], error: 'Invalid PE signature' };
  }
  return { format: 'pe', arches: [mapArch(PE_MACHINE_ARCH, peHeader.readUInt16LE(4))] };
}

function parseElfBuffer(buf) {
  if (buf.length < 20) return { format: 'elf', arches: [], error: 'Truncated ELF header' };
  const eiData = buf[5];
  if (eiData !== 1 && eiData !== 2) {
    return { format: 'elf', arches: [], error: `Invalid ELF endianness byte: ${eiData}` };
  }
  const machine = eiData === 1 ? buf.readUInt16LE(18) : buf.readUInt16BE(18);
  return { format: 'elf', arches: [mapArch(ELF_MACHINE_ARCH, machine)] };
}

function parseMachoFatBuffer(buf, is64) {
  if (buf.length < 8) return { format: 'macho-fat', arches: [], error: 'Truncated fat header' };
  const nfatArch = buf.readUInt32BE(4);
  // Java .class files share 0xcafebabe magic; major version sits in bytes 6..7 (>= 45).
  if (nfatArch === 0 || nfatArch > 16) return { format: 'unknown', arches: [] };
  const entrySize = is64 ? 32 : 20;
  if (buf.length < 8 + nfatArch * entrySize) {
    return { format: 'macho-fat', arches: [], error: 'Truncated Mach-O fat arch table' };
  }
  const arches = [];
  for (let i = 0; i < nfatArch; i += 1) {
    const arch = mapArch(MACHO_CPUTYPE_ARCH, buf.readUInt32BE(8 + i * entrySize) >>> 0);
    if (!arches.includes(arch)) arches.push(arch);
  }
  return { format: 'macho-fat', arches };
}

/**
 * Inspect binary format and CPU architecture(s) directly from file header bytes.
 */
export function inspectBinaryBuffer(buf, readAt) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return { format: 'unknown', arches: [] };
  if (buf.length >= 8 && buf.subarray(0, 8).equals(WASM_V1_MAGIC)) {
    return { format: 'wasm', arches: ['wasm'] };
  }
  if (buf[0] === 0x4d && buf[1] === 0x5a) return parsePeBuffer(buf, readAt);
  if (buf.subarray(0, 4).equals(ELF_MAGIC)) return parseElfBuffer(buf);
  const magicBE = buf.readUInt32BE(0);
  if (magicBE === 0xcafebabe || magicBE === 0xcafebabf) {
    return parseMachoFatBuffer(buf, magicBE === 0xcafebabf);
  }
  if (magicBE === 0xfeedface || magicBE === 0xfeedfacf) {
    if (buf.length < 8) return { format: 'macho', arches: [], error: 'Truncated Mach-O header' };
    return { format: 'macho', arches: [mapArch(MACHO_CPUTYPE_ARCH, buf.readUInt32BE(4) >>> 0)] };
  }
  const magicLE = buf.readUInt32LE(0);
  if (magicLE === 0xfeedface || magicLE === 0xfeedfacf) {
    if (buf.length < 8) return { format: 'macho', arches: [], error: 'Truncated Mach-O header' };
    return { format: 'macho', arches: [mapArch(MACHO_CPUTYPE_ARCH, buf.readUInt32LE(4) >>> 0)] };
  }
  return { format: 'unknown', arches: [] };
}

/**
 * Read magic/header bytes from `filePath` and return `{ format, arches, error? }`.
 */
export function inspectBinaryFormatAndArch(filePath) {
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(HEADER_READ_BYTES);
    const bytesRead = readSync(fd, buf, 0, HEADER_READ_BYTES, 0);
    return inspectBinaryBuffer(buf.subarray(0, bytesRead), (offset, length) => {
      const target = Buffer.allocUnsafe(length);
      return target.subarray(0, readSync(fd, target, 0, length, offset));
    });
  } catch (err) {
    return {
      format: 'unknown',
      arches: [],
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function collectNativeFiles(rootDir) {
  if (!rootDir || !existsSync(rootDir)) return [];
  const results = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && NATIVE_BINARY_EXT_RE.test(entry.name)) {
        results.push(fullPath);
      }
    }
  }
  return results;
}

function inferExpectedUniversalSlice(relPosix) {
  if (/(?:^|\/)darwin-arm64(?:\/|\.node$)/.test(relPosix)) return 'arm64';
  if (/(?:^|\/)darwin-x64(?:\/|\.node$)/.test(relPosix)) return 'x64';
  return null;
}

/**
 * Validate native binary headers inside `unpackedRoot` and staged `resourcesDir` subtrees
 * against target `platform` and `arch`. Only `quickjs-wasi/extensions/*\/*.so` WASM v1
 * modules are whitelisted. Set `strictUnknown: true` to reject unrecognized headers.
 */
export function assertNativeBinariesMatchTargetArch({
  unpackedRoot,
  resourcesDir,
  platform,
  arch,
  strictUnknown = false,
}) {
  const expectedFormats = platform ? EXPECTED_FORMATS_BY_PLATFORM[platform] : null;
  if (!expectedFormats || !arch) return { checked: 0, violations: [] };

  const scanRoots = [];
  if (unpackedRoot && existsSync(unpackedRoot)) {
    scanRoots.push({ dir: unpackedRoot, isUnpacked: true, prefix: 'app.asar.unpacked' });
  }
  if (resourcesDir && existsSync(resourcesDir)) {
    for (const sub of ['agy-bridge', 'local-llama', 'local-embedding']) {
      const subDir = path.join(resourcesDir, sub);
      if (existsSync(subDir)) scanRoots.push({ dir: subDir, isUnpacked: false, prefix: sub });
    }
  }

  let checked = 0;
  const violations = [];
  for (const { dir, isUnpacked, prefix } of scanRoots) {
    for (const filePath of collectNativeFiles(dir)) {
      const relPosix = path.relative(dir, filePath).replace(/\\/g, '/');
      const displayPath = `${prefix}/${relPosix}`;
      const info = inspectBinaryFormatAndArch(filePath);
      checked += 1;

      if (info.format === 'wasm') {
        if (isUnpacked && isAllowedQuickJsWasiExtensionSo(filePath, relPosix)) continue;
        violations.push(`${displayPath}: unexpected WASM binary outside quickjs-wasi whitelist`);
        continue;
      }
      if (info.error) {
        violations.push(`${displayPath}: invalid ${info.format} header (${info.error})`);
        continue;
      }
      if (info.format === 'unknown') {
        if (strictUnknown) {
          violations.push(`${displayPath}: unrecognized native binary header`);
        }
        continue;
      }
      if (!expectedFormats.has(info.format)) {
        violations.push(
          `${displayPath}: expected ${[...expectedFormats].join('/')} for ${platform}, found ${info.format} (${info.arches.join(',') || 'none'})`,
        );
        continue;
      }
      if (arch === 'universal') {
        const sliceHint = inferExpectedUniversalSlice(relPosix);
        if (sliceHint && !info.arches.includes(sliceHint)) {
          violations.push(
            `${displayPath}: expected ${sliceHint} slice in universal binary, found [${info.arches.join(', ')}]`,
          );
        } else if (!info.arches.some((a) => a === 'arm64' || a === 'x64')) {
          violations.push(
            `${displayPath}: expected arm64/x64 slice for universal build, found [${info.arches.join(', ')}]`,
          );
        }
      } else if (!info.arches.includes(arch)) {
        violations.push(
          `${displayPath}: expected arch ${arch}, found ${info.format} [${info.arches.join(', ')}]`,
        );
      }
    }
  }

  if (violations.length > 0) {
    violations.sort();
    throw new Error(
      `[binaryArchInspect] Native binary architecture mismatch (${platform}-${arch}, ${violations.length}):\n` +
        violations.map((v) => `  - ${v}`).join('\n'),
    );
  }
  return { checked, violations };
}
