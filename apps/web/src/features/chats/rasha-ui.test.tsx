import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatGateway } from "./chat-gateway";
import { ContactsPanel, PrivacySettings, UnifiedSearch } from "./rasha-ui";

// Fabricated people and reserved fictional 555 numbers only.
const ME = "11111111-1111-4111-8111-111111111111";
const SALMA = "22222222-2222-4222-8222-222222222222";
const CONVERSATION = "33333333-3333-4333-8333-333333333333";

function gateway(overrides: Record<string, unknown> = {}) {
  return {
    getDiscoverableByPhone: vi.fn(async () => null),
    setDiscoverableByPhone: vi.fn(async () => null),
    listBlockedProfiles: vi.fn(async () => null),
    unblockUser: vi.fn(async () => {}),
    searchPeople: vi.fn(async () => ({ mode: "v2", profiles: [] })),
    searchMyConversations: vi.fn(async () => []),
    searchMessagesWithContext: vi.fn(async () => ({ context: true, results: [] })),
    matchPhoneContacts: vi.fn(async () => []),
    ...overrides,
  } as unknown as ChatGateway;
}

function search(gw: ChatGateway, aSupported = true, picker?: never) {
  const onStartPerson = vi.fn();
  render(
    <UnifiedSearch
      gateway={gw}
      userId={ME}
      aSupported={aSupported}
      initialTab="people"
      onClose={vi.fn()}
      onStartPerson={onStartPerson}
      onOpenConversation={vi.fn()}
      onOpenMessage={vi.fn()}
      loadedName={() => undefined}
      startingUserId={null}
      picker={picker}
    />,
  );
  return { onStartPerson };
}

beforeEach(() => localStorage.clear());

describe("unified search", () => {
  it("searches Arabic people, then only the active tab, with exact highlighting", async () => {
    const gw = gateway({
      searchPeople: vi.fn(async () => ({
        mode: "v2",
        profiles: [{ userId: SALMA, username: "salma", displayName: "سلمى محمد" }],
      })),
      searchMyConversations: vi.fn(async () => [
        {
          conversationId: CONVERSATION,
          kind: "group",
          otherUserId: null,
          otherUsername: null,
          otherDisplayName: null,
          groupTitle: "فريق سلمى",
          groupDescription: "",
          groupMemberCount: 3,
          myRole: "member",
          muted: false,
          archived: false,
          pinnedAt: null,
          unreadCount: 0,
          lastActivityAt: "2026-12-13T10:00:00+00:00",
        },
      ]),
      searchMessagesWithContext: vi.fn(async () => ({
        context: true,
        results: [
          {
            conversationId: CONVERSATION,
            kind: "direct",
            otherUserId: SALMA,
            otherUsername: "salma",
            otherDisplayName: "سلمى",
            groupTitle: null,
            messageId: "m1",
            senderId: SALMA,
            senderUsername: "salma",
            senderDisplayName: "سلمى",
            body: "قابلني عند سلمى بكرة",
            createdAt: "2026-12-13T10:00:00+00:00",
          },
        ],
      })),
    });
    search(gw);
    fireEvent.change(screen.getByLabelText("دوّر في MesUp"), { target: { value: "سلمى" } });
    expect(await screen.findByText(/محمد/)).toBeTruthy();
    expect(gw.searchPeople).toHaveBeenCalledWith("سلمى");
    expect(gw.searchMyConversations).not.toHaveBeenCalled();
    expect(document.querySelector("mark")?.textContent).toBe("سلمى");
    // Recents are the typed query only, on this device.
    expect(localStorage.getItem(`mesup-recents-${ME}`)).toContain("سلمى");

    fireEvent.click(screen.getByRole("tab", { name: "المحادثات" }));
    expect(await screen.findByText(/فريق/)).toBeTruthy();
    expect(gw.searchMessagesWithContext).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("tab", { name: "الرسائل" }));
    expect(await screen.findByText(/قابلني/)).toBeTruthy();
    expect(screen.getByText(/زي ما هو مكتوب بالظبط/)).toBeTruthy();
  });

  it("without Migration A: no conversations tab, honest legacy copy, no contacts", async () => {
    const gw = gateway({
      searchPeople: vi.fn(async () => ({
        mode: "legacy-username",
        profiles: [{ userId: SALMA, username: "salma", displayName: "سلمى" }],
      })),
    });
    search(gw, false);
    expect(screen.queryByRole("tab", { name: "المحادثات" })).toBeNull();
    expect(screen.getByText(/البحث بالعربي لسه مش جاهز/)).toBeTruthy();
    await waitFor(() => expect(gw.getDiscoverableByPhone).toHaveBeenCalled());
    expect(screen.queryByText("جهات اتصال الهاتف")).toBeNull();
    fireEvent.change(screen.getByLabelText("دوّر في MesUp"), { target: { value: "sa" } });
    expect(await screen.findByText(/بحث باسم المستخدم بس/)).toBeTruthy();
  });

  it("with B but an unsupported browser, explains instead of a dead button", async () => {
    const gw = gateway({ getDiscoverableByPhone: vi.fn(async () => false) });
    search(gw, true, {
      supported: () => false,
      pick: vi.fn(async () => ({ status: "unsupported" })),
    } as never);
    expect(await screen.findByText(/المتصفح ده ما بيسمحش/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "اختار من جهات اتصالي" })).toBeNull();
  });
});

