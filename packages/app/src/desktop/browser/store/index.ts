import { useSyncExternalStore } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { BrowserAutomationBrowserIdSchema } from "@getpaseo/protocol/browser-automation/rpc-schemas";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import {
  createValidatedPersistStorage,
  keepStoredState,
} from "@/storage/validated-persist-storage";
import {
  followOtherWindowsWritesByKey,
  mergeFollowedEntries,
  type OtherWindowsWrites,
} from "@/storage/follow-other-windows";
import {
  applyBrowserPatch,
  BrowserIndexStateSchema,
  type BrowserIndexState,
  type BrowserRecord,
  type BrowserRecordPatch,
  type BrowserRoutingMode,
  type BrowserViewport,
  createBrowserRecord,
  normalizeBrowserIndexState,
  normalizeBrowserUrl,
  removeBrowserFromIndex,
  resolveBrowserRoutingMode,
  sanitizeBrowsersForPersist,
  trimNonEmpty,
} from "./state";

export {
  createFixedBrowserViewport,
  resolveBrowserRoutingMode,
  RESPONSIVE_BROWSER_VIEWPORT,
  type BrowserRecord,
  type BrowserRoutingMode,
  type BrowserViewport,
} from "./state";

interface BrowserStoreState extends BrowserIndexState {
  createBrowser: (input?: {
    initialUrl?: string;
    routingMode?: BrowserRoutingMode;
    profileSlug?: string;
  }) => string;
  updateBrowser: (browserId: string, patch: BrowserRecordPatch) => void;
  setBrowserViewport: (browserId: string, viewport: BrowserViewport) => void;
  setBrowserRoutingMode: (browserId: string, routingMode: BrowserRoutingMode) => void;
  removeBrowser: (browserId: string) => void;
}

function createBrowserId(): string {
  let browserId: string;
  if (typeof globalThis.crypto?.randomUUID === "function") {
    browserId = globalThis.crypto.randomUUID();
  } else {
    const randomSuffix = Math.random().toString(16).slice(2) || "0";
    browserId = `${Date.now()}-${randomSuffix}`;
  }
  return BrowserAutomationBrowserIdSchema.parse(browserId);
}

let otherWindowsBrowserWrites: OtherWindowsWrites | null = null;
let browsersRestored = false;

export const useBrowserStore = create<BrowserStoreState>()(
  persist(
    (set) => ({
      browsersById: {},
      createBrowser: (input) => {
        const browserId = createBrowserId();
        const record = createBrowserRecord({
          browserId,
          initialUrl: input?.initialUrl,
          routingMode: input?.routingMode,
          profileSlug: input?.profileSlug,
          now: Date.now(),
        });

        set((state) => ({
          browsersById: {
            ...state.browsersById,
            [browserId]: record,
          },
        }));

        return browserId;
      },
      updateBrowser: (browserId, patch) => {
        set((state) => applyBrowserPatch(state, browserId, patch));
      },
      setBrowserViewport: (browserId, viewport) => {
        set((state) => applyBrowserPatch(state, browserId, { viewport }));
      },
      setBrowserRoutingMode: (browserId, routingMode) => {
        set((state) => applyBrowserPatch(state, browserId, { routingMode }));
      },
      removeBrowser: (browserId) => {
        set((state) => removeBrowserFromIndex(state, browserId));
      },
    }),
    {
      name: "workspace-browser-store",
      storage: createValidatedPersistStorage(AsyncStorage, BrowserIndexStateSchema),
      migrate: keepStoredState<BrowserIndexState>,
      partialize: (state) => sanitizeBrowsersForPersist(state),
      // Another window's write takes in only the browsers it changed, so this window keeps the
      // live state (loading, last error) of the ones it shows (ALM-5115).
      // Set after the first read, a failed one too, so a later follow merges key by key.
      onRehydrateStorage: () => () => {
        browsersRestored = true;
      },
      merge: (persistedState, currentState) => {
        const stored = normalizeBrowserIndexState(persistedState);
        const before = otherWindowsBrowserWrites?.takeStateBefore();
        if (!before) {
          return {
            ...currentState,
            // The first browser action can load this module and create a tab in the
            // same turn, before AsyncStorage returns the previously saved tabs.
            browsersById: {
              ...stored.browsersById,
              ...currentState.browsersById,
            },
          };
        }
        return {
          ...currentState,
          browsersById: mergeFollowedEntries({
            before: before.browsersById,
            storedRaw: (persistedState as { browsersById?: unknown } | undefined)?.browsersById,
            stored: stored.browsersById,
            local: currentState.browsersById,
          }),
        };
      },
    },
  ),
);

// Each app window keeps its own browsers in memory and writes all of them; this takes in the ones
// another window opened, moved or closed (ALM-5115).
otherWindowsBrowserWrites = followOtherWindowsWritesByKey(
  useBrowserStore,
  undefined,
  () => browsersRestored,
);

export function getBrowserRecord(browserId: string): BrowserRecord | null {
  const normalizedBrowserId = trimNonEmpty(browserId);
  if (!normalizedBrowserId) {
    return null;
  }
  return useBrowserStore.getState().browsersById[normalizedBrowserId] ?? null;
}

export function createWorkspaceBrowser(input?: {
  initialUrl?: string;
  routingMode?: BrowserRoutingMode;
  profileSlug?: string;
}): {
  browserId: string;
  url: string;
} {
  const browserId = useBrowserStore.getState().createBrowser(input);
  const record = getBrowserRecord(browserId);
  return {
    browserId,
    url: record?.url ?? normalizeBrowserUrl(input?.initialUrl),
  };
}

export function normalizeWorkspaceBrowserUrl(value: string | null | undefined): string {
  return normalizeBrowserUrl(value);
}

export function waitForBrowserHydration(): Promise<void> {
  if (useBrowserStore.persist.hasHydrated()) return Promise.resolve();
  return new Promise((resolve) => {
    const unsubscribe = useBrowserStore.persist.onFinishHydration(() => {
      unsubscribe();
      resolve();
    });
  });
}

function subscribeToBrowserHydration(onChange: () => void): () => void {
  return useBrowserStore.persist.onFinishHydration(onChange);
}

export function useBrowserHydrated(): boolean {
  return useSyncExternalStore(subscribeToBrowserHydration, useBrowserStore.persist.hasHydrated);
}
