import type { TFunction } from "i18next";
import type {
  ResolvedSidebarRowVisibility,
  SidebarRowVisibility,
} from "@/components/sidebar/sidebar-group-visibility";
import type { SidebarItemKind } from "@/components/sidebar/sidebar-metrics";
import type { SidebarSort } from "@/components/sidebar/sidebar-sort";
import type { StatusBucket } from "@/hooks/sidebar-status-view-model";
import type { PinnedSidebarKeys } from "@/hooks/use-sidebar-pins";
import type {
  SidebarProjectEntry,
  SidebarStateBucket,
  SidebarWorkspaceEntry,
  SidebarWorkspacePlacement,
} from "@/hooks/use-sidebar-workspaces-list";
import type { HostBadgeModel } from "@/hosts/appearance";
import type { SidebarFolder } from "@/stores/sidebar-folders-store";
import type { SidebarGroupMode } from "@/stores/sidebar-view-store";
import type { SidebarProjectHostTarget } from "@/utils/sidebar-project-row-model";
import type { SidebarShortcutModel } from "@/utils/sidebar-shortcuts";

export type WorkspaceRef = Pick<SidebarWorkspaceEntry, "serverId" | "workspaceId">;

export type Fold =
  | { kind: "pinned" | "workspaces" }
  | { kind: "project"; viewKey: string }
  | { kind: "group"; key: string }
  /** `filterKey` is the project filter the fold is made under, empty for none (ALM-5054). */
  | { kind: "folder"; folderId: string; filterKey: string };

export type RowOrder = { kind: "pins" } | { kind: "workspaces"; viewKey: string };

/**
 * `projects` is the project list, folders among its projects; `folderProjects` is the projects
 * inside one open folder, which drag among themselves. Both persist as the project order.
 */
export type SectionOrder = { kind: "projects" } | { kind: "folderProjects"; folderId: string };

export type CreateTarget =
  | {
      kind: "inProject";
      /** Default capable host when the active workspace's host is not an online capable host. */
      fallbackHost: SidebarProjectHostTarget;
      /** Online capable hosts; preferred when matching the active workspace's host. */
      connectedHosts: readonly SidebarProjectHostTarget[];
      displayName: string;
      testID: string;
      ghostTestID: string;
    }
  | {
      kind: "noProject";
      /** Default serverId when the active workspace's host is not an online capable host. */
      fallbackServerId: string;
      /** Online hosts capable of projectless workspaces; preferred when active. */
      connectedCapableServerIds: readonly string[];
      testID: string;
    };

export type Mark =
  | { kind: "icon"; viewKey: string; uri: string | null; status: SidebarStateBucket | null }
  | { kind: "bucket"; bucket: StatusBucket }
  | { kind: "folder" }
  | { kind: "projectFolder"; open: boolean };

export type ProjectHeaderMenu = Pick<SidebarProjectEntry, "viewKey" | "hosts" | "projectName">;

export interface Header {
  level: "section" | "group";
  title: string;
  label: string;
  mark: Mark | null;
  fold: Fold;
  collapsed: boolean;
  chevron: "afterTitle" | "adaptive" | "trailing";
  ruled?: boolean;
  showRule?: boolean;
  displayMenu: boolean;
  create: CreateTarget | null;
  menu: ProjectHeaderMenu | null;
  /** A sidebar folder's header: right-click renames or removes the folder (ALM-5044). */
  folder?: SidebarFolder;
  testID: string;
  inlineChevronTestID?: string;
}

export interface SidebarRowPlacement {
  key: string;
  project: { name: string; icon: string | null } | null;
  hostBadge: HostBadgeModel | null;
  canPin: boolean;
}

export type SectionRowVisibility = SidebarRowVisibility<SidebarRowPlacement, RowOrder>;

export type ResolvedSectionRows = ResolvedSidebarRowVisibility<SidebarRowPlacement, RowOrder>;

export type Block =
  | {
      kind: "sections";
      items: readonly SidebarSection[];
      order: SectionOrder | null;
      testID?: string;
    }
  | { kind: "empty"; view: "clearFilters" | "addOrImport" | "loading" }
  | { kind: "create"; target: Extract<CreateTarget, { kind: "inProject" }> };

export interface SectionBodySpacing {
  first: SidebarItemKind;
  last?: SidebarItemKind;
}

export interface SidebarSection {
  /** Namespaced UI identity, separate from persisted fold keys. */
  key: string;
  /** Raw project viewKey for a sortable child section; null when not reorderable. */
  orderKey: string | null;
  /** Key used for ephemeral Show more/less expansion state. */
  expandKey: string | null;
  header: Header | null;
  /** Structural row visibility model for sections that render workspace rows directly. */
  rows: SectionRowVisibility | null;
  body: readonly Block[];
  layout: "section" | "group";
  /**
   * A folder's projects, as order keys, in the order the list shows them: a dragged folder
   * carries them, folded or open.
   */
  memberOrderKeys?: readonly string[];
  bodySpacing?: SectionBodySpacing;
  accessibilityLabel?: string;
  testID?: string;
}

export interface SidebarProjection {
  sections: readonly SidebarSection[];
  shortcuts: SidebarShortcutModel;
  scrollTestID: string;
}

export interface HostSidebarCapabilities {
  workspaceMultiplicity: boolean;
  projectlessWorkspaces: boolean;
}

export interface SidebarProjectionInput {
  projects: SidebarProjectEntry[];
  unownedWorkspaces: SidebarWorkspacePlacement[];
  pinnedKeys: PinnedSidebarKeys;
  pinnedWorkspaceOrder: string[];
  workspaceEntriesByKey: ReadonlyMap<string, SidebarWorkspaceEntry>;
  projectNamesByViewKey: Map<string, string>;
  groupMode: SidebarGroupMode;
  workspaceSort: SidebarSort;
  /** False when a host predates the Created and Last prompt times. */
  workspaceSortSupported: boolean;
  pinnedCollapsed: boolean;
  /** The Workspaces section is folded to its header, so none of its rows are reachable. */
  workspacesCollapsed: boolean;
  collapsedProjectKeys: ReadonlySet<string>;
  collapsedWorkspaceGroupKeys: ReadonlySet<string>;
  /** Project mode's folders: the list and the shortcuts show the projects as the folders hold them. */
  folders?: readonly SidebarFolder[];
  folderIdByProjectKey?: Readonly<Record<string, string>>;
  /** Which project filter is on, empty for none: a fold made under it is its own (ALM-5054). */
  projectFilterKey?: string;
  t: TFunction;
}

export type ProjectionInput = SidebarProjectionInput & {
  expanded: ReadonlySet<string>;
  badges: ReadonlyMap<string, HostBadgeModel>;
  icons: ReadonlyMap<string, string | null>;
  pinning: ReadonlySet<string>;
  allServerIds?: readonly string[];
  connected: ReadonlySet<string>;
  capabilities: ReadonlyMap<string, HostSidebarCapabilities>;
  hasActiveFilter: boolean;
  sidebarFilterEmpty: boolean;
  isInitialLoad: boolean;
};
