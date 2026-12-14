import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthGateway } from "../auth/auth-gateway";
import { AuthFlow } from "../auth/AuthFlow";
import {
  CHAT_MESSAGES,
  ChatError,
  type ChatGateway,
  type ChatMessage,
  type ConversationMessageSignal,
  type ConversationSummary,
  type InboxEvent,
} from "./chat-gateway";
import { ChatApp } from "./ChatApp";

// Fabricated people and ids only; no real account, phone, or code.
const ME = "11111111-1111-4111-8111-111111111111";
const SALMA = "22222222-2222-4222-8222-222222222222";
const SARA = "66666666-6666-4666-8666-666666666666";
const CONVERSATION = "33333333-3333-4333-8333-333333333333";
const NEW_CONVERSATION = "77777777-7777-4777-8777-777777777777";

function summary(overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    conversationId: CONVERSATION,
    otherUserId: SALMA,
    otherUsername: "salma",
    otherDisplayName: "سلمى",
    muted: false,
    archived: false,
    unreadCount: 2,
    lastMessageId: "m2",
    lastMessageSenderId: SALMA,
    lastMessageBody: "معاينة القائمة",
    lastActivityAt: "2026-12-13T10:01:00+00:00",
    ...overrides,
  };
}

function chatMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: "m1",
    conversationId: CONVERSATION,
    senderId: SALMA,
    clientMessageId: "k1",
    body: "أهلًا بيك",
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

const MINE = chatMessage({
  id: "m2",
  senderId: ME,
  clientMessageId: "k2",
  body: "أهلًا سلمى",
  createdAt: "2026-12-13T10:01:00+00:00",
});

function fakeGateway(overrides: Partial<ChatGateway> = {}) {
  const handlers: {
    inbox: ((event: InboxEvent) => void) | null;
    inboxStatus: ((status: string) => void) | null;
    conversation: ((signal: ConversationMessageSignal) => void) | null;
    conversationStatus: ((status: string) => void) | null;
    typing: ((typing: boolean) => void) | null;
  } = {
    inbox: null,
    inboxStatus: null,
    conversation: null,
    conversationStatus: null,
    typing: null,
  };
  const typingSend = vi.fn();
  const typingCleanup = vi.fn();
  const inboxCleanup = vi.fn();
  const conversationCleanup = vi.fn();

  const gateway: ChatGateway = {
    ownProfile: vi.fn(async () => ({ userId: ME, username: "rayyan", displayName: "ريان" })),
    createProfile: vi.fn(async () => ({ userId: ME, username: "rayyan", displayName: "ريان" })),
    searchProfiles: vi.fn(async () => []),
    createDirectConversation: vi.fn(async () => NEW_CONVERSATION),
    listConversations: vi.fn(async () => [summary()]),
    getMessages: vi.fn(async () => [chatMessage(), MINE]),
    sendMessage: vi.fn(async (conversationId, clientMessageId, body) =>
      chatMessage({
        id: "m-sent",
        conversationId,
        senderId: ME,
        clientMessageId,
        body,
        createdAt: "2026-12-13T10:05:00+00:00",
      }),
    ),
    sendReply: vi.fn(async (conversationId, clientMessageId, body, replyToMessageId) =>
      chatMessage({
        id: "m-reply",
        conversationId,
        senderId: ME,
        clientMessageId,
        body,
        replyToMessageId,
        createdAt: "2026-12-13T10:06:00+00:00",
      }),
    ),
    editMessage: vi.fn(async () => new Date().toISOString()),
    deleteMessageForEveryone: vi.fn(async () => true),
    deleteMessageForMe: vi.fn(async () => true),
    setReaction: vi.fn(async () => true),
    removeReaction: vi.fn(async () => true),
    setStarred: vi.fn(async () => true),
    pinMessage: vi.fn(async () => true),
    unpinMessage: vi.fn(async () => true),
    pinnedMessage: vi.fn(async () => null),
    forwardMessage: vi.fn(async (_source, _message, target, clientMessageId) =>
      chatMessage({
        id: "m-fwd",
        conversationId: target,
        senderId: ME,
        clientMessageId,
        forwarded: true,
      }),
    ),
    listStarred: vi.fn(async () => []),
    searchMessages: vi.fn(async () => []),
    mediaCapabilities: vi.fn(async () => null),
    sendMedia: vi.fn(async () => chatMessage()),
    cancelMediaUpload: vi.fn(async () => {}),
    signedThumbnailUrls: vi.fn(async () => ({})),
    signedMediaUrl: vi.fn(async () => "https://example.invalid/signed"),
    deleteMediaForEveryone: vi.fn(async () => ({ cleanupPending: false })),
    markRead: vi.fn(async () => true),
    readState: vi.fn(async () => ({
      otherLastReadMessageId: "m2",
      otherLastReadAt: "2026-12-13T10:02:00+00:00",
    })),
    subscribeInbox: vi.fn((_userId, onEvent, onStatus) => {
      handlers.inbox = onEvent;
      handlers.inboxStatus = onStatus ?? null;
      return inboxCleanup;
    }),
    subscribeConversation: vi.fn((_conversationId, onSignal, onStatus) => {
      handlers.conversation = onSignal;
      handlers.conversationStatus = onStatus ?? null;
      return conversationCleanup;
    }),
    updateConversationFlags: vi.fn(async (_userId, _conversationId, flags) => ({
      muted: flags.muted ?? false,
      archived: flags.archived ?? false,
    })),
    listBlockedUserIds: vi.fn(async () => []),
    blockUser: vi.fn(async () => {}),
    unblockUser: vi.fn(async () => {}),
    updateDisplayName: vi.fn(async (_userId, displayName) => ({
      userId: ME,
      username: "rayyan",
      displayName,
    })),
    subscribeTyping: vi.fn((_conversationId, _userId, _other, onTyping) => {
      handlers.typing = onTyping;
      return { sendTyping: typingSend, cleanup: typingCleanup };
    }),
    // Groups absent by default: the live direct app, no entry points.
    listConversationsV2: vi.fn(async () => null),
    createGroup: vi.fn(async () => NEW_CONVERSATION),
    getGroup: vi.fn(async () => null),
    listGroupMembers: vi.fn(async () => []),
    addGroupMembers: vi.fn(async () => 0),
    removeGroupMember: vi.fn(async () => true),
    setGroupMemberRole: vi.fn(async () => true),
    transferGroupOwnership: vi.fn(async () => true),
    leaveGroup: vi.fn(async () => true),
    updateGroup: vi.fn(async () => new Date().toISOString()),
    setGroupPreferences: vi.fn(async (_id, flags) => ({
      muted: flags.muted ?? false,
      archived: flags.archived ?? false,
    })),
    getGroupMessages: vi.fn(async () => []),
    getGroupReadSummary: vi.fn(async () => null),
    getGroupPinnedMessage: vi.fn(async () => null),
    sendGroupMessage: vi.fn(async (_id, _key, body) => ({
      id: "g-sent",
      createdAt: "2026-12-13T10:05:00+00:00",
      body,
      replyToMessageId: null,
    })),
    editGroupMessage: vi.fn(async () => new Date().toISOString()),
    deleteGroupMessageForEveryone: vi.fn(async () => true),
    deleteGroupMessageForMe: vi.fn(async () => true),
    setGroupReaction: vi.fn(async () => true),
    removeGroupReaction: vi.fn(async () => true),
    setGroupStarred: vi.fn(async () => true),
    pinGroupMessage: vi.fn(async () => true),
    unpinGroupMessage: vi.fn(async () => true),
    subscribeGroupTyping: vi.fn(() => ({ sendTyping: typingSend, cleanup: typingCleanup })),
    // Migrations A/B absent by default, like groups: old behaviour.
    searchPeople: vi.fn(async () => ({ mode: "legacy-username" as const, profiles: [] })),
    checkUsernameAvailable: vi.fn(async () => null),
    listConversationsPage: vi.fn(async () => ({
      rows: [{ kind: "direct" as const, summary: summary() }],
      pinSupported: false,
      groupsSupported: false,
      nextCursor: null,
    })),
    setConversationPinned: vi.fn(async () => ({ supported: false as const })),
    searchMyConversations: vi.fn(async () => null),
    searchMessagesWithContext: vi.fn(async () => ({ context: false, results: [] })),
    listStarredWithContext: vi.fn(async () => ({ context: false, results: [] })),
    listBlockedProfiles: vi.fn(async () => null),
    listSharedGroups: vi.fn(async () => null),
    matchPhoneContacts: vi.fn(async () => null),
    getDiscoverableByPhone: vi.fn(async () => null),
    setDiscoverableByPhone: vi.fn(async () => null),
    ...overrides,
  };
  // Stage 2B screens read the 2A contracts; by default they answer from
  // the old fakes above, exactly like a backend without Migrations A/B.
  const noContext = {
    kind: null,
    otherUserId: null,
    otherUsername: null,
    otherDisplayName: null,
    groupTitle: null,
    senderUsername: null,
    senderDisplayName: null,
  };
  if (!overrides.listConversationsPage) {
    gateway.listConversationsPage = vi.fn(async () => {
      const unified = await gateway.listConversationsV2();
      if (unified) {
        const rows = [
          ...unified.direct.map((summary) => ({ kind: "direct" as const, summary })),
          ...unified.groups.map((summary) => ({ kind: "group" as const, summary })),
        ].sort((x, y) => (x.summary.lastActivityAt < y.summary.lastActivityAt ? 1 : -1));
        return { rows, pinSupported: false, groupsSupported: true, nextCursor: null };
      }
      const direct = await gateway.listConversations();
      return {
        rows: direct.map((summary) => ({ kind: "direct" as const, summary })),
        pinSupported: false,
        groupsSupported: false,
        nextCursor: null,
      };
    });
  }
  if (!overrides.searchPeople) {
    gateway.searchPeople = vi.fn(async (query: string) => ({
      mode: "legacy-username" as const,
      profiles: await gateway.searchProfiles(query.toLowerCase()),
    }));
  }
  if (!overrides.searchMessagesWithContext) {
    gateway.searchMessagesWithContext = vi.fn(async (query: string, conversationId?: string) => ({
      context: false,
      results: (await gateway.searchMessages(query, conversationId)).map((row) => ({
        ...noContext,
        ...row,
      })),
    }));
  }
  if (!overrides.listStarredWithContext) {
    gateway.listStarredWithContext = vi.fn(async () => ({
      context: false,
      results: (await gateway.listStarred()).map((row) => ({ ...noContext, ...row })),
    }));
  }
  return { gateway, handlers, inboxCleanup, conversationCleanup, typingSend, typingCleanup };
}

