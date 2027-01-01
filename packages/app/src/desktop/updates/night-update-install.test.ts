import { describe, expect, it } from "vitest";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import {
  NIGHT_INSTALL_QUIET_MS,
  createNightWaitLog,
  decideNightInstall,
  nightOf,
  readLocalWork,
  type LocalWorkAgent,
  type LocalWorkClient,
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

type LocalStatus = WorkspaceDescriptor["status"];

/** A daemon that answers as the real one does: pages of `limit`, background rows only when asked. */
function daemon(
  agents: Array<Partial<LocalWorkAgent>>,
  statuses: LocalStatus[],
  overrides: Partial<LocalWorkClient> = {},
): LocalWorkClient {
  const pageOf = <Entry>(rows: Entry[], page: { limit: number; cursor?: string }) => {
    const start = Number(page.cursor ?? 0);
    const end = start + page.limit;
    const hasMore = end < rows.length;
    return {
      entries: rows.slice(start, end),
      pageInfo: { hasMore, nextCursor: hasMore ? String(end) : null },
    };
  };
  const rows = agents.map((agent, index) => ({
    agent: { id: `agent-${index}`, status: "idle" as const, waitingOn: 0, ...agent },
  }));
  return {
    supportsBackgroundWorkspaces: () => true,
    fetchAgents: async ({ page, includeBackground }) =>
      pageOf(
        rows.filter(({ agent }) => includeBackground || !agent.background),
        page,
      ),
    fetchWorkspaces: async ({ page }) =>
      pageOf(
        statuses.map((status) => ({ status })),
        page,
      ),
    listProviderSubagents: async () => ({ subagents: [{ status: "completed" }] }),
    ...overrides,
  };
}

describe("night update install — live work", () => {
  const idle = {};

  it("is quiet when every chat is at rest, read or not", async () => {
    expect(await readLocalWork(daemon([], []))).toBe("quiet");
    expect(
      await readLocalWork(
        daemon(
          [idle, { background: true }, { status: "closed" }, { status: "error" }],
          ["done", "attention"],
        ),
      ),
    ).toBe("quiet");
  });

  it("counts a starting or running chat, a background one too", async () => {
    expect(await readLocalWork(daemon([{ status: "initializing" }], ["done"]))).toBe("chat-busy");
    expect(await readLocalWork(daemon([{ status: "running" }], ["done"]))).toBe("chat-busy");
    expect(await readLocalWork(daemon([{ status: "running", background: true }], ["done"]))).toBe(
      "chat-busy",
    );
  });

  it("counts an idle chat that waits for a background command or another chat", async () => {
    const command = { waitingOn: undefined, backgroundWork: { count: 1, runningCount: 1 } };
    expect(await readLocalWork(daemon([command], ["done"]))).toBe("chat-busy");
    expect(await readLocalWork(daemon([{ waitingOn: 1 }], ["done"]))).toBe("chat-busy");
  });

  // The daemon leaves a chat's own helpers and workflows out of what the chat waits on and
  // reports them as the workspace running.
  it("counts an idle chat whose helper or workflow runs", async () => {
    expect(await readLocalWork(daemon([idle, idle], ["done", "running"]))).toBe(
      "workspace-running",
    );
  });

  it("counts an idle background chat whose helper runs, which no workspace shows", async () => {
    const client = daemon([idle, { background: true }], ["done"], {
      listProviderSubagents: async (id) => ({
        subagents: id === "agent-1" ? [{ status: "completed" }, { status: "running" }] : [],
      }),
    });
    expect(await readLocalWork(client)).toBe("background-helper");
  });

  it("does not ask a closed background chat for helpers, as it can have none", async () => {
    const closed = { background: true, status: "closed" as const };
    const running = async () => ({ subagents: [{ status: "running" }] });
    const fail = async () => {
      throw new Error("the provider could not be loaded");
    };
    for (const listProviderSubagents of [running, fail]) {
      expect(await readLocalWork(daemon([closed], ["done"], { listProviderSubagents }))).toBe(
        "quiet",
      );
    }
  });

  it("counts a background chat whose next turn starts while the daemon is asked", async () => {
    const atRest = daemon([{ background: true }], ["done"]);
    const atWork = daemon([{ background: true, status: "running" }], ["done"]);
    let isAtWork = false;
    const client: LocalWorkClient = {
      ...atRest,
      fetchAgents: (query) => (isAtWork ? atWork : atRest).fetchAgents(query),
      fetchWorkspaces: (query) => {
        isAtWork = true;
        return atRest.fetchWorkspaces(query);
      },
    };
    expect(await readLocalWork(client)).toBe("chat-busy");
  });

  it("counts an unread error or an open question, which may hide a running helper", async () => {
    expect(await readLocalWork(daemon([idle], ["failed"]))).toBe("workspace-failed");
    expect(await readLocalWork(daemon([idle], ["needs_input"]))).toBe("workspace-needs_input");
  });

  it("reads past the first page of chats and of workspaces", async () => {
    const quiet = Array.from({ length: 200 }, () => ({}));
    expect(await readLocalWork(daemon([...quiet, { status: "running" }], []))).toBe("chat-busy");
    const done = Array.from({ length: 200 }, (): LocalStatus => "done");
    expect(await readLocalWork(daemon([], [...done, "running"]))).toBe("workspace-running");
  });

  it("does not take a daemon that is away or answers with an error for a quiet one", async () => {
    const fail = async () => {
      throw new Error("no answer");
    };
    expect(await readLocalWork(null)).toBe("not-loaded");
    expect(await readLocalWork(daemon([], [], { fetchAgents: fail }))).toBe("not-loaded");
    expect(await readLocalWork(daemon([], [], { fetchWorkspaces: fail }))).toBe("not-loaded");
    expect(
      await readLocalWork(daemon([{ background: true }], [], { listProviderSubagents: fail })),
    ).toBe("not-loaded");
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
      "[NightUpdate] Waiting: the chats on this computer could not be read",
      "[NightUpdate] Waiting: the chats on this computer could not be read",
    ]);
  });
});
