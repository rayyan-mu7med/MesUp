import { describe, expect, it, vi } from "vitest";
import {
  CHAT_MESSAGES,
  ChatError,
  createChatGateway,
  type SupabaseChannelLike,
  type SupabaseChatLike,
} from "./chat-gateway";

// Fabricated ids only; no real account anywhere here.
const ME = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const GROUP = "33333333-3333-4333-8333-333333333333";
const DIRECT = "44444444-4444-4444-8444-444444444444";
const KEY = "55555555-5555-4555-8555-555555555555";

function fakeClient(
  rpcImpl: (
    name: string,
    params: Record<string, unknown>,
  ) => Promise<{ data: unknown; error: unknown }>,
) {
  const rpc = vi.fn(rpcImpl);
  const broadcasts: { event: string; callback: (payload: { payload: unknown }) => void }[] = [];
  const sent: unknown[] = [];
  const channelNames: string[] = [];
  const removeChannel = vi.fn(async () => {});
  const client: SupabaseChatLike = {
    rpc,
    from() {
      throw new Error("groups make no table requests");
    },
    channel(name) {
      channelNames.push(name);
      const channel: SupabaseChannelLike = {
        on: ((type: string, filter: { event: string }, callback: never) => {
          if (type === "broadcast") broadcasts.push({ event: filter.event, callback });
          return channel;
        }) as SupabaseChannelLike["on"],
        subscribe: () => channel,
        send: (message) => {
          sent.push(message);
          return Promise.resolve();
        },
      };
      return channel;
    },
    removeChannel,
  };
  return { client, rpc, broadcasts, sent, channelNames, removeChannel };
}

const groupRow = {
  conversation_id: GROUP,
  kind: "group",
  other_user_id: null,
  other_username: null,
  other_display_name: null,
  group_title: "فريق الشغل",
  group_description: "تنسيق",
  group_member_count: 4,
  my_role: "owner",
  muted: false,
  archived: false,
  unread_count: "3",
  last_message_id: "g2",
  last_message_sender_id: OTHER,
  last_message_sender_display_name: "سلمى",
  last_message_body: "تمام",
  last_activity_at: "2026-12-13T11:00:00+00:00",
};
const directRow = {
  conversation_id: DIRECT,
  kind: "direct",
  other_user_id: OTHER,
  other_username: "salma",
  other_display_name: "سلمى",
  group_title: null,
  group_description: null,
  group_member_count: null,
  my_role: null,
  muted: false,
  archived: false,
  unread_count: 0,
  last_message_id: null,
  last_message_sender_id: null,
  last_message_sender_display_name: null,
  last_message_body: null,
  last_activity_at: "2026-12-13T10:00:00+00:00",
};

async function expectChatError(promise: Promise<unknown>, kind: string, message: string) {
  await expect(promise).rejects.toSatisfy(
    (caught: unknown) =>
      caught instanceof ChatError && caught.kind === kind && caught.message === message,
  );
}

describe("groups feature detection", () => {
  it("treats a missing v2 RPC as absent once, then never probes again", async () => {
    const fake = fakeClient(async () => ({
      data: null,
      error: { code: "PGRST202", message: "Could not find the function" },
    }));
    const gateway = createChatGateway(fake.client);
    await expect(gateway.listConversationsV2()).resolves.toBeNull();
    await expect(gateway.listConversationsV2()).resolves.toBeNull();
    expect(fake.rpc).toHaveBeenCalledTimes(1);
  });

  it("throws a transient failure without caching it as no groups", async () => {
    let calls = 0;
    const fake = fakeClient(async () => {
      calls += 1;
      return calls === 1
        ? { data: null, error: { code: "XX000", message: "internal" } }
        : { data: [groupRow], error: null };
    });
    const gateway = createChatGateway(fake.client);
    await expectChatError(gateway.listConversationsV2(), "unavailable", CHAT_MESSAGES.unavailable);
    await expect(gateway.listConversationsV2()).resolves.toMatchObject({
      groups: [{ conversationId: GROUP, title: "فريق الشغل", unreadCount: 3 }],
    });
    expect(fake.rpc).toHaveBeenCalledTimes(2);
  });

  it("parses one unified page of direct and group rows, bounded at 30", async () => {
    const fake = fakeClient(async () => ({ data: [groupRow, directRow], error: null }));
    const gateway = createChatGateway(fake.client);
    const page = await gateway.listConversationsV2();
    expect(fake.rpc).toHaveBeenCalledWith("list_conversations_v2", {
      p_cursor_activity: null,
      p_cursor_id: null,
      p_limit: 30,
    });
    expect(page?.direct).toEqual([
      expect.objectContaining({ conversationId: DIRECT, otherUsername: "salma" }),
    ]);
    expect(page?.groups).toEqual([
      expect.objectContaining({
        conversationId: GROUP,
        memberCount: 4,
        myRole: "owner",
        lastMessageSenderDisplayName: "سلمى",
      }),
    ]);
  });
});