const callCount = (fn: unknown) => (fn as ReturnType<typeof vi.fn>).mock.calls.length;

function renderChat(gateway: ChatGateway, onSignOut = vi.fn(async () => {})) {
  return { onSignOut, ...render(<ChatApp userId={ME} gateway={gateway} onSignOut={onSignOut} />) };
}

beforeEach(() => {
  localStorage.clear();
});

describe("profile and unavailable states", () => {
  it("sets up a profile once, with local validation and a generic taken name", async () => {
    const createProfile = vi
      .fn<ChatGateway["createProfile"]>()
      .mockRejectedValueOnce(new ChatError("username-taken", CHAT_MESSAGES.usernameTaken))
      .mockResolvedValue({ userId: ME, username: "rayyan_1", displayName: "ريان" });
    const { gateway } = fakeGateway({
      ownProfile: vi.fn(async () => null),
      createProfile,
      listConversations: vi.fn(async () => []),
    });
    renderChat(gateway);

    expect(await screen.findByRole("heading", { name: "اختار اسمك واسم المستخدم" })).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/اسم العرض/), { target: { value: "ريان" } });
    fireEvent.change(screen.getByPlaceholderText("username"), { target: { value: "ab" } });
    fireEvent.click(screen.getByRole("button", { name: "احفظ وابدأ" }));
    expect(screen.getByText(CHAT_MESSAGES.invalidUsername)).toBeTruthy();
    expect(createProfile).not.toHaveBeenCalled();

    fireEvent.change(screen.getByPlaceholderText("username"), { target: { value: "Rayyan" } });
    fireEvent.click(screen.getByRole("button", { name: "احفظ وابدأ" }));
    expect(await screen.findByText(CHAT_MESSAGES.usernameTaken)).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText("username"), { target: { value: "rayyan_1" } });
    fireEvent.click(screen.getByRole("button", { name: "احفظ وابدأ" }));
    expect(await screen.findByRole("heading", { name: "MesUp", level: 1 })).toBeTruthy();
    expect(createProfile).toHaveBeenLastCalledWith(ME, "rayyan_1", "ريان");
    expect(await screen.findByText(/لسه مفيش محادثات/)).toBeTruthy();
  });

  it("keeps the session signed in when the schema is not applied yet, and retries", async () => {
    const ownProfile = vi
      .fn<ChatGateway["ownProfile"]>()
      .mockRejectedValueOnce(new ChatError("not-ready", CHAT_MESSAGES.notReady))
      .mockResolvedValue({ userId: ME, username: "rayyan", displayName: "ريان" });
    const { gateway } = fakeGateway({ ownProfile });
    renderChat(gateway);

    expect(await screen.findByRole("heading", { name: "المحادثات لسه مش جاهزة" })).toBeTruthy();
    expect(screen.getByText(/جلستك لسه شغالة/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "سجّل خروج من الجهاز ده" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "جرّب تاني" }));
    expect(await screen.findByRole("heading", { name: "MesUp", level: 1 })).toBeTruthy();
  });
});

