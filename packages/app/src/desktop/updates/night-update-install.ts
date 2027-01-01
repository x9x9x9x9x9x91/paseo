import { isAgentBusy } from "@getpaseo/protocol/agent-state-bucket";
import type { DesktopUpdateMode } from "@/desktop/settings/desktop-settings";
import type { DesktopAppUpdateStatus } from "@/desktop/updates/desktop-app-updater";
import type { Agent, WorkspaceDescriptor } from "@/stores/session-store";

/**
 * The night install (ALM-7103): in the Auto update mode, a downloaded update installs by
 * itself between 04:00 and 08:00 local time, by the path the update banner's button takes, so
 * nobody has to click it.
 *
 * - It waits until the computer has had no input for {@link NIGHT_INSTALL_QUIET_MS}, so it never
 *   cuts in while someone is at work.
 * - An install stops the app's own daemon, which closes a chat mid-turn and ends the helpers,
 *   workflows and commands a chat waits for. So it waits while any of that is live on this
 *   computer's daemon ({@link readLocalWork}), "Resume on startup" or not: that setting skips
 *   scheduled and internal chats, which the app cannot tell apart.
 * - Why it waits goes to the app's log ({@link createNightWaitLog}).
 * - It tries once a night. A failed install leaves the banner as a clicked one does, and an
 *   install that brings the same app back does not loop.
 */
export const NIGHT_INSTALL_START_HOUR = 4;
export const NIGHT_INSTALL_END_HOUR = 8;
export const NIGHT_INSTALL_QUIET_MS = 10 * 60 * 1000;
export const NIGHT_INSTALL_POLL_MS = 60 * 1000;

const LOCAL_WORK_PAGE_LIMIT = 200;
const LAST_ATTEMPT_STORAGE_KEY = "paseo:night-update-install:last-attempt-night";

type WorkspaceStatus = WorkspaceDescriptor["status"];

/** The only quiet ones, so a status upstream adds later holds the install back too. */
const QUIET_WORKSPACE_STATUSES: ReadonlySet<WorkspaceStatus> = new Set(["done", "attention"]);

/** What keeps this computer's daemon from being stopped: nothing ("quiet"), or the first thing found. */
export type LocalWork =
  | "quiet"
  | "not-loaded"
  | "chat-busy"
  | "background-helper"
  | `workspace-${WorkspaceStatus}`;

export interface NightInstallInput {
  now: Date;
  updateMode: DesktopUpdateMode;
  status: DesktopAppUpdateStatus;
  readyToInstall: boolean;
  isInstalling: boolean;
  lastAttemptNight: string | null;
  /** Time since the last input anywhere on the computer, null when it could not be read. */
  systemIdleMs: number | null;
  localWork: LocalWork;
}

export type NightInstallDecision =
  | { install: true; night: string }
  | {
      install: false;
      reason:
        | "not-automatic"
        | "no-update"
        | "installing"
        | "not-night"
        | "tried-tonight"
        | "in-use"
        | Exclude<LocalWork, "quiet">;
    };

