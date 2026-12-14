import { describe, expect, it, vi } from "vitest";
import {
  CHAT_MESSAGES,
  ChatError,
  createChatGateway,
  type SupabaseChatLike,
  type SupabaseQueryLike,
} from "./chat-gateway";

// Fabricated ids and reserved fictional numbers only.
const ME = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const CONV = "33333333-3333-4333-8333-333333333333";
const GROUP = "66666666-6666-4666-8666-666666666666";
const ABSENT = { data: null, error: { code: "PGRST202", message: "function missing" } };

interface Result {
  data: unknown;
  error: unknown;
}

function fake(
  rpcImpl: (name: string, params: Record<string, unknown>) => Promise<Result>,
  tableResult: Result = { data: null, error: null },
) {
  const rpc = vi.fn(rpcImpl);
  const tableCalls: { table: string; op: string; columns?: string | undefined; row?: unknown }[] =
    [];
  const client = {
    rpc,
    from(table: string) {
      const make = (op: string, columns?: string, row?: unknown): SupabaseQueryLike => {
        const call = { table, op, columns, row };
        tableCalls.push(call);
        const builder: SupabaseQueryLike = {
          select(next) {
            call.columns = next;
            return builder;
          },
          eq: () => builder,
          maybeSingle: async () => tableResult,
          single: async () => tableResult,
          // biome-ignore lint/suspicious/noThenProperty: a PostgREST builder is thenable
          then: (ok, bad) => Promise.resolve(tableResult).then(ok, bad),
        };
        return builder;
      };
      return {
        select: (columns: string) => make("select", columns),
        insert: (row: Record<string, unknown>) => make("insert", undefined, row),
        update: (row: Record<string, unknown>) => make("update", undefined, row),
        delete: () => make("delete"),
      };
    },
    channel: () => {
      throw new Error("no channels in this test");
    },
    removeChannel: async () => {},
  } as unknown as SupabaseChatLike;
  return { gateway: createChatGateway(client), rpc, tableCalls };
}

const directRow = (over: Record<string, unknown> = {}) => ({
  conversation_id: CONV,
  kind: "direct",
  other_user_id: OTHER,
  other_username: "salma",
  other_display_name: "سلمى",
  muted: false,
  archived: false,
  pinned_at: null,
  unread_count: 2,
  last_message_id: null,
  last_message_sender_id: null,
  last_message_body: null,
  last_activity_at: "2026-12-13T10:00:00+00:00",
  ...over,
});
const groupRow = (over: Record<string, unknown> = {}) => ({
  conversation_id: GROUP,
  kind: "group",
  group_title: "التيم",
  group_description: "",
  group_member_count: 3,
  my_role: "member",
  muted: false,
  archived: false,
  pinned_at: "2026-12-13T09:00:00+00:00",
  unread_count: 0,
  last_message_id: null,
  last_message_sender_id: null,
  last_message_sender_display_name: null,
  last_message_body: null,
  last_activity_at: "2026-12-12T10:00:00+00:00",
  ...over,
});
const contextRow = {
  conversation_id: GROUP,
  kind: "group",
  other_user_id: null,
  other_username: null,
  other_display_name: null,
  group_title: "التيم",
  message_id: "44444444-4444-4444-8444-444444444444",
  sender_id: OTHER,
  sender_username: "salma",
  sender_display_name: "سلمى",
  body: "أهلًا بالكل",
  created_at: "2026-12-13T10:00:00+00:00",
};

