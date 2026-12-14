import { describe, expect, it, vi } from "vitest";
import {
  createChatGateway,
  type PreparedMedia,
  type SupabaseChatLike,
  type TusUploadOptionsLike,
} from "./chat-gateway";

const CONVERSATION = "33333333-3333-4333-8333-333333333333";
const ME = "11111111-1111-4111-8111-111111111111";
const CAP_ROW = {
  bucket_id: "mesup-direct-media",
  image_max_bytes: 2097152,
  thumbnail_max_bytes: 131072,
  voice_max_bytes: 4194304,
  voice_max_duration_ms: 300000,
  document_max_bytes: 10485760,
  caption_max_length: 1000,
};
const ATTACHMENT = {
  id: "att-1",
  kind: "image",
  mime_type: "image/webp",
  size_bytes: 100,
  object_path: "u/att-1/main.webp",
  thumbnail_path: "u/att-1/thumb.webp",
  thumbnail_mime_type: "image/webp",
  thumbnail_size_bytes: 20,
  original_name: null,
  width: 800,
  height: 600,
  duration_ms: null,
  waveform: null,
};
function messageRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "m-media",
    conversation_id: CONVERSATION,
    sender_id: ME,
    client_message_id: "k-media",
    kind: "image",
    body: "",
    created_at: "2026-12-13T10:00:00+00:00",
    edited_at: null,
    deleted_at: null,
    forwarded: false,
    reply_to_message_id: null,
    reply_sender_id: null,
    reply_body: null,
    starred: false,
    reactions: [],
    attachment: ATTACHMENT,
    ...overrides,
  };
}

function fake(
  rpcHandler: (
    name: string,
    params: Record<string, unknown>,
  ) => Promise<{ data: unknown; error: unknown }>,
) {
  const rpc = vi.fn(rpcHandler);
  const remove = vi.fn(async () => ({ data: [], error: null }));
  const createSignedUrls = vi.fn(async (paths: string[]) => ({
    data: paths.map((path) => ({ path, signedUrl: `https://signed.invalid/${path}` })),
    error: null,
  }));
  const createSignedUrl = vi.fn(async (path: string) => ({
    data: { signedUrl: `https://signed.invalid/one/${path}` },
    error: null,
  }));
  const bindings: ((payload: { new: unknown }) => void)[] = [];
  const client = {
    rpc,
    from: () => {
      throw new Error("not used");
    },
    channel: () => {
      const channel = {
        on: (_type: string, _filter: unknown, callback: (payload: { new: unknown }) => void) => {
          bindings.push(callback);
          return channel;
        },
        subscribe: () => channel,
        send: async () => "ok",
      };
      return channel;
    },
    removeChannel: async () => {},
    auth: {
      getSession: async () => ({
        data: { session: { access_token: "fabricated-token" } },
        error: null,
      }),
    },
    storage: { from: () => ({ remove, createSignedUrls, createSignedUrl }) },
  } as unknown as SupabaseChatLike;
  return { client, rpc, remove, createSignedUrls, createSignedUrl, bindings };
}

const CONFIG = { supabaseUrl: "https://project.supabase.co", anonKey: "publishable" };
const IMAGE: PreparedMedia = {
  kind: "image",
  blob: new Blob([new Uint8Array(100)], { type: "image/webp" }),
  mimeType: "image/webp",
  thumbnailBlob: new Blob([new Uint8Array(20)], { type: "image/webp" }),
  thumbnailMimeType: "image/webp",
  originalName: null,
  width: 800,
  height: 600,
  durationMs: null,
  waveform: null,
};

