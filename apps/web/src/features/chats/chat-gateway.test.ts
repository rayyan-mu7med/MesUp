import { describe, expect, it, vi } from "vitest";
import {
  CHAT_MESSAGES,
  ChatError,
  createChatGateway,
  type SupabaseChannelLike,
  type SupabaseChatLike,
  type SupabaseQueryLike,
} from "./chat-gateway";

// Fabricated ids only; no real account, phone, or code anywhere here.
const ME = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const CONVERSATION = "33333333-3333-4333-8333-333333333333";
const MESSAGE = "44444444-4444-4444-8444-444444444444";
const CLIENT_ID = "55555555-5555-4555-8555-555555555555";

interface Result {
  data: unknown;
  error: unknown;
}

interface ChannelRecord {
  name: string;
  options: unknown;
  channel: SupabaseChannelLike;
  bindings: {
    filter: { event: string; schema: string; table: string };
    callback: (payload: { new: unknown }) => void;
  }[];
  broadcasts: { event: string; callback: (payload: { payload: unknown }) => void }[];
  sent: unknown[];
  status: ((status: string, error?: Error) => void) | undefined;
}

interface TableCall {
  table: string;
  op: string;
  row?: Record<string, unknown> | undefined;
  columns?: string | undefined;
  filters: [string, string][];
}

function fakeClient(
  overrides: {
    rpc?: (name: string, params: Record<string, unknown>) => Promise<Result>;
    ownProfile?: Result;
    insertProfile?: Result;
    table?: (call: TableCall) => Result;
  } = {},
) {
  const channels: ChannelRecord[] = [];
  /** Ordered channel lifecycle, so auth-before-subscribe can be proven. */
  const channelEvents: string[] = [];
  const inserted: { table: string; row: Record<string, unknown> }[] = [];
  const profileQueries: { table: string; columns: string; column: string; value: string }[] = [];
  const tableCalls: TableCall[] = [];
  const rpc = vi.fn(overrides.rpc ?? (async () => ({ data: [], error: null })));
  const removeChannel = vi.fn(async () => {});

  function resultFor(call: TableCall): Result {
    if (overrides.table) return overrides.table(call);
    if (call.table === "profiles" && call.op === "select") {
      return overrides.ownProfile ?? { data: null, error: null };
    }
    if (call.table === "profiles" && call.op === "insert") {
      return (
        overrides.insertProfile ?? {
          data: { user_id: ME, username: call.row?.username, display_name: call.row?.display_name },
          error: null,
        }
      );
    }
    return { data: null, error: null };
  }

  function query(call: TableCall): SupabaseQueryLike {
    const builder: SupabaseQueryLike = {
      select(columns) {
        call.columns = columns;
        return builder;
      },
      eq(column, value) {
        call.filters.push([column, value]);
        if (call.table === "profiles" && call.op === "select") {
          profileQueries.push({ table: call.table, columns: call.columns ?? "", column, value });
        }
        return builder;
      },
      maybeSingle: async () => resultFor(call),
      single: async () => resultFor(call),
      // biome-ignore lint/suspicious/noThenProperty: a PostgREST builder is thenable by design
      then: (onFulfilled, onRejected) =>
        Promise.resolve(resultFor(call)).then(onFulfilled, onRejected),
    };
    return builder;
  }

  const client: SupabaseChatLike = {
    rpc,
    from(table) {
      const start = (op: string, row?: Record<string, unknown>, columns?: string) => {
        const call: TableCall = { table, op, row, columns, filters: [] };
        tableCalls.push(call);
        if (op === "insert" && row) inserted.push({ table, row });
        return query(call);
      };
      return {
        select: (columns) => start("select", undefined, columns),
        insert: (row) => start("insert", row),
        update: (row) => start("update", row),
        delete: () => start("delete"),
      };
    },
    channel(name, options) {
      const record: ChannelRecord = {
        name,
        options,
        bindings: [],
        broadcasts: [],
        sent: [],
        status: undefined,
        channel: undefined as unknown as SupabaseChannelLike,
      };
      const channel = {
        on(type: string, filter: never, callback: never) {
          if (type === "broadcast") {
            record.broadcasts.push({ event: (filter as { event: string }).event, callback });
          } else {
            record.bindings.push({ filter, callback });
          }
          return channel;
        },
        subscribe(callback?: (status: string, error?: Error) => void) {
          channelEvents.push("subscribe");
          record.status = callback;
          return channel;
        },
        send(message: unknown) {
          record.sent.push(message);
          return Promise.resolve("ok");
        },
      } as unknown as SupabaseChannelLike;
      record.channel = channel;
      channels.push(record);
      return channel;
    },
    removeChannel,
  };

  return {
    client,
    rpc,
    removeChannel,
    channels,
    channelEvents,
    inserted,
    profileQueries,
    tableCalls,
  };
}