describe("Migration A present", () => {
  it("sends people search as typed and maps the calm rate copy", async () => {
    const { gateway, rpc } = fake(async (name) =>
      name === "search_profiles_v2"
        ? { data: [{ user_id: OTHER, username: "salma", display_name: "سلمى" }], error: null }
        : ABSENT,
    );
    await expect(gateway.searchPeople("  سلمـى ")).resolves.toEqual({
      mode: "v2",
      profiles: [{ userId: OTHER, username: "salma", displayName: "سلمى" }],
    });
    expect(rpc).toHaveBeenCalledWith("search_profiles_v2", { p_query: "سلمـى" });
    await expect(gateway.searchPeople("س")).resolves.toEqual({ mode: "v2", profiles: [] });
    expect(rpc).toHaveBeenCalledTimes(1);

    const limited = fake(async () => ({
      data: null,
      error: { code: "54000", message: "rate_limited" },
    }));
    const caught = await limited.gateway.searchPeople("سلمى").catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(ChatError);
    expect((caught as ChatError).kind).toBe("rate-limited");
    expect((caught as ChatError).message).toBe(CHAT_MESSAGES.searchRateLimited);
    // A rate error caches nothing: the next call still asks.
    await limited.gateway.searchPeople("سلمى").catch(() => null);
    expect(limited.rpc).toHaveBeenCalledTimes(2);
  });

  it("checks usernames exactly, invalid locally, no request wasted", async () => {
    const { gateway, rpc } = fake(async () => ({ data: "taken", error: null }));
    await expect(gateway.checkUsernameAvailable("!!")).resolves.toBe("invalid");
    expect(rpc).not.toHaveBeenCalled();
    await expect(gateway.checkUsernameAvailable("@Salma")).resolves.toBe("taken");
    expect(rpc).toHaveBeenCalledWith("check_username_available", { p_username: "salma" });
  });

  it("keeps v3 server order, pin first, and a boundary-safe cursor", async () => {
    const rows = [
      groupRow(),
      ...Array.from({ length: 29 }, (_, i) =>
        directRow({ conversation_id: `${CONV.slice(0, 35)}${String(i).padStart(1, "0")}` }),
      ),
    ];
    const { gateway, rpc } = fake(async (name) =>
      name === "list_conversations_v3" ? { data: rows, error: null } : ABSENT,
    );
    const page = await gateway.listConversationsPage();
    expect(rpc).toHaveBeenCalledWith("list_conversations_v3", {
      p_cursor_pinned: null,
      p_cursor_activity: null,
      p_cursor_id: null,
      p_limit: 30,
    });
    expect(page.pinSupported).toBe(true);
    expect(page.rows[0]?.kind).toBe("group");
    expect(page.rows[0]?.summary.pinnedAt).toBe("2026-12-13T09:00:00+00:00");
    expect(page.nextCursor?.pinned).toBe(false);
    await gateway.listConversationsPage({
      pinned: true,
      lastActivityAt: "2026-12-12T10:00:00+00:00",
      conversationId: GROUP,
    });
    expect(rpc).toHaveBeenLastCalledWith("list_conversations_v3", {
      p_cursor_pinned: true,
      p_cursor_activity: "2026-12-12T10:00:00+00:00",
      p_cursor_id: GROUP,
      p_limit: 30,
    });
  });

  it("pins and unpins, keeping a null unpin distinct from absence", async () => {
    let pinned = true;
    const { gateway, rpc } = fake(async () => ({
      data: pinned ? "2026-12-13T11:00:00+00:00" : null,
      error: null,
    }));
    await expect(gateway.setConversationPinned(CONV, true)).resolves.toEqual({
      supported: true,
      pinnedAt: "2026-12-13T11:00:00+00:00",
    });
    expect(rpc).toHaveBeenCalledWith("set_conversation_pinned", {
      p_conversation_id: CONV,
      p_pinned: true,
    });
    pinned = false;
    await expect(gateway.setConversationPinned(CONV, false)).resolves.toEqual({
      supported: true,
      pinnedAt: null,
    });
  });

  it("reads conversation, message, starred, blocked and shared context", async () => {
    const { gateway, rpc } = fake(async (name) => {
      if (name === "search_my_conversations") {
        return {
          data: [
            {
              conversation_id: GROUP,
              kind: "group",
              other_user_id: null,
              other_username: null,
              other_display_name: null,
              group_title: "التيم",
              group_description: "شغل",
              group_member_count: 3,
              my_role: "admin",
              muted: true,
              archived: false,
              pinned_at: null,
              unread_count: "4",
              last_activity_at: "2026-12-13T10:00:00+00:00",
            },
          ],
          error: null,
        };
      }
      if (name === "search_messages_v2") return { data: [contextRow], error: null };
      if (name === "list_starred_messages_v2") {
        return { data: [{ ...contextRow, starred_at: "2026-12-13T12:00:00+00:00" }], error: null };
      }
      if (name === "list_blocked_profiles") {
        return {
          data: [
            {
              user_id: OTHER,
              username: "salma",
              display_name: "سلمى",
              blocked_at: "2026-12-13T08:00:00+00:00",
            },
          ],
          error: null,
        };
      }
      return { data: [{ conversation_id: GROUP, title: "التيم", member_count: 3 }], error: null };
    });
    const chats = await gateway.searchMyConversations("تي");
    expect(chats?.[0]).toMatchObject({ kind: "group", myRole: "admin", unreadCount: 4 });
    const messages = await gateway.searchMessagesWithContext("أهلًا", GROUP);
    expect(rpc).toHaveBeenCalledWith("search_messages_v2", {
      p_query: "أهلًا",
      p_conversation_id: GROUP,
      p_limit: 20,
    });
    expect(messages.context).toBe(true);
    expect(messages.results[0]).toMatchObject({ groupTitle: "التيم", senderDisplayName: "سلمى" });
    const starred = await gateway.listStarredWithContext();
    expect(starred.results[0]?.starredAt).toBe("2026-12-13T12:00:00+00:00");
    await expect(gateway.listBlockedProfiles()).resolves.toHaveLength(1);
    await expect(gateway.listSharedGroups(OTHER)).resolves.toEqual([
      { conversationId: GROUP, title: "التيم", memberCount: 3 },
    ]);
    expect(rpc).toHaveBeenCalledWith("list_shared_groups", { p_other_user_id: OTHER });
  });
});

