import { parentPort } from 'node:worker_threads';
import { runParseJob, type ParseJob } from './parsePool.js';

/**
 * Index worker thread (src/indexer/parsePool.ts): reads and parses the files it is sent and posts the outcome back.
 * It never opens the database; the main thread is the only writer.
 */
parentPort?.on('message', (message: { id: number; job: ParseJob; wantContent: boolean }) => {
  void runParseJob(message.job, message.wantContent).then((outcome) => parentPort?.postMessage({ id: message.id, outcome }));
});
