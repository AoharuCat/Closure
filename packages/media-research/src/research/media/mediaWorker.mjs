// Standalone OS process. The host owns its lifetime, environment, input and output directory.
import { spawn } from 'node:child_process';
import { readFile, writeFile, stat } from 'node:fs/promises';
import path from 'node:path';

const input = [];
for await (const chunk of process.stdin) input.push(chunk);
const request = JSON.parse(Buffer.concat(input).toString('utf8'));
const { ffmpegPath, ffprobePath, source, outputDir } = request;
const MAX_CAPTURE = 4 * 1024 * 1024;
const INPUT_FORMATS = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm';
console.log = (...args) => process.stderr.write(args.join(' ') + '\n');

async function command(executable, args) {
  return await new Promise((resolve, reject) => {
    const child = spawn(executable, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout = [],
      stderr = [];
    let bytes = 0;
    let overflow = false;
    let killEscalationTimer;
    const clearEscalation = () => {
      if (killEscalationTimer) {
        clearTimeout(killEscalationTimer);
        killEscalationTimer = undefined;
      }
    };
    const capture = (target) => (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_CAPTURE) {
        if (!overflow) {
          overflow = true;
          try {
            child.kill('SIGTERM');
          } catch {
            /* ignore */
          }
          killEscalationTimer = setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {
              /* ignore */
            }
          }, 1500);
          killEscalationTimer.unref?.();
        }
        return;
      }
      target.push(chunk);
    };
    child.stdout.on('data', capture(stdout));
    child.stderr.on('data', capture(stderr));
    child.on('error', (err) => {
      clearEscalation();
      reject(err);
    });
    child.on('close', (code) => {
      clearEscalation();
      const err = Buffer.concat(stderr).toString('utf8');
      if (overflow) reject(new Error('media-command-output-limit'));
      else if (code !== 0)
        reject(new Error('media-command-failed:' + code + ':' + err.slice(-3000)));
      else resolve({ stdout: Buffer.concat(stdout).toString('utf8'), stderr: err });
    });
  });
}