async function expectChatError(promise: Promise<unknown>, kind: string, message: string) {
  const caught = await promise.catch((error: unknown) => error);
  expect(caught).toBeInstanceOf(ChatError);
  expect((caught as ChatError).kind).toBe(kind);
  expect((caught as ChatError).message).toBe(message);
}

describe("profile", () => {
  it("reads only the caller's own row, and null before setup", async () => {
    const fake = fakeClient({
      ownProfile: {
        data: { user_id: ME, username: "rayyan", display_name: "ريان" },
        error: null,
      },
    });
    await expect(createChatGateway(fake.client).ownProfile(ME)).resolves.toEqual({
      userId: ME,
      username: "rayyan",
      displayName: "ريان",
    });
    expect(fake.profileQueries).toEqual([
      {
        table: "profiles",
        columns: "user_id, username, display_name",
        column: "user_id",
        value: ME,
      },
    ]);
    await expect(createChatGateway(fakeClient().client).ownProfile(ME)).resolves.toBeNull();
  });

  it("treats a missing profiles table as not ready, not a crash or a sign-out", async () => {
    for (const code of ["PGRST205", "42P01"]) {
      const fake = fakeClient({
        ownProfile: { data: null, error: { code, message: "relation public.profiles missing" } },
      });
      await expectChatError(
        createChatGateway(fake.client).ownProfile(ME),
        "not-ready",
        CHAT_MESSAGES.notReady,
      );
    }
  });

  it("normalizes the username, trims the name, and refuses invalid input locally", async () => {
    const fake = fakeClient();
    const gateway = createChatGateway(fake.client);

    await expect(gateway.createProfile(ME, "  @Rayyan_1 ", "  ريان  ")).resolves.toEqual({
      userId: ME,
      username: "rayyan_1",
      displayName: "ريان",
    });
    expect(fake.inserted).toEqual([
      { table: "profiles", row: { user_id: ME, username: "rayyan_1", display_name: "ريان" } },
    ]);

    for (const bad of ["ab", "a".repeat(25), "has-dash", "has space", "اسم"]) {
      await expectChatError(
        gateway.createProfile(ME, bad, "ريان"),
        "invalid",
        CHAT_MESSAGES.invalidUsername,
      );
    }
    await expectChatError(
      gateway.createProfile(ME, "valid_name", "   "),
      "invalid",
      CHAT_MESSAGES.invalidDisplayName,
    );
    expect(fake.inserted).toHaveLength(1);
  });

  it("keeps a taken username generic, and a racing own row quiet", async () => {
    const taken = fakeClient({
      insertProfile: {
        data: null,
        error: { code: "23505", message: "profiles_username_key rayyan" },
      },
    });
    await expectChatError(
      createChatGateway(taken.client).createProfile(ME, "rayyan", "ريان"),
      "username-taken",
      CHAT_MESSAGES.usernameTaken,
    );

    const raced = fakeClient({
      ownProfile: {
        data: { user_id: ME, username: "rayyan", display_name: "ريان" },
        error: null,
      },
      insertProfile: { data: null, error: { code: "23505", message: "profiles_pkey" } },
    });
    await expect(
      createChatGateway(raced.client).createProfile(ME, "rayyan", "ريان"),
    ).resolves.toMatchObject({ username: "rayyan" });
  });
});

