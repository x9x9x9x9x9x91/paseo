import { describe, expect, it } from "vitest";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import {
  NIGHT_INSTALL_QUIET_MS,
  createNightWaitLog,
  decideNightInstall,
  nightOf,
  readLocalWork,
  type LocalDirectory,
  type NightInstallInput,
} from "./night-update-install";

function at(hour: number, minute = 0, day = 30): Date {
  return new Date(2026, 10, day, hour, minute);
}

function input(overrides: Partial<NightInstallInput> = {}): NightInstallInput {
  return {
    now: at(4, 5),
    updateMode: "automatic",
    status: "available",
    readyToInstall: true,
    isInstalling: false,
    lastAttemptNight: null,
    systemIdleMs: NIGHT_INSTALL_QUIET_MS,
    localWork: "quiet",
    ...overrides,
  };
}

describe("night update install — decision", () => {
  it("installs a downloaded update after 04:00 once the computer is quiet", () => {
    expect(decideNightInstall(input())).toEqual({ install: true, night: "2026-11-30" });
  });

  it("waits for 04:00 and stops at 08:00", () => {
    expect(decideNightInstall(input({ now: at(3, 59) }))).toEqual({
      install: false,
      reason: "not-night",
    });
    expect(decideNightInstall(input({ now: at(7, 59) })).install).toBe(true);
    expect(decideNightInstall(input({ now: at(8, 0) }))).toEqual({
      install: false,
      reason: "not-night",
    });
    expect(decideNightInstall(input({ now: at(15, 0) })).install).toBe(false);
  });

  it("does not cut in while someone uses the computer", () => {
    expect(decideNightInstall(input({ systemIdleMs: NIGHT_INSTALL_QUIET_MS - 1 }))).toEqual({
      install: false,
      reason: "in-use",
    });
    expect(decideNightInstall(input({ systemIdleMs: null }))).toEqual({
      install: false,
      reason: "in-use",
    });
  });

  it("tries once a night, and again the next night", () => {
    expect(decideNightInstall(input({ lastAttemptNight: "2026-11-30" }))).toEqual({
      install: false,
      reason: "tried-tonight",
    });
    expect(
      decideNightInstall(input({ lastAttemptNight: "2026-11-30", now: at(7, 30) })).install,
    ).toBe(false);
    expect(
      decideNightInstall(input({ lastAttemptNight: "2026-11-30", now: new Date(2026, 11, 1, 4) })),
    ).toEqual({ install: true, night: "2026-12-01" });
  });

  it("waits while work is live on this computer, or while that is not known", () => {
    for (const localWork of ["chat-busy", "workspace-running", "not-loaded"] as const) {
      expect(decideNightInstall(input({ localWork }))).toEqual({
        install: false,
        reason: localWork,
      });
    }
  });

  it("only installs in the Auto update mode, with a downloaded update and no install running", () => {
    expect(decideNightInstall(input({ updateMode: "notify" }))).toEqual({
      install: false,
      reason: "not-automatic",
    });
    expect(decideNightInstall(input({ updateMode: "off" })).install).toBe(false);
    expect(decideNightInstall(input({ readyToInstall: false }))).toEqual({
      install: false,
      reason: "no-update",
    });
    expect(decideNightInstall(input({ status: "pending" })).install).toBe(false);
    expect(decideNightInstall(input({ status: "error" })).install).toBe(false);
    expect(decideNightInstall(input({ isInstalling: true }))).toEqual({
      install: false,
      reason: "installing",
    });
  });
});

describe("night update install — helpers", () => {
  it("names the night by its local day", () => {
    expect(nightOf(new Date(2026, 0, 5, 4, 30))).toBe("2026-01-05");
  });
});

type LocalSession = NonNullable<LocalDirectory["session"]>;
type LocalAgent = LocalSession["agents"] extends ReadonlyMap<string, infer A> ? A : never;
type LocalStatus = WorkspaceDescriptor["status"];

