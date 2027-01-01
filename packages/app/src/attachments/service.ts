import type { UploadedFileAttachment } from "@getpaseo/protocol/messages";
import {
  collectPinnedUploadAttachmentIds,
  collectRetainedAttachmentIds,
  retainAttachmentForGarbageCollection,
} from "@/attachments/gc-retention";
import {
  createOtherWindowHolds,
  defaultHoldChannel,
  defaultWindowCloseSource,
  type HoldChannel,
  type WindowCloseSource,
  type OtherWindowHolds,
} from "@/attachments/other-window-holds";
import { getAttachmentStore } from "@/attachments/store";
import type {
  AttachmentMetadata,
  FindAttachmentInput,
  SaveAttachmentInput,
} from "@/attachments/types";
import { defaultWorkspaceFileCache } from "@/attachments/workspace-file-cache";
import { assertUploadSize, getUploadMaxBytes } from "@/attachments/upload-limit";

// A save's id reaches its holder (a draft, a screenshot) only after the save returns; a sweep in
// that gap, this window's or another's, still keeps it (ALM-5125).
const RECENT_PERSISTENCE_MS = 30_000;

const activePersistence = new Set<Promise<AttachmentMetadata>>();
const persistedDuringGarbageCollection = new Set<string>();
const openHolds = new Set<Array<() => void>>();
const recentlyPersisted = new Map<string, number>();
let keepsRecentSaves = true;
let pendingGarbageCollections = 0;
let garbageCollectionTail: Promise<void> = Promise.resolve();
let persistenceBarrier: Promise<void> | null = null;
let releasePersistenceBarrier: (() => void) | null = null;
let collectWindowAttachmentIds: () => Iterable<string> = () => [];
let otherWindowHolds: OtherWindowHolds | null = null;

/**
 * Names every attachment this window holds in memory (drafts, queued messages, screenshots), so
 * another window's sweep keeps them. The draft store registers it, as it already gathers them for
 * its own sweep.
 */
export function setWindowAttachmentIdsCollector(collect: () => Iterable<string>): void {
  collectWindowAttachmentIds = collect;
}

function getOtherWindowHolds(): OtherWindowHolds {
  otherWindowHolds ??= createOtherWindowHolds({
    channel: defaultHoldChannel(),
    closeSource: defaultWindowCloseSource(),
    holdForPeerSweep,
  });
  return otherWindowHolds;
}

/** Starts answering other windows' sweeps; the app calls it once at start. */
export function startAnsweringOtherWindowSweeps(): void {
  getOtherWindowHolds();
}

/** Test-only hook: forgets the recent saves, so each test's sweep sees only its own. */
export function __resetRecentlyPersistedForTests(): void {
  recentlyPersisted.clear();
}

/**
 * Test-only hook: with the keep of recent saves off, a sweep keeps only what something holds, as
 * upstream's own tests of this file expect (ALM-9065). Either way it forgets the recent saves.
 */
export function __setKeepsRecentSavesForTests(keeps: boolean): void {
  keepsRecentSaves = keeps;
  recentlyPersisted.clear();
}

/** Test-only hook: this module instance speaks on the given channel, as one app window. */
export function __useOtherWindowChannelForTests(
  channel: HoldChannel | null,
  options: {
    windowId?: string;
    closeSource?: WindowCloseSource | null;
    replyTimeoutMs?: number;
    holdTimeoutMs?: number;
    discoveryMs?: number;
  } = {},
): void {
  otherWindowHolds = channel
    ? createOtherWindowHolds({ channel, holdForPeerSweep, ...options })
    : null;
}

function beginPersistenceHold(): () => void {
  pendingGarbageCollections += 1;
  if (!persistenceBarrier) {
    persistenceBarrier = new Promise<void>((resolve) => {
      releasePersistenceBarrier = resolve;
    });
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    pendingGarbageCollections -= 1;
    if (pendingGarbageCollections === 0) {
      persistedDuringGarbageCollection.clear();
      const release = releasePersistenceBarrier;
      releasePersistenceBarrier = null;
      persistenceBarrier = null;
      release?.();
    }
  };
}

async function waitForActivePersistence(): Promise<void> {
  while (activePersistence.size > 0) {
    await Promise.allSettled(activePersistence);
  }
}

