/**
 * The worker half of `bench/click-flush.mjs --worker`. Owns the Kafka producer, so every
 * millisecond kafkajs spends encoding a record batch is spent on this thread rather than
 * the one serving redirects.
 *
 * Receives already-batched arrays: the ring buffer, its drop-oldest policy and the flush
 * interval stay on the main thread, which is where the backpressure decision belongs.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { Kafka, CompressionTypes, logLevel } from 'kafkajs';

const kafka = new Kafka({
  clientId: 'shortly-flush-bench-worker',
  brokers: workerData.brokers,
  logLevel: logLevel.ERROR,
});

const producer = kafka.producer({ allowAutoTopicCreation: false });
await producer.connect();
parentPort.postMessage({ type: 'ready' });

parentPort.on('message', async (message) => {
  if (message.type === 'batch') {
    await producer.send({
      topic: workerData.topic,
      acks: 1,
      compression: CompressionTypes.None,
      messages: message.messages,
    });
    parentPort.postMessage({ type: 'sent', id: message.id, count: message.messages.length });
    return;
  }

  if (message.type === 'stop') {
    await producer.disconnect();
    parentPort.postMessage({ type: 'stopped' });
  }
});
