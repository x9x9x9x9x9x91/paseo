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
          base: document.baseURI,
          referrer: document.referrer,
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
      base: "about:srcdoc",
      referrer: "",
    });
    expect(previewFrame().getAttribute("sandbox")).toBe("allow-scripts");
  });

  it.each([
    [
      "settles a script's promises before the next script",
      `<script>window.seen = []; Promise.resolve().then(() => {}).then(() => seen.push("settled"));</script>
       <script>seen.push("next");</script>`,
      ["settled", "next"],
    ],
    [
      "finishes a page whose forms are named like document methods",
      `<form name="close"></form><form name="write"></form><script>window.seen = [];</script>`,
      [],
    ],
    [
      "goes on after a script that writes to the document and closes it",
      `<script>window.seen = []; document.write("<p>written</p>"); document.close();</script>`,
      ["written"],
    ],
    [
      "settles promises between the end of the page and its load events",
      `<script>window.seen = []; let ready;
        addEventListener("DOMContentLoaded", () => Promise.resolve().then(() => (ready = true)));
        addEventListener("DOMContentLoaded", () => seen.push(ready ? "settled" : "not settled"));
      </script>`,
      ["settled"],
    ],
    [
      "goes on under a Trusted Types rule of the page's own",
      `<meta http-equiv="Content-Security-Policy" content="require-trusted-types-for 'script'">
       <script>window.seen = [];</script>`,
      [],
    ],
  ])("%s, as a small page does", async (_name, body, expected) => {
    const page = (padding: string) => `${body}${padding}<p>after</p><script>
      addEventListener("DOMContentLoaded", () => {
        const texts = [...document.querySelectorAll("p")].map((p) => p.textContent);
        parent.postMessage({ result: [...seen, ...texts] }, "*");
      });
    </script>`;

    expect(await show(page(""))).toEqual([...expected, "after"]);
    expect(await show(page(PADDING))).toEqual([...expected, "after"]);
  });

  it("shows only the new page when a page replaces itself while loading, as a small page does", async () => {
    const page = (padding: string) => `<script>
      setTimeout(() => {
        document.open();
        document.write("<p>new</p>");
        document.close();
        setTimeout(() => parent.postMessage({ result: document.body.textContent }, "*"), 100);
      }, 0);
    </script>${padding}<script>for (const end = Date.now() + 50; Date.now() < end; );</script><p>old</p>`;

    expect(await show(page(""))).toBe("new");
    expect(await show(page(PADDING))).toBe("new");
  });

  it.each([
    [
      "replaces itself",
      `document.open(); document.write('<a href="#end">to the end</a><p id="end">End</p>'); document.close();`,
    ],
    ["empties its head", `document.head.innerHTML = "";`],
  ])("keeps the section links of a page that %s, as a small page does", async (_name, script) => {
    const page = (padding: string) => `<a href="#end">to the end</a><p id="end">End</p>${padding}
      <script>
        addEventListener("load", () => setTimeout(() => {
          const reply = parent.postMessage.bind(parent);
          ${script}
          document.querySelector("a").click();
          setTimeout(() => reply({ result: document.querySelector(":target")?.textContent }, "*"), 100);
        }, 0));
      </script>`;

    expect(await show(page(""))).toBe("End");
    expect(await show(page(PADDING))).toBe("End");
  });

  it("gives a page no way to read the app's address", async () => {
    const page = `${PADDING}<script>
      const base = document.createElement("base");
      base.setAttribute("href", ".");
      const read = [base.href, document.baseURI, document.referrer, location.href];
      document.querySelectorAll("base").forEach((element) => element.remove());
      read.push(document.baseURI, document.createElement("a").baseURI);
      parent.postMessage({ result: read.join(" ") }, "*");
    </script>`;
    expect(await show(page)).not.toContain(window.location.host);
  });

  it("counts the encoded length, which can pass the limit where the page's own does not", async () => {
    const page = `<!--${" ".repeat(750_000)}--><script>
      parent.postMessage({ result: document.baseURI }, "*");
    </script>`;
    expect(await show(page)).toBe("about:srcdoc");
  });

  it("shows the page again after a link led to a site and back, still without the app's address", async () => {
    const site = `data:text/html,${encodeURIComponent("<script>onload = () => setTimeout(() => history.back(), 50);</script>")}`;
    const page = `${PADDING}<a href="${site}">site</a><script>
      addEventListener("message", () => document.querySelector("a").click());
      parent.postMessage({ result: document.baseURI }, "*");
    </script>`;
    expect(await show(page)).toBe("about:srcdoc");

    const returned = nextResult();
    previewFrame().contentWindow?.postMessage("follow the link", "*");
    expect(await returned).toBe("about:srcdoc");
  });

  it("shows a changed page in a new frame", async () => {
    const page = (name: string) =>
      `${PADDING}<script>parent.postMessage({ result: "${name}" }, "*");</script>`;
    expect(await show(page("first"))).toBe("first");
    const firstFrame = previewFrame();

    expect(await show(page("changed"))).toBe("changed");
    expect(previewFrame()).not.toBe(firstFrame);
  });

  it("shows the page again after it reloads itself, still without the app's address", async () => {
    const page = `${PADDING}<script>
      addEventListener("message", () => location.reload());
      parent.postMessage({ result: document.baseURI }, "*");
    </script>`;
    expect(await show(page)).toBe("about:srcdoc");

    const reloaded = nextResult();
    previewFrame().contentWindow?.postMessage("reload", "*");
    expect(await reloaded).toBe("about:srcdoc");
  });
});