describe("Migration A absent: old behaviour, cached once", () => {
  it("falls back to v2 list, username search and legacy reads", async () => {
    const { gateway, rpc } = fake(async (name) => {
      if (name === "list_conversations_v2") return { data: [directRow(), groupRow()], error: null };
      if (name === "search_profiles") {
        return { data: [{ user_id: OTHER, username: "salma", display_name: "سلمى" }], error: null };
      }
      if (name === "search_messages" || name === "list_starred_messages") {
        return {
          data: [
            {
              conversation_id: CONV,
              message_id: contextRow.message_id,
              sender_id: OTHER,
              body: "أهلًا",
              created_at: contextRow.created_at,
              starred_at: "2026-12-13T12:00:00+00:00",
            },
          ],
          error: null,
        };
      }
      return ABSENT;
    });
    const page = await gateway.listConversationsPage();
    expect(page).toMatchObject({ pinSupported: false, groupsSupported: true, nextCursor: null });
    expect(page.rows.map((r) => r.kind)).toEqual(["direct", "group"]);
    await expect(gateway.searchPeople("sal")).resolves.toMatchObject({ mode: "legacy-username" });
    // Arabic cannot be searched the old way, and the mode says so.
    await expect(gateway.searchPeople("سلمى")).resolves.toEqual({
      mode: "legacy-username",
      profiles: [],
    });
    await expect(gateway.checkUsernameAvailable("new_name")).resolves.toBeNull();
    await expect(gateway.setConversationPinned(CONV, true)).resolves.toEqual({ supported: false });
    await expect(gateway.searchMyConversations("تي")).resolves.toBeNull();
    await expect(gateway.listBlockedProfiles()).resolves.toBeNull();
    await expect(gateway.listSharedGroups(OTHER)).resolves.toBeNull();
    const messages = await gateway.searchMessagesWithContext("أهلًا");
    expect(messages.context).toBe(false);
    expect(messages.results[0]).toMatchObject({ kind: null, senderDisplayName: null });
    expect((await gateway.listStarredWithContext()).context).toBe(false);
    // Absence was learned once: only the first v3 probe hit Migration A.
    const aCalls = rpc.mock.calls.filter(([name]) =>
      ["list_conversations_v3", "search_profiles_v2", "check_username_available"].includes(name),
    );
    expect(aCalls).toHaveLength(1);
    // And B is never asked when A is gone.
    await expect(gateway.matchPhoneContacts(["+12025550150"])).resolves.toBeNull();
    await expect(gateway.getDiscoverableByPhone(ME)).resolves.toBeNull();
    expect(rpc.mock.calls.some(([n]) => n === "match_phone_contacts")).toBe(false);
  });

  it("keeps the direct-only fallback when groups are absent too", async () => {
    const { gateway } = fake(async (name) =>
      name === "list_direct_conversations" ? { data: [directRow()], error: null } : ABSENT,
    );
    const page = await gateway.listConversationsPage();
    expect(page).toMatchObject({ pinSupported: false, groupsSupported: false });
    expect(page.rows[0]?.kind).toBe("direct");
  });

  it("never caches a network failure as absence", async () => {
    let fail = true;
    const { gateway, rpc } = fake(async (name) => {
      if (fail) throw new Error("offline");
      return name === "list_conversations_v3" ? { data: [], error: null } : ABSENT;
    });
    await expect(gateway.listConversationsPage()).rejects.toBeInstanceOf(ChatError);
    fail = false;
    await expect(gateway.listConversationsPage()).resolves.toMatchObject({ pinSupported: true });
    expect(rpc).toHaveBeenCalledTimes(2);
  });
});

