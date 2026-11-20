import { useCallback, useEffect, useMemo, type MutableRefObject, type ReactNode } from "react";
import { View } from "react-native";
import type { GestureType } from "react-native-gesture-handler";
import { StyleSheet } from "react-native-unistyles";
import {
  SidebarListScroll,
  useSidebarListBottomInsets,
} from "@/components/sidebar/sidebar-list-scroll";
import { SidebarToastStage } from "@/components/sidebar/sidebar-toast-region";
import { useSidebarWorkspacePinController } from "@/hooks/use-sidebar-workspace-pin";
import { registerSidebarVisibleWorkspaceKeysReader } from "@/sidebar-selection";
import {
  SidebarFolderActionsProvider,
  type SidebarFolderActions,
} from "@/components/sidebar/sidebar-folder-menu";
import { projectKeysWithProjectInFolder } from "@/components/sidebar/sidebar-folders";
import { useSidebarFoldersStore } from "@/stores/sidebar-folders-store";
import { useSidebarOrderStore } from "@/stores/sidebar-order-store";
import {
  moveProjectsIntoFolderWithOrder,
  persistProjectOrder,
  persistRowReorder,
  persistSectionReorder,
  regroupProjectOrder,
  setProjectOrderIfChanged,
  toggleSidebarFold,
} from "./actions";
import { useSidebarModelStores, useSidebarVisualSnapshot } from "./model-provider";
import { collectProjectListOrderKeys, collectVisibleKeys } from "./projection";
import { SidebarSectionView, type SidebarSectionCallbacks } from "./sidebar-section";
import { SidebarWorkspaceSwitchProvider } from "./sidebar-workspace-switch-context";
import type { Fold, RowOrder, SectionOrder } from "./types";

export interface SidebarWorkspaceListProps {
  /** Called before navigating to a new-workspace creation route (never for workspace switching). */
  onBeforeCreateNavigate?: () => void;
  onAddProject?: () => void;
  onImportSession?: () => void;
  /** Gesture ref for coordinating with parent gestures (e.g., sidebar close). */
  parentGestureRef?: MutableRefObject<GestureType | undefined>;
  dragGestureHostActive?: boolean;
  /** Scrolls ahead of the first section. */
  leading?: ReactNode;
}

/**
 * The single generic sidebar workspace list. Renders `SidebarSection[]` from the unified
 * projection strictly from section data and declared capabilities.
 */
export function SidebarWorkspaceList({
  onBeforeCreateNavigate,
  onAddProject,
  onImportSession,
  parentGestureRef,
  dragGestureHostActive,
  leading,
}: SidebarWorkspaceListProps) {
  const stores = useSidebarModelStores();
  const { projection, scrollResetVersion } = useSidebarVisualSnapshot();
  const { toasts: toastsEnd } = useSidebarListBottomInsets();
  const toastAreaStyle = useMemo(() => [styles.toastArea, { bottom: toastsEnd }], [toastsEnd]);
  const onToggleWorkspacePin = useSidebarWorkspacePinController();

  // Supply committed visible keys directly from the external snapshot stores (zero render-time refs).
  useEffect(() => {
    return registerSidebarVisibleWorkspaceKeysReader(() =>
      collectVisibleKeys(
        stores.visualStore.getSnapshot().projection.sections,
        stores.selectionStore.getEffectiveKey(),
      ),
    );
  }, [stores]);

  const onToggleFold = useCallback((fold: Fold) => {
    toggleSidebarFold(fold);
  }, []);

  const onToggleMore = useCallback(
    (expandKey: string) => {
      stores.toggleExpanded(expandKey);
    },
    [stores],
  );

  const onReorderRows = useCallback((order: RowOrder, reorderedVisibleKeys: string[]) => {
    persistRowReorder(order, reorderedVisibleKeys);
  }, []);

  const onReorderSections = useCallback(
    (order: SectionOrder, reorderedVisibleKeys: string[]) => {
      if (order.kind === "folderProjects") {
        // Inside an open folder the projects drag among themselves; the list around it stays.
        persistProjectOrder(
          collectProjectListOrderKeys(stores.visualStore.getSnapshot().projection.sections, {
            folderId: order.folderId,
            keys: reorderedVisibleKeys,
          }),
        );
        return;
      }
      persistSectionReorder(order, reorderedVisibleKeys);
    },
    [stores],
  );

  const folderActions = useSidebarListFolderActions(stores);

  const callbacks = useMemo<SidebarSectionCallbacks>(
    () => ({
      onToggleFold,
      onToggleMore,
      onReorderRows,
      onReorderSections,
      onToggleWorkspacePin,
      onBeforeCreateNavigate,
      onAddProject,
      onImportSession,
      parentGestureRef,
      dragGestureHostActive,
    }),
    [
      dragGestureHostActive,
      onAddProject,
      onBeforeCreateNavigate,
      onImportSession,
      onReorderRows,
      onReorderSections,
      onToggleFold,
      onToggleMore,
      onToggleWorkspacePin,
      parentGestureRef,
    ],
  );

  return (
    <SidebarWorkspaceSwitchProvider>
      <SidebarFolderActionsProvider value={folderActions}>
        <View style={styles.container}>
          <View style={styles.listArea}>
            <SidebarListScroll
              leading={leading}
              testID={projection.scrollTestID}
              scrollResetKey={scrollResetVersion}
            >
              {projection.sections.map((section) => (
                <SidebarSectionView key={section.key} section={section} callbacks={callbacks} />
              ))}
            </SidebarListScroll>
          </View>
          <View style={toastAreaStyle} pointerEvents="box-none">
            <SidebarToastStage />
          </View>
        </View>
      </SidebarFolderActionsProvider>
    </SidebarWorkspaceSwitchProvider>
  );
}

