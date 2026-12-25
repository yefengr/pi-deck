import { useEffect, useMemo, useState } from "react";
import type { ComposerAttachmentItem } from "@/components/pwa/attachment-cards";
import type { Messages } from "@/lib/i18n";
import { ColdAttachmentDraft } from "./cold-attachment-draft";
import type { AttachmentComposerIssue } from "./attachment-composer";

export function useColdAttachmentDraft(t: Messages["attachments"]) {
  const [items, setItems] = useState<readonly ComposerAttachmentItem[]>([]);
  const [draft] = useState(() => {
    const source = new ColdAttachmentDraft(() => setItems(source.items()));
    return source;
  });
  const [issue, setIssue] = useState<AttachmentComposerIssue | null>(null);
  useEffect(() => () => { draft.clear(); }, [draft]);
  const actions = useMemo(() => ({
    getFiles: () => draft.getFiles(),
    getVersion: () => draft.version,
    addFiles(files: readonly File[]) {
      const result = draft.addFiles(files);
      setIssue(result);
      if (!result) setItems(draft.items());
      return result;
    },
    remove(id: string) { draft.remove(id); setIssue(null); setItems(draft.items()); },
    clear() { draft.clear(); setIssue(null); setItems(draft.items()); },
  }), [draft]);
  const text = issue ? ({ too_many: t.tooMany, too_large: t.tooLarge, total_too_large: t.totalTooLarge, invalid_file: t.invalidFile } as Partial<Record<AttachmentComposerIssue, string>>)[issue] ?? null : null;
  const notice = useMemo(() => text ? { text, tone: "neutral" as const, busy: false, transitionKey: `attachment:${issue}` } : null, [text, issue]);
  return { items, notice, ...actions };
}