function collectRecentlyPersistedIds(nowMs: number): string[] {
  if (!keepsRecentSaves) return [];
  for (const [id, persistedAt] of recentlyPersisted) {
    if (nowMs - persistedAt > RECENT_PERSISTENCE_MS) recentlyPersisted.delete(id);
  }
  return Array.from(recentlyPersisted.keys());
}

async function holdForPeerSweep(): Promise<{
  heldIds: ReadonlySet<string>;
  release: () => void;
}> {
  const release = beginPersistenceHold();
  try {
    await waitForActivePersistence();
    const heldIds = new Set<string>(collectWindowAttachmentIds());
    for (const id of collectRetainedAttachmentIds()) heldIds.add(id);
    for (const id of persistedDuringGarbageCollection) heldIds.add(id);
    for (const id of collectRecentlyPersistedIds(Date.now())) heldIds.add(id);
    for (const id of await collectPinnedUploadAttachmentIds()) heldIds.add(id);
    for (const id of await defaultWorkspaceFileCache.collectCachedAttachmentIds()) heldIds.add(id);
    return { heldIds, release };
  } catch (error) {
    release();
    throw error;
  }
}

async function waitForPersistenceBarrier(): Promise<void> {
  const barrier = persistenceBarrier;
  if (!barrier) {
    return;
  }
  await barrier;
  await waitForPersistenceBarrier();
}

async function persistAttachment(input: SaveAttachmentInput): Promise<AttachmentMetadata> {
  await waitForPersistenceBarrier();
  const pending = (async () => {
    const store = await getAttachmentStore();
    const attachment = await store.save(input);
    for (const releases of openHolds) {
      releases.push(retainAttachmentForGarbageCollection(attachment.id));
    }
    const persistedAt = Date.now();
    collectRecentlyPersistedIds(persistedAt);
    recentlyPersisted.set(attachment.id, persistedAt);
    if (pendingGarbageCollections > 0) {
      persistedDuringGarbageCollection.add(attachment.id);
    }
    return attachment;
  })();
  activePersistence.add(pending);
  try {
    return await pending;
  } finally {
    activePersistence.delete(pending);
  }
}

export async function persistAttachmentFromBlob(input: {
  blob: Blob;
  mimeType?: string;
  fileName?: string | null;
  id?: string;
}): Promise<AttachmentMetadata> {
  return await persistAttachment({
    id: input.id,
    mimeType: input.mimeType,
    fileName: input.fileName,
    source: { kind: "blob", blob: input.blob },
  });
}

export async function persistAttachmentFromDataUrl(input: {
  dataUrl: string;
  mimeType?: string;
  fileName?: string | null;
  id?: string;
}): Promise<AttachmentMetadata> {
  return await persistAttachment({
    id: input.id,
    mimeType: input.mimeType,
    fileName: input.fileName,
    source: { kind: "data_url", dataUrl: input.dataUrl },
  });
}

export async function persistAttachmentFromBytes(input: {
  bytes: Uint8Array;
  mimeType?: string;
  fileName?: string | null;
  id?: string;
}): Promise<AttachmentMetadata> {
  return await persistAttachment({
    id: input.id,
    mimeType: input.mimeType,
    fileName: input.fileName,
    source: { kind: "bytes", bytes: input.bytes },
  });
}

export async function persistAttachmentFromFileUri(input: {
  uri: string;
  mimeType?: string;
  fileName?: string | null;
  id?: string;
}): Promise<AttachmentMetadata> {
  return await persistAttachment({
    id: input.id,
    mimeType: input.mimeType,
    fileName: input.fileName,
    source: { kind: "file_uri", uri: input.uri },
  });
}

/**
 * Keeps every attachment saved while `run` is pending. Nothing references a saved attachment until
 * it is in a draft, so a batch must add its attachments to the draft before `run` settles.
 */
export async function holdSavedAttachments<T>(run: () => Promise<T>): Promise<T> {
  const releases: Array<() => void> = [];
  openHolds.add(releases);
  try {
    return await run();
  } finally {
    openHolds.delete(releases);
    for (const release of releases) {
      release();
    }
  }
}

