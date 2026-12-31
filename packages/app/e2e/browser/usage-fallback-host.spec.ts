import { randomUUID } from "node:crypto";
import type { UsageReportEntry } from "@getpaseo/protocol/messages";
import { expect, test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { addConnectedHostAndReload } from "../support/helpers/hosts";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import { seedSidebarFooterPreferences } from "../support/helpers/sidebar-nav-settings";
import { installUsageReportsFixture } from "../support/helpers/usage-reports";
import {
  expectPinnedUsage,
  openUsageFromItem,
  usageModalHost,
} from "../support/helpers/usage-sidebar-item";

// The fork's own spec, beside upstream's usage specs: the release job runs every spec the branch
// changes whole, and upstream's hold cases a px box's fonts and plugins fail (ALM-9023).

const WEEKLY: UsageReportEntry = {
  id: "beta:a",
  account: {},
  fetchedAt: new Date().toISOString(),
  sourceId: "beta",
  sourceLabel: "beta plan",
  report: { status: "available", windows: [{ id: "weekly", label: "Weekly", usedPct: 12 }] },
};

test("with no host picked, a host with nothing pinned to show gives way to one that has", async ({
  page,
}) => {
  test.setTimeout(420_000);
  const secondary = await startIsolatedHostDaemon(
    `srv_usage_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
  );
  try {
    await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);
    await installUsageReportsFixture(page, { lists: [[]] });
    await installUsageReportsFixture(page, { port: secondary.port, lists: [[WEEKLY]] });
    await gotoAppShell(page);
    await addConnectedHostAndReload(page, {
      serverId: secondary.serverId,
      label: "Secondary box",
      port: secondary.port,
    });

    await expectPinnedUsage(page, ["12% Weekly"]);
    // Usage opens on the host whose values the sidebar shows.
    await openUsageFromItem(page);
    await expect(
      page.getByTestId(`usage-host-${secondary.serverId}`).getByText("12% used"),
    ).toBeVisible({ timeout: 30_000 });
    await expect(usageModalHost(page)).toHaveText("Secondary box");
  } finally {
    await secondary.close().catch(() => undefined);
  }
});