/** The local calendar day a night belongs to, as YYYY-MM-DD. */
export function nightOf(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function isInNightWindow(date: Date): boolean {
  const hour = date.getHours();
  return hour >= NIGHT_INSTALL_START_HOUR && hour < NIGHT_INSTALL_END_HOUR;
}

interface LocalWorkPage<Entry> {
  entries: readonly Entry[];
  pageInfo: { hasMore?: boolean; nextCursor?: string | null };
}

interface LocalWorkQuery {
  includeBackground?: boolean;
  page: { limit: number; cursor?: string };
}

export type LocalWorkAgent = Pick<Agent, "id" | "status" | "backgroundWork" | "waitingOn"> & {
  background?: boolean;
};

/** The daemon client's calls {@link readLocalWork} makes. */
export interface LocalWorkClient {
  supportsBackgroundWorkspaces(): boolean;
  fetchAgents(
    query: LocalWorkQuery & { scope: "active" },
  ): Promise<LocalWorkPage<{ agent: LocalWorkAgent }>>;
  fetchWorkspaces(query: LocalWorkQuery): Promise<LocalWorkPage<{ status: WorkspaceStatus }>>;
  listProviderSubagents(parentAgentId: string): Promise<{ subagents: { status: string }[] }>;
}

async function readAllPages<Entry>(
  readPage: (page: LocalWorkQuery["page"]) => Promise<LocalWorkPage<Entry>>,
): Promise<Entry[]> {
  const entries: Entry[] = [];
  let cursor: string | undefined;
  do {
    const payload = await readPage({ limit: LOCAL_WORK_PAGE_LIMIT, ...(cursor ? { cursor } : {}) });
    entries.push(...payload.entries);
    cursor = (payload.pageInfo.hasMore && payload.pageInfo.nextCursor) || undefined;
  } while (cursor);
  return entries;
}

function isChatBusy({ agent }: { agent: LocalWorkAgent }): boolean {
  return agent.status === "initializing" || isAgentBusy(agent);
}

/**
 * What is live on this computer's daemon (ALM-9068), asked of the daemon itself: the lists the app
 * holds can be from before a lost connection. No client or a failed read says nothing.
 *
 * A chat that waits for its own helpers or a workflow is idle and does not say what it waits on.
 * Its workspace's status counts those, but not a background chat's, whose helpers are asked for.
 * A closed chat has none, and asking can load its provider. A background chat's next turn can
 * start once its helper ends, so the chats are read again after the helpers.
 * An unread error or an open question outranks a running helper in that status and may hide one,
 * so both hold the install back.
 */
export async function readLocalWork(client: LocalWorkClient | null): Promise<LocalWork> {
  if (!client) return "not-loaded";
  const background = client.supportsBackgroundWorkspaces() ? { includeBackground: true } : {};
  try {
    const readChats = () =>
      readAllPages((page) => client.fetchAgents({ scope: "active", ...background, page }));
    const chats = await readChats();
    if (chats.some(isChatBusy)) return "chat-busy";
    const workspaces = await readAllPages((page) =>
      client.fetchWorkspaces({ ...background, page }),
    );
    const live = workspaces.find(({ status }) => !QUIET_WORKSPACE_STATUSES.has(status));
    if (live) return `workspace-${live.status}`;
    const backgroundChats = chats.filter(
      ({ agent }) => agent.background && agent.status !== "closed",
    );
    if (backgroundChats.length === 0) return "quiet";
    const helpers = await Promise.all(
      backgroundChats.map(({ agent }) => client.listProviderSubagents(agent.id)),
    );
    if (helpers.some(({ subagents }) => subagents.some(({ status }) => status === "running"))) {
      return "background-helper";
    }
    return (await readChats()).some(isChatBusy) ? "chat-busy" : "quiet";
  } catch {
    return "not-loaded";
  }
}

export function decideNightInstall(input: NightInstallInput): NightInstallDecision {
  if (input.updateMode !== "automatic") return { install: false, reason: "not-automatic" };
  if (input.status !== "available" || !input.readyToInstall) {
    return { install: false, reason: "no-update" };
  }
  if (input.isInstalling) return { install: false, reason: "installing" };
  if (!isInNightWindow(input.now)) return { install: false, reason: "not-night" };
  const night = nightOf(input.now);
  if (input.lastAttemptNight === night) return { install: false, reason: "tried-tonight" };
  if (input.systemIdleMs === null || input.systemIdleMs < NIGHT_INSTALL_QUIET_MS) {
    return { install: false, reason: "in-use" };
  }
  if (input.localWork !== "quiet") return { install: false, reason: input.localWork };
  return { install: true, night };
}

function describeNightWait(decision: NightInstallDecision): string | null {
  if (decision.install) return null;
  switch (decision.reason) {
    case "not-automatic":
    case "no-update":
    case "installing":
    case "not-night":
    case "tried-tonight":
      return null;
    case "in-use":
      return "the computer is in use";
    case "not-loaded":
      return "the chats on this computer could not be read";
    case "chat-busy":
      return "a chat is at work or waits for something it started";
    case "background-helper":
      return "a background chat's helper is running";
    default:
      return `a workspace's status is ${decision.reason.slice("workspace-".length)}`;
  }
}

/** Logs why a due install waits, once each time the reason changes rather than at every check. */
export function createNightWaitLog(
  log: (line: string) => void,
): (decision: NightInstallDecision) => void {
  let last: string | null = null;
  return (decision) => {
    const wait = describeNightWait(decision);
    if (wait !== null && wait !== last) log(`[NightUpdate] Waiting: ${wait}`);
    last = wait;
  };
}

export interface NightAttemptStore {
  read(): string | null;
  write(night: string): void;
}

/** The night of the last attempt survives the restart an install brings, so it never loops. */
export function createLocalStorageNightAttemptStore(): NightAttemptStore {
  return {
    read() {
      try {
        return globalThis.localStorage?.getItem(LAST_ATTEMPT_STORAGE_KEY) ?? null;
      } catch {
        return null;
      }
    },
    write(night) {
      try {
        globalThis.localStorage?.setItem(LAST_ATTEMPT_STORAGE_KEY, night);
      } catch (error) {
        console.warn("[NightUpdate] Failed to record the night's attempt", error);
      }
    },
  };
}
