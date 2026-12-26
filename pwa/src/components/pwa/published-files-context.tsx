import { createContext, useContext, type ReactNode } from "react";
import type { AttachmentPreview, FilePreview } from "@pi-deck/protocol/session";
import type { FileReferenceSource, FileSourceDescriptor } from "@/lib/pwa/file-source";
import type { FileTransferConsumer, FileTransferIntent } from "@/lib/pwa/file-transfer";

export type PublishedFileViewState = {
  phase: "idle" | "opening" | "manual" | "reading" | "ready" | "error";
  fileName?: string;
  mimeType?: string;
  byteLength?: number;
  receivedBytes: number;
  preview?: FilePreview;
  poster?: AttachmentPreview;
  url?: string;
  sha256?: string;
  text?: string;
  error?: string;
};
export type PublishedFilesView = {
  readonly scopeToken: object;
  canFetch: boolean;
  active: boolean;
  readonly activeKey?: string;
  readonly activeIntent?: FileTransferIntent;
  rememberPoster?: (id: string, scope: object, url: string, sha256: string, poster: AttachmentPreview) => void;
  getState: (id: string) => PublishedFileViewState | undefined;
  open: (descriptor: FileSourceDescriptor, intent: FileTransferIntent) => Promise<void>;
  retry?: (descriptor: FileSourceDescriptor, intent: "view" | "download") => Promise<void>;
  refreshReference?: (source: FileReferenceSource, intent: "view" | "download") => Promise<void>;
  touch?: (descriptor: FileSourceDescriptor) => void;
  cancel: (key?: string, consumer?: FileTransferConsumer) => void;
  pin: (id: string) => void;
  unpin: (id: string) => void;
  onReadingChange?: (reading: boolean) => void;
};
const FilesContext = createContext<PublishedFilesView | null>(null);
export function PublishedFilesProvider({ value, children }: { value: PublishedFilesView; children: ReactNode }) {
  return <FilesContext.Provider value={value}>{children}</FilesContext.Provider>;
}
export function usePublishedFilesView(): PublishedFilesView | null {
  return useContext(FilesContext);
}