describe("bounded RPC reads", () => {
  it("searches by normalized username only from two characters, at most 20", async () => {
    const fake = fakeClient({
      rpc: async () => ({
        data: Array.from({ length: 25 }, (_, index) => ({
          user_id: `${OTHER.slice(0, -2)}${String(index).padStart(2, "0")}`,
          username: `sa${index}`,
          display_name: `شخص ${index}`,
        })),
        error: null,
      }),
    });
    const gateway = createChatGateway(fake.client);

    await expect(gateway.searchProfiles("s")).resolves.toEqual([]);
    await expect(gateway.searchProfiles("سا")).resolves.toEqual([]);
    expect(fake.rpc).not.toHaveBeenCalled();

    await expect(gateway.searchProfiles(" @SA ")).resolves.toHaveLength(20);
    expect(fake.rpc).toHaveBeenCalledWith("search_profiles", { p_query: "sa" });
  });

  it("lists 30 conversations with unread, and passes the cursor through", async () => {
    const fake = fakeClient({
      rpc: async () => ({
        data: [
          {
            conversation_id: CONVERSATION,
            other_user_id: OTHER,
            other_username: "salma",
            other_display_name: "سلمى",
            muted: false,
            archived: false,
            unread_count: "3",
            last_message_id: MESSAGE,
            last_message_sender_id: OTHER,
            last_message_body: "أهلًا",
            last_activity_at: "2026-12-13T10:00:00+00:00",
          },
        ],
        error: null,
      }),
    });
    const gateway = createChatGateway(fake.client);

    await expect(gateway.listConversations()).resolves.toEqual([
      expect.objectContaining({
        conversationId: CONVERSATION,
        otherUsername: "salma",
        unreadCount: 3,
        lastMessageBody: "أهلًا",
      }),
    ]);
    expect(fake.rpc).toHaveBeenCalledWith("list_direct_conversations", {
      p_cursor_activity: null,
      p_cursor_id: null,
      p_limit: 30,
    });

    await gateway.listConversations({
      lastActivityAt: "2026-12-13T10:00:00+00:00",
      conversationId: CONVERSATION,
    });
    expect(fake.rpc).toHaveBeenLastCalledWith("list_direct_conversations", {
      p_cursor_activity: "2026-12-13T10:00:00+00:00",
      p_cursor_id: CONVERSATION,
      p_limit: 30,
    });
  });

  it("pages 40 messages newest-first in the RPC, oldest-first on screen", async () => {
    const fake = fakeClient({
      rpc: async () => ({
        data: [
          {
            id: MESSAGE,
            sender_id: OTHER,
            client_message_id: CLIENT_ID,
            body: "التانية",
            created_at: "2026-12-13T10:01:00+00:00",
          },
          {
            id: "44444444-4444-4444-8444-444444444440",
            sender_id: ME,
            client_message_id: "55555555-5555-4555-8555-555555555550",
            body: "الأولى",
            created_at: "2026-12-13T10:00:00+00:00",
          },
        ],
        error: null,
      }),
    });
    const gateway = createChatGateway(fake.client);

    const page = await gateway.getMessages(CONVERSATION, {
      createdAt: "2026-12-13T11:00:00+00:00",
      id: MESSAGE,
    });
    expect(page.map((message) => message.body)).toEqual(["الأولى", "التانية"]);
    expect(page.every((message) => message.conversationId === CONVERSATION)).toBe(true);
    expect(fake.rpc).toHaveBeenCalledWith("get_direct_messages_v2", {
      p_conversation_id: CONVERSATION,
      p_cursor_created: "2026-12-13T11:00:00+00:00",
      p_cursor_id: MESSAGE,
      p_limit: 40,
    });
  });

  it("reads the other person's read pointer, or nothing", async () => {
    const fake = fakeClient({
      rpc: async () => ({
        data: [
          { other_last_read_message_id: MESSAGE, other_last_read_at: "2026-12-13T10:02:00+00:00" },
        ],
        error: null,
      }),
    });
    await expect(createChatGateway(fake.client).readState(CONVERSATION)).resolves.toEqual({
      otherLastReadMessageId: MESSAGE,
      otherLastReadAt: "2026-12-13T10:02:00+00:00",
    });
    expect(fake.rpc).toHaveBeenCalledWith("get_conversation_read_state", {
      p_conversation_id: CONVERSATION,
    });
    await expect(
      createChatGateway(fakeClient().client).readState(CONVERSATION),
    ).resolves.toBeNull();
  });
});