function directory(
  agents: LocalAgent[],
  statuses: LocalStatus[],
  overrides: Partial<LocalSession> = {},
): LocalDirectory {
  return {
    isConnected: true,
    directoryStatus: "ready",
    session: {
      hasHydratedAgents: true,
      hasListedWorkspaces: true,
      agents: new Map(agents.map((agent, index) => [`agent-${index}`, agent])),
      workspaces: new Map(statuses.map((status, index) => [`workspace-${index}`, { status }])),
      ...overrides,
    },
  };
}

describe("night update install — live work", () => {
  const idle: LocalAgent = { status: "idle", waitingOn: 0 };

  it("is quiet when every chat is at rest, read or not", () => {
    expect(readLocalWork(directory([], []))).toBe("quiet");
    expect(
      readLocalWork(
        directory([idle, { status: "closed" }, { status: "error" }], ["done", "attention"]),
      ),
    ).toBe("quiet");
  });

  it("counts a starting or running chat, an archived one not", () => {
    expect(readLocalWork(directory([{ status: "initializing" }], ["done"]))).toBe("chat-busy");
    expect(readLocalWork(directory([{ status: "running" }], ["done"]))).toBe("chat-busy");
    expect(
      readLocalWork(directory([{ status: "running", archivedAt: new Date() }], ["done"])),
    ).toBe("quiet");
  });

  it("counts an idle chat that waits for a background command or another chat", () => {
    const command: LocalAgent = { status: "idle", backgroundWork: { count: 1, runningCount: 1 } };
    expect(readLocalWork(directory([command], ["waiting"]))).toBe("chat-busy");
    expect(readLocalWork(directory([{ status: "idle", waitingOn: 1 }], ["waiting"]))).toBe(
      "chat-busy",
    );
  });

  // The daemon leaves a chat's own helpers and workflows out of what the chat waits on and
  // reports them as the workspace running.
  it("counts an idle chat whose helper or workflow runs", () => {
    expect(readLocalWork(directory([idle, idle], ["done", "running"]))).toBe("workspace-running");
  });

  it("counts an unread error or an open question, which may hide a running helper", () => {
    expect(readLocalWork(directory([idle], ["failed"]))).toBe("workspace-failed");
    expect(readLocalWork(directory([idle], ["needs_input"]))).toBe("workspace-needs_input");
  });

  it("does not take a list that is not loaded for a quiet one", () => {
    const quiet = directory([], []);
    expect(readLocalWork({ ...quiet, session: undefined })).toBe("not-loaded");
    expect(readLocalWork({ ...quiet, isConnected: false })).toBe("not-loaded");
    expect(readLocalWork({ ...quiet, directoryStatus: "revalidating" })).toBe("not-loaded");
    expect(readLocalWork(directory([], [], { hasHydratedAgents: false }))).toBe("not-loaded");
    expect(readLocalWork(directory([], [], { hasListedWorkspaces: false }))).toBe("not-loaded");
  });
});

describe("night update install — log", () => {
  it("says why a due install waits once per reason, and again the next night", () => {
    const lines: string[] = [];
    const logWait = createNightWaitLog((line) => lines.push(line));
    const check = (overrides: Partial<NightInstallInput>) =>
      logWait(decideNightInstall(input(overrides)));

    check({ now: at(3, 59), localWork: "workspace-running" });
    expect(lines).toEqual([]);
    check({ localWork: "workspace-running" });
    check({ localWork: "workspace-running" });
    check({ localWork: "chat-busy" });
    check({ systemIdleMs: 0 });
    check({ localWork: "not-loaded" });
    check({ now: at(8), localWork: "not-loaded" });
    check({ now: new Date(2026, 11, 1, 4), localWork: "not-loaded" });
    check({});
    expect(lines).toEqual([
      "[NightUpdate] Waiting: a workspace's status is running",
      "[NightUpdate] Waiting: a chat is at work or waits for something it started",
      "[NightUpdate] Waiting: the computer is in use",
      "[NightUpdate] Waiting: the chats on this computer are not loaded",
      "[NightUpdate] Waiting: the chats on this computer are not loaded",
    ]);
  });
});
