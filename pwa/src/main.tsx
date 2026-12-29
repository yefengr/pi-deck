import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@mantine/core/styles.css";
import "@mantine/notifications/styles.css";
import "./app/globals.css";
import { takeStartupClick } from "@/lib/pwa/push-click";
import { CLICK_PARAM } from "@/lib/pwa/push-message";
import { PwaApp } from "@/components/pwa/pwa-app";
import { PwaAppShell } from "@/components/pwa/pwa-app-shell";
import { PwaInstallProvider } from "@/components/pwa/pwa-install";
import { PwaUiProvider } from "@/components/pwa/pwa-ui-provider";
import { ServiceWorkerRegister } from "@/components/pwa/service-worker-register";
import { installHairlineDetection } from "@/lib/ui/hairline";
import { applyStoredTextSize, installSystemTextSizeTracking } from "@/lib/ui/text-size";

const root = document.getElementById("root");
if (!root) throw new Error("Missing PWA root element");

// 在首屏排版前恢复字号和发丝线档位，避免渲染后跳变。
applyStoredTextSize();
installSystemTextSizeTracking();
installHairlineDetection();

const requested = new URL(window.location.href).searchParams.has(CLICK_PARAM);
void takeStartupClick().then(click => createRoot(root).render(
  <StrictMode>
    <PwaUiProvider>
      <PwaInstallProvider>
        <PwaAppShell runtimeNotice={window.__PI_AIR_RELEASE__ ? null : <ServiceWorkerRegister />}>
          <PwaApp startupClick={click} invalidClick={requested && !click} />
        </PwaAppShell>
      </PwaInstallProvider>
    </PwaUiProvider>
  </StrictMode>,
));