describe("RPC writes", () => {
  it("creates or returns the direct conversation and marks read", async () => {
    const fake = fakeClient({
      rpc: async (name) =>
        name === "create_direct_conversation"
          ? { data: CONVERSATION, error: null }
          : { data: true, error: null },
    });
    const gateway = createChatGateway(fake.client);

    await expect(gateway.createDirectConversation(OTHER)).resolves.toBe(CONVERSATION);
    expect(fake.rpc).toHaveBeenCalledWith("create_direct_conversation", {
      p_other_user_id: OTHER,
    });
    await expect(gateway.markRead(CONVERSATION, MESSAGE)).resolves.toBe(true);
    expect(fake.rpc).toHaveBeenCalledWith("mark_conversation_read", {
      p_conversation_id: CONVERSATION,
      p_message_id: MESSAGE,
    });
  });

  it("sends trimmed text with the caller's idempotency key", async () => {
    const fake = fakeClient({
      rpc: async () => ({
        data: [
          {
            id: MESSAGE,
            conversation_id: CONVERSATION,
            sender_id: ME,
            client_message_id: CLIENT_ID,
            body: "أهلًا",
            created_at: "2026-12-13T10:00:00+00:00",
          },
        ],
        error: null,
      }),
    });
    const gateway = createChatGateway(fake.client);

    await expect(gateway.sendMessage(CONVERSATION, CLIENT_ID, "  أهلًا  ")).resolves.toMatchObject({
      id: MESSAGE,
      clientMessageId: CLIENT_ID,
      body: "أهلًا",
    });
    expect(fake.rpc).toHaveBeenCalledWith("send_direct_message", {
      p_conversation_id: CONVERSATION,
      p_client_message_id: CLIENT_ID,
      p_body: "أهلًا",
    });

    await expectChatError(
      gateway.sendMessage(CONVERSATION, CLIENT_ID, "x".repeat(4001)),
      "invalid",
      CHAT_MESSAGES.invalidMessage,
    );
    expect(fake.rpc).toHaveBeenCalledTimes(1);
  });

  it("reduces provider errors to fixed Arabic, including a missing RPC", async () => {
    const cases: [string, string, string][] = [
      ["54000", "rate-limited", CHAT_MESSAGES.rateLimited],
      ["42501", "conversation-unavailable", CHAT_MESSAGES.conversationUnavailable],
      ["PGRST202", "not-ready", CHAT_MESSAGES.notReady],
      ["XX000", "unavailable", CHAT_MESSAGES.unavailable],
    ];
    for (const [code, kind, message] of cases) {
      const fake = fakeClient({
        rpc: async () => ({ data: null, error: { code, message: `internal detail ${code}` } }),
      });
      await expectChatError(
        createChatGateway(fake.client).sendMessage(CONVERSATION, CLIENT_ID, "أهلًا"),
        kind,
        message,
      );
    }
    const offline = fakeClient({
      rpc: async () => {
        throw new Error("network down with detail");
      },
    });
    await expectChatError(
      createChatGateway(offline.client).listConversations(),
      "unavailable",
      CHAT_MESSAGES.unavailable,
    );
  });
});

