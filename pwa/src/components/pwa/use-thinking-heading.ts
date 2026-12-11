import { useEffect, useRef, useState } from "react";

export const THINKING_SUMMARY_WINDOW_MS = 120;

/** 只合并开头摘要的展示；正文与增量解析始终按原节奏推进。 */
export function useThinkingHeading(summary: string | undefined, streaming: boolean, epoch?: object): string | undefined {
  const [snapshot, setSnapshot] = useState({ epoch, streaming, summary });
  let current = snapshot;
  if (snapshot.epoch !== epoch || snapshot.streaming !== streaming) {
    current = { epoch, streaming, summary };
    setSnapshot(current);
  }
  const pending = useRef<string | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    return () => {
      clearTimeout(timer.current);
      timer.current = undefined;
      pending.current = undefined;
    };
  }, [epoch, streaming]);

  useEffect(() => {
    pending.current = summary;
    if (!streaming || !summary) {
      clearTimeout(timer.current);
      timer.current = undefined;
      return;
    }
    if (summary === current.summary || timer.current !== undefined) return;
    // 后续输入只替换窗口末端的值，不重启计时，连续输入也会有界提交。
    timer.current = setTimeout(() => {
      timer.current = undefined;
      setSnapshot(previous => ({ ...previous, summary: pending.current }));
    }, THINKING_SUMMARY_WINDOW_MS);
  }, [epoch, streaming, summary, current.summary]);

  return streaming && summary ? current.summary : summary;
}
