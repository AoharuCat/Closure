// exactPng.mjs 的最小类型声明：typecheck（tsc）不经过 vitest 的 esbuild 链，直接
// 吃 .mjs 需要 .d.mts 配对；运行时（vitest/esbuild）本文件不参与。
/** 按精确字节长度构造合法 PNG（CRC/像素/过滤行全法），length 必须可由维度搜索命中。 */
export declare function exactPng(length: number): Buffer;
/** 校验 PNG 签名/块 CRC/像素形状/过滤行（真读解压，不做字节巧合）；非法即 throw，合法返回形状摘要。 */
export declare function validatePng(png: Buffer): {
  width: number;
  height: number;
  channels: number;
  decodedPixelBytes: number;
  validChunksAndPixels: true;
  byteLength: number;
};