/**
 * What the project and folder menus can do with folders (ALM-5044). Every move is a project
 * order: a project put in a folder joins it at its end, and a removed folder's projects stay
 * where it stood. The actions read the list at the moment of the click, so the context changes
 * only when the folders a project can be moved into do, not with every status update.
 */
function useSidebarListFolderActions(
  stores: ReturnType<typeof useSidebarModelStores>,
): SidebarFolderActions {
  // Every folder, a folder a filter hides included: the picker is no list of rows (ALM-5054).
  const folders = useSidebarFoldersStore((state) => state.folders);
  const landingFolderId = useSidebarFoldersStore((state) => state.landingFolderId);

  return useMemo<SidebarFolderActions>(() => {
    const visibleProjectKeys = () =>
      collectProjectListOrderKeys(stores.visualStore.getSnapshot().projection.sections);
    // Both read every project the hosts shown hold, those a project filter hides too, since a
    // folder is filled and landed for the whole list, not the filtered one (ALM-5108).
    const allProjects = () => stores.displayStore.getSnapshot().allProjects;
    return {
      folders,
      landingFolderId,
      moveLooseProjectsToFolder: (folderId) => {
        moveProjectsIntoFolderWithOrder(folderId, () =>
          useSidebarFoldersStore.getState().moveLooseProjectsToFolder(folderId, allProjects()),
        );
      },
      toggleLandingFolder: (folderId) => {
        const store = useSidebarFoldersStore.getState();
        if (store.landingFolderId === folderId) {
          store.setLandingFolder(null, [], []);
          return;
        }
        store.setLandingFolder(
          folderId,
          allProjects().map((project) => project.viewKey),
          stores.displayStore.getSnapshot().hydratedServerIds,
        );
      },
      folderIdOf: (projectKey) =>
        useSidebarFoldersStore.getState().folderIdByProjectKey[projectKey] ?? null,
      moveProjectToFolder: (projectKey, folderId) => {
        const store = useSidebarFoldersStore.getState();
        if ((store.folderIdByProjectKey[projectKey] ?? null) === folderId) return;
        // Read on the whole order, so a folder whose projects a filter hides keeps its place.
        if (folderId !== null) {
          setProjectOrderIfChanged(
            projectKeysWithProjectInFolder({
              projectKeys: useSidebarOrderStore.getState().getProjectOrder(),
              folderIdByProjectKey: store.folderIdByProjectKey,
              projectKey,
              folderId,
            }),
          );
        }
        store.moveProjectToFolder(projectKey, folderId);
        if (folderId === null) regroupProjectOrder();
      },
      createFolderWithProject: (name, projectKey) => {
        useSidebarFoldersStore.getState().createFolder(name, projectKey);
        regroupProjectOrder();
      },
      renameFolder: (folderId, name) => {
        useSidebarFoldersStore.getState().renameFolder(folderId, name);
      },
      removeFolder: (folderId) => {
        // The folder's list order is made the project order first, which gathers its projects at
        // its place, those a filter hides too, so a member the order had elsewhere does not land
        // there once it is loose.
        persistProjectOrder(visibleProjectKeys());
        useSidebarFoldersStore.getState().removeFolder(folderId);
      },
    };
  }, [folders, landingFolderId, stores]);
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  listArea: {
    flex: 1,
    minHeight: 0,
  },
  toastArea: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
  },
});
