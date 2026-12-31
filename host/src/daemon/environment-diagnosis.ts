import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { environmentResult, type EnvironmentQuery, type EnvironmentReport } from '../environment-ipc.js';
import { ENVIRONMENT_READY_MS } from '../lifecycle-timeouts.js';
import { AirError } from './store-types.js';
import { parseWorkerMessage, sendToWorker } from './supervisor-ipc.js';
import { deferred, spawnWorker, terminateWorker, terminationFailure, withTimeout } from './supervisor-process.js';

const LIVE_QUERY_MS = 3_000;
export type DiagnosisTarget = Pick<EnvironmentQuery, 'cwd' | 'dev' | 'ino'>;

/** 本机一次性只读请求，不占用会话任务队列。独立对照进程只有采集与诊断，不创建会话。 */
export async function diagnose(target: DiagnosisTarget, name: string, signal: AbortSignal,
  source: { child: ChildProcess; sessionId: string } | { entry: string; env: NodeJS.ProcessEnv }) {
  if (signal.aborted) throw new AirError('shutting_down');
  const live = 'child' in source;
  const child = live ? source.child : spawnWorker(source.entry, target.cwd, source.env);
  const { cwd, dev, ino } = target;
  const id = randomUUID();
  const result = deferred<EnvironmentReport>();
  const fail = () => result.reject(new AirError('worker_unavailable'));
  let disposed = false;
  const receive = (raw: unknown) => {
    if (live) {
      const message = environmentResult.safeParse(raw);
      if (message.success && message.data.id === id) result.resolve(message.data.result);
      return;
    }
    const message = parseWorkerMessage(raw);
    if (message?.type === 'environment_result' && message.id === id) result.resolve(message.result);
    if (message?.type === 'failed') result.reject(new AirError(message.code));
    if (message?.type === 'disposed') disposed = true;
  };
  child.on('message', receive).once('exit', fail).once('error', fail);
  signal.addEventListener('abort', fail, { once: true });
  try {
    if (!sendToWorker(child, { type: 'environment_query', id, name, cwd, dev, ino,
      ...(live ? { sessionId: source.sessionId } : {}) }, fail)) fail();
    return await withTimeout(result.promise, live ? LIVE_QUERY_MS : ENVIRONMENT_READY_MS);
  } finally {
    signal.removeEventListener('abort', fail);
    try {
      if (!live && child.pid !== undefined) {
        const outcome = await terminateWorker({ child, pid: child.pid, timeoutMs: 5_000, isDisposed: () => disposed });
        if (terminationFailure(outcome)) throw new AirError('diagnosis_cleanup_unconfirmed');
      }
    } finally {
      child.off('message', receive).off('exit', fail).off('error', fail);
    }
  }
}