describe("media capability detection", () => {
  it("probes once, falls back to text-only v2 when the RPC is missing", async () => {
    const f = fake(async (name) =>
      name === "get_direct_media_capabilities"
        ? { data: null, error: { code: "PGRST202", message: "missing" } }
        : { data: [], error: null },
    );
    const gateway = createChatGateway(f.client, CONFIG);
    await expect(gateway.mediaCapabilities()).resolves.toBeNull();
    await expect(gateway.mediaCapabilities()).resolves.toBeNull();
    await gateway.getMessages(CONVERSATION);
    expect(
      f.rpc.mock.calls.filter(([name]) => name === "get_direct_media_capabilities"),
    ).toHaveLength(1);
    expect(f.rpc).toHaveBeenCalledWith("get_direct_messages_v2", expect.anything());
  });

  it("uses v3 when available, drops incomplete media, runs bounded cleanup once", async () => {
    const f = fake(async (name) => {
      if (name === "get_direct_media_capabilities") return { data: [CAP_ROW], error: null };
      if (name === "list_direct_media_cleanup")
        return {
          data: [
            {
              attachment_id: "old",
              bucket_id: CAP_ROW.bucket_id,
              object_path: "u/old",
              thumbnail_path: null,
            },
          ],
          error: null,
        };
      if (name === "get_direct_messages_v3")
        return {
          data: [messageRow({ id: "m-broken", attachment: null }), messageRow()],
          error: null,
        };
      return { data: true, error: null };
    });
    const gateway = createChatGateway(f.client, CONFIG);
    await expect(gateway.mediaCapabilities()).resolves.toMatchObject({
      bucketId: "mesup-direct-media",
    });
    const page = await gateway.getMessages(CONVERSATION);
    expect(page).toHaveLength(1);
    expect(page[0]).toMatchObject({
      kind: "image",
      body: "",
      attachment: { id: "att-1", width: 800 },
    });
    await vi.waitFor(() => expect(f.remove).toHaveBeenCalledWith(["u/old"]));
    expect(f.rpc).toHaveBeenCalledWith("list_direct_media_cleanup", { p_limit: 10 });
    expect(f.rpc).toHaveBeenCalledWith("acknowledge_direct_media_cleanup", {
      p_attachment_id: "old",
    });
  });

  it("treats a captionless Realtime media INSERT as a signal, never a crash", async () => {
    const f = fake(async () => ({ data: [], error: null }));
    const gateway = createChatGateway(f.client, CONFIG);
    const seen: unknown[] = [];
    gateway.subscribeConversation(CONVERSATION, (signal) => seen.push(signal));
    f.bindings[0]?.({ new: messageRow({ attachment: undefined, body: "" }) });
    expect(seen).toEqual([{ conversationId: CONVERSATION, senderId: ME }]);
  });
});

