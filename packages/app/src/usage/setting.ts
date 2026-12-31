import { useMutation } from "@tanstack/react-query";
import type { MutableDaemonConfig } from "@getpaseo/protocol/messages";
import { useCallback } from "react";
import { useShallow } from "zustand/shallow";
import { daemonConfigQueryKey } from "@/data/daemon-config";
import { useHostQueries } from "@/data/host-query";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useHostRuntimeConnectionStatuses } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";

/** Host policy comes from the live daemon config replica. */
export function useUsageSetting(serverId: string | null) {
  const supported = useSessionStore((state) =>
    Boolean(serverId && state.sessions[serverId]?.serverInfo?.features?.usageSetting),
  );
  const { config, patchConfig } = useDaemonConfig(supported ? serverId : null);
  const mutation = useMutation({
    mutationFn: (enabled: boolean) => patchConfig({ usage: { enabled } }),
  });
  const setEnabled = mutation.mutate;
  const turnOn = useCallback(() => setEnabled(true), [setEnabled]);
  return {
    supported,
    error: mutation.error,
    // COMPAT(usageSetting): added in v0.14, remove after 2027-05-01.
    enabled: !supported || (config !== null && config.usage?.enabled !== false),
    ready: !supported || config !== null,
    setEnabled,
    turnOn,
  };
}

/**
 * Whether each connected host checks usage, in the order given. A host whose config cannot be
 * read counts as off, so it never holds up a choice between hosts.
 */
export function useUsageSettings(serverIds: readonly string[]): ("on" | "off" | "loading")[] {
  const supportedIds = useSessionStore(
    useShallow((state) =>
      serverIds.filter((id) => state.sessions[id]?.serverInfo?.features?.usageSetting),
    ),
  );
  const statuses = useHostRuntimeConnectionStatuses(serverIds);
  const configs = useHostQueries<MutableDaemonConfig>(
    serverIds.map((serverId) => ({
      serverId,
      enabled: supportedIds.includes(serverId),
      queryKey: daemonConfigQueryKey(serverId),
      dataShape: "value",
      staleTimeMs: "untilInvalidated",
      gcTime: Infinity,
      read: async (client) => (await client.getDaemonConfig()).config,
    })),
  );
  return serverIds.map((serverId, index) => {
    // COMPAT(usageSetting): added in v0.14, remove after 2027-05-01.
    if (!supportedIds.includes(serverId)) return "on";
    const query = configs[index];
    if (query?.data) return query.data.usage?.enabled === false ? "off" : "on";
    // A host that is away without a config read before cannot answer either.
    return query?.isError || statuses.get(serverId) !== "online" ? "off" : "loading";
  });
}
