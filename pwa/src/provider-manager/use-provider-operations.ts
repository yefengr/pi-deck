import { useEffect, useEffectEvent, useRef, useState } from 'react';
import type { ProviderOperation, ProviderResult, ProviderSnapshot } from '@pi-deck/protocol/control';
import { useLabels } from './routes';

type Auth = Extract<ProviderResult, { authorization: unknown }>['authorization'];
type Execute = (op: ProviderOperation) => Promise<ProviderResult>;
const POLL_INTERVAL_MS = 2000;

// 取消必须绑定发起授权的控制通道，不能跟随页面后来选中的电脑。
function usePendingAuth(execute: Execute) {
  const pending = useRef<string | null>(null);
  const cancel = useRef<(() => void) | null>(null);
  function clear() {
    pending.current = null;
    cancel.current = null;
  }
  function stop() {
    cancel.current?.();
    clear();
  }
  const cleanup = useEffectEvent(stop);
  useEffect(() => () => cleanup(), []);
  return {
    start(flowId: string) {
      if (pending.current) return false;
      pending.current = flowId;
      cancel.current = () => {
        void execute({ kind: 'cancel', flowId }).catch(() => {});
      };
      return true;
    },
    current: () => pending.current,
    clear,
    stop,
  };
}

export function useProviderOperations(execute: Execute, onSaved: (op: ProviderOperation) => void) {
  const { text } = useLabels();
  const [snapshot, setSnapshot] = useState<ProviderSnapshot>();
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [auth, setAuth] = useState<Auth>();
  const flow = usePendingAuth(execute);
  function cancelAuthorization() {
    if (!flow.current()) return false;
    flow.stop();
    setAuth(undefined);
    setSaving(false);
    return true;
  }
  async function run(op: ProviderOperation) {
    if (op.kind === 'authorize' && !flow.start(op.flowId)) return;
    const flowId = 'flowId' in op ? op.flowId : undefined;
    if (flowId && flow.current() !== flowId) return;
    setSaving(true);
    setError('');
    try {
      const result = await execute(op);
      if (flowId && flow.current() !== flowId) return;
      if ('authorization' in result) {
        setAuth({ ...result.authorization });
        return;
      }
      if (flowId) flow.clear();
      setAuth(undefined);
      if ('error' in result) {
        setError(result.error);
        return;
      }
      if (!('snapshot' in result)) throw new Error();
      setSnapshot(result.snapshot);
      onSaved(op);
    } catch {
      if (flowId && flow.current() !== flowId) return;
      if (flowId) cancelAuthorization();
      setError(text('操作失败，请检查配置与连接后重试', 'Check the configuration and connection and retry.'));
    } finally {
      if (!flowId || !flow.current() || flow.current() === flowId) setSaving(false);
    }
  }
  const load = useEffectEvent(run);
  useEffect(() => {
    const timer = setTimeout(() => void load({ kind: 'read' }), 0);
    return () => clearTimeout(timer);
  }, []);
  useEffect(() => {
    if (!auth) return;
    const timer = setTimeout(() => void load({ kind: 'poll', flowId: auth.flowId }), POLL_INTERVAL_MS);
    return () => clearTimeout(timer);
  }, [auth]);
  return { snapshot, error, setError, saving, setSaving, auth, run, cancelAuthorization };
}