describe("narrow Realtime", () => {
  it("subscribes unfiltered to the inbox, drops foreign rows client-side, and cleans up", () => {
    const fake = fakeClient();
    const events: unknown[] = [];
    const statuses: string[] = [];
    const unsubscribe = createChatGateway(fake.client).subscribeInbox(
      ME,
      (event) => events.push(event),
      (status) => statuses.push(status),
    );

    expect(fake.channels).toHaveLength(1);
    const record = fake.channels[0];
    // No server-side eq filter: RLS delivers only my row, and filtered
    // postgres_changes can silently drop events. The id is re-checked here.
    expect(record?.bindings.map((binding) => binding.filter)).toEqual([
      { event: "INSERT", schema: "public", table: "user_inbox" },
      { event: "UPDATE", schema: "public", table: "user_inbox" },
    ]);

    record?.bindings[1]?.callback({
      new: { user_id: ME, conversation_id: CONVERSATION, event_kind: "read", event_seq: 4 },
    });
    record?.bindings[1]?.callback({
      new: { user_id: OTHER, conversation_id: CONVERSATION, event_kind: "message" },
    });
    // A signal naming no conversation still reaches the screen, which
    // refreshes the list and the open pane rather than half-dropping it.
    record?.bindings[1]?.callback({
      new: { user_id: ME, conversation_id: null, event_kind: "message" },
    });
    record?.status?.("SUBSCRIBED");
    expect(events).toEqual([
      { conversationId: CONVERSATION, eventKind: "read" },
      { conversationId: null, eventKind: "message" },
    ]);
    expect(statuses).toEqual(["SUBSCRIBED"]);

    unsubscribe();
    expect(fake.removeChannel).toHaveBeenCalledWith(record?.channel);
  });

  it("signals the open conversation's INSERTs leniently, with fresh channel names", () => {
    const fake = fakeClient();
    const gateway = createChatGateway(fake.client);
    const received: unknown[] = [];
    const first = gateway.subscribeConversation(CONVERSATION, (signal) => received.push(signal));
    first();
    gateway.subscribeConversation(CONVERSATION, (signal) => received.push(signal));

    expect(fake.channels).toHaveLength(2);
    expect(fake.channels[0]?.name).not.toBe(fake.channels[1]?.name);
    expect(fake.channels[1]?.bindings.map((binding) => binding.filter)).toEqual([
      { event: "INSERT", schema: "public", table: "messages" },
    ]);

    const callback = fake.channels[1]?.bindings[0]?.callback;
    callback?.({
      new: {
        id: MESSAGE,
        conversation_id: CONVERSATION,
        sender_id: OTHER,
        client_message_id: CLIENT_ID,
        kind: "text",
        body: "وصلت",
        created_at: "2026-12-13T10:00:00+00:00",
        deleted_at: null,
      },
    });
    // Another conversation RLS lets me see is ignored, not signaled.
    callback?.({
      new: {
        conversation_id: "99999999-9999-4999-8999-999999999999",
        sender_id: OTHER,
      },
    });
    // Rows the strict message parser would refuse — captionless media with
    // no attachment, empty text, missing ids and timestamps, a future
    // shape — must still signal the refetch, with senderId null if absent.
    callback?.({
      new: { conversation_id: CONVERSATION, sender_id: OTHER, kind: "image", body: "" },
    });
    callback?.({ new: { conversation_id: CONVERSATION } });
    callback?.({ new: { conversation_id: CONVERSATION, sender_id: 42, body: null } });
    callback?.({ new: null });
    expect(received).toEqual([
      { conversationId: CONVERSATION, senderId: OTHER },
      { conversationId: CONVERSATION, senderId: OTHER },
      { conversationId: CONVERSATION, senderId: null },
      { conversationId: CONVERSATION, senderId: null },
    ]);
  });

  it("hands the session token to Realtime before subscribing, never as anon", async () => {
    const fake = fakeClient();
    let release: (result: Result) => void = () => {};
    fake.client.auth = {
      getSession: () => {
        fake.channelEvents.push("getSession");
        return new Promise<Result>((resolve) => {
          release = resolve;
        });
      },
    };
    const setAuth = vi.fn(async () => {
      fake.channelEvents.push("setAuth");
    });
    fake.client.realtime = { setAuth };
    const statuses: [string, Error | undefined][] = [];

    createChatGateway(fake.client).subscribeInbox(
      ME,
      () => {},
      (status, error) => statuses.push([status, error]),
    );
    // The channel exists and is bound, but nothing has joined yet.
    expect(fake.channels).toHaveLength(1);
    expect(fake.channelEvents).toEqual(["getSession"]);

    release({ data: { session: { access_token: "fabricated-access-token" } }, error: null });
    await vi.waitFor(() => expect(fake.channelEvents).toContain("subscribe"));
    expect(fake.channelEvents).toEqual(["getSession", "setAuth", "subscribe"]);
    expect(setAuth).toHaveBeenCalledWith("fabricated-access-token");

    // The subscribe error is carried through typed, and only the status is
    // ever logged — no token, payload, or provider detail.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const failure = new Error("provider detail");
      fake.channels[0]?.status?.("CHANNEL_ERROR", failure);
      expect(statuses).toEqual([["CHANNEL_ERROR", failure]]);
      expect(warn.mock.calls).toEqual([["MesUp Realtime channel CHANNEL_ERROR"]]);
    } finally {
      warn.mockRestore();
    }
  });

  it("never subscribes a channel cleaned up during the auth wait, nor reports it later", async () => {
    const fake = fakeClient();
    let release: (result: Result) => void = () => {};
    fake.client.auth = {
      getSession: () =>
        new Promise<Result>((resolve) => {
          release = resolve;
        }),
    };
    fake.client.realtime = { setAuth: vi.fn(async () => {}) };
    const statuses: string[] = [];

    const unsubscribe = createChatGateway(fake.client).subscribeConversation(
      CONVERSATION,
      () => {},
      (status) => statuses.push(status),
    );
    unsubscribe();
    expect(fake.removeChannel).toHaveBeenCalledWith(fake.channels[0]?.channel);

    release({ data: { session: { access_token: "fabricated-access-token" } }, error: null });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fake.channelEvents).toEqual([]);
    expect(statuses).toEqual([]);
  });

  it("drops a stale channel's late CLOSED after cleanup", () => {
    const fake = fakeClient();
    const statuses: string[] = [];
    const unsubscribe = createChatGateway(fake.client).subscribeConversation(
      CONVERSATION,
      () => {},
      (status) => statuses.push(status),
    );
    fake.channels[0]?.status?.("SUBSCRIBED");
    unsubscribe();
    fake.channels[0]?.status?.("CLOSED");
    expect(statuses).toEqual(["SUBSCRIBED"]);
  });
});

