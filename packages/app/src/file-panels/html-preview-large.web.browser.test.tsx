import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileHtmlPreview } from "./html-preview.web";

const PADDING = `<!--${"x".repeat(9 * 1024 * 1024)}-->`;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  window.paseoDesktop = { platform: "darwin" };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete window.paseoDesktop;
});

function previewFrame(): HTMLIFrameElement {
  const frame = container.querySelector("iframe");
  if (!frame) throw new Error("no preview frame");
  return frame;
}

/** The next `{ result }` a page in the preview posts; the preview's own messages pass by. */
function nextResult(): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no result")), 10_000);
    window.addEventListener("message", function onMessage(event) {
      if (event.source !== container.querySelector("iframe")?.contentWindow) return;
      if (typeof event.data !== "object" || !("result" in event.data)) return;
      window.removeEventListener("message", onMessage);
      clearTimeout(timer);
      resolve(event.data.result);
    });
  });
}

function show(html: string): Promise<unknown> {
  const result = nextResult();
  act(() => root.render(<FileHtmlPreview html={html} testID="preview" />));
  return result;
}

describe("FileHtmlPreview on desktop, past the frame URL limit", () => {
  it("shows a 9 MB page whole, with working section links, as sandboxed as a small one", async () => {
    const page = `<a href="#end">Zum Schluß</a>${PADDING}<p id="end">Ende</p><script>
      (async () => {
        const refused = async (attempt) => {
          try { await attempt(); return false; } catch { return true; }
        };
        document.querySelector("a").click();
        parent.postMessage({ result: {
          link: document.querySelector("a").textContent,
          target: document.querySelector(":target")?.textContent,
          mode: document.compatMode,
          origin: self.origin,
          parentRefused: await refused(() => parent.document.title),
          fetchRefused: await refused(() => fetch("data:text/plain,x")),
        } }, "*");
      })();
    </script>`;

    expect(await show(page)).toEqual({
      link: "Zum Schluß",
      target: "Ende",
      mode: "CSS1Compat",
      origin: "null",
      parentRefused: true,
      fetchRefused: true,
    });
    expect(previewFrame().getAttribute("sandbox")).toBe("allow-scripts");
  });

  it("shows a changed page in a new frame", async () => {
    const page = (name: string) =>
      `${PADDING}<script>parent.postMessage({ result: "${name}" }, "*");</script>`;
    expect(await show(page("first"))).toBe("first");
    const firstFrame = previewFrame();

    expect(await show(page("changed"))).toBe("changed");
    expect(previewFrame()).not.toBe(firstFrame);
  });

  it("shows the page again after it reloads itself", async () => {
    const page = `${PADDING}<script>
      addEventListener("message", () => location.reload());
      parent.postMessage({ result: "loaded" }, "*");
    </script>`;
    expect(await show(page)).toBe("loaded");

    const reloaded = nextResult();
    previewFrame().contentWindow?.postMessage("reload", "*");
    expect(await reloaded).toBe("loaded");
  });

  it("gives the page to no other site the frame was led to", async () => {
    const site = `<script>
      addEventListener("message", () => parent.postMessage({ result: "got the page" }, "*"));
      parent.postMessage("ready", "*");
      setTimeout(() => parent.postMessage({ result: "got nothing" }, "*"), 500);
    </script>`;
    const url = `data:text/html,${encodeURIComponent(site)}`;
    expect(await show(`${PADDING}<script>location.href = ${JSON.stringify(url)};</script>`)).toBe(
      "got nothing",
    );
  });
});
