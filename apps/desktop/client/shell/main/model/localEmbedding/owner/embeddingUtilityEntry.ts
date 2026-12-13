import { createWorkerEndpoint } from './worker';
import { createWorkerService, parseWorkerConfiguration } from './services';
import type { ParentPort } from 'electron';

const parent: ParentPort | undefined = process.parentPort;
const configuration = parseWorkerConfiguration(process.argv[2]);
if (!parent || configuration.kind !== 'embedding')
  throw new Error('Expected Electron utility parentPort');
const endpoint = createWorkerEndpoint(
  {
    async reply(message) {
      parent.postMessage(message);
    },
    observe(message) {
      parent.postMessage(message);
    },
    fault(error) {
      parent.postMessage({ kind: 'fault', message: String(error) });
    },
    // Endpoint closes only after the parent observed shutdown ack and returned commit-exit.
    close() {
      process.exitCode = 0;
      process.exit(0);
    },
  },
  createWorkerService(configuration, async (reason) => {
    // Never resolve worker-local termination proof. Rejecting records the cleanup
    // fact in this operation; Main retires the exact handle and retains the
    // physical operation until its correlated exit evidence arrives.
    throw reason;
  }),
);
parent.on('message', (event) => endpoint.receive(event.data));
