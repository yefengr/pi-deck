import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { blankPushStatus, PushController, type PushInputs } from "./push-controller";
import { pushSupported } from "./push-registration";

export function usePushNotifications({ ownerId, devices, getControlClient, deviceReads }: PushInputs) {
  const [supported] = useState(pushSupported);
  const [status, setStatus] = useState(() => blankPushStatus(supported));
  const controller = useRef<PushController | null>(null);
  const latest = useRef<PushInputs>({ ownerId, devices, getControlClient, deviceReads });
  useLayoutEffect(() => {
    const input = { ownerId, devices, getControlClient, deviceReads };
    latest.current = input;
    controller.current?.update(input);
  }, [ownerId, devices, getControlClient, deviceReads]);
  useEffect(() => {
    if (!supported) return;
    const current = new PushController(latest.current, setStatus);
    controller.current = current;
    return () => { current.stop(); controller.current = null; };
  }, [supported, ownerId]);
  const setEnabled = useCallback((enabled: boolean) => { controller.current?.setEnabled(enabled); }, []);
  const continueSetup = useCallback(() => { controller.current?.continueSetup(); }, []);
  return { ...status, setEnabled, continueSetup };
}
