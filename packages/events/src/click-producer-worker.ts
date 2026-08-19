/**
 * Worker-thread entry point for the click producer. Nothing imports this module; it is
 * spawned by path from WorkerSink, which is why it must stay a leaf with no side effects
 * beyond the ones below.
 *
 * Everything here runs off the request thread. The ring buffer, the flush interval and the
 * drop-oldest policy all stay on the main thread, because those are backpressure decisions
 * and backpressure belongs where the events are produced. This side only encodes and sends,
 * which is the part that was measured holding the event loop for up to 20 ms at a time.
 */
import { Kafka, logLevel } from 'kafkajs';
import type { CompressionTypes, Producer } from 'kafkajs';
import { parentPort, workerData } from 'node:worker_threads';
import type { BufferedClick } from './click-sink';
import { toKafkaMessages } from './click-sink';
import { TOPICS } from './topics';

export interface ClickWorkerData {
  brokers: string[];
  clientId: string;
  compression: CompressionTypes;
  retries: number;
}

/** main -> worker */
export type ToWorker =
  | { type: 'batch'; id: number; batch: BufferedClick[] }
  | { type: 'stop' };

/** worker -> main */
export type FromWorker =
  | { type: 'ready' }
  | { type: 'sent'; id: number }
  | { type: 'failed'; id: number; message: string }
  | { type: 'fatal'; message: string };

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function run(): Promise<void> {
  const port = parentPort;
  if (port === null) {
    throw new Error('click-producer-worker must be spawned as a worker thread');
  }

  const config = workerData as ClickWorkerData;
  const kafka = new Kafka({
    clientId: config.clientId,
    brokers: config.brokers,
    logLevel: logLevel.ERROR,
    retry: { retries: config.retries },
  });

  const producer: Producer = kafka.producer({ allowAutoTopicCreation: false });

  try {
    await producer.connect();
  } catch (error) {
    // Not fatal, and deliberately so: the main thread must keep serving redirects whether
    // or not a broker is reachable. Sends will fail, the ring buffer will fill and discard
    // oldest-first, and links keep working. Same policy the in-process producer had.
    port.postMessage({ type: 'fatal', message: `connect failed: ${describe(error)}` });
  }

  port.postMessage({ type: 'ready' } satisfies FromWorker);

  port.on('message', (message: ToWorker) => {
    if (message.type === 'stop') {
      void producer
        .disconnect()
        .catch(() => undefined)
        .finally(() => {
          port.close();
        });
      return;
    }

    void (async (): Promise<void> => {
      try {
        await producer.send({
          topic: TOPICS.raw,
          acks: 1,
          compression: config.compression,
          messages: toKafkaMessages(message.batch),
        });
        port.postMessage({ type: 'sent', id: message.id } satisfies FromWorker);
      } catch (error) {
        port.postMessage({
          type: 'failed',
          id: message.id,
          message: describe(error),
        } satisfies FromWorker);
      }
    })();
  });
}

void run().catch((error: unknown) => {
  // Reaching here means the worker cannot function at all. Reporting it is better than
  // exiting silently, which would look to the main thread like a healthy but idle sink.
  parentPort?.postMessage({ type: 'fatal', message: describe(error) } satisfies FromWorker);
  process.exit(1);
});
