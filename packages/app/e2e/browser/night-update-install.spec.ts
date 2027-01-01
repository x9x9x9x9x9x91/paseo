import { expect, isolatedHostTest as test } from "../support/fixtures";
import {
  collectNightUpdateLog,
  expectNightUpdateLog,
  installNightUpdateHost,
  nightUpdateInstalls,
  passNightCheck,
} from "../support/helpers/night-update";
import { createProviderSubagentArchiveWorkspace } from "../support/helpers/subagents";

test.use({ timezoneId: "UTC" });

test("the night install waits for an idle chat's running helper, then installs once it is gone", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const lines = collectNightUpdateLog(page);
  await installNightUpdateHost(page);
  const lead = await createProviderSubagentArchiveWorkspace(page);
  try {
    await lead.sendPrompt("spawn-mixed");
    const { status, waitingOn } = await lead.workspace.client.waitForAgentUpsert(
      lead.parentAgentId,
      (snapshot) => snapshot.status === "idle",
    );
    // The chat itself says nothing of its helper; only its workspace's status does.
    expect({ status, waitingOn: waitingOn ?? 0 }).toEqual({ status: "idle", waitingOn: 0 });

    const waiting = "[NightUpdate] Waiting: a workspace's status is running";
    await expectNightUpdateLog(page, lines, waiting);
    await passNightCheck(page);
    await passNightCheck(page);
    expect(lines.filter((line) => line === waiting)).toHaveLength(1);
    expect(await nightUpdateInstalls(page)).toBe(0);

    await lead.workspace.client.archiveAgent(lead.parentAgentId);
    await expectNightUpdateLog(page, lines, "[NightUpdate] Installing the downloaded update");
    expect(await nightUpdateInstalls(page)).toBe(1);
  } finally {
    await lead.cleanup();
  }
});