describe("direct chat", () => {
  it("lists unread, opens, marks read, shows the receipt, and sends text", async () => {
    const { gateway } = fakeGateway();
    renderChat(gateway);

    expect(await screen.findByText("2 رسالة غير مقروءة")).toBeTruthy();
    expect(screen.getByText("معاينة القائمة")).toBeTruthy();
    // Nothing fake: no calls, attachments, voice, or groups until they exist.
    expect(screen.queryByRole("button", { name: /مكالمة|إرفاق|صوت|جروب/ })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /سلمى/ }));
    expect(await screen.findByText("أهلًا بيك")).toBeTruthy();
    expect(screen.getByText("أهلًا سلمى")).toBeTruthy();
    expect(screen.getByText(/اتقرت/)).toBeTruthy();
    expect(gateway.getMessages).toHaveBeenCalledWith(CONVERSATION);
    await waitFor(() => expect(gateway.markRead).toHaveBeenCalledWith(CONVERSATION, "m2"));
    await waitFor(() => expect(screen.queryByText("2 رسالة غير مقروءة")).toBeNull());

    fireEvent.change(screen.getByLabelText("رسالتك"), { target: { value: "رسالة جديدة" } });
    fireEvent.click(screen.getByRole("button", { name: "ابعت" }));
    expect(await screen.findByText("رسالة جديدة")).toBeTruthy();
    expect(gateway.sendMessage).toHaveBeenCalledWith(
      CONVERSATION,
      expect.any(String),
      "رسالة جديدة",
    );
    expect((screen.getByLabelText("رسالتك") as HTMLTextAreaElement).value).toBe("");
  });

  it("searches from two characters after a debounce and starts a conversation", async () => {
    const { gateway } = fakeGateway({
      searchProfiles: vi.fn(async () => [{ userId: SARA, username: "sara", displayName: "سارة" }]),
      getMessages: vi.fn(async () => []),
      readState: vi.fn(async () => null),
    });
    renderChat(gateway);
    await screen.findByRole("heading", { name: "MesUp", level: 1 });

    fireEvent.click(screen.getByRole("button", { name: "ابحث في MesUp" }));
    const search = screen.getByLabelText("دوّر في MesUp");
    fireEvent.change(search, { target: { value: "s" } });
    expect(screen.getByText(/حرفين على الأقل/)).toBeTruthy();

    fireEvent.change(search, { target: { value: "SA" } });
    expect(await screen.findByText("سارة")).toBeTruthy();
    expect(gateway.searchProfiles).toHaveBeenCalledTimes(1);
    expect(gateway.searchProfiles).toHaveBeenCalledWith("sa");

    fireEvent.click(screen.getByRole("button", { name: /سارة/ }));
    expect(await screen.findByText(/ابعت أول رسالة/)).toBeTruthy();
    expect(gateway.createDirectConversation).toHaveBeenCalledWith(SARA);
    expect(gateway.getMessages).toHaveBeenCalledWith(NEW_CONVERSATION);
    expect(screen.getByRole("button", { name: "رجوع للمحادثات" })).toBeTruthy();
  });

  it("shows a failed optimistic bubble and retries with the same idempotency key", async () => {
    const sendMessage = vi
      .fn<ChatGateway["sendMessage"]>()
      .mockRejectedValueOnce(new ChatError("unavailable", CHAT_MESSAGES.unavailable))
      .mockImplementation(async (conversationId, clientMessageId, body) =>
        chatMessage({ id: "m-sent", conversationId, senderId: ME, clientMessageId, body }),
      );
    const { gateway } = fakeGateway({ sendMessage });
    renderChat(gateway);

    fireEvent.click(await screen.findByRole("button", { name: /سلمى/ }));
    await screen.findByText("أهلًا بيك");
    fireEvent.change(screen.getByLabelText("رسالتك"), { target: { value: "ما تضيعش" } });
    fireEvent.click(screen.getByRole("button", { name: "ابعت" }));

    expect(await screen.findByText(/ما اتبعتش/)).toBeTruthy();
    expect(screen.getByText("ما تضيعش")).toBeTruthy();
    expect((screen.getByLabelText("رسالتك") as HTMLTextAreaElement).value).toBe("");

    fireEvent.click(screen.getByRole("button", { name: /حاول تبعت تاني/ }));
    expect(await screen.findByText("ما تضيعش")).toBeTruthy();
    expect(sendMessage.mock.calls).toHaveLength(2);
    expect(sendMessage.mock.calls[0]?.[1]).toBe(sendMessage.mock.calls[1]?.[1]);
    expect(sendMessage.mock.calls[0]?.[1]).toBeTruthy();
  });

  it("pages older messages by cursor", async () => {
    const page = Array.from({ length: 40 }, (_, index) =>
      chatMessage({
        id: `m${index + 10}`,
        clientMessageId: `k${index + 10}`,
        body: `رسالة ${index + 10}`,
        createdAt: `2026-12-13T10:${String(index + 10).padStart(2, "0")}:00+00:00`,
      }),
    );
    const older = chatMessage({
      id: "m9",
      clientMessageId: "k9",
      body: "أقدم رسالة",
      createdAt: "2026-12-13T10:09:00+00:00",
    });
    const getMessages = vi.fn<ChatGateway["getMessages"]>(async (_id, cursor) =>
      cursor ? [older] : page,
    );
    const { gateway } = fakeGateway({ getMessages, readState: vi.fn(async () => null) });
    renderChat(gateway);

    fireEvent.click(await screen.findByRole("button", { name: /سلمى/ }));
    fireEvent.click(await screen.findByRole("button", { name: "رسائل أقدم" }));

    expect(await screen.findByText("أقدم رسالة")).toBeTruthy();
    expect(getMessages).toHaveBeenLastCalledWith(CONVERSATION, {
      createdAt: "2026-12-13T10:10:00+00:00",
      id: "m10",
    });
    expect(screen.queryByRole("button", { name: "رسائل أقدم" })).toBeNull();
  });

  it("lives on narrow subscriptions: open-chat INSERTs, typing, and the inbox signal", async () => {
    const readState = vi
      .fn<ChatGateway["readState"]>()
      .mockResolvedValueOnce(null)
      .mockResolvedValue({
        otherLastReadMessageId: "m2",
        otherLastReadAt: "2026-12-13T10:03:00+00:00",
      });
    let live = false;
    const { gateway, handlers, inboxCleanup, conversationCleanup } = fakeGateway({
      readState,
      getMessages: vi.fn(async () =>
        live
          ? [
              chatMessage(),
              MINE,
              chatMessage({
                id: "m3",
                clientMessageId: "k3",
                body: "رسالة فورية",
                createdAt: "2026-12-13T10:03:00+00:00",
              }),
            ]
          : [chatMessage(), MINE],
      ),
    });
    const { unmount } = renderChat(gateway);

    fireEvent.click(await screen.findByRole("button", { name: /سلمى/ }));
    await screen.findByText("أهلًا بيك");
    expect(gateway.subscribeInbox).toHaveBeenCalledTimes(1);
    expect(gateway.subscribeConversation).toHaveBeenCalledWith(
      CONVERSATION,
      expect.any(Function),
      expect.any(Function),
    );
    const listCalls = (gateway.listConversations as ReturnType<typeof vi.fn>).mock.calls.length;

    live = true;
    act(() => {
      handlers.conversation?.({ conversationId: CONVERSATION, senderId: SALMA });
    });
    expect((await screen.findAllByText("رسالة فورية")).length).toBeGreaterThan(0);
    // The signal refetched one bounded page and marked its latest read.
    await waitFor(() => expect(gateway.markRead).toHaveBeenCalledWith(CONVERSATION, "m3"), {
      timeout: 3000,
    });

    act(() => handlers.inbox?.({ conversationId: CONVERSATION, eventKind: "read" }));
    expect(await screen.findByText(/اتقرت/)).toBeTruthy();
    await waitFor(() =>
      expect(
        (gateway.listConversations as ReturnType<typeof vi.fn>).mock.calls.length,
      ).toBeGreaterThan(listCalls),
    );

    unmount();
    expect(inboxCleanup).toHaveBeenCalled();
    expect(conversationCleanup).toHaveBeenCalled();
  });

  it("refetches on SUBSCRIBED, treats CLOSED as down, and refreshes on a nameless signal", async () => {
    const { gateway, handlers } = fakeGateway();
    renderChat(gateway);
    fireEvent.click(await screen.findByRole("button", { name: /سلمى/ }));
    await screen.findByText("أهلًا بيك");
    await waitFor(() => expect(gateway.markRead).toHaveBeenCalled());
    const listBefore = callCount(gateway.listConversations);
    const pagesBefore = callCount(gateway.getMessages);

    // The conversation channel joining covers anything sent between the
    // open fetch and the join, with one bounded page.
    act(() => handlers.conversationStatus?.("SUBSCRIBED"));
    await waitFor(() => expect(callCount(gateway.getMessages)).toBe(pagesBefore + 1), {
      timeout: 3000,
    });

    // The inbox channel joining (or rejoining) recovers list and pane.
    act(() => handlers.inboxStatus?.("SUBSCRIBED"));
    await waitFor(() => expect(callCount(gateway.listConversations)).toBe(listBefore + 1), {
      timeout: 3000,
    });
    await waitFor(() => expect(callCount(gateway.getMessages)).toBe(pagesBefore + 2), {
      timeout: 3000,
    });

    // A signal naming no conversation refreshes the open pane too.
    act(() => handlers.inbox?.({ conversationId: null, eventKind: "message" }));
    await waitFor(() => expect(callCount(gateway.getMessages)).toBe(pagesBefore + 3), {
      timeout: 3000,
    });

    // CLOSED is down, not ignored.
    act(() => handlers.conversationStatus?.("CLOSED"));
    expect(await screen.findByText(/التحديث الفوري واقف دلوقتي/)).toBeTruthy();
  });

  it("coalesces focus, visibility, and online into one recovery, with no polling", async () => {
    const { gateway } = fakeGateway();
    renderChat(gateway);
    fireEvent.click(await screen.findByRole("button", { name: /سلمى/ }));
    await screen.findByText("أهلًا بيك");
    await waitFor(() => expect(gateway.markRead).toHaveBeenCalled());
    const listBefore = callCount(gateway.listConversations);
    const pagesBefore = callCount(gateway.getMessages);

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    act(() => {
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("online"));
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(callCount(gateway.getMessages)).toBe(pagesBefore + 1), {
      timeout: 3000,
    });
    expect(callCount(gateway.listConversations)).toBe(listBefore + 1);

    // Event-driven only: nothing keeps fetching on its own afterwards.
    await new Promise((resolve) => setTimeout(resolve, 450));
    expect(callCount(gateway.listConversations)).toBe(listBefore + 1);
    expect(callCount(gateway.getMessages)).toBe(pagesBefore + 1);
  });
});

