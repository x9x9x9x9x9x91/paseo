import type { AgentLifecycleStatus } from "@getpaseo/protocol/agent-lifecycle";
import type { DesktopUpdateMode } from "@/desktop/settings/desktop-settings";
import type { DesktopAppUpdateStatus } from "@/desktop/updates/desktop-app-updater";

/**
 * The night install (ALM-7103): in the Auto update mode, a downloaded update installs by
 * itself between 04:00 and 08:00 local time, by the path the update banner's button takes, so
 * nobody has to click it.
 *
 * - It waits until the computer has had no input for {@link NIGHT_INSTALL_QUIET_MS}, so it never
 *   cuts in while someone is at work.
 * - An install stops the app's own daemon, which closes a chat mid-turn. So while a chat on this
 *   computer's daemon is mid-turn it waits, unless the host's "Resume on startup" is on: then the
 *   daemon prompts those chats again after the restart.
 * - It tries once a night. A failed install leaves the banner as a clicked one does, and an
 *   install that brings the same app back does not loop.
 */
export const NIGHT_INSTALL_START_HOUR = 4;
export const NIGHT_INSTALL_END_HOUR = 8;
export const NIGHT_INSTALL_QUIET_MS = 10 * 60 * 1000;
export const NIGHT_INSTALL_POLL_MS = 60 * 1000;

const LAST_ATTEMPT_STORAGE_KEY = "paseo:night-update-install:last-attempt-night";

const BUSY_STATUSES: ReadonlySet<AgentLifecycleStatus> = new Set(["initializing", "running"]);

export interface NightInstallInput {
  now: Date;
  updateMode: DesktopUpdateMode;
  status: DesktopAppUpdateStatus;
  readyToInstall: boolean;
  isInstalling: boolean;
  lastAttemptNight: string | null;
  /** Time since the last input anywhere on the computer, null when it could not be read. */
  systemIdleMs: number | null;
  /** Whether a chat on this computer's daemon is mid-turn, null while that is not known. */
  localChatsBusy: boolean | null;
  /** The local host's "Resume on startup", null while that is not known. */
  resumeOnStartup: boolean | null;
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
        | "chats-busy";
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

export function hasBusyChats(
  agents: ReadonlyMap<string, { status: AgentLifecycleStatus; archivedAt?: Date | null }>,
): boolean {
  for (const agent of agents.values()) {
    if (!agent.archivedAt && BUSY_STATUSES.has(agent.status)) {
      return true;
    }
  }
  return false;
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
  if (input.resumeOnStartup !== true && input.localChatsBusy !== false) {
    return { install: false, reason: "chats-busy" };
  }
  return { install: true, night };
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
