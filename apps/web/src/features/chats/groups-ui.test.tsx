import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHAT_MESSAGES,
  ChatError,
  type ChatGateway,
  type GroupMessage,
  type GroupSummary,
} from "./chat-gateway";
import { ChatApp } from "./ChatApp";

// Fabricated people and ids only.
const ME = "11111111-1111-4111-8111-111111111111";
const SALMA = "22222222-2222-4222-8222-222222222222";
const FARIS = "66666666-6666-4666-8666-666666666666";
const GROUP = "33333333-3333-4333-8333-333333333333";
const DIRECT = "44444444-4444-4444-8444-444444444444";

function groupSummary(overrides: Partial<GroupSummary> = {}): GroupSummary {
  return {
    conversationId: GROUP,
    title: "فريق الشغل",
    description: "تنسيق اليوم",
    memberCount: 3,
    myRole: "owner",
    muted: false,
    archived: false,
    unreadCount: 1,
    lastMessageId: "g2",
    lastMessageSenderId: SALMA,
    lastMessageSenderDisplayName: "سلمى",
    lastMessageBody: "خلصت المراجعة",
    lastActivityAt: "2026-12-13T11:00:00+00:00",
    ...overrides,
  };
}

function groupMessage(overrides: Partial<GroupMessage> = {}): GroupMessage {
  return {
    id: "g1",
    conversationId: GROUP,
    senderId: SALMA,
    senderUsername: "salma",
    senderDisplayName: "سلمى",
    senderIsMember: true,
    clientMessageId: "k1",
    body: "أهلًا بالفريق",
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    editedAt: null,
    deletedAt: null,
    replyToMessageId: null,
    replySenderId: null,
    replySenderDisplayName: null,
    replyBody: null,
    starred: false,
    reactions: [{ emoji: "👍", count: 2 }],
    myReaction: null,
    ...overrides,
  };
}

const MINE = groupMessage({
  id: "g2",
  senderId: ME,
  senderUsername: "rayyan",
  senderDisplayName: "ريان",
  clientMessageId: "k2",
  body: "تمام، نبدأ",
  createdAt: new Date().toISOString(),
  reactions: [],
});