describe("agreed shape controls", () => {
  it("filters unread for real and inserts emoji from the picker", async () => {
    const { gateway } = fakeGateway({
      listConversations: vi.fn(async () => [
        summary(),
        summary({
          conversationId: NEW_CONVERSATION,
          otherUserId: SARA,
          otherUsername: "sara",
          otherDisplayName: "سارة",
          unreadCount: 0,
          lastMessageBody: "اتقرت خلاص",
        }),
      ]),
    });
    renderChat(gateway);
    expect(await screen.findByText("سارة")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^غير المقروءة/ }));
    expect(screen.queryByText("سارة")).toBeNull();
    expect(screen.getByText("سلمى")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /سلمى/ }));
    await screen.findByText("أهلًا بيك");
    fireEvent.click(screen.getByRole("button", { name: "الإيموجي" }));
    fireEvent.click(screen.getByRole("button", { name: "إيموجي 🔥" }));
    expect((screen.getByLabelText("رسالتك") as HTMLTextAreaElement).value).toBe("🔥");
    // No dead controls for features that do not exist.
    expect(
      screen.queryByRole("button", { name: /مكالمة|إرفاق|صوت|ميكروفون|جروب|مفضلة/ }),
    ).toBeNull();
  });
});

describe("session handover", () => {
  it("opens the chat for a stored session and signs out back to the welcome", async () => {
    const auth: AuthGateway = {
      currentSession: vi.fn(async () => ({
        status: "signed-in" as const,
        session: { userId: ME, expiresAtMs: Date.now() + 3_600_000 },
      })),
      onSessionChange: vi.fn(() => () => {}),
      createLinkAttempt: vi.fn(async () => {
        throw new Error("not used");
      }),
      requestOtp: vi.fn(async () => {}),
      verifyOtp: vi.fn(async () => ME),
      teamLogin: vi.fn(async () => ME),
      teamSetup: vi.fn(async () => "rasha"),
      refreshSession: vi.fn(async () => ({
        status: "refreshed" as const,
        session: { userId: ME, expiresAtMs: Date.now() + 3_600_000 },
      })),
      signOut: vi.fn(async () => {}),
    };
    const { gateway } = fakeGateway();
    render(<AuthFlow gateway={auth} chatGateway={gateway} splashDurationMs={0} />);

    expect(await screen.findByRole("heading", { name: "MesUp", level: 1 })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "الإعدادات" }));
    fireEvent.click(screen.getByRole("button", { name: "سجّل خروج من الجهاز ده" }));
    expect(await screen.findByRole("heading", { name: "رقم هاتفك" })).toBeTruthy();
    expect(auth.signOut).toHaveBeenCalledWith("local");
  });
});