describe("phone contacts", () => {
  it("matches a picked batch by position, stores and shows no number", async () => {
    const onStartPerson = vi.fn();
    const gw = gateway({
      matchPhoneContacts: vi.fn(async () => [
        { matchedIndex: 1, userId: SALMA, username: "salma", displayName: "سلمى" },
      ]),
    });
    render(
      <ContactsPanel
        gateway={gw}
        onStartPerson={onStartPerson}
        picker={{
          supported: () => true,
          pick: async () => ({
            status: "picked",
            contacts: [
              { name: "سلمى الشغل", telephones: ["+1 202 555 0150"] },
              { name: "حد تاني", telephones: ["+1 202 555 0151"] },
              { name: "رقم ناقص", telephones: ["123"] },
            ],
          }),
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "اختار من جهات اتصالي" }));
    expect(await screen.findByText("سلمى الشغل")).toBeTruthy();
    expect(screen.getByText("حد تاني")).toBeTruthy();
    expect(screen.getByText(/ما اتقريتش بأمان/)).toBeTruthy();
    expect(document.body.textContent).not.toContain("555");
    expect(localStorage.length).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: /سلمى الشغل/ }));
    expect(onStartPerson).toHaveBeenCalledWith({
      userId: SALMA,
      username: "salma",
      displayName: "سلمى",
    });
  });

  it("cancel is calm and the first-50 cap is labelled", async () => {
    const pick = vi
      .fn()
      .mockResolvedValueOnce({ status: "cancelled" })
      .mockResolvedValue({
        status: "picked",
        contacts: Array.from({ length: 51 }, (_, i) => ({
          name: `جهة ${i}`,
          telephones: [`+12025550${100 + i}`],
        })),
      });
    const gw = gateway();
    render(
      <ContactsPanel
        gateway={gw}
        onStartPerson={vi.fn()}
        picker={{ supported: () => true, pick }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "اختار من جهات اتصالي" }));
    expect(await screen.findByText(/ما اتبعتش أي حاجة/)).toBeTruthy();
    expect(gw.matchPhoneContacts).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "اختار من جهات اتصالي" }));
    expect(await screen.findByText(/اتفحص أول 50 بس/)).toBeTruthy();
    expect((gw.matchPhoneContacts as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toHaveLength(50);
    expect(localStorage.length).toBe(0);
  });
});

describe("privacy settings", () => {
  it("renders no toggle or blocked section without the migrations", async () => {
    const gw = gateway();
    render(<PrivacySettings gateway={gw} userId={ME} showToast={vi.fn()} onUnblocked={vi.fn()} />);
    await waitFor(() => expect(gw.listBlockedProfiles).toHaveBeenCalled());
    expect(screen.getByText(/مش بيظهر لحد أبدًا/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /يلاقوني/ })).toBeNull();
    expect(screen.queryByText("المحظورين")).toBeNull();
  });

  it("toggles discoverability from its real default and unblocks", async () => {
    const gw = gateway({
      getDiscoverableByPhone: vi.fn(async () => false),
      setDiscoverableByPhone: vi.fn(async (_id: string, value: boolean) => value),
      listBlockedProfiles: vi.fn(async () => [
        {
          userId: SALMA,
          username: "salma",
          displayName: "سلمى",
          blockedAt: "2026-12-13T10:00:00+00:00",
        },
      ]),
    });
    const onUnblocked = vi.fn();
    render(
      <PrivacySettings gateway={gw} userId={ME} showToast={vi.fn()} onUnblocked={onUnblocked} />,
    );
    const toggle = await screen.findByRole("button", { name: /يلاقوني/ });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(toggle);
    await waitFor(() => expect(gw.setDiscoverableByPhone).toHaveBeenCalledWith(ME, true));
    fireEvent.click(await screen.findByRole("button", { name: "إلغاء الحظر" }));
    await waitFor(() => expect(onUnblocked).toHaveBeenCalledWith(SALMA));
  });
});
