// Owned stdio framing fixture; no auth, provider, HTTP or native effects.
import readline from 'node:readline';
const scenario = process.argv[2];
const send = (frame) => process.stdout.write(JSON.stringify(frame) + '\n');
readline
  .createInterface({ input: process.stdin })
  .on('line', (line) => {
    if (Buffer.byteLength(line) > 20 * 1024 * 1024) throw new Error('Owned input bound');
    const frame = JSON.parse(line);
    if (frame.method !== 'turn/start') throw new Error('Owned turn only');
    const content = structuredClone(frame.params.input);
    if (scenario === 'wrong-image') content[1].url = content[1].url.replace('base64,A', 'base64,B');
    const echo = (method) => ({
      method,
      params: {
        threadId: 'thread',
        turnId: 'turn',
        item: { id: 'user-item', type: 'userMessage', content },
      },
    });
    send({ method: 'turn/started', params: { threadId: 'thread', turn: { id: 'turn' } } });
    if (scenario === 'cancel' || scenario === 'timeout') {
      setTimeout(() => {
        send({ id: frame.id, result: { turn: { id: 'turn' } } });
        send(echo('item/started'));
      }, 50);
      return;
    }
    send(echo('item/started'));
    send({ id: frame.id, result: { turn: { id: 'turn' } } });
    send(echo('item/completed'));
    send({
      method: 'turn/completed',
      params: { threadId: 'thread', turn: { id: 'turn', status: 'completed' } },
    });
    if (scenario === 'late') setTimeout(() => send(echo('item/started')), 10);
  })
  .on('close', () => process.exit(0));