export async function withRetainedAttachments<T>(
  attachments: readonly AttachmentMetadata[] | undefined,
  run: () => Promise<T>,
): Promise<T> {
  if (!attachments || attachments.length === 0) {
    return await run();
  }
  const releases = attachments.map((attachment) =>
    retainAttachmentForGarbageCollection(attachment.id),
  );
  try {
    return await run();
  } finally {
    for (const release of releases) {
      release();
    }
  }
}

export async function encodeAttachmentsForSend(
  attachments: readonly AttachmentMetadata[] | undefined,
): Promise<Array<{ data: string; mimeType: string }> | undefined> {
  if (!attachments || attachments.length === 0) {
    return undefined;
  }

  return await withRetainedAttachments(attachments, async () => {
    const store = await getAttachmentStore();
    const encoded = await Promise.all(
      attachments.map(async (attachment) => {
        try {
          const data = await store.encodeBase64({ attachment });
          return {
            data,
            mimeType: attachment.mimeType,
          };
        } catch (error) {
          console.error("[attachments] Failed to encode attachment for send", {
            id: attachment.id,
            error,
          });
          return null;
        }
      }),
    );

    const valid = encoded.filter(
      (entry): entry is { data: string; mimeType: string } => entry !== null,
    );
    return valid.length > 0 ? valid : undefined;
  });
}

const DEFAULT_UPLOAD_EXTENSION_BY_MIME: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
  "image/webp": ".webp",
};

function resolveUploadedImageFileName(attachment: AttachmentMetadata): string {
  const existing = attachment.fileName?.trim();
  if (existing) {
    return existing;
  }
  const ext = DEFAULT_UPLOAD_EXTENSION_BY_MIME[attachment.mimeType.toLowerCase()] ?? ".img";
  return `${attachment.id}${ext}`;
}

export interface ImageUploadClient {
  readonly isRelayed: boolean;
  uploadFile: (input: { fileName: string; mimeType: string; bytes: Uint8Array }) => Promise<{
    requestId: string;
    file: UploadedFileAttachment | null;
    error: string | null;
  }>;
}

export interface ImageSendClient extends ImageUploadClient {
  getLastServerInfoMessage: () => { features?: { uploadedImageAttachments?: boolean } } | null;
}

export interface PreparedImagePayload {
  images?: Array<{ data: string; mimeType: string }>;
  attachments?: UploadedFileAttachment[];
}

export async function findExistingAttachment(
  input: FindAttachmentInput,
): Promise<AttachmentMetadata | null> {
  const store = await getAttachmentStore();
  if (!store.find) {
    return null;
  }
  return await store.find(input);
}

export async function readAttachmentBytes(attachment: AttachmentMetadata): Promise<Uint8Array> {
  const store = await getAttachmentStore();
  return await store.readBytes({ attachment });
}

/**
 * Uploads persisted image attachments sequentially via `file.upload.request` so multi-photo
 * batches drain cleanly between files instead of queueing concurrently on mobile sockets.
 * Each uploaded image is marked with `role: "image"` inside `uploaded_file` so capable daemons
 * resolve it into a native vision block + timeline thumbnail.
 */
export async function uploadImageAttachments(input: {
  client: ImageUploadClient;
  images: readonly AttachmentMetadata[] | undefined;
}): Promise<UploadedFileAttachment[] | undefined> {
  if (!input.images || input.images.length === 0) {
    return undefined;
  }

  return await withRetainedAttachments(input.images, async () => {
    const uploaded: UploadedFileAttachment[] = [];
    for (const attachment of input.images ?? []) {
      const fileName = resolveUploadedImageFileName(attachment);
      let bytes: Uint8Array;
      try {
        bytes = await readAttachmentBytes(attachment);
      } catch (error) {
        // Same as encodeAttachmentsForSend: an unreadable file is dropped, the rest of the message goes.
        console.error("[attachments] Failed to read attachment for upload", {
          id: attachment.id,
          error,
        });
        continue;
      }
      assertUploadSize({
        fileName,
        size: bytes.byteLength,
        maxBytes: getUploadMaxBytes(input.client),
      });
      const response = await input.client.uploadFile({
        fileName,
        mimeType: attachment.mimeType,
        bytes,
      });
      if (response.error || !response.file) {
        throw new Error(response.error ?? "Upload failed.");
      }
      uploaded.push({
        ...response.file,
        role: "image",
      });
    }

    return uploaded.length > 0 ? uploaded : undefined;
  });
}