describe("own-row table features (no schema change)", () => {
  it("archives and mutes through the own participant row only", async () => {
    const fake = fakeClient({
      table: () => ({ data: { muted: true, archived: true }, error: null }),
    });
    const gateway = createChatGateway(fake.client);
    await expect(
      gateway.updateConversationFlags(ME, CONVERSATION, { archived: true }),
    ).resolves.toEqual({
      muted: true,
      archived: true,
    });
    expect(fake.tableCalls).toEqual([
      {
        table: "conversation_participants",
        op: "update",
        row: { archived: true },
        columns: "muted, archived",
        filters: [
          ["conversation_id", CONVERSATION],
          ["user_id", ME],
        ],
      },
    ]);
    // RLS matched nothing: never pretend the flag saved.
    const missing = fakeClient({ table: () => ({ data: null, error: null }) });
    await expectChatError(
      createChatGateway(missing.client).updateConversationFlags(ME, CONVERSATION, { muted: true }),
      "conversation-unavailable",
      CHAT_MESSAGES.conversationUnavailable,
    );
  });

  it("lists, adds, and removes own blocks; a repeat block is quiet", async () => {
    const fake = fakeClient({
      table: (call) =>
        call.op === "select"
          ? { data: [{ blocked_id: OTHER }, { blocked_id: "" }], error: null }
          : { data: null, error: null },
    });
    const gateway = createChatGateway(fake.client);
    await expect(gateway.listBlockedUserIds(ME)).resolves.toEqual([OTHER]);
    await gateway.blockUser(ME, OTHER);
    await gateway.unblockUser(ME, OTHER);
    expect(fake.tableCalls.map((call) => [call.table, call.op, call.row, call.filters])).toEqual([
      ["user_blocks", "select", undefined, [["blocker_id", ME]]],
      ["user_blocks", "insert", { blocker_id: ME, blocked_id: OTHER }, []],
      [
        "user_blocks",
        "delete",
        undefined,
        [
          ["blocker_id", ME],
          ["blocked_id", OTHER],
        ],
      ],
    ]);
    const repeat = fakeClient({
      table: () => ({ data: null, error: { code: "23505", message: "duplicate" } }),
    });
    await expect(createChatGateway(repeat.client).blockUser(ME, OTHER)).resolves.toBeUndefined();
  });

  it("edits only the display name, trimmed and bounded", async () => {
    const fake = fakeClient({
      table: (call) => ({
        data: { user_id: ME, username: "rayyan", display_name: call.row?.display_name },
        error: null,
      }),
    });
    const gateway = createChatGateway(fake.client);
    await expect(gateway.updateDisplayName(ME, "  ريان محمد  ")).resolves.toMatchObject({
      displayName: "ريان محمد",
    });
    expect(fake.tableCalls[0]).toMatchObject({
      table: "profiles",
      op: "update",
      row: { display_name: "ريان محمد" },
      filters: [["user_id", ME]],
    });
    await expectChatError(
      gateway.updateDisplayName(ME, "   "),
      "invalid",
      CHAT_MESSAGES.invalidDisplayName,
    );
    expect(fake.tableCalls).toHaveLength(1);
  });

  it("broadcasts typing for the open chat only, throttled, foreign events dropped", () => {
    vi.useFakeTimers();
    try {
      const fake = fakeClient();
      const seen: boolean[] = [];
      const typing = createChatGateway(fake.client).subscribeTyping(
        CONVERSATION,
        ME,
        OTHER,
        (value) => seen.push(value),
      );
      const record = fake.channels[0];
      // Deterministic name: both participants land on the same channel.
      expect(record?.name).toBe(`mesup-typing-${CONVERSATION}`);
      expect(record?.options).toEqual({ config: { broadcast: { self: false } } });

      typing.sendTyping(true);
      typing.sendTyping(true);
      vi.advanceTimersByTime(1000);
      typing.sendTyping(true);
      expect(record?.sent).toHaveLength(1);
      vi.advanceTimersByTime(1100);
      typing.sendTyping(true);
      typing.sendTyping(false);
      typing.sendTyping(false);
      expect(record?.sent).toEqual([
        { type: "broadcast", event: "typing", payload: { userId: ME, typing: true } },
        { type: "broadcast", event: "typing", payload: { userId: ME, typing: true } },
        { type: "broadcast", event: "typing", payload: { userId: ME, typing: false } },
      ]);

      record?.broadcasts[0]?.callback({ payload: { userId: OTHER, typing: true } });
      record?.broadcasts[0]?.callback({
        payload: { userId: "99999999-9999-4999-8999-999999999999", typing: true },
      });
      record?.broadcasts[0]?.callback({ payload: { userId: OTHER, typing: false } });
      expect(seen).toEqual([true, false]);

      typing.cleanup();
      expect(fake.removeChannel).toHaveBeenCalledWith(record?.channel);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("message tools contracts", () => {
  const TARGET = "77777777-7777-4777-8777-777777777777";
  const sentRow = {
    id: MESSAGE,
    conversation_id: CONVERSATION,
    sender_id: ME,
    client_message_id: CLIENT_ID,
    body: "تمام",
    created_at: "2026-12-13T10:00:00+00:00",
  };

  it("parses v2 tombstones, quotes, stars, and only allowlisted reactions", async () => {
    const fake = fakeClient({
      rpc: async () => ({
        data: [
          {
            id: MESSAGE,
            sender_id: OTHER,
            client_message_id: CLIENT_ID,
            body: "رد",
            created_at: "2026-12-13T10:02:00+00:00",
            edited_at: "2026-12-13T10:03:00+00:00",
            deleted_at: null,
            forwarded: true,
            reply_to_message_id: TARGET,
            reply_sender_id: ME,
            reply_body: null,
            starred: true,
            reactions: [
              { user_id: ME, emoji: "🔥" },
              { user_id: OTHER, emoji: "💣" },
              { user_id: ME, emoji: "👍" },
            ],
          },
          {
            id: TARGET,
            sender_id: ME,
            client_message_id: TARGET,
            body: "",
            created_at: "2026-12-13T10:00:00+00:00",
            edited_at: null,
            deleted_at: "2026-12-13T10:01:00+00:00",
            forwarded: false,
            reply_to_message_id: null,
            reply_sender_id: null,
            reply_body: null,
            starred: false,
            reactions: [],
          },
        ],
        error: null,
      }),
    });
    const page = await createChatGateway(fake.client).getMessages(CONVERSATION);
    expect(page[0]).toMatchObject({ body: "", deletedAt: "2026-12-13T10:01:00+00:00" });
    expect(page[1]).toMatchObject({
      forwarded: true,
      starred: true,
      replyBody: null,
      reactions: [{ userId: ME, emoji: "🔥" }],
    });
  });

  it("calls every tool RPC with the migration's exact parameters", async () => {
    const fake = fakeClient({
      rpc: async (name) => {
        if (name === "send_direct_reply")
          return { data: [{ ...sentRow, reply_to_message_id: TARGET }], error: null };
        if (name === "forward_direct_message")
          return {
            data: [{ ...sentRow, conversation_id: TARGET, forwarded: true }],
            error: null,
          };
        if (name === "edit_direct_message")
          return { data: "2026-12-13T10:05:00+00:00", error: null };
        if (name === "get_pinned_direct_message")
          return {
            data: [
              {
                message_id: MESSAGE,
                sender_id: ME,
                body: "مثبتة",
                created_at: "2026-12-13T10:00:00+00:00",
                pinned_by: OTHER,
                pinned_at: "2026-12-13T10:04:00+00:00",
              },
            ],
            error: null,
          };
        if (name === "list_starred_messages")
          return {
            data: [
              {
                conversation_id: CONVERSATION,
                message_id: MESSAGE,
                sender_id: ME,
                body: "مهمة",
                created_at: "2026-12-13T10:00:00+00:00",
                starred_at: "2026-12-13T10:04:00+00:00",
              },
            ],
            error: null,
          };
        if (name === "search_messages")
          return {
            data: [
              {
                conversation_id: CONVERSATION,
                message_id: MESSAGE,
                sender_id: OTHER,
                body: "لقيناها",
                created_at: "2026-12-13T10:00:00+00:00",
              },
            ],
            error: null,
          };
        return { data: true, error: null };
      },
    });
    const gateway = createChatGateway(fake.client);
    await gateway.sendReply(CONVERSATION, CLIENT_ID, "  تمام  ", TARGET);
    await gateway.editMessage(CONVERSATION, MESSAGE, " معدّلة ");
    await gateway.deleteMessageForEveryone(CONVERSATION, MESSAGE);
    await gateway.deleteMessageForMe(CONVERSATION, MESSAGE);
    await gateway.setReaction(CONVERSATION, MESSAGE, "❤️");
    await gateway.removeReaction(CONVERSATION, MESSAGE);
    await gateway.setStarred(CONVERSATION, MESSAGE, true);
    await gateway.pinMessage(CONVERSATION, MESSAGE);
    await gateway.unpinMessage(CONVERSATION);
    await expect(gateway.pinnedMessage(CONVERSATION)).resolves.toMatchObject({ body: "مثبتة" });
    await expect(
      gateway.forwardMessage(CONVERSATION, MESSAGE, TARGET, CLIENT_ID),
    ).resolves.toMatchObject({ forwarded: true, conversationId: TARGET });
    await expect(gateway.listStarred()).resolves.toHaveLength(1);
    await expect(gateway.searchMessages("  لقينا  ")).resolves.toHaveLength(1);

    expect(fake.rpc.mock.calls).toEqual([
      [
        "send_direct_reply",
        {
          p_conversation_id: CONVERSATION,
          p_client_message_id: CLIENT_ID,
          p_body: "تمام",
          p_reply_to_message_id: TARGET,
        },
      ],
      [
        "edit_direct_message",
        { p_conversation_id: CONVERSATION, p_message_id: MESSAGE, p_body: "معدّلة" },
      ],
      ["delete_message_for_everyone", { p_conversation_id: CONVERSATION, p_message_id: MESSAGE }],
      ["delete_message_for_me", { p_conversation_id: CONVERSATION, p_message_id: MESSAGE }],
      [
        "set_message_reaction",
        { p_conversation_id: CONVERSATION, p_message_id: MESSAGE, p_emoji: "❤️" },
      ],
      ["remove_message_reaction", { p_conversation_id: CONVERSATION, p_message_id: MESSAGE }],
      [
        "set_message_starred",
        { p_conversation_id: CONVERSATION, p_message_id: MESSAGE, p_starred: true },
      ],
      ["pin_direct_message", { p_conversation_id: CONVERSATION, p_message_id: MESSAGE }],
      ["unpin_direct_message", { p_conversation_id: CONVERSATION }],
      ["get_pinned_direct_message", { p_conversation_id: CONVERSATION }],
      [
        "forward_direct_message",
        {
          p_source_conversation_id: CONVERSATION,
          p_source_message_id: MESSAGE,
          p_target_conversation_id: TARGET,
          p_client_message_id: CLIENT_ID,
        },
      ],
      ["list_starred_messages", { p_limit: 30 }],
      ["search_messages", { p_query: "لقينا", p_conversation_id: null, p_limit: 20 }],
    ]);
  });

  it("never asks for a too-short or too-long search, and refuses other emoji", async () => {
    const fake = fakeClient();
    const gateway = createChatGateway(fake.client);
    await expect(gateway.searchMessages(" أ ")).resolves.toEqual([]);
    await expect(gateway.searchMessages("أ".repeat(101))).resolves.toEqual([]);
    await expectChatError(
      gateway.setReaction(CONVERSATION, MESSAGE, "💣" as never),
      "invalid",
      CHAT_MESSAGES.invalidReaction,
    );
    expect(fake.rpc).not.toHaveBeenCalled();
  });

  it("turns window and unavailable tokens into fixed Arabic, nothing internal", async () => {
    const cases: [string, string][] = [
      ["edit_window_expired", CHAT_MESSAGES.editWindowExpired],
      ["delete_window_expired", CHAT_MESSAGES.deleteWindowExpired],
      ["message_unavailable", CHAT_MESSAGES.messageUnavailable],
    ];
    for (const [token, message] of cases) {
      const fake = fakeClient({
        rpc: async () => ({
          data: null,
          error: { code: "22023", message: token, details: MESSAGE },
        }),
      });
      const caught = await createChatGateway(fake.client)
        .editMessage(CONVERSATION, MESSAGE, "x")
        .catch((error: unknown) => error);
      expect((caught as ChatError).message).toBe(message);
      expect((caught as ChatError).message).not.toContain(MESSAGE);
    }
  });
});
