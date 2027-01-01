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
import {
  useHostRuntimeAgentDirectoryStatus,
  useHostRuntimeIsConnected,
} from "@/runtime/host-runtime";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useSessionStore } from "@/stores/session-store";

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
  const isConnected = useHostRuntimeIsConnected(localServerId ?? "");
  const directoryStatus = useHostRuntimeAgentDirectoryStatus(localServerId ?? "");
  const localWork = useSessionStore((state) => {
    if (localServerIdState.status !== "resolved") return "not-loaded";
    if (localServerIdState.serverId === null) return "quiet";
    const session = state.sessions[localServerIdState.serverId];
    return readLocalWork({ isConnected, directoryStatus, session });
  });
  // Kept beside the stored night so a storage that cannot be written still tries once.
  const lastAttemptNightRef = useRef<string | null>(null);

  const tick = useStableEvent(async () => {
    const systemIdleMs = await readDesktopSystemIdleTimeMs(invokeDesktopCommand);
    const decision = decideNightInstall({
      now: new Date(),
      updateMode: input.updateMode,
      status: input.status,
      readyToInstall: input.readyToInstall,
      isInstalling: input.isInstalling,
      lastAttemptNight: lastAttemptNightRef.current ?? attemptStore.read(),
      systemIdleMs,
      localWork,
    });
    logNightWait(decision);
    if (!decision.install) return;
    lastAttemptNightRef.current = decision.night;
    attemptStore.write(decision.night);
    console.info("[NightUpdate] Installing the downloaded update");
    await input.installUpdate();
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
