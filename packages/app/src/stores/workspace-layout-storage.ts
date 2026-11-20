import { z } from "zod";
import { readableRecordEntries } from "@/storage/validated-persist-storage";
import type { SplitNode, WorkspaceLayout } from "./workspace-layout-actions";

// COMPAT(providerOptionControls): added in v0.15.0, remove after 2027-05-01. Layouts saved before
// the rename stored the same record as `featureValues`.
function renameLegacyFeatureValues(value: unknown): unknown {
  if (typeof value !== "object" || value === null || !("featureValues" in value)) return value;
  const { featureValues, ...rest } = value as { featureValues: unknown } & Record<string, unknown>;
  return "providerOptions" in rest ? rest : { ...rest, providerOptions: featureValues };
}

const WorkspaceDraftTabSetupStorageSchema = z.preprocess(
  renameLegacyFeatureValues,
  z.object({
    provider: z.string(),
    cwd: z.string(),
    modeId: z.string().nullable(),
    model: z.string().nullable(),
    thinkingOptionId: z.string().nullable(),
    providerOptions: z.record(z.string(), z.json()),
    systemPrompt: z.string().nullable().optional(),
  }),
);
const WorkspaceTabTargetStorageSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("new_tab") }),
  z.object({
    kind: z.literal("draft"),
    draftId: z.string(),
    setup: WorkspaceDraftTabSetupStorageSchema.optional(),
  }),
  z.object({ kind: z.literal("agent"), agentId: z.string() }),
  z.object({
    kind: z.literal("provider_subagent"),
    parentAgentId: z.string(),
    subagentId: z.string(),
  }),
  z.object({ kind: z.literal("terminal"), terminalId: z.string() }),
  z.object({ kind: z.literal("browser"), browserId: z.string() }),
  z.object({ kind: z.literal("changes_tree") }),
  z.object({ kind: z.literal("files") }),
  z.object({ kind: z.literal("pull_request") }),
  z.object({
    kind: z.literal("file"),
    path: z.string(),
    lineStart: z.number().int().positive().optional(),
    lineEnd: z.number().int().positive().optional(),
  }),
  z.object({
    kind: z.literal("working_diff"),
    focusPath: z.string().optional(),
    focusRequestId: z.number().optional(),
    // COMPAT(workingDiffTarget): accepted from pre-canonical tab ids; normalization removes them.
    mode: z.enum(["uncommitted", "base"]).optional(),
    baseRef: z.string().nullable().optional(),
    ignoreWhitespace: z.boolean().optional(),
  }),
  z.object({ kind: z.literal("setup"), workspaceId: z.string() }),
  z.object({ kind: z.literal("commit_diff"), sha: z.string() }),
  z.discriminatedUnion("context", [
    z.object({
      kind: z.literal("plugin"),
      pluginId: z.string(),
      panelId: z.string(),
      context: z.literal("workspace"),
      params: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
      identityKey: z.string().optional(),
    }),
    z.object({
      kind: z.literal("plugin"),
      pluginId: z.string(),
      panelId: z.string(),
      context: z.literal("agent"),
      agentId: z.string(),
      params: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
      identityKey: z.string().optional(),
    }),
  ]),
]);
const WorkspaceTabStorageSchema = z.object({
  tabId: z.string(),
  target: WorkspaceTabTargetStorageSchema,
  createdAt: z.number(),
  state: z.json().optional(),
});
// A tab this build cannot read, such as one of a kind a later build added, leaves its pane with
// its id, so it fails only itself rather than the whole layout (ALM-5138).
function dropUnreadableTabs(value: unknown): unknown {
  if (typeof value !== "object" || value === null || !("tabs" in value)) return value;
  if (!Array.isArray(value.tabs)) return value;
  const pane = value as { tabs: unknown[]; tabIds?: unknown; focusedTabId?: unknown };
  const dropped = new Set<unknown>();
  const tabs = pane.tabs.filter((tab) => {
    if (WorkspaceTabStorageSchema.safeParse(tab).success) return true;
    if (typeof tab === "object" && tab !== null && "tabId" in tab) dropped.add(tab.tabId);
    return false;
  });
  if (tabs.length === pane.tabs.length) return value;
  return {
    ...pane,
    tabs,
    tabIds: Array.isArray(pane.tabIds) ? pane.tabIds.filter((id) => !dropped.has(id)) : pane.tabIds,
    focusedTabId: dropped.has(pane.focusedTabId) ? null : pane.focusedTabId,
  };
}
const SplitNodeStorageSchema: z.ZodType<SplitNode> = z.lazy(() =>
  z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("pane"),
      pane: z.preprocess(
        dropUnreadableTabs,
        z.object({
          id: z.string(),
          tabIds: z.array(z.string()),
          focusedTabId: z.string().nullable(),
          tabs: z.array(WorkspaceTabStorageSchema).optional(),
          hidden: z.boolean().optional(),
        }),
      ),
    }),
    z.object({
      kind: z.literal("group"),
      group: z.object({
        id: z.string(),
        direction: z.enum(["horizontal", "vertical"]),
        children: z.array(SplitNodeStorageSchema),
        sizes: z.array(z.number()),
      }),
    }),
  ]),
);
const WorkspaceLayoutStorageSchema: z.ZodType<WorkspaceLayout> = z.object({
  root: SplitNodeStorageSchema,
  focusedPaneId: z.string().nullable(),
  parentTabIdByTabId: z.record(z.string(), z.string()).optional(),
});
export const WorkspaceLayoutPersistedStateSchema = z.object({
  pinnedAgentIdsByWorkspace: z.record(z.string(), z.array(z.string())).optional(),
  // One workspace's layout this build cannot read starts empty alone (ALM-5138).
  layoutByWorkspace: readableRecordEntries(WorkspaceLayoutStorageSchema),
  splitSizesByWorkspace: z.record(z.string(), z.record(z.string(), z.array(z.number()))).optional(),
  explorerSidebarWidthByWorkspace: z.record(z.string(), z.number()).optional(),
  // COMPAT(explorerSidebarWidth): added in v0.6, remove after 2027-08-25.
  explorerSidebarRatioByWorkspace: z.record(z.string(), z.number()).optional(),
  // COMPAT(explorerSidebarNaming): accepted from builds that called this dock the Side panel.
  sidePanelRatioByWorkspace: z.record(z.string(), z.number()).optional(),
  // The persisted keys keep their pre-rename spelling: a rename here would drop what
  // every existing blob stored under the old one.
  explorerPaneIdByWorkspace: z.record(z.string(), z.string().nullable()).optional(),
  explorerSidebarPaneIdByWorkspace: z.record(z.string(), z.string().nullable()).optional(),
  sidePaneIdByWorkspace: z.record(z.string(), z.string().nullable()).optional(),
  pullRequestTabAutoOpenedByWorkspace: z.record(z.string(), z.literal(true)).optional(),
  // COMPAT(pullRequestAutoAdd): PR detection stopped opening a tab in v0.5; accepted
  // and ignored so upgrading does not discard the layout. Remove after 2027-08-20.
  acknowledgedPullRequestByWorkspace: z.record(z.string(), z.string()).optional(),
});
