import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach } from 'vitest';
import type { RuntimeBuild } from '@closure/pi-runtime-host/model/localEmbedding/types';

export const targets: Array<Pick<RuntimeBuild, 'platform' | 'arch'>> = [
  { platform: 'win32', arch: 'x64' },
  { platform: 'win32', arch: 'arm64' },
  { platform: 'darwin', arch: 'x64' },
  { platform: 'darwin', arch: 'arm64' },
  { platform: 'linux', arch: 'x64' },
  { platform: 'linux', arch: 'arm64' },
];
export const entry = 'node_modules/@huggingface/transformers/dist/transformers.node.mjs';
const source = `// TEST-only JavaScript CPU carrier; synthetic .node/.dll/.so files are never imported.
export const observations={loads:[],disposals:0};
export const env={version:'4.3.2',backends:{onnx:{versions:{node:'1.31.1'}}},allowRemoteModels:true,allowLocalModels:false,useFSCache:true,useBrowserCache:true};
export const AutoConfig={from_pretrained:async()=>({model_type:'embedding_gemma2',vision_config:{},audio_config:{}})};
const processor=Object.assign(async()=>({input_ids:{dims:[1,3]}}),{tokenizer:()=>({input_ids:{dims:[1,3]}}),image_processor:{max_soft_tokens:280}});
export const AutoProcessor={from_pretrained:async()=>processor};
export const AutoModel={from_pretrained:async(_directory,options)=>{observations.loads.push(options);return Object.assign(async()=>({sentence_embedding:{dims:[1,768],tolist:()=>[Array.from({length:768},(_,i)=>i===0?1:0)]}}),{sessions:{model:{},vision_encoder:{}},dispose:async()=>{observations.disposals++}})}};
export class RawImage {constructor(data,width,height,channels){Object.assign(this,{data,width,height,channels})}}
`;
export function files(target: Pick<RuntimeBuild, 'platform' | 'arch'>): Map<string, string> {
  const { platform, arch } = target,
    label = platform + '/' + arch;
  const extension =
    platform === 'win32'
      ? 'onnxruntime.dll'
      : platform === 'darwin'
        ? 'libonnxruntime.1.31.1.dylib'
        : 'libonnxruntime.so.1';
  return new Map([
    [entry, source],
    [
      `node_modules/onnxruntime-node/bin/napi-v6/${platform}/${arch}/onnxruntime_binding.node`,
      'TEST native placeholder ' + label,
    ],
    [
      `node_modules/onnxruntime-node/bin/napi-v6/${platform}/${arch}/${extension}`,
      'TEST shared-library placeholder ' + label,
    ],
    [
      `node_modules/@img/sharp-${platform}-${arch}/lib/sharp-${platform}-${arch}-0.35.4.node`,
      'TEST Sharp placeholder ' + label,
    ],
    [
      'LICENSES/TEST-NOTICE.txt',
      'TEST fixture notice; no real native payload or redistribution qualification.',
    ],
  ]);
}
export const fixtureCatalogs = targets.map((target) =>
  Object.freeze({
    ...target,
    entry,
    missingArtifacts: Object.freeze([]),
    files: Object.freeze(
      [...files(target)].map(([path, contents]) =>
        Object.freeze({
          path,
          size: Buffer.byteLength(contents),
          sha256: createHash('sha256').update(contents).digest('hex'),
        }),
      ),
    ),
  }),
);
const runtimeRoots = new Set<string>();
afterEach(async () => {
  for (const root of runtimeRoots) {
    const resolved = path.resolve(root);
    if (
      path.dirname(resolved) !== path.resolve(tmpdir()) ||
      !path.basename(resolved).startsWith('TEST-cpu-target-')
    ) {
      throw new Error('Refusing cleanup outside this TEST fixture root');
    }
    await rm(resolved, { recursive: true, force: true });
    runtimeRoots.delete(root);
  }
});
export async function materialize(
  target: Pick<RuntimeBuild, 'platform' | 'arch'>,
): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'TEST-cpu-target-'));
  runtimeRoots.add(root); // Register before the first fallible materialization step.
  for (const [relative, contents] of files(target)) {
    const file = path.join(root, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, contents);
  }
  return root;
}
/** Simulates only the production dispatch inputs; it does not execute foreign native code. */
export async function withTarget<T>(
  target: { platform: string; arch: string },
  run: () => Promise<T> | T,
): Promise<T> {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!,
    arch = Object.getOwnPropertyDescriptor(process, 'arch')!;
  Object.defineProperty(process, 'platform', { ...platform, value: target.platform });
  Object.defineProperty(process, 'arch', { ...arch, value: target.arch });
  try {
    return await run();
  } finally {
    Object.defineProperty(process, 'platform', platform);
    Object.defineProperty(process, 'arch', arch);
  }
}
