import { useEffect, useRef } from "react";
import { readDesktopSystemIdleTimeMs } from "@/desktop/electron/idle";
import { invokeDesktopCommand } from "@/desktop/electron/invoke";
import type { DesktopUpdateMode } from "@/desktop/settings/desktop-settings";
import type { DesktopAppUpdateStatus } from "@/desktop/updates/desktop-app-updater";
import {
  NIGHT_INSTALL_POLL_MS,
  createLocalStorageNightAttemptStore,
  createNightWaitLog,
  decideNightInstall,
  readLocalWork,
} from "@/desktop/updates/night-update-install";
import { useLocalDaemonServerIdState } from "@/hooks/use-is-local-daemon";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { useStableEvent } from "@/hooks/use-stable-event";

const attemptStore = createLocalStorageNightAttemptStore();
const logNightWait = createNightWaitLog((line) => console.info(line));

/** Runs the night install described in night-update-install.ts. */
export function useNightUpdateInstall(input: {
  isDesktopApp: boolean;
  updateMode: DesktopUpdateMode;
  status: DesktopAppUpdateStatus;
  readyToInstall: boolean;
  isInstalling: boolean;
  installUpdate: () => Promise<unknown>;
}): void {
  const { isDesktopApp, updateMode, status, readyToInstall } = input;
  const localServerIdState = useLocalDaemonServerIdState();
  const localServerId =
    localServerIdState.status === "resolved" ? localServerIdState.serverId : null;
  const localClient = useHostRuntimeClient(localServerId ?? "");
  // Kept beside the stored night so a storage that cannot be written still tries once.
  const lastAttemptNightRef = useRef<string | null>(null);
  const isCheckingRef = useRef(false);

  const check = async () => {
    const due = {
      now: new Date(),
      updateMode: input.updateMode,
      status: input.status,
      readyToInstall: input.readyToInstall,
      isInstalling: input.isInstalling,
      lastAttemptNight: lastAttemptNightRef.current ?? attemptStore.read(),
    };
    // The daemon is asked only when nothing but the computer itself can hold the install back.
    let decision = decideNightInstall({ ...due, systemIdleMs: Infinity, localWork: "quiet" });
    if (decision.install) {
      const hasNoDaemon =
        localServerIdState.status === "resolved" && localServerIdState.serverId === null;
      const localWork = hasNoDaemon ? "quiet" : await readLocalWork(localClient);
      // The idle time and the clock are read last, as the answer can be slow.
      const systemIdleMs = await readDesktopSystemIdleTimeMs(invokeDesktopCommand);
      decision = decideNightInstall({ ...due, now: new Date(), systemIdleMs, localWork });
    }
    logNightWait(decision);
    if (!decision.install) return;
    lastAttemptNightRef.current = decision.night;
    attemptStore.write(decision.night);
    console.info("[NightUpdate] Installing the downloaded update");
    await input.installUpdate();
  };

  const tick = useStableEvent(async () => {
    // A slow answer can outlast the minute; two checks at once could both install.
    if (isCheckingRef.current) return;
    isCheckingRef.current = true;
    try {
      await check();
    } finally {
      isCheckingRef.current = false;
    }
  });

  const isWaitingForNight =
    isDesktopApp && updateMode === "automatic" && status === "available" && readyToInstall;

  useEffect(() => {
    if (!isWaitingForNight) return undefined;
    const intervalId = setInterval(() => {
      void tick();
    }, NIGHT_INSTALL_POLL_MS);
    return () => {
      clearInterval(intervalId);
    };
  }, [isWaitingForNight, tick]);
}
