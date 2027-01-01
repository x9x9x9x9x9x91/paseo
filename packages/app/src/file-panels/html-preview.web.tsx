import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { isElectronRuntime } from "@/desktop/host";
import { withPreviewCsp } from "./html-preview-csp";

// `allow-scripts` alone: the file gets an opaque origin, so a plan page can run
// its own scripts (Excalidraw, charts) but cannot reach the Paseo app's DOM,
// cookies, or storage, and cannot navigate the top window. Agent-written HTML is
// not trusted markup. No popup tokens — a preview is a viewer, not a browser, and
// escaping the sandbox to open one buys nothing for reading a local plan. The same
// isolation means real storage APIs throw inside the frame; the page gets an
// in-memory stand-in instead (html-preview-storage.ts), so nothing persists.
//
// A sandboxed frame may still navigate *itself*, and nothing in CSP stops that
// (see html-preview-csp.ts). That is the one hole left on web, it is bounded to
// the page's own contents, and it is documented in SECURITY.md rather than papered
// over with a directive browsers ignore.
const SANDBOX = "allow-scripts";

// Electron rejects iframe navigations above 2 MiB of encoded URL bytes.
const MAX_DESKTOP_PREVIEW_URL_LENGTH = 2 * 1024 * 1024;

const iframeStyle = {
  flex: 1,
  minHeight: 0,
  border: "none",
  backgroundColor: "white",
} as const;

function documentUrl(html: string): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(withPreviewCsp(html))}`;
}

/**
 * A page that asks the app for the document with `token` and writes it in its own place. The window
 * stays the same, so this page's policy still holds for the written document, which brings the same
 * policy again.
 *
 * The document has to run as it would from a URL. So it is written up to one script's end at a time,
 * each in a task of its own: promises settle between two scripts only once no script is running. The
 * methods are the prototype's, since a form named `close` hides `document.close`. And until the last
 * part is written the page's own `document.close()` does nothing, as in a document still loading.
 */
function receiverUrl(token: string): string {
  return documentUrl(`<script>(function () {
  var proto = Document.prototype, open = proto.open, write = proto.write, close = proto.close;
  var tasks = new MessageChannel(), parts;
  function writeNext() {
    write.call(document, parts.shift());
    if (parts.length) return tasks.port2.postMessage(0);
    tasks.port1.close();
    delete document.close;
    close.call(document);
  }
  function receive(event) {
    if (event.source !== parent) return;
    removeEventListener("message", receive);
    parts = event.data.split(/(?<=<\\/script[^>]*>)/i);
    open.call(document);
    document.close = function () {};
    tasks.port1.onmessage = writeNext;
    writeNext();
  }
  addEventListener("message", receive);
  parent.postMessage("${token}", "*");
})();</script>`);
}

export function FileHtmlPreview({ html, testID }: { html: string; testID?: string }) {
  const { t } = useTranslation();
  // A document URL lets the browser resolve fragment links within the preview.
  // srcDoc would inherit the app URL and navigate the frame back into Paseo.
  const source = useMemo(() => documentUrl(html), [html]);
  if (source.length > MAX_DESKTOP_PREVIEW_URL_LENGTH && isElectronRuntime()) {
    return <LargeHtmlPreview html={html} testID={testID} />;
  }
  return (
    // Each document loads in a new frame. The Source view keeps this preview mounted and hidden,
    // and it gets a changed document in the same render that shows it again. Chromium can leave a
    // reused frame blank when it navigates at that moment.
    <iframe
      key={source}
      data-testid={testID}
      title={t("panels.file.filePanels.builtin.html")}
      src={source}
      sandbox={SANDBOX}
      referrerPolicy="no-referrer"
      style={iframeStyle}
    />
  );
}

/**
 * A document too long for a frame URL, handed to a short receiver page by message (ALM-9069). Not a
 * `blob:` URL: under the packaged app's `paseo:` scheme Chromium refuses its fragment links.
 */
function LargeHtmlPreview({ html, testID }: { html: string; testID?: string }) {
  const { t } = useTranslation();
  const frameRef = useRef<HTMLIFrameElement>(null);
  // Secret, as a link in the page can lead this frame to a site that must not get the document.
  const [token] = useState(() => crypto.randomUUID());
  const receiver = useMemo(() => receiverUrl(token), [token]);
  // A layout effect, so the app listens before the receiver can ask. It answers every time, since a
  // page that reloads itself starts from the receiver again.
  useLayoutEffect(() => {
    function sendDocument(event: MessageEvent) {
      const frame = frameRef.current?.contentWindow;
      if (!frame || event.source !== frame || event.data !== token) return;
      // The sandboxed frame's origin is opaque, so no target origin can name it.
      frame.postMessage(withPreviewCsp(html), "*");
    }
    window.addEventListener("message", sendDocument);
    return () => window.removeEventListener("message", sendDocument);
  }, [html, token]);
  return (
    <iframe
      key={html}
      ref={frameRef}
      data-testid={testID}
      title={t("panels.file.filePanels.builtin.html")}
      src={receiver}
      sandbox={SANDBOX}
      referrerPolicy="no-referrer"
      style={iframeStyle}
    />
  );
}
