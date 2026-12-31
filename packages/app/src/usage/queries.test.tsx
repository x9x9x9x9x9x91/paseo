/**
 * @vitest-environment jsdom
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useUsageReportLists } from "./queries";

type Lists = ReturnType<typeof useUsageReportLists>;
type HostClient = ReturnType<ReturnType<typeof getHostRuntimeStore>["getClient"]>;

let renders: Lists[] = [];
const HOST = ["srv_a"];
const NONE: string[] = [];

function Probe({ serverIds }: { serverIds: string[] }) {
  renders.push(useUsageReportLists({ serverIds, shouldPoll: false }));
  return null;
}

describe("useUsageReportLists", () => {
  let root: Root | null = null;
  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    renders = [];
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("still has a host's list in the first render after ten minutes of reading another host", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers();
    const listUsageReports = vi.fn(async () => ({ reports: [] }));
    vi.spyOn(getHostRuntimeStore(), "getClient").mockReturnValue({
      listUsageReports,
    } as unknown as HostClient);
    const queryClient = new QueryClient();
    root = createRoot(document.createElement("div"));
    const render = async (serverIds: string[]) => {
      act(() =>
        root?.render(
          <QueryClientProvider client={queryClient}>
            <Probe serverIds={serverIds} />
          </QueryClientProvider>,
        ),
      );
      // The request goes out once the probe has mounted; its answer lands a timer later.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
    };

    await render(HOST);
    expect(renders[0]?.[0]?.settled).toBe(false);
    expect(renders.at(-1)?.[0]).toEqual({ serverId: "srv_a", reports: [], settled: true });

    await render(NONE);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
    });
    renders = [];
    await render(HOST);
    expect(renders[0]?.[0]?.settled).toBe(true);
  });
});
