import { afterEach, describe, expect, it, vi } from "vitest";
import { createLocalFileAttachmentStore } from "@/attachments/local-file-attachment-store";
import { __resetRecentlyPersistedForTests, garbageCollectAttachments } from "@/attachments/service";
import { __setAttachmentStoreForTests } from "@/attachments/store";
import { createTestAttachmentFileSystem } from "@/attachments/test-attachment-file-system";
import type { AttachmentMetadata, AttachmentStore } from "@/attachments/types";
import {
  createWorkspaceFileCache,
  type WorkspaceFileCacheStorage,
} from "@/attachments/workspace-file-cache";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { createDaemonFileSession } from "./daemon-session";
import { FileHandle } from "./handle";

function makeMinimalPng(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(45);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13, false);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  bytes.set([0x49, 0x45, 0x4e, 0x44], 37);
  return bytes;
}

describe("createDaemonFileSession conditional file cache", () => {
  it("reuses cached local image bytes on notModified when ImagePanel remounts after disposal", async () => {
    const storageData = new Map<string, string>();
    const storage: WorkspaceFileCacheStorage = {
      async getItem(key) {
        return storageData.get(key) ?? null;
      },
      async setItem(key, value) {
        storageData.set(key, value);
      },
    };
    const fileCache = createWorkspaceFileCache({ storage, persistDelayMs: 0 });
    const fileSystem = createTestAttachmentFileSystem();
    const store = createLocalFileAttachmentStore({
      storageType: "native-file",
      baseDirectoryName: "preview-assets",
      fileSystem,
      resolvePreviewUrl: async (attachment) => `file://${attachment.storageKey}`,
    });

    const imageBytes = makeMinimalPng(120, 80);
    let currentRevision = "rev-panel-1";
    const conditionalCalls: Array<{ cwd: string; path: string; ifRevision?: string }> = [];
    const fullTransfers: string[] = [];

    const fakeClient = {
      async readFile(cwd: string, path: string) {
        fullTransfers.push(path);
        return {
          kind: "image" as const,
          path,
          mime: "image/png",
          size: imageBytes.byteLength,
          modifiedAt: "2026-12-10T00:00:00.000Z",
          revision: currentRevision,
          bytes: imageBytes,
        };
      },
      async readFileConditional(cwd: string, path: string, options?: { ifRevision?: string }) {
        conditionalCalls.push({ cwd, path, ifRevision: options?.ifRevision });
        if (options?.ifRevision === currentRevision) {
          return {
            status: "not_modified" as const,
            path,
            mime: "image/png",
            size: imageBytes.byteLength,
            kind: "image" as const,
            modifiedAt: "2026-12-10T00:00:00.000Z",
            revision: currentRevision,
          };
        }
        fullTransfers.push(path);
        return {
          status: "modified" as const,
          kind: "image" as const,
          path,
          mime: "image/png",
          size: imageBytes.byteLength,
          modifiedAt: "2026-12-10T00:00:00.000Z",
          revision: currentRevision,
          bytes: imageBytes,
        };
      },
    } as unknown as DaemonClient;

    const features = { workspaceFileEditing: true, fileByteWrites: true };
    const sessionOptions = {
      serverId: "srv-panel",
      fileCache,
      findAttachment: (input: Parameters<NonNullable<typeof store.find>>[0]) => store.find!(input),
      readAttachmentBytes: (attachment: Parameters<typeof store.readBytes>[0]["attachment"]) =>
        store.readBytes({ attachment }),
      persistAttachment: (input: {
        id?: string;
        bytes: Uint8Array;
        mimeType?: string;
        fileName?: string | null;
      }) =>
        store.save({
          id: input.id,
          mimeType: input.mimeType,
          fileName: input.fileName,
          source: { kind: "bytes", bytes: input.bytes },
        }),
      resolvePreviewUrl: (
        attachment: Parameters<typeof store.resolvePreviewUrl>[0]["attachment"],
      ) => store.resolvePreviewUrl({ attachment }),
      releasePreviewUrl: async () => undefined,
      retainAttachment: () => () => undefined,
    };

    const session1 = createDaemonFileSession(fakeClient, features, sessionOptions);
    const handle1 = new FileHandle(
      session1,
      { cwd: "/synthetic/repo", path: "shots/panel.png" },
      "/synthetic/repo/shots/panel.png",
    );
    const url1 = await handle1.file.url();
    expect(url1).toMatch(/^file:\/\//);
    expect(fullTransfers).toHaveLength(1);
    await expect(
      fileCache.get({ serverId: "srv-panel", cwd: "/synthetic/repo", path: "shots/panel.png" }),
    ).resolves.toMatchObject({ width: 120, height: 80 });
    handle1.dispose();

    // User opened >3 tabs and returned to panel.png -> new FileHandle created
    const session2 = createDaemonFileSession(fakeClient, features, sessionOptions);
    const handle2 = new FileHandle(
      session2,
      { cwd: "/synthetic/repo", path: "shots/panel.png" },
      "/synthetic/repo/shots/panel.png",
    );
    const url2 = await handle2.file.url();
    expect(url2).toBe(url1);
    expect(fullTransfers).toHaveLength(1); // ZERO binary bytes transferred on return!
    expect(conditionalCalls).toEqual([
      { cwd: "/synthetic/repo", path: "shots/panel.png", ifRevision: undefined },
      { cwd: "/synthetic/repo", path: "shots/panel.png", ifRevision: "rev-panel-1" },
    ]);
    handle2.dispose();
  });
});

/** An attachment store that keeps what is saved until it is deleted or swept. */
function createKeepingStore(): AttachmentStore & { stored: Set<string>; releasedUrls: string[] } {
  const stored = new Set<string>();
  const releasedUrls: string[] = [];
  return {
    storageType: "native-file",
    stored,
    releasedUrls,
    async save(input): Promise<AttachmentMetadata> {
      const id = input.id ?? `att_${stored.size + 1}`;
      stored.add(id);
      return {
        id,
        mimeType: input.mimeType ?? "application/octet-stream",
        storageType: "native-file",
        storageKey: id,
        fileName: input.fileName,
        byteSize: 4,
        createdAt: 1700000000000,
      };
    },
    async encodeBase64({ attachment }) {
      return attachment.id;
    },
    async readBytes({ attachment }) {
      return new TextEncoder().encode(attachment.id);
    },
    async resolvePreviewUrl({ attachment }) {
      return `file:///attachments/${attachment.id}`;
    },
    async releasePreviewUrl({ url }) {
      releasedUrls.push(url);
    },
    async delete({ attachment }) {
      stored.delete(attachment.id);
    },
    async garbageCollect({ referencedIds }) {
      for (const id of stored) if (!referencedIds.has(id)) stored.delete(id);
    },
  };
}

const session = createDaemonFileSession({} as DaemonClient, {
  workspaceFileEditing: true,
  fileByteWrites: true,
});
const target = { cwd: "/repo", path: "art/cover.png" };

describe("daemon file session previews", () => {
  afterEach(() => {
    __setAttachmentStoreForTests(null);
    __resetRecentlyPersistedForTests();
  });

  it("keeps an open preview's image through a sweep, and deletes it once released", async () => {
    const store = createKeepingStore();
    __setAttachmentStoreForTests(store);

    const preview = await session.createUrl({
      target,
      bytes: new Uint8Array([1, 2, 3, 4]),
      mimeType: "image/png",
    });
    const [id] = store.stored;
    expect(preview.url).toBe(`file:///attachments/${id}`);

    // Past the recent-save window, as a preview open for more than 30 s is.
    __resetRecentlyPersistedForTests();
    await garbageCollectAttachments({ referencedIds: new Set() });
    expect(store.stored.has(id)).toBe(true);

    preview.release();
    await vi.waitFor(() => expect(store.stored.has(id)).toBe(false));
    expect(store.releasedUrls).toEqual([preview.url]);
  });

  it("keeps one preview's image when another of the same file, made in the same millisecond, closes", async () => {
    const store = createKeepingStore();
    __setAttachmentStoreForTests(store);
    const now = vi.spyOn(Date, "now").mockReturnValue(1700000000000);
    const input = { target, bytes: new Uint8Array([1, 2, 3, 4]), mimeType: "image/png" };
    try {
      const first = await session.createUrl(input);
      const second = await session.createUrl(input);
      expect(second.url).not.toBe(first.url);

      first.release();
      await vi.waitFor(() => expect(store.stored.size).toBe(1));
      expect([...store.stored].map((id) => `file:///attachments/${id}`)).toEqual([second.url]);
      second.release();
    } finally {
      now.mockRestore();
    }
  });
});
