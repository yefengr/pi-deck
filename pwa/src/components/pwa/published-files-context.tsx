import { createContext, useContext, type ReactNode } from "react";
import type { AttachmentPreview, FilePreview, PublishedFileDescriptor } from "@pi-air/protocol/session";
import type { FileReferenceSource, FileSource, FileSourceDescriptor } from "@/lib/pwa/file-source";
import type { FileTransferConsumer, FileTransferIntent } from "@/lib/pwa/file-transfer";

export type PublishedFileViewState = {
  intent?: FileTransferIntent;
  stage?: import("@/lib/pwa/file-transfer-types").FileTransferStage;
  phase: "idle" | "opening" | "manual" | "reading" | "ready" | "error";
  fileName?: string;
  mimeType?: string;
  byteLength?: number;
  receivedBytes: number;
  preview?: FilePreview;
  poster?: AttachmentPreview;
  /** 仅完整原件允许用作下载地址。 */
  url?: string;
  stream?: import('@/lib/pwa/file-playback').PlaybackState;
  sha256?: string;
  temporary?: boolean;
  text?: string;
  error?: string;
};
export type PublishedFilesView = {
  readonly scopeToken: object;
  canFetch: boolean;
  active: boolean;
  readonly activeKey?: string;
  readonly activeIntent?: FileTransferIntent;
  listen?: (file: PublishedFileDescriptor) => void;
  closePlayback?: (id: string) => void;
  playbackFailed?: (id: string, url: string) => void;
  download?: (file: FileSource, consumer?: FileTransferConsumer) => Promise<void>;
  handedOff?: (id: string, url: string) => void;
  releaseTemporary?: (id: string, url: string) => void;
  savedCopies?: (id: string) => string[];
  rememberPoster?: (id: string, scope: object, url: string, sha256: string | undefined, poster: AttachmentPreview) => void;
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