function fakeGateway(overrides: Record<string, unknown> = {}) {
  const handlers: {
    typing: ((id: string, typing: boolean) => void) | null;
    inbox: ((event: { conversationId: string | null; eventKind: string }) => void) | null;
    conversationStatus: ((status: string) => void) | null;
  } = { typing: null, inbox: null, conversationStatus: null };
  const summary = groupSummary();
  const gateway = {
    ownProfile: vi.fn(async () => ({ userId: ME, username: "rayyan", displayName: "ريان" })),
    listConversationsV2: vi.fn(async () => ({
      direct: [
        {
          conversationId: DIRECT,
          otherUserId: FARIS,
          otherUsername: "faris",
          otherDisplayName: "فارس",
          muted: false,
          archived: false,
          unreadCount: 0,
          lastMessageId: "d1",
          lastMessageSenderId: FARIS,
          lastMessageBody: "معاينة فردية",
          lastActivityAt: "2026-12-13T10:00:00+00:00",
        },
      ],
      groups: [summary],
    })),
    listConversations: vi.fn(async () => []),
    listBlockedUserIds: vi.fn(async () => []),
    mediaCapabilities: vi.fn(async () => ({
      bucketId: "b",
      imageMaxBytes: 1,
      thumbnailMaxBytes: 1,
      voiceMaxBytes: 1,
      voiceMaxDurationMs: 1,
      documentMaxBytes: 1,
      captionMaxLength: 100,
    })),
    searchProfiles: vi.fn(async () => [{ userId: FARIS, username: "faris", displayName: "فارس" }]),
    subscribeInbox: vi.fn((_id: string, onEvent: never) => {
      handlers.inbox = onEvent;
      return () => {};
    }),
    subscribeConversation: vi.fn((_id: string, _onSignal: never, onStatus?: never) => {
      handlers.conversationStatus = (onStatus as ((status: string) => void) | undefined) ?? null;
      return () => {};
    }),
    subscribeGroupTyping: vi.fn((_id: string, _me: string, onTyping: never) => {
      handlers.typing = onTyping;
      return { sendTyping: vi.fn(), cleanup: vi.fn() };
    }),
    subscribeTyping: vi.fn(() => ({ sendTyping: vi.fn(), cleanup: vi.fn() })),
    getGroup: vi.fn(async () => ({
      conversationId: GROUP,
      title: summary.title,
      description: summary.description,
      createdBy: ME,
      createdAt: "2026-12-13T09:00:00+00:00",
      updatedAt: "2026-12-13T09:00:00+00:00",
      memberCount: 3,
      memberLimit: 64,
      myRole: "owner",
      muted: false,
      archived: false,
      unreadCount: 1,
      lastMessageId: "g2",
      lastActivityAt: summary.lastActivityAt,
    })),
    listGroupMembers: vi.fn(async () => [
      {
        userId: ME,
        username: "rayyan",
        displayName: "ريان",
        role: "owner",
        joinedAt: "2026-12-13T09:00:00+00:00",
      },
      {
        userId: SALMA,
        username: "salma",
        displayName: "سلمى",
        role: "admin",
        joinedAt: "2026-12-13T09:00:00+00:00",
      },
      {
        userId: FARIS,
        username: "faris",
        displayName: "فارس",
        role: "member",
        joinedAt: "2026-12-13T09:00:00+00:00",
      },
    ]),
    getGroupMessages: vi.fn(async () => [groupMessage(), MINE]),
    getGroupPinnedMessage: vi.fn(async () => null),
    getGroupReadSummary: vi.fn(async () => ({
      conversationId: GROUP,
      memberCount: 3,
      lastMessageId: "g2",
      lastMessageSenderId: ME,
      readByCount: 1,
      readerTotal: 2,
      myLastReadMessageId: "g2",
      unreadCount: 0,
    })),
    markRead: vi.fn(async () => true),
    createGroup: vi.fn(async () => GROUP),
    addGroupMembers: vi.fn(async () => 1),
    removeGroupMember: vi.fn(async () => true),
    setGroupMemberRole: vi.fn(async () => true),
    transferGroupOwnership: vi.fn(async () => true),
    leaveGroup: vi.fn(async () => true),
    updateGroup: vi.fn(async () => new Date().toISOString()),
    setGroupPreferences: vi.fn(
      async (_id: string, flags: { muted?: boolean; archived?: boolean }) => ({
        muted: flags.muted ?? false,
        archived: flags.archived ?? false,
      }),
    ),
    sendGroupMessage: vi.fn(async (_id: string, _key: string, body: string) => ({
      id: "g3",
      createdAt: new Date().toISOString(),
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
    ...overrides,
  };
  // Stage 2B contracts answered from the fakes above: no Migrations A/B.
  const raw = gateway as unknown as Record<
    string,
    ((...args: string[]) => Promise<unknown>) | undefined
  >;
  raw.listConversationsPage ??= vi.fn(async () => {
    const unified = (await raw.listConversationsV2?.()) as {
      direct: { lastActivityAt: string }[];
      groups: { lastActivityAt: string }[];
    } | null;
    if (unified) {
      const rows = [
        ...unified.direct.map((summary) => ({ kind: "direct", summary })),
        ...unified.groups.map((summary) => ({ kind: "group", summary })),
      ].sort((x, y) => (x.summary.lastActivityAt < y.summary.lastActivityAt ? 1 : -1));
      return { rows, pinSupported: false, groupsSupported: true, nextCursor: null };
    }
    const direct = (await raw.listConversations?.()) as unknown[];
    return {
      rows: direct.map((summary) => ({ kind: "direct", summary })),
      pinSupported: false,
      groupsSupported: false,
      nextCursor: null,
    };
  });
  raw.searchPeople ??= vi.fn(async (query: string) => ({
    mode: "legacy-username",
    profiles: await raw.searchProfiles?.(query.toLowerCase()),
  }));
  raw.searchMessagesWithContext ??= vi.fn(async () => ({ context: false, results: [] }));
  raw.listStarredWithContext ??= vi.fn(async () => ({ context: false, results: [] }));
  raw.listBlockedProfiles ??= vi.fn(async () => null);
  raw.listSharedGroups ??= vi.fn(async () => null);
  raw.getDiscoverableByPhone ??= vi.fn(async () => null);
  raw.setDiscoverableByPhone ??= vi.fn(async () => null);
  raw.setConversationPinned ??= vi.fn(async () => ({ supported: false }));
  raw.checkUsernameAvailable ??= vi.fn(async () => null);
  return { gateway: gateway as unknown as ChatGateway, raw: gateway, handlers };
}

function renderApp(gateway: ChatGateway) {
  return render(<ChatApp userId={ME} gateway={gateway} onSignOut={vi.fn(async () => {})} />);
}

beforeEach(() => localStorage.clear());

describe("small groups UI", () => {
  it("shows no group entry point when the schema is absent, direct list intact", async () => {
    const { gateway, raw } = fakeGateway({
      listConversationsV2: vi.fn(async () => null),
      listConversations: vi.fn(async () => [
        {
          conversationId: DIRECT,
          otherUserId: FARIS,
          otherUsername: "faris",
          otherDisplayName: "فارس",
          muted: false,
          archived: false,
          unreadCount: 0,
          lastMessageId: null,
          lastMessageSenderId: null,
          lastMessageBody: null,
          lastActivityAt: "2026-12-13T10:00:00+00:00",
        },
      ]),
    });
    renderApp(gateway);
    expect(await screen.findByText("فارس")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "جروب جديد" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "القائمة" }));
    expect(screen.queryByRole("menuitem", { name: "جروب جديد" })).toBeNull();
    expect(raw.listConversations).toHaveBeenCalled();
  });

  it("lists direct and group together and opens a text-only group with honest read counts", async () => {
    const { gateway, handlers } = fakeGateway();
    const { container } = renderApp(gateway);
    const row = await screen.findByRole("button", { name: /خلصت المراجعة/ });
    expect(screen.getByText(/سلمى: خلصت المراجعة/)).toBeTruthy();
    // Server order: the group (11:00) before the direct chat (10:00).
    const items = [...container.querySelectorAll(".chat-list__name")].map((el) => el.textContent);
    expect(items).toEqual(["فريق الشغل", "فارس"]);

    fireEvent.click(row);
    expect(await screen.findByText("أهلًا بالفريق")).toBeTruthy();
    expect(container.querySelector(".group-sender")?.textContent).toContain("سلمى");
    expect(await screen.findByText(/آخر رسالة قراها 1 من 2/)).toBeTruthy();
    // Text only even though direct media is available, and no group ticks.
    expect(screen.queryByRole("button", { name: "سجّل رسالة صوتية" })).toBeNull();
    expect(screen.queryByRole("button", { name: "أرفق صورة أو مستند" })).toBeNull();
    expect(container.querySelector(".chat-pane .chat-ticks")).toBeNull();
    expect(screen.getByRole("button", { name: "ابعت" })).toHaveProperty("disabled", true);

    // Typing names come from the member list; a non-member id shows nothing.
    act(() => handlers.typing?.("99999999-9999-4999-8999-999999999999", true));
    expect(screen.queryByText(/بيكتب/)).toBeNull();
    act(() => handlers.typing?.(SALMA, true));
    expect(await screen.findByText("سلمى بيكتب…")).toBeTruthy();
  });

  it("creates a group from profile search, says history is shared, retries with one key", async () => {
    const createGroup = vi
      .fn()
      .mockRejectedValueOnce(new ChatError("rate-limited", CHAT_MESSAGES.groupRateLimited))
      .mockResolvedValue(GROUP);
    const { gateway } = fakeGateway({ createGroup });
    renderApp(gateway);
    fireEvent.click(await screen.findByRole("button", { name: "جروب جديد" }));
    expect(screen.getByText(/هيشوف تاريخه كله/)).toBeTruthy();
    expect(screen.getByText(/لحد 64 عضوًا/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("اسم الجروب"), { target: { value: "فريق الشغل" } });
    fireEvent.change(screen.getByLabelText("ابحث بالاسم أو اسم المستخدم لإضافة أعضاء"), {
      target: { value: "fa" },
    });
    const dialog = screen.getByRole("dialog", { name: "جروب جديد" });
    fireEvent.click(await within(dialog).findByRole("button", { name: /فارس/ }));
    fireEvent.click(screen.getByRole("button", { name: "اعمل الجروب" }));
    expect(await screen.findByText(CHAT_MESSAGES.groupRateLimited)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "اعمل الجروب" }));
    await waitFor(() => expect(createGroup).toHaveBeenCalledTimes(2));
    expect(createGroup.mock.calls[0]?.[2]).toEqual([FARIS]);
    expect(createGroup.mock.calls[0]?.[3]).toBe(createGroup.mock.calls[1]?.[3]);
    expect(await screen.findByText("أهلًا بالفريق")).toBeTruthy();
  });

  it("owner can pin, promote, and must transfer before leaving", async () => {
    const { gateway, raw } = fakeGateway();
    renderApp(gateway);
    fireEvent.click(await screen.findByRole("button", { name: /خلصت المراجعة/ }));
    await screen.findByText("أهلًا بالفريق");
    fireEvent.click(screen.getAllByRole("button", { name: "خيارات الرسالة" })[0] as HTMLElement);
    fireEvent.click(await screen.findByRole("menuitem", { name: "تثبيت الرسالة" }));
    await waitFor(() => expect(raw.pinGroupMessage).toHaveBeenCalledWith(GROUP, "g1"));

    fireEvent.click(screen.getByRole("button", { name: "معلومات الجروب" }));
    const info = await screen.findByRole("complementary", { name: "معلومات الجروب" });
    expect(within(info).getByText("مالك")).toBeTruthy();
    expect(within(info).getByText("مشرف")).toBeTruthy();
    fireEvent.click(within(info).getByRole("button", { name: "خيارات فارس" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "خليه مشرف" }));
    await waitFor(() => expect(raw.setGroupMemberRole).toHaveBeenCalledWith(GROUP, FARIS, "admin"));

    fireEvent.click(within(info).getByRole("button", { name: "الخروج من الجروب" }));
    expect(await screen.findByRole("heading", { name: "نقل ملكية الجروب" })).toBeTruthy();
    expect(screen.getByText(/لازم ينقل الملكية قبل ما يخرج/)).toBeTruthy();
    expect(raw.leaveGroup).not.toHaveBeenCalled();
  });

  it("a plain member gets no pin, add, edit-info, or member actions", async () => {
    const member = groupSummary({ myRole: "member" });
    const { gateway } = fakeGateway({
      listConversationsV2: vi.fn(async () => ({ direct: [], groups: [member] })),
      getGroup: vi.fn(async () => ({
        conversationId: GROUP,
        title: member.title,
        description: "",
        createdBy: SALMA,
        createdAt: "2026-12-13T09:00:00+00:00",
        updatedAt: "2026-12-13T09:00:00+00:00",
        memberCount: 3,
        memberLimit: 64,
        myRole: "member",
        muted: false,
        archived: false,
        unreadCount: 0,
        lastMessageId: "g2",
        lastActivityAt: member.lastActivityAt,
      })),
    });
    renderApp(gateway);
    fireEvent.click(await screen.findByRole("button", { name: /خلصت المراجعة/ }));
    await screen.findByText("أهلًا بالفريق");
    fireEvent.click(screen.getAllByRole("button", { name: "خيارات الرسالة" })[0] as HTMLElement);
    expect(await screen.findByRole("menuitem", { name: "رد" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "تثبيت الرسالة" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "اقفل القائمة" }));
    fireEvent.click(screen.getByRole("button", { name: "معلومات الجروب" }));
    const info = await screen.findByRole("complementary", { name: "معلومات الجروب" });
    expect(within(info).queryByRole("button", { name: /ضيف أعضاء/ })).toBeNull();
    expect(within(info).queryByRole("button", { name: "تعديل الاسم والوصف" })).toBeNull();
    expect(within(info).queryByRole("button", { name: /خيارات/ })).toBeNull();
    expect(within(info).getByRole("button", { name: "الخروج من الجروب" })).toBeTruthy();
  });

  it("sends a quoted reply and surfaces a server owner_must_transfer as the picker", async () => {
    const { gateway, raw } = fakeGateway({
      leaveGroup: vi.fn(async () => {
        throw new ChatError("owner-must-transfer", CHAT_MESSAGES.ownerMustTransfer);
      }),
      getGroup: vi.fn(async () => ({
        conversationId: GROUP,
        title: "فريق الشغل",
        description: "",
        createdBy: ME,
        createdAt: "2026-12-13T09:00:00+00:00",
        updatedAt: "2026-12-13T09:00:00+00:00",
        memberCount: 1,
        memberLimit: 64,
        myRole: "owner",
        muted: false,
        archived: false,
        unreadCount: 0,
        lastMessageId: "g2",
        lastActivityAt: "2026-12-13T11:00:00+00:00",
      })),
    });
    renderApp(gateway);
    fireEvent.click(await screen.findByRole("button", { name: /خلصت المراجعة/ }));
    await screen.findByText("أهلًا بالفريق");
    fireEvent.click(screen.getAllByRole("button", { name: "خيارات الرسالة" })[0] as HTMLElement);
    fireEvent.click(await screen.findByRole("menuitem", { name: "رد" }));
    fireEvent.change(screen.getByLabelText("رسالتك للجروب"), { target: { value: "ردي" } });
    fireEvent.click(screen.getByRole("button", { name: "ابعت" }));
    await waitFor(() =>
      expect(raw.sendGroupMessage).toHaveBeenCalledWith(GROUP, expect.any(String), "ردي", "g1"),
    );

    fireEvent.click(screen.getByRole("button", { name: "معلومات الجروب" }));
    const info = await screen.findByRole("complementary", { name: "معلومات الجروب" });
    fireEvent.click(within(info).getByRole("button", { name: "الخروج من الجروب" }));
    fireEvent.click(await screen.findByRole("button", { name: "أيوه، اخرج" }));
    expect(await screen.findByRole("heading", { name: "نقل ملكية الجروب" })).toBeTruthy();
  });

  it("refetches the group when its channel subscribes, covering the join gap", async () => {
    const { gateway, raw, handlers } = fakeGateway();
    renderApp(gateway);
    fireEvent.click(await screen.findByRole("button", { name: /خلصت المراجعة/ }));
    await screen.findByText("أهلًا بالفريق");
    await waitFor(() => expect(raw.getGroupReadSummary).toHaveBeenCalled());
    const pagesBefore = raw.getGroupMessages.mock.calls.length;

    act(() => handlers.conversationStatus?.("SUBSCRIBED"));
    await waitFor(() => expect(raw.getGroupMessages.mock.calls.length).toBe(pagesBefore + 1), {
      timeout: 3000,
    });
  });
});
