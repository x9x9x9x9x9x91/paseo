import { describe, expect, it } from "vitest";
import {
  NIGHT_INSTALL_QUIET_MS,
  decideNightInstall,
  hasBusyChats,
  nightOf,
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
    localChatsBusy: false,
    resumeOnStartup: false,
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

  it("waits for chats mid-turn on this computer when the host does not resume them", () => {
    expect(decideNightInstall(input({ localChatsBusy: true }))).toEqual({
      install: false,
      reason: "chats-busy",
    });
    expect(decideNightInstall(input({ localChatsBusy: null }))).toEqual({
      install: false,
      reason: "chats-busy",
    });
    expect(decideNightInstall(input({ localChatsBusy: true, resumeOnStartup: null }))).toEqual({
      install: false,
      reason: "chats-busy",
    });
  });

  it("installs over chats mid-turn when the host resumes them on startup", () => {
    expect(decideNightInstall(input({ localChatsBusy: true, resumeOnStartup: true })).install).toBe(
      true,
    );
    expect(decideNightInstall(input({ localChatsBusy: null, resumeOnStartup: true })).install).toBe(
      true,
    );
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

  it("counts running and starting chats as busy, archived ones not", () => {
    const now = new Date();
    expect(hasBusyChats(new Map())).toBe(false);
    expect(hasBusyChats(new Map([["a", { status: "idle" as const }]]))).toBe(false);
    expect(hasBusyChats(new Map([["a", { status: "closed" as const }]]))).toBe(false);
    expect(hasBusyChats(new Map([["a", { status: "running" as const }]]))).toBe(true);
    expect(hasBusyChats(new Map([["a", { status: "initializing" as const }]]))).toBe(true);
    expect(hasBusyChats(new Map([["a", { status: "running" as const, archivedAt: now }]]))).toBe(
      false,
    );
  });
});
