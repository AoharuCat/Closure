import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
const descendant = spawn(
  input.ffmpegPath,
  [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    '-re',
    '-f',
    'lavfi',
    '-i',
    'color=c=black:s=32x32:r=5',
    '-f',
    'null',
    '-',
  ],
  { windowsHide: true, stdio: 'ignore' },
);
writeFileSync(
  input.marker,
  JSON.stringify({ worker: process.pid, descendant: descendant.pid, env: process.env }),
);
setInterval(() => {}, 1000);