describe("media upload contract", () => {
  function uploadFake() {
    const f = fake(async (name) => {
      if (name === "get_direct_media_capabilities") return { data: [CAP_ROW], error: null };
      if (name === "list_direct_media_cleanup") return { data: [], error: null };
      if (name === "reserve_direct_media_upload")
        return {
          data: [
            {
              attachment_id: "att-1",
              bucket_id: CAP_ROW.bucket_id,
              object_path: ATTACHMENT.object_path,
              thumbnail_path: ATTACHMENT.thumbnail_path,
              expires_at: "2026-12-13T10:30:00+00:00",
              state: "pending",
            },
          ],
          error: null,
        };
      if (name === "finalize_direct_media_upload")
        return { data: [messageRow({ body: "وصف", reply_to_message_id: "m0" })], error: null };
      return { data: true, error: null };
    });
    const uploads: TusUploadOptionsLike[] = [];
    const aborts: boolean[] = [];
    let hang = false;
    const factory = (blob: Blob, options: TusUploadOptionsLike) => {
      uploads.push(options);
      return {
        start: () => {
          if (hang) return;
          options.onProgress(blob.size / 2, blob.size);
          options.onProgress(blob.size, blob.size);
          options.onSuccess();
        },
        abort: async (terminate?: boolean) => {
          aborts.push(Boolean(terminate));
        },
      };
    };
    return {
      f,
      uploads,
      aborts,
      factory,
      hang: () => {
        hang = true;
      },
    };
  }

  it("reserves, TUS-uploads exact paths with combined progress, finalizes with reply", async () => {
    const { f, uploads, factory } = uploadFake();
    const gateway = createChatGateway(f.client, { ...CONFIG, tusUploadFactory: factory });
    const progress: number[] = [];
    const message = await gateway.sendMedia(
      {
        conversationId: CONVERSATION,
        clientMessageId: "k-media",
        media: IMAGE,
        caption: " وصف ",
        replyToMessageId: "m0",
        reservation: null,
        uploadedParts: [],
      },
      {
        signal: new AbortController().signal,
        onProgress: (p) => progress.push(p),
        onReservation: () => {},
        onPartUploaded: () => {},
      },
    );
    expect(message.kind).toBe("image");
    expect(f.rpc).toHaveBeenCalledWith("reserve_direct_media_upload", {
      p_conversation_id: CONVERSATION,
      p_client_message_id: "k-media",
      p_kind: "image",
      p_mime_type: "image/webp",
      p_size_bytes: 100,
      p_thumbnail_mime_type: "image/webp",
      p_thumbnail_size_bytes: 20,
      p_original_name: null,
      p_width: 800,
      p_height: 600,
      p_duration_ms: null,
      p_waveform: null,
    });
    expect(uploads).toHaveLength(2);
    expect(uploads[0]).toMatchObject({
      endpoint: "https://project.supabase.co/storage/v1/upload/resumable",
      chunkSize: 6 * 1024 * 1024,
      retryDelays: [],
      headers: { apikey: "publishable", "x-upsert": "false" },
      metadata: {
        bucketName: "mesup-direct-media",
        objectName: ATTACHMENT.object_path,
        contentType: "image/webp",
      },
    });
    expect(uploads[0]?.headers.authorization).toMatch(/^Bearer /);
    expect(progress.at(-1)).toBe(100);
    expect(Math.max(...progress.slice(0, -1))).toBeLessThanOrEqual(100);
    expect(f.rpc).toHaveBeenCalledWith("finalize_direct_media_upload", {
      p_attachment_id: "att-1",
      p_caption: "وصف",
      p_reply_to_message_id: "m0",
    });

    // Manual retry with the same reservation and finished parts re-uploads nothing.
    await gateway.sendMedia(
      {
        conversationId: CONVERSATION,
        clientMessageId: "k-media",
        media: IMAGE,
        caption: "وصف",
        replyToMessageId: "m0",
        reservation: {
          attachmentId: "att-1",
          bucketId: CAP_ROW.bucket_id,
          objectPath: ATTACHMENT.object_path,
          thumbnailPath: ATTACHMENT.thumbnail_path,
          expiresAt: "x",
          state: "pending",
        },
        uploadedParts: ["object", "thumbnail"],
      },
      {
        signal: new AbortController().signal,
        onProgress: () => {},
        onReservation: () => {},
        onPartUploaded: () => {},
      },
    );
    expect(uploads).toHaveLength(2);
    expect(
      f.rpc.mock.calls.filter(([name]) => name === "reserve_direct_media_upload"),
    ).toHaveLength(1);
  });

  it("aborts TUS on cancel and cleans the reservation up", async () => {
    const { f, factory, aborts, hang } = uploadFake();
    hang();
    const gateway = createChatGateway(f.client, { ...CONFIG, tusUploadFactory: factory });
    const controller = new AbortController();
    let reservation: Parameters<typeof gateway.cancelMediaUpload>[0] | null = null;
    const request = gateway.sendMedia(
      {
        conversationId: CONVERSATION,
        clientMessageId: "k-media",
        media: IMAGE,
        caption: "",
        replyToMessageId: null,
        reservation: null,
        uploadedParts: [],
      },
      {
        signal: controller.signal,
        onProgress: () => {},
        onReservation: (r) => {
          reservation = r;
        },
        onPartUploaded: () => {},
      },
    );
    await vi.waitFor(() => expect(reservation).not.toBeNull());
    controller.abort();
    await expect(request).rejects.toMatchObject({ name: "AbortError" });
    expect(aborts).toEqual([true]);
    if (reservation) await gateway.cancelMediaUpload(reservation);
    expect(f.rpc).toHaveBeenCalledWith("cancel_direct_media_upload", { p_attachment_id: "att-1" });
    expect(f.remove).toHaveBeenCalledWith([ATTACHMENT.object_path, ATTACHMENT.thumbnail_path]);
  });

  it("batches signed thumbnails, caches in memory, and refetches after expiry", async () => {
    let clock = 1_000_000;
    const f = fake(async (name) =>
      name === "get_direct_media_capabilities"
        ? { data: [CAP_ROW], error: null }
        : { data: [], error: null },
    );
    const gateway = createChatGateway(f.client, { ...CONFIG, now: () => clock });
    await gateway.signedThumbnailUrls(["a/thumb.webp", "b/thumb.webp"]);
    await gateway.signedThumbnailUrls(["a/thumb.webp"]);
    expect(f.createSignedUrls).toHaveBeenCalledTimes(1);
    expect(f.createSignedUrls).toHaveBeenCalledWith(["a/thumb.webp", "b/thumb.webp"], 300);
    clock += 400_000;
    await gateway.signedThumbnailUrls(["a/thumb.webp"]);
    expect(f.createSignedUrls).toHaveBeenCalledTimes(2);
    await gateway.signedMediaUrl("a/doc.pdf", {
      expiresIn: 60,
      download: "تقرير.pdf",
      refresh: true,
    });
    expect(f.createSignedUrl).toHaveBeenCalledWith("a/doc.pdf", 60, { download: "تقرير.pdf" });
    expect(localStorage.length).toBe(0);
  });
});
