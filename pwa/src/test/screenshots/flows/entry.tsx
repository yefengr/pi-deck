import { createRoot } from "react-dom/client";
import "@mantine/core/styles.css";
import "@mantine/notifications/styles.css";
import "@/app/globals.css";
import { PwaApp } from "@/components/pwa/pwa-app";
import { PwaAppShell } from "@/components/pwa/pwa-app-shell";
import { PwaInstallProvider } from "@/components/pwa/pwa-install";
import { PwaUiProvider } from "@/components/pwa/pwa-ui-provider";
import { setLanguagePreference } from "@/lib/i18n";
import { DEFAULT_RELAY_META_NAME, readDefaultRelayUrl } from "@/lib/pwa/runtime-config";
import { APPEARANCE_STORAGE_KEY } from "@/lib/ui/appearance";
import { installHairlineDetection } from "@/lib/ui/hairline";
import { applyStoredTextSize, installSystemTextSizeTracking } from "@/lib/ui/text-size";
import { DEMO_RELAY_URL } from "../shared/demo-data";
import { advanceRecordingConversation, disconnectRecordingCompanion, holdNextRecordingPin, recordingSnapshot, releaseRecordingPin } from "../shared/memory-relay";
import { configureRecordingScenario } from "../shared/recording-scenario";
import { seedRecordingWorkspace } from "../shared/seed-workspace";
import { holdRecordingStartup } from "./recording-startup";

declare global {
  interface Window {
    readonly __pwaRecording?: Readonly<{
      snapshot: typeof recordingSnapshot;
      releaseStartup?: () => void;
      advanceConversation?: typeof advanceRecordingConversation;
      holdNextPin: typeof holdNextRecordingPin;
      releasePin: typeof releaseRecordingPin;
      disconnectCompanion: typeof disconnectRecordingCompanion;
    }>;
  }
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing recording root element");
const relayMeta = document.createElement("meta");
relayMeta.name = DEFAULT_RELAY_META_NAME;
relayMeta.content = DEMO_RELAY_URL;
document.head.append(relayMeta);
const scenario = configureRecordingScenario(window.location.search);
let releaseStartup: (() => void) | undefined;
if (scenario === "01-onboarding") {
  setLanguagePreference("zh");
  localStorage.setItem(APPEARANCE_STORAGE_KEY, "light");
  releaseStartup = holdRecordingStartup();
} else {
  await seedRecordingWorkspace(readDefaultRelayUrl());
}
applyStoredTextSize();
installSystemTextSizeTracking();
installHairlineDetection();
Object.defineProperty(window, "__pwaRecording", { value: Object.freeze({
  snapshot: recordingSnapshot,
  holdNextPin: holdNextRecordingPin,
  releasePin: releaseRecordingPin,
  disconnectCompanion: disconnectRecordingCompanion,
  ...(releaseStartup ? { releaseStartup } : {}),
  ...(scenario === "03-conversation" ? { advanceConversation: advanceRecordingConversation } : {}),
}) });

// 复用真实安装与全局通知，仅省略 Service Worker 注册及运行时提示。
createRoot(root).render(<PwaUiProvider><PwaInstallProvider><PwaAppShell runtimeNotice={null}><PwaApp /></PwaAppShell></PwaInstallProvider></PwaUiProvider>);