describe("Migration B contacts", () => {
  it("sends one validated batch and answers by position only", async () => {
    const { gateway, rpc } = fake(async (name) =>
      name === "match_phone_contacts"
        ? {
            data: [
              { matched_index: 2, user_id: OTHER, username: "salma", display_name: "سلمى" },
              { matched_index: 99, user_id: OTHER, username: "x", display_name: "x" },
            ],
            error: null,
          }
        : ABSENT,
    );
    await expect(gateway.matchPhoneContacts(["+12025550150", "+12025550151"])).resolves.toEqual([
      { matchedIndex: 2, userId: OTHER, username: "salma", displayName: "سلمى" },
    ]);
    expect(rpc).toHaveBeenCalledWith("match_phone_contacts", {
      p_phones: ["+12025550150", "+12025550151"],
    });
    for (const bad of [[], ["01000000000"], Array.from({ length: 51 }, () => "+12025550150")]) {
      await expect(gateway.matchPhoneContacts(bad)).rejects.toMatchObject({ kind: "invalid" });
    }
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it("A without B: contacts null once, no toggle, ownProfile untouched", async () => {
    const { gateway, rpc, tableCalls } = fake(
      async (name) => (name === "list_conversations_v3" ? { data: [], error: null } : ABSENT),
      { data: null, error: { code: "42703", message: "column missing" } },
    );
    await gateway.listConversationsPage();
    await expect(gateway.matchPhoneContacts(["+12025550150"])).resolves.toBeNull();
    await expect(gateway.matchPhoneContacts(["+12025550150"])).resolves.toBeNull();
    expect(rpc.mock.calls.filter(([n]) => n === "match_phone_contacts")).toHaveLength(1);
    await expect(gateway.getDiscoverableByPhone(ME)).resolves.toBeNull();
    await expect(gateway.setDiscoverableByPhone(ME, true)).resolves.toBeNull();
    expect(tableCalls).toHaveLength(0);
  });

  it("reads and writes the discoverability toggle when B answers", async () => {
    const { gateway, tableCalls } = fake(async () => ABSENT, {
      data: { discoverable_by_phone: true },
      error: null,
    });
    await expect(gateway.getDiscoverableByPhone(ME)).resolves.toBe(true);
    await expect(gateway.setDiscoverableByPhone(ME, true)).resolves.toBe(true);
    expect(tableCalls[0]).toMatchObject({ table: "profiles", columns: "discoverable_by_phone" });
    expect(tableCalls[1]?.row).toEqual({ discoverable_by_phone: true });
  });
});
