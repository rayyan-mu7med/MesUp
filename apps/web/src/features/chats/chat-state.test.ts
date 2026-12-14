import { describe, expect, it } from "vitest";
import type { ChatMessage } from "./chat-gateway";
import {
  canDeleteForEveryone,
  canEditMessage,
  lastReadOwnMessageId,
  mergeMessages,
  nextReactions,
  reactionGroups,
} from "./chat-state";

function message(overrides: Partial<ChatMessage>): ChatMessage {
  return {
    id: "m1",
    conversationId: "c1",
    senderId: "me",
    clientMessageId: "k1",
    body: "أهلًا",
    createdAt: "2026-12-13T10:00:00+00:00",
    editedAt: null,
    deletedAt: null,
    forwarded: false,
    replyToMessageId: null,
    replySenderId: null,
    replyBody: null,
    starred: false,
    kind: "text",
    attachment: null,
    reactions: [],
    ...overrides,
  };
}

describe("mergeMessages", () => {
  it("deduplicates by row id and by the sender's idempotency key, in cursor order", () => {
    const first = message({});
    const sameRow = message({ body: "نسخة فورية" });
    const sameClientKey = message({ id: "m9" });
    const later = message({
      id: "m2",
      senderId: "other",
      clientMessageId: "k2",
      createdAt: "2026-12-13T10:01:00+00:00",
    });
    const sameInstant = message({ id: "m0", senderId: "other", clientMessageId: "k0" });

    expect(
      mergeMessages([later, first], [sameRow, sameClientKey, sameInstant]).map((m) => m.id),
    ).toEqual(["m0", "m1", "m2"]);
  });
});

describe("lastReadOwnMessageId", () => {
  const messages = [
    message({ id: "m1" }),
    message({ id: "m2", senderId: "other", clientMessageId: "k2" }),
    message({ id: "m3", clientMessageId: "k3" }),
  ];

  it("puts the receipt on the last own message at or before the pointer", () => {
    expect(lastReadOwnMessageId(messages, "me", "m2")).toBe("m1");
    expect(lastReadOwnMessageId(messages, "me", "m3")).toBe("m3");
    expect(lastReadOwnMessageId(messages, "me", null)).toBeNull();
    expect(lastReadOwnMessageId(messages, "me", "not-loaded")).toBeNull();
  });
});

describe("message tool windows and reactions", () => {
  const created = new Date("2026-12-13T10:00:00+00:00").getTime();
  const mine = message({ senderId: "me" });

  it("mirrors the server windows, edge instant already closed", () => {
    expect(canEditMessage(mine, "me", created + 15 * 60_000 - 1)).toBe(true);
    expect(canEditMessage(mine, "me", created + 15 * 60_000)).toBe(false);
    expect(canEditMessage(message({ senderId: "other" }), "me", created)).toBe(false);
    expect(
      canEditMessage(
        message({ senderId: "me", deletedAt: "2026-12-13T10:01:00+00:00" }),
        "me",
        created,
      ),
    ).toBe(false);
    expect(canDeleteForEveryone(mine, "me", created + 2 * 24 * 60 * 60_000 - 1)).toBe(true);
    expect(canDeleteForEveryone(mine, "me", created + 2 * 24 * 60 * 60_000)).toBe(false);
  });

  it("keeps one reaction per person and groups counts", () => {
    const start = [
      { userId: "me", emoji: "👍" as const },
      { userId: "other", emoji: "👍" as const },
    ];
    expect(reactionGroups(start, "me")).toEqual([{ emoji: "👍", count: 2, mine: true }]);
    expect(nextReactions(start, "me", "🔥")).toEqual([
      { userId: "other", emoji: "👍" },
      { userId: "me", emoji: "🔥" },
    ]);
    expect(nextReactions(start, "me", null)).toEqual([{ userId: "other", emoji: "👍" }]);
  });

  it("lets a refetched page win over the first copy of a row", () => {
    const before = message({ body: "قبل" });
    const after = message({ body: "", deletedAt: "2026-12-13T10:05:00+00:00" });
    expect(mergeMessages([before], [after])[0]?.deletedAt).toBeTruthy();
  });
});