async function run() {
  if (request.op === 'probe') {
    const result = await command(ffprobePath, [
      '-v',
      'error',
      '-protocol_whitelist',
      'file,pipe',
      '-format_whitelist',
      INPUT_FORMATS,
      '-show_format',
      '-show_streams',
      '-of',
      'json',
      source,
    ]);
    return JSON.parse(result.stdout);
  }
  if (request.op === 'frames') {
    const frames = [];
    let producedBytes = 0;
    for (let index = 0; index < request.timesMs.length; index++) {
      const timeMs = request.timesMs[index];
      const absoluteSeconds = request.clockOriginSeconds + timeMs / 1000;
      const imagePath = path.join(outputDir, 'frame-' + index + '.png');
      // Decode from the original clock; no seek/fps estimate is used as evidence.
      const filters = ['select=gte(t\\,' + absoluteSeconds.toFixed(6) + ')', 'showinfo'];
      if (request.crop)
        filters.push(
          'crop=' +
            [request.crop.width, request.crop.height, request.crop.x, request.crop.y].join(':') +
            ':exact=1',
        );
      const result = await command(ffmpegPath, [
        '-hide_banner',
        '-nostdin',
        '-loglevel',
        'info',
        '-y',
        '-copyts',
        '-protocol_whitelist',
        'file,pipe',
        '-format_whitelist',
        INPUT_FORMATS,
        '-i',
        source,
        '-map',
        '0:v:0',
        '-an',
        '-sn',
        '-vf',
        filters.join(','),
        '-frames:v',
        '1',
        '-fps_mode',
        'passthrough',
        '-fs',
        String(request.maxOutputBytes - producedBytes + 1),
        '-update',
        '1',
        imagePath,
      ]);
      const pts = /\bn:\s*0\s+pts:\s*[-\d]+\s+pts_time:([\d.eE+-]+)/.exec(result.stderr);
      if (!pts || !Number.isFinite(Number(pts[1])))
        throw new Error('decoded-frame-pts-unavailable');
      if (request.crop) {
        const decoded = /\bn:\s*0\b[^\n]*\bs:(\d+)x(\d+)/.exec(result.stderr);
        if (!decoded) throw new Error('decoded-frame-dimensions-unavailable');
        if (
          request.crop.x + request.crop.width > Number(decoded[1]) ||
          request.crop.y + request.crop.height > Number(decoded[2])
        )
          throw new Error('media-crop-outside-decoded-frame');
      }
      producedBytes += (await stat(imagePath)).size;
      if (producedBytes > request.maxOutputBytes) throw new Error('media-frame-output-byte-limit');
      const image = await readFile(imagePath);
      if (image.length < 24 || image.toString('hex', 0, 8) !== '89504e470d0a1a0a')
        throw new Error('invalid-decoded-png');
      frames.push({
        imagePath,
        requestedMs: timeMs,
        actualMs: Math.round(Number(pts[1]) * 1000 - request.clockOriginSeconds * 1000),
        decodedPtsSeconds: Number(pts[1]),
        width: image.readUInt32BE(16),
        height: image.readUInt32BE(20),
      });
    }
    return { frames };
  }
  if (request.op === 'subtitle') {
    const target = path.join(outputDir, 'embedded-' + request.streamIndex + '.srt');
    await command(ffmpegPath, [
      '-hide_banner',
      '-nostdin',
      '-loglevel',
      'error',
      '-y',
      '-protocol_whitelist',
      'file,pipe',
      '-format_whitelist',
      INPUT_FORMATS,
      '-i',
      source,
      '-map',
      '0:' + request.streamIndex,
      '-fs',
      String(request.maxSubtitleBytes + 1),
      '-f',
      'srt',
      target,
    ]);
    if ((await stat(target)).size > request.maxSubtitleBytes)
      throw new Error('embedded-subtitle-byte-limit');
    return { subtitlePath: target };
  }
  if (request.op === 'overview') {
    // Public, pinned package API only. No URL, transcriptFile, OCR or ASR configuration.
    const { version } = JSON.parse(
      await readFile(new URL(import.meta.resolve('dsh-video-storyboard/package.json')), 'utf8'),
    );
    if (!/^0\.10\.\d+$/.test(String(version)))
      throw new Error('unsupported-dsh-version:' + version);
    const { runStoryboard } = await import('dsh-video-storyboard/pipeline');
    const result = await runStoryboard({
      input: source,
      from: request.range.startMs / 1000,
      to: request.range.endMs / 1000,
      maxFrames: request.maxFrames,
      maxSheets: 1,
      frameConcurrency: 1,
      budget: 640_000,
      maxCanvasSide: 1000,
      strategy: 'standard',
      transcript: 'off',
      ocr: false,
      hostAsr: null,
      audioStrip: false,
      cache: false,
      ffmpegPath,
      ffprobePath,
    });
    if (!result.sheets?.length || !result.sheets[0].png)
      throw new Error('dsh-overview-image-missing');
    if (result.sheets[0].png.length > request.maxOutputBytes)
      throw new Error('media-overview-output-byte-limit');
    const imagePath = path.join(outputDir, 'overview.png');
    await writeFile(imagePath, result.sheets[0].png);
    const { sheets, ...metadata } = result;
    return {
      imagePath,
      provenance: {
        packageVersion: version,
        ...metadata,
        sheets: sheets.map(({ png: _png, buffer: _buffer, ...sheet }) => sheet),
        limitation:
          'Representative cells and their seek/fps times are approximate, not decoded PTS or full motion coverage.',
      },
    };
  }
  throw new Error('unsupported-media-operation');
}

try {
  process.stdout.write(JSON.stringify({ ok: true, value: await run() }));
} catch (error) {
  process.stdout.write(JSON.stringify({ ok: false, error: String(error?.message ?? error) }));
  process.exitCode = 1;
}
