import {
  projectOrderGroupedByFolder,
  projectOrderWithListOrder,
  projectKeysWithProjectsInFolder,
} from "@/components/sidebar/sidebar-folders";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import { useSidebarFoldersStore } from "@/stores/sidebar-folders-store";
import { useSidebarOrderStore } from "@/stores/sidebar-order-store";
import { hasVisibleOrderChanged, mergeWithRemainder } from "@/utils/sidebar-reorder";
import type { Fold, RowOrder, SectionOrder } from "./types";

export function toggleSidebarFold(fold: Fold): void {
  const collapsed = useSidebarCollapsedSectionsStore.getState();
  switch (fold.kind) {
    case "pinned":
      collapsed.togglePinnedCollapsed();
      break;
    case "workspaces":
      collapsed.toggleWorkspacesCollapsed();
      break;
    case "project":
      collapsed.toggleProjectCollapsed(fold.viewKey);
      break;
    case "group":
      collapsed.toggleWorkspaceGroupCollapsed(fold.key);
      break;
    case "folder": {
      // Under a project filter a click folds the folder for that filter only, never its saved
      // fold (ALM-5054).
      const folders = useSidebarFoldersStore.getState();
      if (fold.filterKey) folders.toggleFolderFoldUnderFilter(fold.filterKey, fold.folderId);
      else folders.toggleFolderCollapsed(fold.folderId);
      break;
    }
  }
}

export function persistRowReorder(order: RowOrder, reorderedVisibleKeys: string[]): boolean {
  const orderStore = useSidebarOrderStore.getState();
  if (order.kind === "pins") {
    const currentOrder = orderStore.getPinnedWorkspaceOrder();
    if (!hasVisibleOrderChanged({ currentOrder, reorderedVisibleKeys })) return false;
    orderStore.setPinnedWorkspaceOrder(mergeWithRemainder({ currentOrder, reorderedVisibleKeys }));
    return true;
  }
  const currentOrder = orderStore.getWorkspaceOrder(order.viewKey);
  if (!hasVisibleOrderChanged({ currentOrder, reorderedVisibleKeys })) return false;
  orderStore.setWorkspaceOrder(
    order.viewKey,
    mergeWithRemainder({ currentOrder, reorderedVisibleKeys }),
  );
  return true;
}

/**
 * Persists a `projects` order. The caller turns a `folderProjects` order into the whole list's
 * project order first, since only the list knows where the folder stands.
 */
export function persistSectionReorder(
  order: SectionOrder,
  reorderedVisibleKeys: string[],
): boolean {
  if (order.kind !== "projects") return false;
  return persistProjectOrder(reorderedVisibleKeys);
}

/**
 * Persists the project list's visible project order, each folder's projects in its place. The
 * list may be narrowed by a filter: its new order is merged into the whole project order place by
 * place, so a project it hides stays where it stands and a folder takes its hidden projects along
 * (ALM-5054).
 */
export function persistProjectOrder(reorderedVisibleKeys: string[]): boolean {
  const folderState = useSidebarFoldersStore.getState();
  return setProjectOrderIfChanged(
    projectOrderWithListOrder({
      currentOrder: useSidebarOrderStore.getState().getProjectOrder(),
      listProjectKeys: reorderedVisibleKeys,
      folders: folderState.folders,
      folderIdByProjectKey: folderState.folderIdByProjectKey,
    }),
  );
}

/**
 * Keeps each folder's projects side by side in the project order. A project taken out of the
 * middle of a folder, loose or into a new folder, would split that folder in the order, and a
 * filtered list could then show it elsewhere (ALM-5054).
 */
export function regroupProjectOrder(): boolean {
  const folderState = useSidebarFoldersStore.getState();
  return setProjectOrderIfChanged(
    projectOrderGroupedByFolder({
      order: useSidebarOrderStore.getState().getProjectOrder(),
      folders: folderState.folders,
      folderIdByProjectKey: folderState.folderIdByProjectKey,
    }),
  );
}

/**
 * Runs `change`, a folder store change that puts projects into `folderId`, then takes the
 * projects it moved to the folder's end in the project order, as a move from a project's menu
 * does, so the folder keeps its place (ALM-5108).
 */
export function moveProjectsIntoFolderWithOrder(folderId: string, change: () => void): void {
  const before = useSidebarFoldersStore.getState();
  change();
  const after = useSidebarFoldersStore.getState();
  if (after === before) return;
  const movingKeys = Object.entries(after.folderIdByProjectKey)
    .filter(([key, id]) => id === folderId && before.folderIdByProjectKey[key] !== id)
    .map(([key]) => key);
  if (movingKeys.length === 0) return;
  setProjectOrderIfChanged(
    projectKeysWithProjectsInFolder({
      projectKeys: useSidebarOrderStore.getState().getProjectOrder(),
      folderIdByProjectKey: before.folderIdByProjectKey,
      movingKeys,
      folderId,
    }),
  );
}

/** Sets the whole project order unless it is the one already kept. */
export function setProjectOrderIfChanged(nextProjectOrder: string[]): boolean {
  const orderStore = useSidebarOrderStore.getState();
  const currentOrder = orderStore.getProjectOrder();
  if (
    nextProjectOrder.length === currentOrder.length &&
    nextProjectOrder.every((key, index) => key === currentOrder[index])
  ) {
    return false;
  }
  orderStore.setProjectOrder(nextProjectOrder);
  return true;
}
