import { expect, it } from 'vitest';
import { RuntimeBroker } from '@closure/pi-runtime-host/model/localEmbedding/owner/broker';
import { GTE_GRAPH_BYTES } from '@closure/pi-runtime-host/model/localEmbedding/owner/rerankProxy';
import { MAX_RETAINED_RGB_BYTES } from '@closure/pi-runtime-host/model/localEmbedding/recipe';
import {
  routeOf,
  type OwnedTransport,
  type TransportEvent,
  type WorkMessage,
} from '@closure/pi-runtime-host/model/localEmbedding/owner/protocol';

function carrier() {
  let listener!: (event: TransportEvent) => void;
  const messages: WorkMessage[] = [];
  let retirements = 0;
  const transport: OwnedTransport = {
    send(message) {
      if (message.kind === 'request') messages.push(message);
    },
    listen(next) {
      listener = next;
      return () => {};
    },
    retire() {
      retirements++;
    },
  };
  return {
    broker: new RuntimeBroker(transport, 1),
    messages,
    get retirements() {
      return retirements;
    },
    ack(index: number, value: unknown) {
      listener({
        kind: 'message',
        value: { ...routeOf(messages[index]!), kind: 'settled', outcome: { ok: true, value } },
      });
    },
    exit() {
      listener({ kind: 'exit', evidence: { code: 1, signal: null } });
    },
  };
}
it('charges the actual fixed 340858200-byte GTE graph through session life without enlarging the existing RGB budget', async () => {
  expect(GTE_GRAPH_BYTES).toBe(340858200);
  expect(GTE_GRAPH_BYTES).toBeGreaterThan(MAX_RETAINED_RGB_BYTES);
  const c = carrier();
  const load = c.broker.request('rerank-load', null, undefined, GTE_GRAPH_BYTES);
  expect(c.broker.evidence.retainedBytes).toBe(GTE_GRAPH_BYTES);
  c.ack(0, {});
  await load;
  expect(c.broker.evidence).toMatchObject({ inflight: 0, retainedBytes: GTE_GRAPH_BYTES });
  await expect(
    c.broker.request('rerank-load', null, undefined, GTE_GRAPH_BYTES),
  ).rejects.toMatchObject({ code: 'invalid-input' });
  const rgb = c.broker.request('infer', [], undefined, MAX_RETAINED_RGB_BYTES);
  expect(c.broker.evidence.retainedBytes).toBe(GTE_GRAPH_BYTES + MAX_RETAINED_RGB_BYTES);
  await expect(c.broker.request('infer', [], undefined, 1)).rejects.toMatchObject({
    code: 'invalid-input',
  });
  c.ack(1, []);
  await rgb;
  expect(c.broker.evidence.retainedBytes).toBe(GTE_GRAPH_BYTES);
  const dispose = c.broker.request('rerank-dispose', { sessionId: 'TEST-broker-lease' });
  c.ack(2, null);
  await dispose;
  expect(c.broker.evidence.retainedBytes).toBe(0);
  expect(c.retirements).toBe(0);
});
it('keeps actual-size graph accounting after native cancellation and late ack until the retained transport positively exits', async () => {
  const c = carrier(),
    abort = new AbortController();
  const load = c.broker.request('rerank-load', null, abort.signal, GTE_GRAPH_BYTES);
  void load.catch(() => {});
  abort.abort(new Error('TEST native cancellation'));
  expect(c.retirements).toBe(1);
  c.ack(0, {});
  expect(c.broker.evidence).toMatchObject({ inflight: 1, retainedBytes: GTE_GRAPH_BYTES });
  let settled = false;
  void load.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await Promise.resolve();
  expect(settled).toBe(false);
  c.exit();
  await expect(load).rejects.toMatchObject({ code: 'fresh-process-required' });
  expect(c.broker.evidence.retainedBytes).toBe(0);
});
