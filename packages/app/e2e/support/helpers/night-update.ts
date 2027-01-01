import { expect, type Page } from "@playwright/test";

interface NightUpdateHost {
  installs: number;
}

/**
 * Poses as the desktop app on this computer's daemon in the Auto update mode, with an update
 * downloaded, nobody at the computer and the clock at 04:30. Call before the first navigation, in
 * a test whose time zone is UTC.
 */
export async function installNightUpdateHost(page: Page): Promise<void> {
  const serverId = process.env.E2E_SERVER_ID;
  if (!serverId) {
    throw new Error("E2E_SERVER_ID is not set");
  }
  await page.clock.install({ time: new Date("2027-01-02T04:30:00Z") });
  await page.addInitScript((localServerId: string) => {
    const host: NightUpdateHost = { installs: 0 };
    (window as unknown as { __nightUpdate: NightUpdateHost }).__nightUpdate = host;
    const daemonStatus = () => ({
      serverId: localServerId,
      status: "running",
      listen: null,
      hostname: null,
      pid: null,
      home: "",
      version: null,
      desktopManaged: true,
      error: null,
    });
    const commands: Record<string, () => unknown> = {
      desktop_daemon_status: daemonStatus,
      start_desktop_daemon: daemonStatus,
      get_desktop_settings: () => ({
        releaseChannel: "stable",
        updates: { mode: "automatic" },
        notifications: { playSound: true },
        daemon: { manageBuiltInDaemon: true, keepRunningAfterQuit: true },
      }),
      desktop_get_system_idle_time: () => 60 * 60 * 1000,
      desktop_get_runtime_info: () => ({ appVersion: "0.21.3" }),
      check_app_update: () => ({
        hasUpdate: true,
        readyToInstall: true,
        downloading: false,
        currentVersion: "0.21.3",
        latestVersion: "0.21.4",
      }),
      install_app_update: () => {
        host.installs += 1;
        return { installed: true, version: "0.21.4", message: "Installed" };
      },
    };
    (window as unknown as { paseoDesktop: unknown }).paseoDesktop = {
      platform: "linux",
      invoke: async (command: string) => commands[command]?.() ?? null,
      getPendingOpenProject: async () => null,
      events: { on: async () => () => undefined },
    };
  }, serverId);
}

/** The app's `[NightUpdate]` log lines, collected from now on. */
export function collectNightUpdateLog(page: Page): string[] {
  const lines: string[] = [];
  page.on("console", (message) => {
    if (message.text().startsWith("[NightUpdate]")) lines.push(message.text());
  });
  return lines;
}

/** Lets one check of the night install come due. */
export async function passNightCheck(page: Page): Promise<void> {
  await page.clock.fastForward(61_000);
}

/** Lets checks come due until the log's last line is `line`. */
export async function expectNightUpdateLog(
  page: Page,
  lines: readonly string[],
  line: string,
): Promise<void> {
  await expect
    .poll(
      async () => {
        await passNightCheck(page);
        return lines.at(-1);
      },
      { timeout: 30_000, intervals: [1_000] },
    )
    .toBe(line);
}

export async function nightUpdateInstalls(page: Page): Promise<number> {
  return page.evaluate(
    () => (window as unknown as { __nightUpdate: NightUpdateHost }).__nightUpdate.installs,
  );
}