describe("real core features", () => {
  it("archives and mutes for real, and finds the chat again under archived", async () => {
    const { gateway } = fakeGateway();
    renderChat(gateway);
    await screen.findByText("معاينة القائمة");

    fireEvent.click(screen.getByRole("button", { name: "خيارات المحادثة مع @salma" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "كتم المحادثة" }));
    await waitFor(() =>
      expect(gateway.updateConversationFlags).toHaveBeenCalledWith(ME, CONVERSATION, {
        muted: true,
      }),
    );
    expect(await screen.findByText("اتكتمت المحادثة")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "خيارات المحادثة مع @salma" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "أرشفة المحادثة" }));
    await waitFor(() =>
      expect(gateway.updateConversationFlags).toHaveBeenLastCalledWith(ME, CONVERSATION, {
        archived: true,
      }),
    );
    await waitFor(() => expect(screen.queryByText("معاينة القائمة")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: /المؤرشفة/ }));
    expect(await screen.findByText("معاينة القائمة")).toBeTruthy();
  });

  it("blocks only after a confirm, swaps the composer, and can unblock", async () => {
    const { gateway } = fakeGateway();
    renderChat(gateway);
    fireEvent.click(await screen.findByRole("button", { name: /سلمى/ }));
    await screen.findByText("أهلًا بيك");

    fireEvent.click(screen.getByRole("button", { name: "معلومات جهة الاتصال" }));
    fireEvent.click(screen.getByRole("button", { name: /حظر سلمى/ }));
    expect(screen.getByText(/مش هيظهر أي واحد فيكم للتاني في البحث/)).toBeTruthy();
    expect(gateway.blockUser).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "أيوه، احظر" }));
    await waitFor(() => expect(gateway.blockUser).toHaveBeenCalledWith(ME, SALMA));
    expect(await screen.findByText(/الرسائل القديمة لسه قدامك/)).toBeTruthy();
    expect(screen.queryByLabelText("رسالتك")).toBeNull();

    fireEvent.click(screen.getAllByRole("button", { name: "إلغاء الحظر" })[0] as HTMLElement);
    await waitFor(() => expect(gateway.unblockUser).toHaveBeenCalledWith(ME, SALMA));
    expect(await screen.findByLabelText("رسالتك")).toBeTruthy();
  });

  it("keeps a draft per chat on this device and labels it in the list", async () => {
    const { gateway } = fakeGateway({
      listConversations: vi.fn(async () => [
        summary(),
        summary({
          conversationId: NEW_CONVERSATION,
          otherUserId: SARA,
          otherUsername: "sara",
          otherDisplayName: "سارة",
          unreadCount: 0,
          lastMessageBody: "تمام",
        }),
      ]),
    });
    renderChat(gateway);
    fireEvent.click(await screen.findByRole("button", { name: /سلمى/ }));
    await screen.findByText("أهلًا بيك");
    fireEvent.change(screen.getByLabelText("رسالتك"), { target: { value: "لسه بكتبها" } });

    fireEvent.click(screen.getByRole("button", { name: /سارة/ }));
    await waitFor(() =>
      expect((screen.getByLabelText("رسالتك") as HTMLTextAreaElement).value).toBe(""),
    );
    expect(screen.getByText(/مسودة:/)).toBeTruthy();
    expect(localStorage.getItem(`mesup-drafts-${ME}`)).toContain("لسه بكتبها");

    fireEvent.click(screen.getByRole("button", { name: /سلمى/ }));
    await waitFor(() =>
      expect((screen.getByLabelText("رسالتك") as HTMLTextAreaElement).value).toBe("لسه بكتبها"),
    );
  });

  it("shows typing from the open chat only, and announces my own typing", async () => {
    const { gateway, handlers, typingSend, typingCleanup } = fakeGateway();
    const { unmount } = renderChat(gateway);
    fireEvent.click(await screen.findByRole("button", { name: /سلمى/ }));
    await screen.findByText("أهلًا بيك");
    expect(gateway.subscribeTyping).toHaveBeenCalledWith(
      CONVERSATION,
      ME,
      SALMA,
      expect.any(Function),
    );

    act(() => handlers.typing?.(true));
    expect(await screen.findByText("بيكتب…")).toBeTruthy();
    act(() => handlers.typing?.(false));
    await waitFor(() => expect(screen.queryByText("بيكتب…")).toBeNull());

    fireEvent.change(screen.getByLabelText("رسالتك"), { target: { value: "ح" } });
    expect(typingSend).toHaveBeenCalledWith(true);
    unmount();
    expect(typingCleanup).toHaveBeenCalled();
  });

  it("searches inside the loaded messages, highlights, and counts", async () => {
    const { gateway } = fakeGateway();
    renderChat(gateway);
    fireEvent.click(await screen.findByRole("button", { name: /سلمى/ }));
    await screen.findByText("أهلًا بيك");

    fireEvent.click(screen.getByRole("button", { name: "البحث في المحادثة" }));
    fireEvent.change(screen.getByLabelText("دوّر في الرسائل المحملة"), {
      target: { value: "أهلًا" },
    });
    expect(await screen.findByText("1 من 2")).toBeTruthy();
    expect(document.querySelectorAll(".chat-bubble__body mark")).toHaveLength(2);
    fireEvent.change(screen.getByLabelText("دوّر في الرسائل المحملة"), {
      target: { value: "مش موجودة" },
    });
    expect(await screen.findByText("مفيش نتائج")).toBeTruthy();
  });

  it("settings really change theme, wallpaper, font size, and display name", async () => {
    const { gateway } = fakeGateway();
    const { container } = renderChat(gateway);
    await screen.findByRole("heading", { name: "MesUp", level: 1 });
    fireEvent.click(screen.getByRole("button", { name: "الإعدادات" }));

    fireEvent.click(screen.getByRole("button", { name: "غامق" }));
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem("mesup-theme")).toBe("dark");
    fireEvent.click(screen.getByRole("button", { name: "فاتح" }));
    expect(document.documentElement.dataset.theme).toBe("light");

    fireEvent.click(screen.getByRole("button", { name: "خلفية بنفسجية هادية" }));
    fireEvent.click(screen.getByRole("button", { name: "كبير" }));
    const main = container.querySelector(".chat-main") as HTMLElement;
    expect(main.dataset.wallpaper).toBe("sand");
    expect(main.dataset.fontSize).toBe("large");

    fireEvent.change(screen.getByLabelText("اسم العرض الجديد"), {
      target: { value: "ريان الجديد" },
    });
    fireEvent.click(screen.getByRole("button", { name: "احفظ" }));
    await waitFor(() => expect(gateway.updateDisplayName).toHaveBeenCalledWith(ME, "ريان الجديد"));
    expect(await screen.findByText("اتحفظ اسم العرض")).toBeTruthy();
  });

  it("copies a message from its menu, beside the real message tools", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const { gateway } = fakeGateway();
    renderChat(gateway);
    fireEvent.click(await screen.findByRole("button", { name: /سلمى/ }));
    await screen.findByText("أهلًا بيك");

    fireEvent.click(screen.getAllByRole("button", { name: "خيارات الرسالة" })[0] as HTMLElement);
    expect(screen.getByRole("menuitem", { name: "رد" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "حذف" })).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: "نسخ الرسالة" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("أهلًا بيك"));
    expect(await screen.findByText("اتنسخت الرسالة")).toBeTruthy();
  });
});

