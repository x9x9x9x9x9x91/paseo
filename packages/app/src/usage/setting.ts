import { useMutation } from "@tanstack/react-query";
import type { MutableDaemonConfig } from "@getpaseo/protocol/messages";
import { useCallback } from "react";
import { useShallow } from "zustand/shallow";
import { daemonConfigQueryKey } from "@/data/daemon-config";
import { useReplicaQueries } from "@/data/query";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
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
  const configs = useReplicaQueries<MutableDaemonConfig>(
    serverIds.map((serverId) => ({
      enabled: supportedIds.includes(serverId),
      queryKey: daemonConfigQueryKey(serverId),
      pushEvent: "status:daemon_config_changed",
      queryFn: async () => {
        const client = getHostRuntimeStore().getClient(serverId);
        if (!client) throw new Error("Host is not connected.");
        return (await client.getDaemonConfig()).config;
      },
    })),
  );
  return serverIds.map((serverId, index) => {
    // COMPAT(usageSetting): added in v0.14, remove after 2027-05-01.
    if (!supportedIds.includes(serverId)) return "on";
    const query = configs[index];
    if (query?.data) return query.data.usage?.enabled === false ? "off" : "on";
    return query?.isError ? "off" : "loading";
  });
}
