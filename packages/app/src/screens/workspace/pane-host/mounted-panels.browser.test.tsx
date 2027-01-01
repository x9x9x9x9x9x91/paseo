import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { FileHtmlPreview } from "@/file-panels/html-preview.web";
import { usePaneTarget } from "@/panels/pane-context";
import { definePanel, registerPanel } from "@/panels/panel-registry";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { WorkspaceScreenModelProvider } from "@/workspace/context";
import { workspaceRef } from "@/workspace/ref";
import { createTestWorkspaceScreenModel } from "@/workspace/screen-model/testing";
import { WorkspacePanelHost } from "./mounted-panels";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const LARGE_PAGE = `<!--${"x".repeat(3 * 1024 * 1024)}--><script>
  parent.postMessage({ loadedWithBase: document.baseURI }, "*");
</script>`;

function TestPanel() {
  const target = usePaneTarget();
  return target.kind === "draft" && target.draftId === "page" ? (
    <FileHtmlPreview html={LARGE_PAGE} />
  ) : null;
}

registerPanel(
  definePanel("draft", {
    component: TestPanel,
    useDescriptor: () => {
      throw new Error("The test panel has no descriptor");
    },
  }),
);

function tab(id: string): WorkspaceTabDescriptor {
  return { key: id, tabId: id, kind: "draft", target: { kind: "draft", draftId: id } };
}

const PAGE = tab("page");
const OTHER = tab("other");
const WORKSPACE = workspaceRef("server-a", "workspace-a");
const model = createTestWorkspaceScreenModel(WORKSPACE);

let container: HTMLDivElement;
let root: Root;
let loads: string[];

function onMessage(event: MessageEvent) {
  if (event.data?.loadedWithBase) loads.push(event.data.loadedWithBase);
}

beforeEach(() => {
  window.paseoDesktop = { platform: "darwin" };
  loads = [];
  window.addEventListener("message", onMessage);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.removeEventListener("message", onMessage);
  delete window.paseoDesktop;
});

function show(tabs: WorkspaceTabDescriptor[], activeTabId: string) {
  act(() =>
    root.render(
      <ViewportProvider>
        <WorkspaceScreenModelProvider model={model}>
          <WorkspacePanelHost
            paneId="pane-a"
            tabs={tabs}
            activeTabId={activeTabId}
            workspace={WORKSPACE}
            isWorkspaceFocused
            isPaneFocused
            host="main"
          />
        </WorkspaceScreenModelProvider>
      </ViewportProvider>,
    ),
  );
}

it("does not reload an HTML page when its tab is dragged into another order", async () => {
  show([PAGE, OTHER], "other");
  show([PAGE, OTHER], "page");
  await expect.poll(() => loads).toEqual(["about:srcdoc"]);

  show([OTHER, PAGE], "page");
  show([PAGE, OTHER], "page");
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(loads).toEqual(["about:srcdoc"]);
});