describe("message tools", () => {
  const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();
  const openMenu = (index = 0) =>
    fireEvent.click(
      screen.getAllByRole("button", { name: "خيارات الرسالة" })[index] as HTMLElement,
    );

  it("reacts with the eight database emoji, toggles off, and sends a quoted reply", async () => {
    const incoming = chatMessage({ createdAt: minutesAgo(5) });
    const { gateway } = fakeGateway({ getMessages: vi.fn(async () => [incoming]) });
    renderChat(gateway);
    fireEvent.click(await screen.findByRole("button", { name: /سلمى/ }));
    await screen.findByText("أهلًا بيك");

    openMenu();
    // Exactly the constraint's allowlist, no more.
    expect(screen.getAllByRole("button", { name: /اتفاعل بـ/ }).map((b) => b.textContent)).toEqual([
      "👍",
      "❤️",
      "😂",
      "😮",
      "😢",
      "😡",
      "🙏",
      "🔥",
    ]);
    fireEvent.click(screen.getByRole("button", { name: "اتفاعل بـ❤️" }));
    await waitFor(() => expect(gateway.setReaction).toHaveBeenCalledWith(CONVERSATION, "m1", "❤️"));
    const pill = await screen.findByRole("button", { name: "شيل تفاعلك ❤️" });
    fireEvent.click(pill);
    await waitFor(() => expect(gateway.removeReaction).toHaveBeenCalledWith(CONVERSATION, "m1"));

    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "رد" }));
    expect(screen.getByRole("button", { name: "إلغاء الرد" })).toBeTruthy();
    fireEvent.change(screen.getByLabelText("رسالتك"), { target: { value: "تمام، اتفقنا" } });
    fireEvent.click(screen.getByRole("button", { name: "ابعت" }));
    await waitFor(() =>
      expect(gateway.sendReply).toHaveBeenCalledWith(
        CONVERSATION,
        expect.any(String),
        "تمام، اتفقنا",
        "m1",
      ),
    );
    expect((await screen.findAllByText("تمام، اتفقنا")).length).toBeGreaterThan(0);
    expect(document.querySelector(".chat-quote")?.textContent).toContain("أهلًا بيك");
  });

  it("offers edit and delete-for-everyone only inside their windows, then tombstones", async () => {
    const old = chatMessage({
      id: "m-old",
      senderId: ME,
      clientMessageId: "k-old",
      body: "رسالة قديمة",
      createdAt: new Date(Date.now() - 3 * 24 * 60 * 60_000).toISOString(),
    });
    const gone = chatMessage({
      id: "m-gone",
      clientMessageId: "k-gone",
      body: "",
      deletedAt: minutesAgo(30),
      createdAt: minutesAgo(40),
    });
    const recent = chatMessage({
      id: "m-new",
      senderId: ME,
      clientMessageId: "k-new",
      body: "لسه مبعوتة",
      createdAt: minutesAgo(2),
    });
    const { gateway } = fakeGateway({ getMessages: vi.fn(async () => [old, gone, recent]) });
    renderChat(gateway);
    fireEvent.click(await screen.findByRole("button", { name: /سلمى/ }));
    expect(await screen.findByText("الرسالة دي اتحذفت")).toBeTruthy();

    openMenu(0); // three days old: no edit, delete for me only
    expect(screen.queryByRole("menuitem", { name: "تعديل" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "حذف" }));
    expect(screen.queryByRole("button", { name: "حذف عند الجميع" })).toBeNull();
    expect(screen.getByText(/عدّى وقت الحذف عند الجميع/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "حذف عندي" }));
    await waitFor(() =>
      expect(gateway.deleteMessageForMe).toHaveBeenCalledWith(CONVERSATION, "m-old"),
    );
    await waitFor(() => expect(screen.queryByText("رسالة قديمة")).toBeNull());

    openMenu(1); // the recent own message
    fireEvent.click(screen.getByRole("menuitem", { name: "تعديل" }));
    fireEvent.change(screen.getByLabelText("نص الرسالة المعدّل"), {
      target: { value: "اتظبطت" },
    });
    fireEvent.click(screen.getByRole("button", { name: "احفظ التعديل" }));
    await waitFor(() =>
      expect(gateway.editMessage).toHaveBeenCalledWith(CONVERSATION, "m-new", "اتظبطت"),
    );
    expect(await screen.findByText("معدّلة")).toBeTruthy();

    openMenu(1);
    fireEvent.click(screen.getByRole("menuitem", { name: "حذف" }));
    fireEvent.click(screen.getByRole("button", { name: "حذف عند الجميع" }));
    await waitFor(() =>
      expect(gateway.deleteMessageForEveryone).toHaveBeenCalledWith(CONVERSATION, "m-new"),
    );
    expect(await screen.findByText("حذفت الرسالة دي")).toBeTruthy();
    expect(screen.queryByText("اتظبطت")).toBeNull();
  });

  it("stars, pins with a banner, forwards to an existing chat, and lists starred", async () => {
    const sara = summary({
      conversationId: NEW_CONVERSATION,
      otherUserId: SARA,
      otherUsername: "sara",
      otherDisplayName: "سارة",
      unreadCount: 0,
      lastMessageBody: "تمام",
    });
    const incoming = chatMessage({ body: "العنوان المهم", createdAt: minutesAgo(5) });
    const { gateway } = fakeGateway({
      listConversations: vi.fn(async () => [summary(), sara]),
      getMessages: vi.fn(async () => [incoming]),
      listStarred: vi.fn(async () => [
        {
          conversationId: CONVERSATION,
          messageId: "m1",
          senderId: SALMA,
          body: "العنوان المهم",
          createdAt: minutesAgo(5),
          starredAt: minutesAgo(1),
        },
      ]),
    });
    renderChat(gateway);
    fireEvent.click(await screen.findByRole("button", { name: /سلمى/ }));
    await screen.findByText("العنوان المهم");

    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "تمييز بنجمة" }));
    await waitFor(() => expect(gateway.setStarred).toHaveBeenCalledWith(CONVERSATION, "m1", true));

    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "تثبيت الرسالة" }));
    await waitFor(() => expect(gateway.pinMessage).toHaveBeenCalledWith(CONVERSATION, "m1"));
    expect(await screen.findByText("رسالة مثبتة")).toBeTruthy();

    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "تحويل" }));
    fireEvent.click(
      within(await screen.findByRole("dialog", { name: "تحويل الرسالة" })).getByRole("button", {
        name: /سارة/,
      }),
    );
    await waitFor(() =>
      expect(gateway.forwardMessage).toHaveBeenCalledWith(
        CONVERSATION,
        "m1",
        NEW_CONVERSATION,
        expect.any(String),
      ),
    );
    expect(await screen.findByText(/اتحوّلت الرسالة لـسارة/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "إلغاء تثبيت الرسالة" }));
    await waitFor(() => expect(gateway.unpinMessage).toHaveBeenCalledWith(CONVERSATION));

    fireEvent.click(screen.getByRole("button", { name: "المميزة بنجمة" }));
    expect(await screen.findByRole("heading", { name: "المميزة بنجمة" })).toBeTruthy();
    expect((await screen.findAllByText(/العنوان المهم/)).length).toBeGreaterThan(0);
  });

  it("says so honestly when there is no other chat to forward to", async () => {
    const { gateway } = fakeGateway({
      getMessages: vi.fn(async () => [chatMessage({ createdAt: minutesAgo(5) })]),
    });
    renderChat(gateway);
    fireEvent.click(await screen.findByRole("button", { name: /سلمى/ }));
    await screen.findByText("أهلًا بيك");
    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "تحويل" }));
    expect(await screen.findByText(/مفيش محادثة تانية تحوّل ليها/)).toBeTruthy();
    expect(gateway.forwardMessage).not.toHaveBeenCalled();
  });

  it("searches all my messages debounced from two characters and opens the chat", async () => {
    const { gateway } = fakeGateway({
      searchMessages: vi.fn(async () => [
        {
          conversationId: CONVERSATION,
          messageId: "m1",
          senderId: SALMA,
          body: "أهلًا بيك",
          createdAt: minutesAgo(5),
        },
      ]),
    });
    renderChat(gateway);
    await screen.findByRole("heading", { name: "MesUp", level: 1 });
    fireEvent.click(screen.getByRole("button", { name: "البحث في الرسائل" }));
    const field = screen.getByLabelText("دوّر في MesUp");
    fireEvent.change(field, { target: { value: "أ" } });
    expect(screen.getByText(/حرفين على الأقل/)).toBeTruthy();
    expect(gateway.searchMessages).not.toHaveBeenCalled();

    fireEvent.change(field, { target: { value: "أهلًا" } });
    const result = await screen.findByRole("button", { name: /سلمى.*أهلًا/ });
    expect(gateway.searchMessages).toHaveBeenCalledTimes(1);
    fireEvent.click(result);
    expect(await screen.findByLabelText("رسالتك")).toBeTruthy();
  });
});