describe("group RPC contracts", () => {
  it("creates idempotently with exact params and refuses over-limit input locally", async () => {
    const fake = fakeClient(async () => ({ data: GROUP, error: null }));
    const gateway = createChatGateway(fake.client);
    await expect(gateway.createGroup("  فريق  ", " وصف ", [OTHER, OTHER], KEY)).resolves.toBe(
      GROUP,
    );
    expect(fake.rpc).toHaveBeenCalledWith("create_group", {
      p_title: "فريق",
      p_client_request_id: KEY,
      p_description: "وصف",
      p_member_ids: [OTHER],
    });
    await expectChatError(
      gateway.createGroup("x".repeat(81), "", [], KEY),
      "invalid",
      CHAT_MESSAGES.invalidGroup,
    );
    await expectChatError(
      gateway.createGroup(
        "فريق",
        "",
        Array.from({ length: 64 }, (_, n) => `u${n}`),
        KEY,
      ),
      "invalid",
      CHAT_MESSAGES.groupFull,
    );
    await expectChatError(
      gateway.addGroupMembers(
        GROUP,
        Array.from({ length: 17 }, (_, n) => `u${n}`),
      ),
      "invalid",
      CHAT_MESSAGES.invalidGroup,
    );
    expect(fake.rpc).toHaveBeenCalledTimes(1);
  });

  it("maps group tokens to fixed Arabic, including owner-must-transfer", async () => {
    const cases: [string, string, string, () => Promise<unknown>][] = [];
    const make = (code: string, token: string) =>
      createChatGateway(
        fakeClient(async () => ({ data: null, error: { code, message: token } })).client,
      );
    cases.push(
      [
        "22023",
        "group_full",
        CHAT_MESSAGES.groupFull,
        () => make("22023", "group_full").addGroupMembers(GROUP, [OTHER]),
      ],
      [
        "54000",
        "group_limit_reached",
        CHAT_MESSAGES.groupLimitReached,
        () => make("54000", "group_limit_reached").createGroup("ف", "", [], KEY),
      ],
      [
        "42501",
        "group_forbidden",
        CHAT_MESSAGES.groupForbidden,
        () => make("42501", "group_forbidden").pinGroupMessage(GROUP, "m1"),
      ],
      [
        "42501",
        "group_unavailable",
        CHAT_MESSAGES.groupUnavailable,
        () => make("42501", "group_unavailable").addGroupMembers(GROUP, [OTHER]),
      ],
    );
    for (const [, , message, run] of cases) {
      await expect(run()).rejects.toSatisfy(
        (caught: unknown) => caught instanceof ChatError && caught.message === message,
      );
    }
    await expectChatError(
      make("22023", "owner_must_transfer").leaveGroup(GROUP),
      "owner-must-transfer",
      CHAT_MESSAGES.ownerMustTransfer,
    );
    // A rate limit on a membership write is not "you sent too many messages".
    await expectChatError(
      make("54000", "rate_limited").addGroupMembers(GROUP, [OTHER]),
      "rate-limited",
      CHAT_MESSAGES.groupRateLimited,
    );
    await expectChatError(
      make("54000", "rate_limited").sendGroupMessage(GROUP, KEY, "أهلًا"),
      "rate-limited",
      CHAT_MESSAGES.groupMessageRateLimited,
    );
  });

  it("reads text messages oldest-first with sender, counts, and tombstones", async () => {
    const base = {
      conversation_id: GROUP,
      sender_id: OTHER,
      sender_username: "salma",
      sender_display_name: "سلمى",
      sender_is_member: true,
      edited_at: null,
      reply_to_message_id: null,
      reply_sender_id: null,
      reply_sender_display_name: null,
      reply_body: null,
      starred: false,
      reaction_summary: [],
      my_reaction: null,
    };
    const fake = fakeClient(async () => ({
      data: [
        {
          ...base,
          id: "g2",
          client_message_id: "k2",
          body: "",
          created_at: "2026-12-13T10:02:00+00:00",
          deleted_at: "2026-12-13T10:03:00+00:00",
          reaction_summary: [{ emoji: "👍", count: 9 }],
          starred: true,
        },
        {
          ...base,
          id: "g1",
          client_message_id: "k1",
          body: "أهلًا",
          created_at: "2026-12-13T10:00:00+00:00",
          deleted_at: null,
          reaction_summary: [
            { emoji: "👍", count: 3 },
            { emoji: "💣", count: 2 },
          ],
          my_reaction: "👍",
        },
      ],
      error: null,
    }));
    const gateway = createChatGateway(fake.client);
    const messages = await gateway.getGroupMessages(GROUP);
    expect(fake.rpc).toHaveBeenCalledWith("get_group_messages", {
      p_conversation_id: GROUP,
      p_cursor_created: null,
      p_cursor_id: null,
      p_limit: 40,
    });
    expect(messages.map((item) => item.id)).toEqual(["g1", "g2"]);
    expect(messages[0]).toMatchObject({
      senderDisplayName: "سلمى",
      reactions: [{ emoji: "👍", count: 3 }],
      myReaction: "👍",
    });
    expect(messages[1]).toMatchObject({ body: "", reactions: [], starred: false });
  });

  it("sends a quoted reply, reads counts only, and sets preferences by RPC", async () => {
    const fake = fakeClient(async (name) => {
      if (name === "send_group_message") {
        return {
          data: [
            {
              id: "g3",
              conversation_id: GROUP,
              sender_id: ME,
              client_message_id: KEY,
              body: "تمام",
              created_at: "2026-12-13T10:05:00+00:00",
              reply_to_message_id: "g1",
            },
          ],
          error: null,
        };
      }
      if (name === "get_group_read_summary") {
        return {
          data: [
            {
              conversation_id: GROUP,
              member_count: 4,
              last_message_id: "g3",
              last_message_sender_id: ME,
              read_by_count: 2,
              reader_total: 3,
              my_last_read_message_id: "g3",
              unread_count: 0,
            },
          ],
          error: null,
        };
      }
      return { data: [{ muted: true, archived: false }], error: null };
    });
    const gateway = createChatGateway(fake.client);
    await expect(gateway.sendGroupMessage(GROUP, KEY, " تمام ", "g1")).resolves.toMatchObject({
      id: "g3",
      replyToMessageId: "g1",
    });
    expect(fake.rpc).toHaveBeenCalledWith("send_group_message", {
      p_conversation_id: GROUP,
      p_client_message_id: KEY,
      p_body: "تمام",
      p_reply_to_message_id: "g1",
    });
    await expect(gateway.getGroupReadSummary(GROUP)).resolves.toMatchObject({
      readByCount: 2,
      readerTotal: 3,
    });
    await expect(gateway.setGroupPreferences(GROUP, { muted: true })).resolves.toEqual({
      muted: true,
      archived: false,
    });
    expect(fake.rpc).toHaveBeenCalledWith("set_group_preferences", {
      p_conversation_id: GROUP,
      p_muted: true,
      p_archived: null,
    });
  });

  it("typing is the same broadcast channel, ids only, self dropped", () => {
    const fake = fakeClient(async () => ({ data: [], error: null }));
    const gateway = createChatGateway(fake.client);
    const events: [string, boolean][] = [];
    const channel = gateway.subscribeGroupTyping(GROUP, ME, (id, typing) =>
      events.push([id, typing]),
    );
    expect(fake.channelNames).toEqual([`mesup-typing-${GROUP}`]);
    fake.broadcasts[0]?.callback({ payload: { userId: OTHER, typing: true, body: "never" } });
    fake.broadcasts[0]?.callback({ payload: { userId: ME, typing: true } });
    expect(events).toEqual([[OTHER, true]]);
    channel.sendTyping(true);
    channel.sendTyping(true);
    channel.cleanup();
    expect(fake.sent).toEqual([
      { type: "broadcast", event: "typing", payload: { userId: ME, typing: true } },
      { type: "broadcast", event: "typing", payload: { userId: ME, typing: false } },
    ]);
    expect(fake.removeChannel).toHaveBeenCalledTimes(1);
  });
});
