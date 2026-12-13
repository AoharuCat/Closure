import { createWorkerEndpoint } from './worker';
import { createWorkerService, parseWorkerConfiguration } from './services';

const configuration = parseWorkerConfiguration(process.argv[2]);
if (configuration.kind !== 'ort-component' || !process.send)
  throw new Error('Expected owned Node component IPC');
const send = process.send.bind(process);
const endpoint = createWorkerEndpoint(
  {
    reply: (message) =>
      new Promise<void>((resolve, reject) => {
        send(message, (error: Error | null) => {
          if (error) reject(error);
          else resolve();
        });
      }),
    observe(message) {
      throw new Error('Component worker cannot observe ' + message.observation);
    },
    fault(error) {
      send({ kind: 'fault', message: String(error) });
    },
    close() {
      process.disconnect();
    },
  },
  createWorkerService(configuration),
);
process.on('message', (value) => endpoint.receive(value));
