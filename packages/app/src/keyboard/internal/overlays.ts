import type { KeyboardShortcutInput } from "./key-event";

export interface KeyboardInputEvent extends KeyboardShortcutInput {
  isComposing?: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}
export interface OverlayEntry {
  manageFocus: boolean;
  getLayer(): number;
  getKeys(): readonly string[];
  onKeyDown(event: KeyboardInputEvent): boolean;
  /** Answers keys only while no other overlay is open, and does not count as an open overlay. */
  passive?: boolean;
}
export function createOverlayRegistry() {
  const entries: OverlayEntry[] = [];
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  function hasActive(): boolean {
    return entries.some((entry) => !entry.passive);
  }
  function getTop(): OverlayEntry | undefined {
    // A passive control only takes keys while no real overlay is open.
    const candidates = hasActive() ? entries.filter((entry) => !entry.passive) : entries;
    return candidates.reduce<OverlayEntry | undefined>(
      (top, entry) => (!top || entry.getLayer() >= top.getLayer() ? entry : top),
      undefined,
    );
  }
  return {
    getTop,
    getKeys: () => getTop()?.getKeys() ?? [],
    hasActive,
    hasEntries: () => entries.length > 0,
    hasFocusManagingOverlay: () => entries.some((entry) => entry.manageFocus),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    register(entry: OverlayEntry) {
      entries.push(entry);
      notify();
      return () => {
        const index = entries.indexOf(entry);
        if (index < 0) return;
        entries.splice(index, 1);
        notify();
      };
    },
    dispatch(event: KeyboardInputEvent): boolean {
      if (event.isComposing || event.key === "Process") return false;
      if (!getTop()?.onKeyDown(event)) return false;
      event.stopPropagation();
      return true;
    },
  };
}
export const overlays = createOverlayRegistry();