/**
 * Prepares image attachments for agent prompt/create RPCs.
 *
 * Hosts advertising `server_info.features.uploadedImageAttachments` receive sequential
 * `file.upload.request` uploads tagged with `role: "image"`. Older hosts strip `role: "image"`
 * and degrade the upload to plain file-path text, so they keep receiving inline base64 `images`.
 */
export async function prepareImageAttachmentsForSend(input: {
  client: ImageSendClient;
  images: readonly AttachmentMetadata[] | undefined;
}): Promise<PreparedImagePayload> {
  if (!input.images || input.images.length === 0) {
    return {};
  }

  // COMPAT(uploadedImageAttachments): added in v0.18.2, remove gate after 2027-06-01.
  if (input.client.getLastServerInfoMessage()?.features?.uploadedImageAttachments === true) {
    const attachments = await uploadImageAttachments({
      client: input.client,
      images: input.images,
    });
    return attachments ? { attachments } : {};
  }

  const images = await encodeAttachmentsForSend(input.images);
  return images ? { images } : {};
}

export async function resolveAttachmentPreviewUrl(attachment: AttachmentMetadata): Promise<string> {
  const store = await getAttachmentStore();
  return await store.resolvePreviewUrl({ attachment });
}

export async function releaseAttachmentPreviewUrl(input: {
  attachment: AttachmentMetadata;
  url: string;
}): Promise<void> {
  const store = await getAttachmentStore();
  if (!store.releasePreviewUrl) {
    return;
  }
  await store.releasePreviewUrl({ attachment: input.attachment, url: input.url });
}

export async function deleteAttachments(
  attachments: readonly AttachmentMetadata[] | undefined,
): Promise<void> {
  if (!attachments || attachments.length === 0) {
    return;
  }
  const store = await getAttachmentStore();
  await Promise.all(
    attachments.map(async (attachment) => {
      try {
        await store.delete({ attachment });
      } catch (error) {
        console.warn("[attachments] Failed to delete attachment", {
          id: attachment.id,
          error,
        });
      }
    }),
  );
}

export async function garbageCollectAttachments(input: {
  referencedIds: ReadonlySet<string>;
}): Promise<void> {
  const holds = getOtherWindowHolds();
  // A start-up sweep first learns the open windows.
  await holds.whenDiscovered();

  const previousGarbageCollection = garbageCollectionTail;
  const currentGarbageCollection = (async () => {
    await previousGarbageCollection;
    // This window's saves run on while the others answer: each one lands in the recent saves,
    // read below, so a window gone silent does not stall a paste for the reply timeout.
    const otherWindows = await holds.beginSweep();
    if (!otherWindows) {
      console.warn("[attachments] Skipped a sweep: another app window did not say what it holds");
      return;
    }
    const releaseHold = beginPersistenceHold();
    try {
      await waitForActivePersistence();
      // Read again now, as the caller's ids may predate the waits above.
      const referencedIds = new Set(input.referencedIds);
      for (const id of collectWindowAttachmentIds()) {
        referencedIds.add(id);
      }
      for (const id of collectRetainedAttachmentIds()) {
        referencedIds.add(id);
      }
      for (const id of persistedDuringGarbageCollection) {
        referencedIds.add(id);
      }
      for (const id of collectRecentlyPersistedIds(Date.now())) {
        referencedIds.add(id);
      }
      for (const id of await collectPinnedUploadAttachmentIds()) {
        referencedIds.add(id);
      }
      for (const id of await defaultWorkspaceFileCache.collectCachedAttachmentIds()) {
        referencedIds.add(id);
      }
      for (const id of otherWindows.heldIds) {
        referencedIds.add(id);
      }
      const store = await getAttachmentStore();
      if (!otherWindows.isHeld()) {
        console.warn("[attachments] Skipped a sweep: the other app windows' hold ran out");
        return;
      }
      await store.garbageCollect({ referencedIds });
    } finally {
      releaseHold();
      otherWindows.finish();
    }
  })();
  garbageCollectionTail = currentGarbageCollection.catch(() => undefined);
  await currentGarbageCollection;
}
