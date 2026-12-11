import {
  ProjectRemoveBlockedError,
  type DaemonClient,
} from "@getpaseo/client/internal/daemon-client";
import type { ProjectRemoveBlockedWorkspace } from "@getpaseo/protocol/messages";
import { selectHostFeature } from "@/runtime/host-features";
import { getHostRuntimeStore, isHostRuntimeConnected } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";

interface ProjectRemoveHost {
  serverId: string;
  projectId: string;
}

export interface ProjectRemoveProject {
  hosts: readonly ProjectRemoveHost[];
}

export interface ProjectRemoveTarget {
  serverId: string;
  projectId: string;
  force?: boolean;
}

export interface ProjectRemoveBlockedHost {
  serverId: string;
  projectId: string;
  blocked: ProjectRemoveBlockedWorkspace[];
}

export type ProjectRemoveReadiness =
  | { kind: "ready"; targets: ProjectRemoveTarget[] }
  | { kind: "host_disconnected"; serverIds: string[] }
  | { kind: "needs_host_update"; serverIds: string[] };

export type ProjectRemoveOutcome =
  | { kind: "removed"; serverIds: string[] }
  | { kind: "blocked"; blockedHosts: ProjectRemoveBlockedHost[]; removedServerIds: string[] }
  | { kind: "host_disconnected"; serverIds: string[] }
  | { kind: "failed"; serverIds: string[]; error?: string };

type ProjectRemoveClient = Pick<DaemonClient, "removeProject">;

/**
 * Whether every host of the project can remove it. A host that is not connected is reported as
 * such before any feature check, since an offline host sends no server info and would otherwise
 * read as one too old to remove projects (ALM-5042). With hosts of both kinds, the disconnected
 * ones are reported first.
 */
export function getProjectRemoveReadiness(input: {
  project: ProjectRemoveProject;
  isHostConnected: (serverId: string) => boolean;
  supportsProjectRemove: (serverId: string) => boolean;
}): ProjectRemoveReadiness {
  const disconnectedServerIds: string[] = [];
  const unsupportedServerIds: string[] = [];
  const targets: ProjectRemoveTarget[] = [];

  for (const host of input.project.hosts) {
    if (!input.isHostConnected(host.serverId)) {
      disconnectedServerIds.push(host.serverId);
      continue;
    }
    if (!input.supportsProjectRemove(host.serverId)) {
      unsupportedServerIds.push(host.serverId);
      continue;
    }
    targets.push({
      serverId: host.serverId,
      projectId: host.projectId,
    });
  }

  if (disconnectedServerIds.length > 0) {
    return { kind: "host_disconnected", serverIds: disconnectedServerIds };
  }

  if (unsupportedServerIds.length > 0) {
    return { kind: "needs_host_update", serverIds: unsupportedServerIds };
  }

  return { kind: "ready", targets };
}

/**
 * The toast key for a readiness that blocks removal: a disconnected host says so, a host too old
 * says to update it. The remove handler takes one exit for every not-ready readiness and reads its
 * message here, so it keeps upstream's branch count under oxlint's complexity cap (ALM-7950).
 */
export function getProjectRemoveBlockedToastKey(
  readiness: Exclude<ProjectRemoveReadiness, { kind: "ready" }>,
): "sidebar.project.toasts.hostDisconnected" | "sidebar.project.toasts.updateHostToRemove" {
  return readiness.kind === "host_disconnected"
    ? "sidebar.project.toasts.hostDisconnected"
    : "sidebar.project.toasts.updateHostToRemove";
}

/** A host counts as connected when it is online and has sent its server info. */
export function getCurrentProjectRemoveReadiness(
  project: ProjectRemoveProject,
): ProjectRemoveReadiness {
  const sessionState = useSessionStore.getState();
  const hostRuntime = getHostRuntimeStore();
  return getProjectRemoveReadiness({
    project,
    isHostConnected: (serverId) =>
      isHostRuntimeConnected(hostRuntime.getSnapshot(serverId)) &&
      sessionState.sessions[serverId]?.serverInfo != null,
    supportsProjectRemove: (serverId) => selectHostFeature(sessionState, serverId, "projectRemove"),
  });
}

export async function removeProjectFromHosts(input: {
  targets: readonly ProjectRemoveTarget[];
  getClient: (serverId: string) => ProjectRemoveClient | null;
}): Promise<ProjectRemoveOutcome> {
  const clients: Array<{
    serverId: string;
    projectId: string;
    force?: boolean;
    client: ProjectRemoveClient;
  }> = [];
  const disconnectedServerIds: string[] = [];

  for (const target of input.targets) {
    const client = input.getClient(target.serverId);
    if (!client) {
      disconnectedServerIds.push(target.serverId);
      continue;
    }
    clients.push({
      serverId: target.serverId,
      projectId: target.projectId,
      ...(target.force !== undefined ? { force: target.force } : {}),
      client,
    });
  }

  if (disconnectedServerIds.length > 0) {
    return { kind: "host_disconnected", serverIds: disconnectedServerIds };
  }

  const results = await Promise.allSettled(
    clients.map(async ({ client, projectId, force }) => {
      if (force !== undefined) {
        await client.removeProject(projectId, { force });
      } else {
        await client.removeProject(projectId);
      }
    }),
  );
  const removedServerIds: string[] = [];
  const blockedHosts: ProjectRemoveBlockedHost[] = [];
  const failedServerIds: string[] = [];
  let firstErrorMessage: string | undefined;
  for (const [index, result] of results.entries()) {
    const entry = clients[index];
    if (!entry) continue;
    if (result.status === "fulfilled") {
      removedServerIds.push(entry.serverId);
    } else if (result.reason instanceof ProjectRemoveBlockedError) {
      blockedHosts.push({
        serverId: entry.serverId,
        projectId: entry.projectId,
        blocked: result.reason.blocked,
      });
    } else {
      failedServerIds.push(entry.serverId);
      if (
        firstErrorMessage === undefined &&
        result.reason instanceof Error &&
        result.reason.message.trim().length > 0
      ) {
        firstErrorMessage = result.reason.message;
      }
    }
  }

  if (failedServerIds.length > 0) {
    return {
      kind: "failed",
      serverIds: failedServerIds,
      ...(firstErrorMessage ? { error: firstErrorMessage } : {}),
    };
  }

  if (blockedHosts.length > 0) {
    return { kind: "blocked", blockedHosts, removedServerIds };
  }

  return { kind: "removed", serverIds: removedServerIds };
}
