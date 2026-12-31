import { useCallback, useMemo, useState } from "react";
import { useAppSettings } from "@/hooks/use-settings";
import { useRouteLocationSelector, type RouteLocation } from "@/navigation/route-location";
import { useHostRegistryLoaded } from "@/runtime/host-runtime";
import { useLastWorkspaceServerId } from "@/stores/navigation-active-workspace-store";
import {
  isUsageHostPending,
  resolveUsageHostId,
  resolveUsageModalHostId,
  type UsageHost,
  type UsageHostChoice,
} from "./model";
import { resolvePinnedUsage, resolvePinnedUsageHost, type UsageHostPins } from "./pinned";
import { setUsageHost } from "./preferences";
import { useUsageHosts, useUsageReportLists } from "./queries";

function selectActiveWorkspaceServerId(location: RouteLocation): string | null {
  return location.activeWorkspace?.serverId ?? null;
}

/** The active workspace's host; off a workspace route, the last workspace visited. */
function useActiveServerId(): string | null {
  const activeServerId = useRouteLocationSelector(selectActiveWorkspaceServerId);
  const lastServerId = useLastWorkspaceServerId();
  return activeServerId ?? lastServerId ?? null;
}

function useUsageHostChoice(): UsageHostChoice {
  const { settings } = useAppSettings();
  return {
    pickedServerId: settings.usage.serverId,
    activeServerId: useActiveServerId(),
    hosts: useUsageHosts(),
  };
}

/**
 * The host the sidebar Usage row reads, or null when none reports usage. A usable pick is always
 * it; without one, a host with nothing pinned to show gives way to one that has
 * (`resolvePinnedUsageHost`). `pending` while hosts or reports still loading may change it.
 */
export function useSidebarUsageHost({ shouldPoll = false }: { shouldPoll?: boolean } = {}): {
  serverId: string | null;
  pending: boolean;
} {
  const { settings } = useAppSettings();
  const choice = useUsageHostChoice();
  const hostsLoaded = useHostRegistryLoaded();
  const serverId = resolveUsageHostId(choice);
  const followsPins = serverId !== null && serverId !== choice.pickedServerId;
  const withPins = (list: ReturnType<typeof useUsageReportLists>[number]): UsageHostPins => ({
    serverId: list.serverId,
    settled: list.settled,
    hasPinned: resolvePinnedUsage(list.reports, settings.usage).length > 0,
  });
  const preferredLists = useUsageReportLists({
    serverIds: followsPins ? [serverId] : [],
    shouldPoll,
  });
  const preferred = preferredLists.map(withPins)[0];
  // The other hosts are asked only once the preferred one has nothing to show.
  const readsOthers = preferred !== undefined && preferred.settled && !preferred.hasPinned;
  const otherLists = useUsageReportLists({
    serverIds: readsOthers
      ? choice.hosts
          .filter((host) => host.isConnected && host.supportsUsage && host.serverId !== serverId)
          .map((host) => host.serverId)
      : [],
    shouldPoll,
  });
  if (serverId === null) return { serverId, pending: !hostsLoaded || isUsageHostPending(choice) };
  if (!preferred) return { serverId, pending: false };
  return resolvePinnedUsageHost({
    preferred,
    others: otherLists.map(withPins),
    othersConnecting: choice.hosts.some((host) => host.isConnecting),
  });
}

/**
 * The host the Usage modal shows, and the hosts to pick from. A pick
 * is saved on the device, so the sidebar Usage row and later visits show the same host. Without
 * one, the modal stays on the host it opened on, the sidebar row's: unpinning its last window
 * there moves the row to another host, never the cards under the user's hand.
 */
export function useUsageHostSelection(): {
  serverId: string | null;
  connectedHosts: UsageHost[];
  select: (serverId: string) => void;
} {
  const { updateSettings } = useAppSettings();
  const choice = useUsageHostChoice();
  const sidebarHost = useSidebarUsageHost();
  const [openedOn, setOpenedOn] = useState<string | null>(null);
  if (openedOn === null && sidebarHost.serverId !== null && !sidebarHost.pending) {
    setOpenedOn(sidebarHost.serverId);
  }
  const connectedHosts = useMemo(
    () => choice.hosts.filter((host) => host.isConnected),
    [choice.hosts],
  );
  const select = useCallback(
    (serverId: string) => {
      void updateSettings((current) => ({ usage: setUsageHost(current.usage, serverId) }));
    },
    [updateSettings],
  );
  const serverId = resolveUsageModalHostId({
    ...choice,
    // The host it opened on while that one reports usage, then the sidebar row's.
    activeServerId: resolveUsageHostId({
      pickedServerId: openedOn,
      activeServerId: sidebarHost.serverId,
      hosts: choice.hosts,
    }),
  });
  return { serverId, connectedHosts, select };
}

/** The hosts to choose between, and which one is shown. */
export interface UsageHostSelection {
  hosts: UsageHost[];
  serverId: string;
  onSelect: (serverId: string) => void;
}

/** Whether there is more than one host to show usage for. */
export function hasHostChoice(
  hostSelection: UsageHostSelection | undefined,
): hostSelection is UsageHostSelection {
  return (hostSelection?.hosts.length ?? 0) > 1;
}