describe("fixed metadata and direct media UI", () => {
  const CAPS = {
    bucketId: "mesup-direct-media",
    imageMaxBytes: 2097152,
    thumbnailMaxBytes: 131072,
    voiceMaxBytes: 4194304,
    voiceMaxDurationMs: 300000,
    documentMaxBytes: 10485760,
    captionMaxLength: 1000,
  };
  const attachment = (kind: "image" | "voice" | "document") => ({
    id: `att-${kind}`,
    kind,
    mimeType: kind === "image" ? "image/webp" : kind === "voice" ? "audio/webm" : "application/pdf",
    sizeBytes: 2048,
    objectPath: `u/${kind}/main`,
    thumbnailPath: kind === "image" ? "u/image/thumb" : null,
    thumbnailMimeType: kind === "image" ? "image/webp" : null,
    thumbnailSizeBytes: kind === "image" ? 500 : null,
    originalName: kind === "document" ? "تقرير.pdf" : null,
    width: kind === "image" ? 800 : null,
    height: kind === "image" ? 600 : null,
    durationMs: kind === "voice" ? 12000 : null,
    waveform: kind === "voice" ? Array.from({ length: 24 }, (_, i) => 20 + i) : null,
  });

  it("keeps time and ticks in one footer after content, even with no media backend", async () => {
    const short = chatMessage({
      id: "m-short",
      senderId: ME,
      clientMessageId: "k-short",
      body: "تمام",
      starred: true,
      editedAt: "2026-12-13T10:01:00+00:00",
      reactions: [{ userId: SALMA, emoji: "❤️" }],
    });
    const { gateway } = fakeGateway({ getMessages: vi.fn(async () => [short]) });
    renderChat(gateway);
    fireEvent.click(await screen.findByRole("button", { name: /سلمى/ }));
    await screen.findByText("تمام");
    const bubble = document.getElementById("mesup-msg-m-short") as HTMLElement;
    const footer = bubble.querySelector(":scope > footer.chat-bubble__meta");
    expect(footer).toBeTruthy();
    expect(bubble.lastElementChild).toBe(footer);
    expect(bubble.querySelector(".chat-bubble__body .chat-bubble__meta")).toBeNull();
    expect(footer?.querySelector("time")).toBeTruthy();
    expect(footer?.querySelector(".chat-ticks")).toBeTruthy();
    expect(footer?.textContent).toContain("معدّلة");
    // Backend absent: text chat works, and there are no fake media buttons.
    expect(screen.queryByRole("button", { name: "سجّل رسالة صوتية" })).toBeNull();
    expect(screen.queryByRole("button", { name: "أرفق صورة أو مستند" })).toBeNull();
    expect(screen.getByRole("button", { name: "ابعت" })).toBeTruthy();
  });

  it("swaps mic and send by whitespace, allows reply media, never mics while editing", async () => {
    const recent = chatMessage({
      id: "m-recent",
      senderId: ME,
      clientMessageId: "k-recent",
      body: "رسالة حديثة",
      createdAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const { gateway } = fakeGateway({
      mediaCapabilities: vi.fn(async () => CAPS),
      getMessages: vi.fn(async () => [recent]),
    });
    renderChat(gateway);
    fireEvent.click(await screen.findByRole("button", { name: /سلمى/ }));
    await screen.findByText("رسالة حديثة");
    expect(await screen.findByRole("button", { name: "سجّل رسالة صوتية" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "أرفق صورة أو مستند" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "ابعت" })).toBeNull();

    fireEvent.change(screen.getByLabelText("رسالتك"), { target: { value: "   " } });
    expect(screen.getByRole("button", { name: "سجّل رسالة صوتية" })).toBeTruthy();
    fireEvent.change(screen.getByLabelText("رسالتك"), { target: { value: "أهلًا" } });
    expect(screen.getByRole("button", { name: "ابعت" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "سجّل رسالة صوتية" })).toBeNull();
    fireEvent.change(screen.getByLabelText("رسالتك"), { target: { value: "" } });
    expect(screen.getByRole("button", { name: "سجّل رسالة صوتية" })).toBeTruthy();

    // Reply mode keeps mic and paperclip.
    fireEvent.click(screen.getByRole("button", { name: "خيارات الرسالة" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "رد" }));
    expect(screen.getByRole("button", { name: "سجّل رسالة صوتية" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "أرفق صورة أو مستند" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "إلغاء الرد" }));

    // Edit mode: save action only, no mic anywhere.
    fireEvent.click(screen.getByRole("button", { name: "خيارات الرسالة" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "تعديل" }));
    expect(screen.getByRole("button", { name: "احفظ التعديل" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "سجّل رسالة صوتية" })).toBeNull();
  });

  it("renders image, voice, and document bubbles with honest menus", async () => {
    const messages = [
      chatMessage({
        id: "m-img",
        clientMessageId: "k-img",
        kind: "image",
        body: "وصف الصورة",
        attachment: attachment("image"),
      }),
      chatMessage({
        id: "m-voice",
        clientMessageId: "k-voice",
        kind: "voice",
        body: "",
        attachment: attachment("voice"),
        createdAt: "2026-12-13T10:02:00+00:00",
      }),
      chatMessage({
        id: "m-doc",
        clientMessageId: "k-doc",
        kind: "document",
        body: "",
        attachment: attachment("document"),
        createdAt: "2026-12-13T10:03:00+00:00",
      }),
    ];
    const { gateway } = fakeGateway({
      mediaCapabilities: vi.fn(async () => CAPS),
      getMessages: vi.fn(async () => messages),
      signedThumbnailUrls: vi.fn(async () => ({ "u/image/thumb": "https://signed.invalid/thumb" })),
    });
    renderChat(gateway);
    fireEvent.click(await screen.findByRole("button", { name: /سلمى/ }));
    expect(await screen.findByRole("button", { name: "افتح الصورة" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "شغّل الرسالة الصوتية" })).toBeTruthy();
    expect(screen.getByText("0:12")).toBeTruthy();
    expect(screen.getByText("تقرير.pdf")).toBeTruthy();
    expect(screen.getByRole("button", { name: "نزّل تقرير.pdf" })).toBeTruthy();
    for (const id of ["m-img", "m-voice", "m-doc"]) {
      const bubble = document.getElementById(`mesup-msg-${id}`) as HTMLElement;
      expect(bubble.lastElementChild?.classList.contains("chat-bubble__meta")).toBe(true);
    }
    fireEvent.click(screen.getAllByRole("button", { name: "خيارات الرسالة" })[1] as HTMLElement);
    expect(screen.queryByRole("menuitem", { name: "تحويل" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "تعديل" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /نسخ/ })).toBeNull();
    expect(screen.getByRole("menuitem", { name: "رد" })).toBeTruthy();
  });

  it("says honestly when voice recording is unsupported, and records with mocks", async () => {
    const { gateway } = fakeGateway({ mediaCapabilities: vi.fn(async () => CAPS) });
    renderChat(gateway);
    fireEvent.click(await screen.findByRole("button", { name: /سلمى/ }));
    const mic = await screen.findByRole("button", { name: "سجّل رسالة صوتية" });
    fireEvent.click(mic);
    expect(await screen.findByText(/مش بيدعم تسجيل الصوت/)).toBeTruthy();

    const track = { stop: vi.fn() };
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [track] })) },
    });
    class FakeRecorder {
      static isTypeSupported = () => true;
      state = "inactive";
      ondataavailable: ((event: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      start() {
        this.state = "recording";
      }
      stop() {
        this.state = "inactive";
        this.onstop?.();
      }
    }
    vi.stubGlobal("MediaRecorder", FakeRecorder);
    try {
      fireEvent.click(screen.getByRole("button", { name: "سجّل رسالة صوتية" }));
      expect(await screen.findByText(/بنسجّل/)).toBeTruthy();
      expect(screen.getByText(/5 دقائق و4 ميجابايت/)).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "امسح التسجيل" }));
      await waitFor(() => expect(track.stop).toHaveBeenCalled());
      expect(screen.getByRole("button", { name: "سجّل رسالة صوتية" })).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("Rasha Stage 2B", () => {
  it("keeps server pin order, labels loaded filters, loads more, and pins for real", async () => {
    const pinned = summary({
      conversationId: NEW_CONVERSATION,
      otherUserId: SARA,
      otherUsername: "sara",
      otherDisplayName: "سارة",
      unreadCount: 0,
      pinnedAt: "2026-12-13T09:00:00+00:00",
      lastActivityAt: "2026-12-12T09:00:00+00:00",
      lastMessageBody: "قديمة بس مثبتة",
    });
    const third = summary({
      conversationId: "88888888-8888-4888-8888-888888888888",
      otherUserId: "99999999-9999-4999-8999-999999999999",
      otherUsername: "nour",
      otherDisplayName: "نور",
      unreadCount: 0,
      lastMessageBody: "من الصفحة التانية",
    });
    const cursor = {
      pinned: false,
      lastActivityAt: "2026-12-13T10:01:00+00:00",
      conversationId: CONVERSATION,
    };
    const { gateway } = fakeGateway({
      listConversationsPage: vi.fn(async (given?: typeof cursor) =>
        given
          ? {
              rows: [{ kind: "direct" as const, summary: third }],
              pinSupported: true,
              groupsSupported: true,
              nextCursor: null,
            }
          : {
              rows: [
                { kind: "direct" as const, summary: pinned },
                { kind: "direct" as const, summary: summary() },
              ],
              pinSupported: true,
              groupsSupported: true,
              nextCursor: cursor,
            },
      ),
      setConversationPinned: vi.fn(async () => ({
        supported: true as const,
        pinnedAt: "2026-12-13T12:00:00+00:00",
      })),
    });
    const { container } = renderChat(gateway);
    expect(await screen.findByText("سارة")).toBeTruthy();
    // Server order, not activity: the pinned older chat stays first.
    expect([...container.querySelectorAll(".chat-list__name")].map((el) => el.textContent)).toEqual(
      ["سارة", "سلمى"],
    );
    expect(screen.getByText(/الفلاتر والعدّادات على المحادثات المحملة بس/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "حمّل محادثات أقدم" }));
    expect(await screen.findByText("نور")).toBeTruthy();
    expect(gateway.listConversationsPage).toHaveBeenCalledWith(cursor);

    fireEvent.click(screen.getByRole("button", { name: "خيارات المحادثة مع @salma" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "تثبيت المحادثة فوق" }));
    await waitFor(() =>
      expect(gateway.setConversationPinned).toHaveBeenCalledWith(CONVERSATION, true),
    );
  });

  it("links safe urls in bubbles, shows the offline bar, and retries once on reconnect", async () => {
    const sendMessage = vi
      .fn<ChatGateway["sendMessage"]>()
      .mockRejectedValueOnce(new ChatError("unavailable", CHAT_MESSAGES.unavailable))
      .mockImplementation(async (conversationId, clientMessageId, body) =>
        chatMessage({ id: "m-sent", conversationId, senderId: ME, clientMessageId, body }),
      );
    const { gateway } = fakeGateway({
      getMessages: vi.fn(async () => [
        chatMessage({ body: "شوف https://example.com/a_(b). وبعدين كلمني" }),
      ]),
      sendMessage,
    });
    renderChat(gateway);
    fireEvent.click(await screen.findByRole("button", { name: /سلمى/ }));
    const link = await screen.findByRole("link", { name: "https://example.com/a_(b)" });
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(link.getAttribute("target")).toBe("_blank");

    fireEvent.change(screen.getByLabelText("رسالتك"), { target: { value: "رسالة في الطريق" } });
    fireEvent.click(screen.getByRole("button", { name: "ابعت" }));
    expect(await screen.findByText(/ما اتبعتش/)).toBeTruthy();
    act(() => window.dispatchEvent(new Event("offline")));
    expect(await screen.findByText(/مفيش اتصال دلوقتي/)).toBeTruthy();
    act(() => window.dispatchEvent(new Event("online")));
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2));
    // Same idempotency key both times.
    expect(sendMessage.mock.calls[0]?.[1]).toBe(sendMessage.mock.calls[1]?.[1]);
  });

  it("lists starred with server context outside the loaded list and unstars", async () => {
    const { gateway } = fakeGateway({
      listStarredWithContext: vi.fn(async () => ({
        context: true,
        results: [
          {
            conversationId: NEW_CONVERSATION,
            kind: "direct" as const,
            otherUserId: SARA,
            otherUsername: "sara",
            otherDisplayName: "سارة",
            groupTitle: null,
            messageId: "m-star",
            senderId: SARA,
            senderUsername: "sara",
            senderDisplayName: "سارة",
            body: "العنوان من محادثة مش محملة",
            createdAt: "2026-12-13T10:00:00+00:00",
            starredAt: "2026-12-13T10:05:00+00:00",
          },
        ],
      })),
    });
    renderChat(gateway);
    await screen.findByRole("heading", { name: "MesUp", level: 1 });
    fireEvent.click(screen.getByRole("button", { name: "المميزة بنجمة" }));
    expect(await screen.findByText(/العنوان من محادثة مش محملة/)).toBeTruthy();
    expect(screen.getByText(/أحدث 30 رسالة/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "شيل النجمة" }));
    await waitFor(() =>
      expect(gateway.setStarred).toHaveBeenCalledWith(NEW_CONVERSATION, "m-star", false),
    );
  });

  it("checks a pattern-valid username while typing, with no photo button", async () => {
    const { gateway } = fakeGateway({
      ownProfile: vi.fn(async () => null),
      checkUsernameAvailable: vi.fn(async () => "available" as const),
    });
    renderChat(gateway);
    expect(await screen.findByRole("heading", { name: "اختار اسمك واسم المستخدم" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /صورة/ })).toBeNull();
    fireEvent.change(screen.getByPlaceholderText("username"), { target: { value: "ab" } });
    expect(gateway.checkUsernameAvailable).not.toHaveBeenCalled();
    fireEvent.change(screen.getByPlaceholderText("username"), { target: { value: "rayyan_2" } });
    expect(await screen.findByText("اسم المستخدم ده متاح دلوقتي.")).toBeTruthy();
    expect(gateway.checkUsernameAvailable).toHaveBeenCalledWith("rayyan_2");
  });
});
