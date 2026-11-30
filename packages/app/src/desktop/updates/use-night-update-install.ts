import { useEffect, useRef } from "react";
import { readDesktopSystemIdleTimeMs } from "@/desktop/electron/idle";
import { invokeDesktopCommand } from "@/desktop/electron/invoke";
import type { DesktopUpdateMode } from "@/desktop/settings/desktop-settings";
import type { DesktopAppUpdateStatus } from "@/desktop/updates/desktop-app-updater";
import {
  NIGHT_INSTALL_POLL_MS,
  createLocalStorageNightAttemptStore,
  decideNightInstall,
  hasBusyChats,
} from "@/desktop/updates/night-update-install";
import { useLocalDaemonServerIdState } from "@/hooks/use-is-local-daemon";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useSessionStore } from "@/stores/session-store";

const attemptStore = createLocalStorageNightAttemptStore();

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
  // A chat list read while the host is away may be stale, so it says nothing.
  const isLocalHostConnected = useHostRuntimeIsConnected(localServerId ?? "");
  const localChatsBusy = useSessionStore((state) => {
    if (localServerIdState.status !== "resolved") return null;
    if (localServerIdState.serverId === null) return false;
    if (!isLocalHostConnected) return null;
    const agents = state.sessions[localServerIdState.serverId]?.agents;
    return agents ? hasBusyChats(agents) : null;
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
      localChatsBusy,
    });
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
