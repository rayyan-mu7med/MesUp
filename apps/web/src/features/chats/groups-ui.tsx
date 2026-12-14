import type { LucideIcon } from "lucide-react";
import {
  Fragment,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { LinkedText } from "../../components/LinkedText";
import {
  CHAT_MESSAGES,
  ChatError,
  type ChatGateway,
  type ConversationFlags,
  GROUP_ADD_BATCH_MAX,
  GROUP_DESCRIPTION_MAX,
  GROUP_MEMBER_LIMIT,
  GROUP_TITLE_MAX,
  type GroupDetails,
  type GroupMember,
  type GroupMessage,
  type GroupPinnedMessage,
  type GroupReadSummary,
  type GroupRole,
  type GroupSummary,
  MESSAGE_MAX_LENGTH,
  MESSAGE_PAGE_SIZE,
  type Profile,
  REACTION_EMOJIS,
  type ReactionEmoji,
  type TypingChannel,
} from "./chat-gateway";
import {
  Avatar,
  dayKey,
  dayLabel,
  EMOJIS,
  errorMessage,
  formatListTime,
  ICONS,
  Icon,
  menuPoint,
  MessageMeta,
  readJson,
  writeJson,
} from "./chat-shared";
import { ScopedMessageSearch } from "./rasha-ui";

/**
 * Small text groups (at most 64 active members), rendered only when the
 * gateway's one feature detection proved list_conversations_v2 exists.
 *
 * Honest to the schema in 20261213190000_small_groups.sql: text only (no
 * mic, no paperclip, no fake buttons), roles owner/admin/member with the
 * server's exact powers, a member who joins sees the whole history and
 * the add screens say so, read state is a count for the last message only
 * (no per-message ticks in a group, because no such receipt exists), and
 * reactions are counts plus my own. Realtime is the tab's one connection:
 * the open conversation's INSERT signal, the inbox signal the parent
 * already holds, and the same ephemeral typing broadcast as direct.
 * No polling, zero Worker requests, no encryption claim.
 */

const EDIT_WINDOW_MS = 15 * 60 * 1000;
const DELETE_WINDOW_MS = 2 * 24 * 60 * 60 * 1000;

export const GROUP_ROLE_LABELS: Record<GroupRole, string> = {
  owner: "مالك",
  admin: "مشرف",
  member: "عضو",
};

export function memberCountLabel(count: number): string {
  if (count === 1) return "عضو واحد";
  if (count === 2) return "عضوان";
  if (count >= 3 && count <= 10) return `${count} أعضاء`;
  return `${count} عضوًا`;
}

/** Stable sender colour slot (CSS owns the light/dark values). */
export function senderColorSlot(username: string): number {
  let hash = 0;
  for (const ch of username) hash = (hash * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
  return hash % 8;
}

function menuItem(icon: LucideIcon, label: string, onClick: () => void, danger = false) {
  return (
    <button
      key={label}
      type="button"
      role="menuitem"
      className={danger ? "chat-pop__item chat-pop__item--danger" : "chat-pop__item"}
      onClick={onClick}
    >
      <Icon icon={icon} size={20} />
      <span>{label}</span>
    </button>
  );
}

/* ---------------------------------------------------------- list row */

export function GroupListRow({
  item,
  userId,
  selected,
  onOpen,
  onMenu,
}: {
  item: GroupSummary;
  userId: string;
  selected: boolean;
  onOpen: () => void;
  onMenu: (event: ReactMouseEvent) => void;
}) {
  const draft = selected
    ? ""
    : (readJson<Record<string, string>>(`mesup-group-drafts-${userId}`, {})[item.conversationId] ??
      "");
  return (
    <li className="chat-list__wrap">
      <button
        className={`chat-list__item${selected ? " chat-list__item--on" : ""}`}
        type="button"
        aria-current={selected ? "true" : undefined}
        onClick={onOpen}
        onContextMenu={onMenu}
      >
        <span className="group-avatar">
          <Avatar name={item.title} username={item.conversationId} />
          <span className="group-avatar__badge" aria-hidden="true">
            <Icon icon={ICONS.users} size={12} width={2.4} />
          </span>
        </span>
        <span className="chat-list__text">
          <span className="chat-list__row">
            <span
              className={`chat-list__name${item.unreadCount ? " chat-list__name--unread" : ""}`}
            >
              {item.title}
            </span>
            <time
              className={
                item.unreadCount > 0 && !item.muted
                  ? "chat-list__time chat-list__time--unread"
                  : "chat-list__time"
              }
              dateTime={item.lastActivityAt}
            >
              {formatListTime(item.lastActivityAt)}
            </time>
          </span>
          <span className="chat-list__row">
            <span className="chat-list__preview">
              {draft.trim() ? (
                <>
                  <span className="chat-list__draft">مسودة: </span>
                  {draft}
                </>
              ) : item.lastMessageBody ? (
                <span className={item.unreadCount ? "chat-list__preview--unread" : undefined}>
                  {item.lastMessageSenderId === userId
                    ? "إنت: "
                    : item.lastMessageSenderDisplayName
                      ? `${item.lastMessageSenderDisplayName}: `
                      : ""}
                  {item.lastMessageBody}
                </span>
              ) : item.lastMessageId ? (
                <span className="chat-list__deleted">
                  <Icon icon={ICONS.block} size={14} /> رسالة محذوفة
                </span>
              ) : (
                `جروب · ${memberCountLabel(item.memberCount)}، لسه مفيش رسائل`
              )}
            </span>
            <span className="chat-list__flags">
              {item.pinnedAt ? (
                <span className="rasha-pin-mark" title="مثبتة فوق">
                  <Icon icon={ICONS.pin} size={15} />
                  <span className="chat-visually-hidden">مثبتة فوق</span>
                </span>
              ) : null}
              {item.muted ? (
                <span className="chat-list__muted" title="مكتوم">
                  <Icon icon={ICONS.bellOff} size={16} />
                  <span className="chat-visually-hidden">مكتوم</span>
                </span>
              ) : null}
              {item.unreadCount > 0 ? (
                <span className={`chat-badge${item.muted ? " chat-badge--muted" : ""}`}>
                  <span aria-hidden="true">{item.unreadCount > 99 ? "99+" : item.unreadCount}</span>
                  <span className="chat-visually-hidden">{item.unreadCount} رسالة غير مقروءة</span>
                </span>
              ) : null}
            </span>
          </span>
        </span>
      </button>
      <button
        type="button"
        className="chat-list__menu"
        aria-label={`خيارات جروب ${item.title}`}
        aria-haspopup="menu"
        onClick={onMenu}
      >
        <Icon icon={ICONS.chevron} size={18} />
      </button>
    </li>
  );
}

/* ------------------------------------------------------ profile picker */

/**
 * Pick existing profiles through the same username search as a new direct
 * chat. The RPC already hides blocks in both directions; there are no
 * invite links and no discovery, so a name that does not come up simply
 * does not come up.
 */
function ProfilePicker({
  gateway,
  selected,
  onSelected,
  excludeIds,
  max,
  maxNote,
}: {
  gateway: ChatGateway;
  selected: Profile[];
  onSelected: (next: Profile[]) => void;
  excludeIds: string[];
  max: number;
  maxNote: string;
}) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Profile[]>([]);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [legacy, setLegacy] = useState(false);
  const sequence = useRef(0);

  // The same people search as everywhere: Arabic/partial when Migration
  // A answers, honest legacy username search when it does not. The
  // query goes as typed, never lowercased.
  useEffect(() => {
    sequence.current += 1;
    const mine = sequence.current;
    setError(null);
    if (query.trim().length < 2) {
      setResults([]);
      setSearching(false);
      return;
    }
    setSearching(true);
    const timer = setTimeout(() => {
      gateway
        .searchPeople(query.trim())
        .then((found) => {
          if (mine === sequence.current) {
            setResults(found.profiles);
            setLegacy(found.mode === "legacy-username");
          }
        })
        .catch((caught: unknown) => {
          if (mine === sequence.current) setError(errorMessage(caught));
        })
        .finally(() => {
          if (mine === sequence.current) setSearching(false);
        });
    }, 300);
    return () => clearTimeout(timer);
  }, [gateway, query]);

  const full = selected.length >= max;
  const visible = results.filter(
    (person) =>
      !excludeIds.includes(person.userId) &&
      !selected.some((item) => item.userId === person.userId),
  );

  return (
    <div className="group-picker">
      <label className="chat-search">
        <span className="chat-search__icon">
          <Icon icon={ICONS.search} size={18} />
        </span>
        <span className="chat-visually-hidden">ابحث بالاسم أو اسم المستخدم لإضافة أعضاء</span>
        <input
          className="chat-search__input"
          aria-label="ابحث بالاسم أو اسم المستخدم لإضافة أعضاء"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          maxLength={60}
          placeholder="دوّر بالاسم أو اسم المستخدم"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </label>
      <p className="group-picker__count" role="status">
        {selected.length ? `اخترت ${selected.length} · ` : ""}
        {maxNote}
      </p>
      {error ? (
        <p className="auth-alert auth-alert--error" role="alert">
          {error}
        </p>
      ) : null}
      {selected.length ? (
        <ul className="group-picker__chosen">
          {selected.map((person) => (
            <li key={person.userId}>
              <Avatar name={person.displayName} username={person.username} size="sm" />
              <span>{person.displayName}</span>
              <button
                type="button"
                aria-label={`شيل ${person.displayName} من الاختيار`}
                onClick={() => onSelected(selected.filter((item) => item.userId !== person.userId))}
              >
                <Icon icon={ICONS.x} size={15} />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {query.trim() && query.trim().length < 2 ? (
        <p className="group-picker__hint">اكتب حرفين على الأقل.</p>
      ) : searching ? (
        <p className="group-picker__hint" role="status">
          بندوّر…
        </p>
      ) : query.trim() && visible.length === 0 && !error ? (
        <p className="group-picker__hint">مفيش حد متاح بالكلام ده.</p>
      ) : visible.length ? (
        <ul className="chat-result-list group-picker__results">
          {visible.map((person) => (
            <li key={person.userId}>
              <button
                type="button"
                className="chat-result"
                disabled={full}
                onClick={() => onSelected([...selected, person])}
              >
                <Avatar name={person.displayName} username={person.username} />
                <span className="chat-result__text">
                  <span className="chat-result__row">
                    <strong>{person.displayName}</strong>
                  </span>
                  <span dir="ltr" className="chat-result__body chat-username">
                    @{person.username}
                  </span>
                </span>
                <Icon icon={ICONS.userPlus} size={19} />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {legacy && query.trim().length >= 2 ? (
        <p className="group-picker__hint">البحث بالعربي لسه مش جاهز، فده بحث باسم المستخدم بس.</p>
      ) : null}
      {full ? <p className="group-picker__hint">وصلت لآخر عدد في الخطوة دي.</p> : null}
    </div>
  );
}

/* ------------------------------------------------------- create group */

export function CreateGroupDialog({
  gateway,
  userId,
  onClose,
  onCreated,
}: {
  gateway: ChatGateway;
  userId: string;
  onClose: () => void;
  onCreated: (conversationId: string) => void;
}) {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [members, setMembers] = useState<Profile[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One idempotency key for this dialog: a double tap or a retry after a
  // lost answer returns the same group, never a twin.
  const requestId = useRef(crypto.randomUUID());
  const titleTooLong = [...title.trim()].length > GROUP_TITLE_MAX;

  const create = () => {
    if (busy || !title.trim() || titleTooLong) return;
    setBusy(true);
    setError(null);
    gateway
      .createGroup(
        title,
        description,
        members.map((person) => person.userId),
        requestId.current,
      )
      .then(onCreated)
      .catch((caught: unknown) => setError(errorMessage(caught)))
      .finally(() => setBusy(false));
  };

  return (
    <div className="chat-dialog-backdrop">
      <div
        className="chat-dialog chat-sheet group-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="mesup-create-group-title"
      >
        <div className="chat-sheet__head">
          <h2 id="mesup-create-group-title">جروب جديد</h2>
          <button
            type="button"
            className="chat-icon-button"
            aria-label="اقفل إنشاء الجروب"
            onClick={onClose}
          >
            <Icon icon={ICONS.x} size={20} />
          </button>
        </div>
        <div className="group-dialog__scroll">
          <div className="group-dialog__identity">
            <Avatar name={title.trim() || "جروب"} username={requestId.current} size="lg" />
            <p>
              جروب نصي لحد {GROUP_MEMBER_LIMIT} عضوًا شامل إنت. الوسائط والمكالمات مش في الجروبات
              دلوقتي.
            </p>
          </div>
          <label className="group-field">
            <span>اسم الجروب</span>
            <input
              aria-label="اسم الجروب"
              // biome-ignore lint/a11y/noAutofocus: the dialog was summoned to type in
              autoFocus
              maxLength={GROUP_TITLE_MAX + 20}
              placeholder="مثلًا: فريق الشغل"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
            />
            <small className={titleTooLong ? "group-field__over" : undefined}>
              {[...title.trim()].length} من {GROUP_TITLE_MAX} حرفًا
            </small>
          </label>
          <label className="group-field">
            <span>الوصف (اختياري)</span>
            <textarea
              aria-label="وصف الجروب"
              rows={2}
              maxLength={GROUP_DESCRIPTION_MAX}
              placeholder="الجروب ده عشان إيه؟"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
            />
            <small>
              {[...description.trim()].length} من {GROUP_DESCRIPTION_MAX} حرفًا
            </small>
          </label>
          <h3 className="group-dialog__section">الأعضاء</h3>
          <ProfilePicker
            gateway={gateway}
            selected={members}
            onSelected={setMembers}
            excludeIds={[userId]}
            max={GROUP_MEMBER_LIMIT - 1}
            maxNote={`تقدر تختار لحد ${GROUP_MEMBER_LIMIT - 1}، وإنت المالك`}
          />
          <p className="group-note">
            <Icon icon={ICONS.info} size={16} />
            <span>
              أي حد يتضاف للجروب بعد كده هيشوف تاريخه كله، بما فيه الرسائل اللي قبل انضمامه. مفيش
              روابط دعوة؛ الإضافة باسم المستخدم بس.
            </span>
          </p>
          {error ? (
            <p className="auth-alert auth-alert--error" role="alert">
              {error}
            </p>
          ) : null}
        </div>
        <div className="chat-dialog__actions">
          <button className="button button--quiet" type="button" disabled={busy} onClick={onClose}>
            إلغاء
          </button>
          <button
            className="button button--primary"
            type="button"
            disabled={busy || !title.trim() || titleTooLong}
            onClick={create}
          >
            {busy ? "بنعمل الجروب…" : "اعمل الجروب"}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------- group chat */

interface PendingGroupMessage {
  clientMessageId: string;
  body: string;
  createdAt: string;
  status: "sending" | "failed";
  error: string | null;
  replyTo: { id: string; senderDisplayName: string; body: string } | null;
}

type GroupMenu =
  | { kind: "message"; message: GroupMessage; x: number; y: number }
  | { kind: "member"; member: GroupMember; x: number; y: number }
  | { kind: "header"; x: number; y: number };

type GroupDialog =
  | { kind: "edit-info" }
  | { kind: "add-members" }
  | { kind: "transfer" }
  | { kind: "leave" }
  | { kind: "remove"; member: GroupMember }
  | { kind: "delete"; message: GroupMessage }
  | { kind: "edit-message"; message: GroupMessage; body: string };

export interface GroupChatProps {
  userId: string;
  profile: Profile;
  gateway: ChatGateway;
  summary: GroupSummary;
  initialUnread: number;
  /** Message to jump to once the first page lands (search / starred). */
  jumpMessageId: string | null;
  /** Bumped by the parent's inbox signal for this open group. */
  refreshSignal: number;
  infoOpen: boolean;
  onInfoOpen: (open: boolean) => void;
  onBack: () => void;
  onChanged: () => void;
  onLeft: () => void;
  showToast: (text: string) => void;
  onRealtimeStatus: (status: string) => void;
}

export function GroupChat({
  userId,
  profile,
  gateway,
  summary,
  initialUnread,
  jumpMessageId,
  refreshSignal,
  infoOpen,
  onInfoOpen,
  onBack,
  onChanged,
  onLeft,
  showToast,
  onRealtimeStatus,
}: GroupChatProps) {
  const conversationId = summary.conversationId;
  const [details, setDetails] = useState<GroupDetails | null>(null);
  const [members, setMembers] = useState<GroupMember[]>([]);
  const [messages, setMessages] = useState<GroupMessage[]>([]);
  const [pinned, setPinned] = useState<GroupPinnedMessage | null>(null);
  const [readSummary, setReadSummary] = useState<GroupReadSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [gone, setGone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hasOlder, setHasOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [pending, setPending] = useState<PendingGroupMessage[]>([]);
  const [replyTo, setReplyTo] = useState<GroupMessage | null>(null);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [menu, setMenu] = useState<GroupMenu | null>(null);
  const [dialog, setDialog] = useState<GroupDialog | null>(null);
  const [busy, setBusy] = useState(false);
  const [typingIds, setTypingIds] = useState<string[]>([]);
  const [unreadDividerId, setUnreadDividerId] = useState<string | null>(null);
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const [showDown, setShowDown] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const draftsKey = `mesup-group-drafts-${userId}`;
  const [draft, setDraftState] = useState(
    () => readJson<Record<string, string>>(draftsKey, {})[conversationId] ?? "",
  );
  const setDraft = useCallback(
    (value: string) => {
      setDraftState(value);
      const all = readJson<Record<string, string>>(draftsKey, {});
      if (value) all[conversationId] = value;
      else delete all[conversationId];
      writeJson(draftsKey, all);
    },
    [conversationId, draftsKey],
  );

  const pane = useRef<HTMLDivElement | null>(null);
  const draftInput = useRef<HTMLTextAreaElement | null>(null);
  const stick = useRef(true);
  const sequence = useRef(0);
  const unreadSnapshot = useRef(initialUnread);
  const jumped = useRef(false);
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const typingChannel = useRef<TypingChannel | null>(null);
  const typingTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const membersRef = useRef<GroupMember[]>([]);
  membersRef.current = members;
  const touchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const myRole: GroupRole = details?.myRole ?? summary.myRole;
  const canModerate = myRole === "owner" || myRole === "admin";
  const title = details?.title ?? summary.title;
  const memberCount = details?.memberCount ?? summary.memberCount;

  const scrollToBottom = useCallback((smooth: boolean) => {
    const el = pane.current;
    if (!el) return;
    if (typeof el.scrollTo === "function") {
      el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
    } else {
      el.scrollTop = el.scrollHeight;
    }
  }, []);

  const jumpTo = useCallback((messageId: string): boolean => {
    const el = document.getElementById(`mesup-group-msg-${messageId}`);
    if (!el) return false;
    stick.current = false;
    if (typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "center", behavior: "smooth" });
    }
    setHighlightId(messageId);
    setTimeout(() => setHighlightId(null), 2200);
    return true;
  }, []);

  /**
   * One bounded answer to any signal: group, members (at most 64), the
   * newest 40 messages, the pin, then mark-read and the read counts, so
   * the summary never lags my own pointer. Older pages already loaded
   * stay, but the fresh page is the authority inside its range — a
   * message hidden or tombstoned elsewhere cannot resurrect.
   */
  const load = useCallback(async () => {
    sequence.current += 1;
    const mine = sequence.current;
    const current = () => mine === sequence.current;
    try {
      const [group, memberList, page, pin] = await Promise.all([
        gateway.getGroup(conversationId),
        gateway.listGroupMembers(conversationId),
        gateway.getGroupMessages(conversationId),
        gateway.getGroupPinnedMessage(conversationId).catch(() => undefined),
      ]);
      if (!current()) return;
      if (!group) {
        // Removed, or the group is simply not mine any more: say so and
        // let the list catch up, never render a stale history.
        setGone(true);
        setLoading(false);
        onChanged();
        return;
      }
      setDetails(group);
      setMembers(memberList);
      if (pin !== undefined) setPinned(pin);
      if (unreadSnapshot.current > 0) {
        const incoming = page.filter((message) => message.senderId !== userId);
        setUnreadDividerId(incoming[incoming.length - unreadSnapshot.current]?.id ?? null);
        unreadSnapshot.current = 0;
      }
      setMessages((previous) => {
        const oldest = page[0];
        if (!oldest) return page;
        const older = previous.filter(
          (message) =>
            !page.some((item) => item.id === message.id) &&
            (message.createdAt < oldest.createdAt ||
              (message.createdAt === oldest.createdAt && message.id < oldest.id)),
        );
        return [...older, ...page];
      });
      setHasOlder(page.length === MESSAGE_PAGE_SIZE);
      setError(null);
      setLoading(false);
      if (jumpMessageId && !jumped.current) {
        jumped.current = true;
        if (page.some((message) => message.id === jumpMessageId)) {
          stick.current = false;
          requestAnimationFrame(() => requestAnimationFrame(() => jumpTo(jumpMessageId)));
        } else {
          showToast("الرسالة أقدم من اللي اتحمّل دلوقتي. دوس «رسائل أقدم» عشان توصلها.");
        }
      }
      const latest = page[page.length - 1];
      if (latest) {
        try {
          await gateway.markRead(conversationId, latest.id);
        } catch {
          // Reading still works; the badge catches up on the next open.
        }
      }
      const counts = await gateway.getGroupReadSummary(conversationId).catch(() => undefined);
      if (current() && counts !== undefined) setReadSummary(counts);
    } catch (caught) {
      if (current()) {
        setError(errorMessage(caught));
        setLoading(false);
      }
    }
  }, [gateway, conversationId, userId, jumpMessageId, jumpTo, onChanged, showToast]);

  useEffect(() => {
    void load();
  }, [load]);

  const scheduleRefresh = useCallback(() => {
    if (refreshTimer.current) clearTimeout(refreshTimer.current);
    refreshTimer.current = setTimeout(() => void load(), 150);
  }, [load]);

  // The parent's inbox signal (edits, reactions, pins, membership) and
  // this conversation's INSERT signal both answer with the same bounded
  // refetch; a wire payload is never rendered.
  const firstSignal = useRef(true);
  useEffect(() => {
    if (firstSignal.current) {
      firstSignal.current = false;
      return;
    }
    if (refreshSignal > 0) scheduleRefresh();
  }, [refreshSignal, scheduleRefresh]);

  useEffect(() => {
    let live = true;
    const unsubscribe = gateway.subscribeConversation(
      conversationId,
      (signal) => {
        if (!live) return;
        if (signal.senderId && signal.senderId !== userId) {
          setTypingIds((previous) => previous.filter((id) => id !== signal.senderId));
        }
        scheduleRefresh();
      },
      (status) => {
        if (!live) return;
        onRealtimeStatus(status);
        // Cover anything sent between the group fetch and this join, or
        // during a drop and rejoin, that no event ever announced.
        if (status === "SUBSCRIBED") scheduleRefresh();
      },
    );
    return () => {
      live = false;
      unsubscribe();
    };
  }, [gateway, conversationId, userId, scheduleRefresh, onRealtimeStatus]);

  // Typing: ids only on the wire, names resolved from the member list, so
  // a non-member id shows nothing and a name cannot be spoofed.
  useEffect(() => {
    const timers = typingTimers.current;
    const channel = gateway.subscribeGroupTyping(conversationId, userId, (typingId, typing) => {
      if (!membersRef.current.some((member) => member.userId === typingId)) return;
      const old = timers.get(typingId);
      if (old) clearTimeout(old);
      if (typing) {
        setTypingIds((previous) =>
          previous.includes(typingId) ? previous : [...previous, typingId],
        );
        timers.set(
          typingId,
          setTimeout(
            () => setTypingIds((previous) => previous.filter((id) => id !== typingId)),
            3800,
          ),
        );
      } else {
        timers.delete(typingId);
        setTypingIds((previous) => previous.filter((id) => id !== typingId));
      }
    });
    typingChannel.current = channel;
    return () => {
      channel.cleanup();
      if (typingChannel.current === channel) typingChannel.current = null;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, [gateway, conversationId, userId]);

  useEffect(() => {
    const channel = typingChannel.current;
    if (!channel) return;
    if (!draft.trim()) {
      channel.sendTyping(false);
      return;
    }
    channel.sendTyping(true);
    const idle = setTimeout(() => channel.sendTyping(false), 2600);
    return () => clearTimeout(idle);
  }, [draft]);

  const openPending = useMemo(
    () =>
      pending.filter(
        (item) => !messages.some((message) => message.clientMessageId === item.clientMessageId),
      ),
    [pending, messages],
  );

  useEffect(() => {
    if ((messages.length || openPending.length) && stick.current) scrollToBottom(false);
  }, [messages, openPending, scrollToBottom]);

  useEffect(() => {
    const el = draftInput.current;
    if (!el || draft === undefined) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 24), 132)}px`;
  }, [draft]);

  useEffect(() => {
    if (!menu && !dialog) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenu(null);
        setDialog(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [menu, dialog]);

  const typingNames = typingIds
    .map((id) => members.find((member) => member.userId === id)?.displayName)
    .filter((name): name is string => Boolean(name));
  const typingLabel =
    typingNames.length === 0
      ? null
      : typingNames.length === 1
        ? `${typingNames[0]} بيكتب…`
        : typingNames.length === 2
          ? `${typingNames[0]} و${typingNames[1]} بيكتبوا…`
          : `${typingNames[0]} و${typingNames.length - 1} غيره بيكتبوا…`;

  const openMenu = (
    event: ReactMouseEvent,
    build: (x: number, y: number) => GroupMenu,
    height = 320,
    width = 252,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const fromPointer = event.type === "contextmenu";
    const point = menuPoint(
      fromPointer ? event.clientX : rect.left - width + 42,
      fromPointer ? event.clientY : rect.bottom + 6,
      height,
      width,
    );
    setMenu(build(point.x, point.y));
  };

  const fail = (caught: unknown) => showToast(errorMessage(caught));
  const patch = (id: string, change: (message: GroupMessage) => GroupMessage) =>
    setMessages((previous) => previous.map((item) => (item.id === id ? change(item) : item)));

  const loadOlder = () => {
    const oldest = messages[0];
    if (!oldest || loadingOlder) return;
    setLoadingOlder(true);
    stick.current = false;
    const el = pane.current;
    const beforeHeight = el?.scrollHeight ?? 0;
    const beforeTop = el?.scrollTop ?? 0;
    gateway
      .getGroupMessages(conversationId, { createdAt: oldest.createdAt, id: oldest.id })
      .then((page) => {
        setMessages((previous) => [
          ...page.filter((item) => !previous.some((held) => held.id === item.id)),
          ...previous,
        ]);
        setHasOlder(page.length === MESSAGE_PAGE_SIZE);
        requestAnimationFrame(() => {
          const now = pane.current;
          if (now) now.scrollTop = beforeTop + (now.scrollHeight - beforeHeight);
        });
      })
      .catch(fail)
      .finally(() => setLoadingOlder(false));
  };

  const deliver = (item: PendingGroupMessage) => {
    gateway
      .sendGroupMessage(conversationId, item.clientMessageId, item.body, item.replyTo?.id ?? null)
      .then((sent) => {
        setPending((previous) =>
          previous.filter((entry) => entry.clientMessageId !== item.clientMessageId),
        );
        setMessages((previous) =>
          previous.some((held) => held.id === sent.id)
            ? previous
            : [
                ...previous,
                {
                  id: sent.id,
                  conversationId,
                  senderId: userId,
                  senderUsername: profile.username,
                  senderDisplayName: profile.displayName,
                  senderIsMember: true,
                  clientMessageId: item.clientMessageId,
                  body: sent.body,
                  createdAt: sent.createdAt,
                  editedAt: null,
                  deletedAt: null,
                  replyToMessageId: sent.replyToMessageId,
                  replySenderId: null,
                  replySenderDisplayName: item.replyTo?.senderDisplayName ?? null,
                  replyBody: item.replyTo?.body ?? null,
                  starred: false,
                  reactions: [],
                  myReaction: null,
                },
              ],
        );
        onChanged();
        gateway
          .getGroupReadSummary(conversationId)
          .then(setReadSummary)
          .catch(() => {});
      })
      .catch((caught: unknown) => {
        setPending((previous) =>
          previous.map((entry) =>
            entry.clientMessageId === item.clientMessageId
              ? { ...entry, status: "failed" as const, error: errorMessage(caught) }
              : entry,
          ),
        );
      });
  };

  const send = () => {
    const body = draft.trim();
    if (!body || gone) return;
    const item: PendingGroupMessage = {
      clientMessageId: crypto.randomUUID(),
      body,
      createdAt: new Date().toISOString(),
      status: "sending",
      error: null,
      replyTo: replyTo
        ? {
            id: replyTo.id,
            senderDisplayName: replyTo.senderId === userId ? "إنت" : replyTo.senderDisplayName,
            body: replyTo.body,
          }
        : null,
    };
    stick.current = true;
    setPending((previous) => [...previous, item]);
    setDraft("");
    setReplyTo(null);
    setEmojiOpen(false);
    typingChannel.current?.sendTyping(false);
    deliver(item);
  };

  const react = (message: GroupMessage, emoji: ReactionEmoji) => {
    setMenu(null);
    const removing = message.myReaction === emoji;
    const before = { reactions: message.reactions, myReaction: message.myReaction };
    patch(message.id, (current) => {
      const counts = new Map(current.reactions.map((item) => [item.emoji, item.count]));
      if (current.myReaction) {
        counts.set(current.myReaction, (counts.get(current.myReaction) ?? 1) - 1);
      }
      if (!removing) counts.set(emoji, (counts.get(emoji) ?? 0) + 1);
      return {
        ...current,
        reactions: [...counts]
          .filter(([, count]) => count > 0)
          .map(([itemEmoji, count]) => ({ emoji: itemEmoji, count })),
        myReaction: removing ? null : emoji,
      };
    });
    const request = removing
      ? gateway.removeGroupReaction(conversationId, message.id)
      : gateway.setGroupReaction(conversationId, message.id, emoji);
    request.catch((caught: unknown) => {
      patch(message.id, (current) => ({ ...current, ...before }));
      fail(caught);
    });
  };

  const toggleStar = (message: GroupMessage) => {
    setMenu(null);
    const next = !message.starred;
    gateway
      .setGroupStarred(conversationId, message.id, next)
      .then(() => {
        patch(message.id, (current) => ({ ...current, starred: next }));
        showToast(next ? "اتضافت للمميزة بنجمة" : "اتشالت النجمة");
      })
      .catch(fail);
  };

  const pin = (message: GroupMessage) => {
    setMenu(null);
    gateway
      .pinGroupMessage(conversationId, message.id)
      .then(() => {
        setPinned({
          messageId: message.id,
          senderId: message.senderId,
          senderDisplayName: message.senderDisplayName,
          body: message.body,
          createdAt: message.createdAt,
          pinnedBy: userId,
          pinnedAt: new Date().toISOString(),
        });
        showToast("اتثبتت الرسالة فوق الجروب");
      })
      .catch(fail);
  };

  const unpin = () => {
    setMenu(null);
    gateway
      .unpinGroupMessage(conversationId)
      .then(() => {
        setPinned(null);
        showToast("اتلغى تثبيت الرسالة");
      })
      .catch(fail);
  };

  const copyText = async (body: string) => {
    setMenu(null);
    try {
      await navigator.clipboard.writeText(body);
      showToast("اتنسخت الرسالة");
    } catch {
      showToast("ما قدرناش ننسخ الرسالة");
    }
  };

  const applyFlags = (flags: Partial<ConversationFlags>) => {
    setMenu(null);
    gateway
      .setGroupPreferences(conversationId, flags)
      .then((saved) => {
        setDetails((previous) => (previous ? { ...previous, ...saved } : previous));
        onChanged();
        showToast(
          flags.archived !== undefined
            ? saved.archived
              ? "اتأرشف الجروب"
              : "رجع الجروب من الأرشيف"
            : saved.muted
              ? "اتكتم الجروب"
              : "اتلغى كتم الجروب",
        );
      })
      .catch(fail);
  };

  /** Membership and info writes share one shape: run, refetch, tell the list. */
  const membership = (request: Promise<unknown>, done: string) => {
    if (busy) return;
    setBusy(true);
    request
      .then(async () => {
        setDialog(null);
        setMenu(null);
        await load();
        onChanged();
        showToast(done);
      })
      .catch(fail)
      .finally(() => setBusy(false));
  };

  const leave = () => {
    if (busy) return;
    setBusy(true);
    gateway
      .leaveGroup(conversationId)
      .then(() => {
        showToast(`خرجت من ${title}`);
        onLeft();
      })
      .catch((caught: unknown) => {
        // The server is the authority even if my role changed under me:
        // an owner with members left is sent to the transfer picker.
        if (caught instanceof ChatError && caught.kind === "owner-must-transfer") {
          setDialog({ kind: "transfer" });
          showToast(CHAT_MESSAGES.ownerMustTransfer);
        } else {
          fail(caught);
        }
      })
      .finally(() => setBusy(false));
  };

  const canEdit = (message: GroupMessage) =>
    message.senderId === userId &&
    !message.deletedAt &&
    Date.now() - new Date(message.createdAt).getTime() < EDIT_WINDOW_MS;
  // Sender within two days; owner/admin moderation at any age.
  const canDeleteEveryone = (message: GroupMessage) =>
    !message.deletedAt &&
    (canModerate ||
      (message.senderId === userId &&
        Date.now() - new Date(message.createdAt).getTime() < DELETE_WINDOW_MS));

  const readLabel =
    readSummary?.lastMessageId && readSummary.readerTotal > 0
      ? `آخر رسالة قراها ${readSummary.readByCount} من ${readSummary.readerTotal}`
      : null;

  const bubbleTouch = (message: GroupMessage) => ({
    onPointerDown: (event: ReactPointerEvent) => {
      if (event.pointerType === "mouse") return;
      const { clientX: x, clientY: y } = event;
      touchTimer.current = setTimeout(() => {
        const point = menuPoint(x, y, 470, 280);
        setMenu({ kind: "message", message, x: point.x, y: point.y });
      }, 480);
    },
    onPointerUp: () => {
      if (touchTimer.current) clearTimeout(touchTimer.current);
    },
    onPointerCancel: () => {
      if (touchTimer.current) clearTimeout(touchTimer.current);
    },
    onPointerMove: () => {
      if (touchTimer.current) clearTimeout(touchTimer.current);
    },
  });

  if (gone) {
    return (
      <section className="chat-pane" aria-label="الجروب">
        <div className="chat-pane__placeholder">
          <span className="chat-empty-state__icon">
            <Icon icon={ICONS.users} size={28} />
          </span>
          <h2>الجروب ده مش متاح</h2>
          <p>ممكن تكون خرجت منه أو اتشلت منه. قائمتك اتحدثت.</p>
          <button className="button button--primary" type="button" onClick={onBack}>
            رجوع للمحادثات
          </button>
        </div>
      </section>
    );
  }

  return (
    <>
      <section className="chat-pane" aria-label={`جروب ${title}`}>
        <header className="chat-pane__head">
          <button className="chat-back" type="button" aria-label="رجوع للمحادثات" onClick={onBack}>
            <Icon icon={ICONS.back} />
          </button>
          <button
            type="button"
            className="chat-pane__person"
            aria-label="معلومات الجروب"
            onClick={() => onInfoOpen(!infoOpen)}
          >
            <Avatar name={title} username={conversationId} size="sm" />
            <span className="chat-pane__who">
              <span className="chat-pane__name">{title}</span>
              {typingLabel ? (
                <span className="chat-pane__typing" role="status">
                  {typingLabel}
                </span>
              ) : (
                <span className="group-head__count">
                  {memberCountLabel(memberCount)}
                  {details?.muted ? " · مكتوم" : ""}
                </span>
              )}
            </span>
            {members.length ? (
              <span className="rasha-mini-avatars" aria-hidden="true">
                {members.slice(0, 4).map((member) => (
                  <Avatar
                    key={member.userId}
                    name={member.displayName}
                    username={member.username}
                    size="sm"
                  />
                ))}
              </span>
            ) : null}
          </button>
          <div className="chat-head-actions">
            <button
              className="chat-icon-button"
              type="button"
              aria-label="البحث في الجروب"
              onClick={() => setSearchOpen(true)}
            >
              <Icon icon={ICONS.search} />
            </button>
            <button
              className="chat-icon-button"
              type="button"
              aria-label="خيارات الجروب"
              aria-haspopup="menu"
              onClick={(event) => openMenu(event, (x, y) => ({ kind: "header", x, y }))}
            >
              <Icon icon={ICONS.dots} width={2.6} />
            </button>
          </div>
        </header>

        {pinned ? (
          <div className="chat-pinned">
            <button
              type="button"
              className="chat-pinned__main"
              onClick={() => {
                if (!jumpTo(pinned.messageId)) {
                  showToast("الرسالة المثبتة أقدم من اللي اتحمّل. دوس «رسائل أقدم».");
                }
              }}
            >
              <span className="chat-pinned__icon">
                <Icon icon={ICONS.pin} size={17} />
              </span>
              <span className="chat-pinned__text">
                <strong>رسالة مثبتة</strong>
                <span>
                  {pinned.senderId === userId ? "إنت" : pinned.senderDisplayName}: {pinned.body}
                </span>
              </span>
            </button>
            {canModerate ? (
              <button
                type="button"
                className="chat-icon-button chat-pinned__unpin"
                aria-label="إلغاء تثبيت الرسالة"
                onClick={unpin}
              >
                <Icon icon={ICONS.x} size={18} />
              </button>
            ) : null}
          </div>
        ) : null}

        <div className="chat-messages-wrap">
          <div
            className="chat-messages"
            ref={pane}
            aria-live="polite"
            onScroll={(event) => {
              const el = event.currentTarget;
              const near = el.scrollHeight - el.scrollTop - el.clientHeight < 150;
              stick.current = near;
              setShowDown(!near);
            }}
          >
            <div className="chat-messages__inner">
              {hasOlder ? (
                <button
                  className="chat-day-chip chat-older"
                  type="button"
                  disabled={loadingOlder}
                  onClick={loadOlder}
                >
                  {loadingOlder ? "بنجيب الأقدم…" : "رسائل أقدم"}
                </button>
              ) : null}
              {error && messages.length > 0 ? (
                <p className="auth-alert auth-alert--error" role="alert">
                  {error}
                </p>
              ) : null}
              {loading && messages.length === 0 ? (
                <div className="chat-msg-skeletons" role="status" aria-label="بنجيب رسائل الجروب">
                  <span className="chat-msg-skeleton chat-msg-skeleton--in" />
                  <span className="chat-msg-skeleton chat-msg-skeleton--out" />
                  <span className="chat-msg-skeleton chat-msg-skeleton--in chat-msg-skeleton--short" />
                </div>
              ) : error && messages.length === 0 ? (
                <div className="chat-list-error">
                  <p className="auth-alert auth-alert--error" role="alert">
                    {error}
                  </p>
                  <button
                    className="button button--secondary"
                    type="button"
                    onClick={() => void load()}
                  >
                    جرّب تاني
                  </button>
                </div>
              ) : messages.length === 0 && openPending.length === 0 ? (
                <div className="chat-first">
                  <Avatar name={title} username={conversationId} size="lg" />
                  <strong>{title}</strong>
                  <span>{memberCountLabel(memberCount)}</span>
                  <p>لسه مفيش رسائل هنا. الجروبات نصية بس دلوقتي، ابعت أول رسالة.</p>
                </div>
              ) : (
                messages.map((message, index) => {
                  const mine = message.senderId === userId;
                  const previous = messages[index - 1];
                  const next = messages[index + 1];
                  const newDay =
                    !previous || dayKey(previous.createdAt) !== dayKey(message.createdAt);
                  const gap = (other?: GroupMessage) =>
                    !other ||
                    other.senderId !== message.senderId ||
                    dayKey(other.createdAt) !== dayKey(message.createdAt) ||
                    Math.abs(
                      new Date(other.createdAt).getTime() - new Date(message.createdAt).getTime(),
                    ) >
                      5 * 60 * 1000;
                  const start = gap(previous);
                  return (
                    <Fragment key={message.id}>
                      {newDay ? (
                        <p className="chat-day-chip">{dayLabel(message.createdAt)}</p>
                      ) : null}
                      {message.id === unreadDividerId ? (
                        <p className="chat-unread-divider">
                          <span>رسائل غير مقروءة</span>
                        </p>
                      ) : null}
                      {/* biome-ignore lint/a11y/noStaticElementInteractions: right-click and long-press are shortcuts; the real menu button is inside */}
                      <div
                        id={`mesup-group-msg-${message.id}`}
                        className={[
                          "chat-bubble",
                          mine ? "chat-bubble--outgoing" : "chat-bubble--incoming",
                          start ? "chat-bubble--start" : "",
                          gap(next) ? "chat-bubble--end" : "",
                          message.deletedAt ? "chat-bubble--deleted" : "",
                          message.reactions.length ? "chat-bubble--reacted" : "",
                          highlightId === message.id ? "chat-bubble--found" : "",
                        ]
                          .filter(Boolean)
                          .join(" ")}
                        onContextMenu={(event) =>
                          openMenu(event, (x, y) => ({ kind: "message", message, x, y }), 470, 280)
                        }
                        {...bubbleTouch(message)}
                      >
                        <button
                          type="button"
                          className="chat-bubble__menu"
                          aria-label="خيارات الرسالة"
                          aria-haspopup="menu"
                          onClick={(event) =>
                            openMenu(
                              event,
                              (x, y) => ({ kind: "message", message, x, y }),
                              470,
                              280,
                            )
                          }
                        >
                          <Icon icon={ICONS.chevron} size={17} />
                        </button>
                        {!mine && start ? (
                          <p
                            className={`group-sender group-sender--${senderColorSlot(message.senderUsername)}`}
                          >
                            {message.senderDisplayName}
                            {message.senderIsMember ? null : (
                              <span className="group-sender__gone"> · مش في الجروب دلوقتي</span>
                            )}
                          </p>
                        ) : null}
                        {message.deletedAt ? (
                          <>
                            <p className="chat-bubble__body chat-bubble__tombstone">
                              <Icon icon={ICONS.block} size={15} />
                              <span>{mine ? "حذفت الرسالة دي" : "الرسالة دي اتحذفت"}</span>
                            </p>
                            <MessageMeta createdAt={message.createdAt} />
                          </>
                        ) : (
                          <>
                            {message.replyToMessageId ? (
                              <button
                                type="button"
                                className="chat-quote"
                                onClick={() => {
                                  if (
                                    message.replyToMessageId &&
                                    !jumpTo(message.replyToMessageId)
                                  ) {
                                    showToast("الرسالة الأصلية مش في اللي اتحمّل دلوقتي.");
                                  }
                                }}
                              >
                                <strong>
                                  {message.replySenderId === userId
                                    ? "إنت"
                                    : (message.replySenderDisplayName ?? "رسالة")}
                                </strong>
                                <span>{message.replyBody ?? "الرسالة الأصلية مش متاحة"}</span>
                              </button>
                            ) : null}
                            <p className="chat-bubble__body">
                              <LinkedText text={message.body} />
                            </p>
                            {message.reactions.length ? (
                              <div className="chat-reactions">
                                {message.reactions.map((item) => (
                                  <button
                                    key={item.emoji}
                                    type="button"
                                    className={`chat-reaction${message.myReaction === item.emoji ? " chat-reaction--mine" : ""}`}
                                    aria-label={
                                      message.myReaction === item.emoji
                                        ? `شيل تفاعلك ${item.emoji}`
                                        : `اتفاعل بـ${item.emoji}`
                                    }
                                    aria-pressed={message.myReaction === item.emoji}
                                    onClick={() => react(message, item.emoji)}
                                  >
                                    <span aria-hidden="true">{item.emoji}</span>
                                    {item.count > 1 ? <span>{item.count}</span> : null}
                                  </button>
                                ))}
                              </div>
                            ) : null}
                            {/* No ticks in a group: no per-message receipt
                                exists, so the meta is time/star/edited and
                                the honest count sits under the last one. */}
                            <MessageMeta
                              createdAt={message.createdAt}
                              edited={Boolean(message.editedAt)}
                              starred={message.starred}
                            />
                          </>
                        )}
                      </div>
                    </Fragment>
                  );
                })
              )}
              {openPending.map((item) => (
                <div
                  key={item.clientMessageId}
                  className={`chat-bubble chat-bubble--outgoing chat-bubble--start chat-bubble--end chat-bubble--pending${item.status === "failed" ? " chat-bubble--failed" : ""}`}
                >
                  {item.replyTo ? (
                    <div className="chat-quote chat-quote--static">
                      <strong>{item.replyTo.senderDisplayName}</strong>
                      <span>{item.replyTo.body}</span>
                    </div>
                  ) : null}
                  <p className="chat-bubble__body">
                    <LinkedText text={item.body} />
                  </p>
                  {item.status === "failed" ? (
                    <p className="chat-bubble__failed" role="alert">
                      <span>ما اتبعتش. {item.error}</span>
                      <button
                        type="button"
                        onClick={() => {
                          const next = { ...item, status: "sending" as const, error: null };
                          setPending((previous) =>
                            previous.map((entry) =>
                              entry.clientMessageId === item.clientMessageId ? next : entry,
                            ),
                          );
                          deliver(next);
                        }}
                      >
                        <Icon icon={ICONS.retry} size={14} /> حاول تبعت تاني
                      </button>
                    </p>
                  ) : null}
                  <MessageMeta createdAt={item.createdAt} pending={item.status === "sending"} />
                </div>
              ))}
              {readLabel && openPending.length === 0 && messages.length > 0 ? (
                <p className="group-read-summary" role="status">
                  <Icon icon={ICONS.check} size={14} /> {readLabel}
                </p>
              ) : null}
              {typingLabel ? (
                <div className="chat-typing" aria-hidden="true">
                  <span />
                  <span />
                  <span />
                </div>
              ) : null}
            </div>
          </div>
          {showDown ? (
            <button
              type="button"
              className="chat-scroll-down"
              aria-label="انزل لآخر الجروب"
              onClick={() => {
                stick.current = true;
                setShowDown(false);
                scrollToBottom(true);
              }}
            >
              <Icon icon={ICONS.down} size={20} />
            </button>
          ) : null}
        </div>

        {emojiOpen ? (
          <section className="chat-emoji" aria-label="اختيار إيموجي">
            <div className="chat-emoji__grid">
              {EMOJIS.map((emoji) => (
                <button
                  key={emoji}
                  type="button"
                  aria-label={`إيموجي ${emoji}`}
                  onClick={() => {
                    setDraft((draft + emoji).slice(0, MESSAGE_MAX_LENGTH));
                    draftInput.current?.focus();
                  }}
                >
                  {emoji}
                </button>
              ))}
            </div>
          </section>
        ) : null}
        {replyTo ? (
          <div className="chat-reply-bar">
            <span className="chat-reply-bar__icon">
              <Icon icon={ICONS.reply} size={18} />
            </span>
            <div className="chat-quote chat-quote--static chat-reply-bar__quote">
              <strong>{replyTo.senderId === userId ? "إنت" : replyTo.senderDisplayName}</strong>
              <span>{replyTo.body}</span>
            </div>
            <button
              type="button"
              className="chat-icon-button"
              aria-label="إلغاء الرد"
              onClick={() => setReplyTo(null)}
            >
              <Icon icon={ICONS.x} size={19} />
            </button>
          </div>
        ) : null}
        {/* Text only, honestly: no mic and no paperclip in a group. The
            send button is always the action here, disabled while empty. */}
        <form
          className="chat-composer"
          onSubmit={(event) => {
            event.preventDefault();
            send();
          }}
        >
          <div className="chat-composer__pill">
            <button
              className={`chat-icon-button chat-emoji-button${emojiOpen ? " chat-emoji-button--on" : ""}`}
              type="button"
              aria-label="الإيموجي"
              aria-expanded={emojiOpen}
              onClick={() => setEmojiOpen((open) => !open)}
            >
              <Icon icon={ICONS.smile} size={26} />
            </button>
            <label className="chat-composer__field">
              <span className="chat-visually-hidden">رسالتك للجروب</span>
              <textarea
                ref={draftInput}
                rows={1}
                maxLength={MESSAGE_MAX_LENGTH}
                placeholder="اكتب رسالة"
                aria-label="رسالتك للجروب"
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    send();
                  }
                }}
              />
            </label>
          </div>
          <button
            className={`chat-send${draft.trim() ? " chat-send--ready" : ""}`}
            type="submit"
            aria-label="ابعت"
            disabled={draft.trim() === ""}
          >
            <Icon icon={ICONS.send} size={21} width={2} />
          </button>
        </form>
      </section>

      {infoOpen ? (
        <aside className="chat-info" aria-label="معلومات الجروب">
          <div className="chat-info__head">
            <button
              className="chat-icon-button"
              type="button"
              aria-label="اقفل معلومات الجروب"
              onClick={() => onInfoOpen(false)}
            >
              <Icon icon={ICONS.x} />
            </button>
            <h2>معلومات الجروب</h2>
          </div>
          <div className="chat-info__scroll">
            <div className="chat-info__person">
              <Avatar name={title} username={conversationId} size="xl" />
              <strong>{title}</strong>
              <span className="group-head__count">
                {memberCountLabel(memberCount)} من {details?.memberLimit ?? GROUP_MEMBER_LIMIT} ·
                إنت {GROUP_ROLE_LABELS[myRole]}
              </span>
              {details?.description ? (
                <p className="group-info__description">{details.description}</p>
              ) : null}
              {readLabel ? <p className="group-info__read">{readLabel}</p> : null}
            </div>
            <section className="chat-info__card">
              {canModerate ? (
                <button
                  type="button"
                  className="chat-info__row"
                  onClick={() => setDialog({ kind: "edit-info" })}
                >
                  <Icon icon={ICONS.edit} size={20} />
                  <span>تعديل الاسم والوصف</span>
                </button>
              ) : null}
              <button
                type="button"
                className="chat-info__row"
                aria-pressed={details?.muted ?? summary.muted}
                onClick={() => applyFlags({ muted: !(details?.muted ?? summary.muted) })}
              >
                <Icon
                  icon={(details?.muted ?? summary.muted) ? ICONS.bellOff : ICONS.bell}
                  size={20}
                />
                <span>كتم الجروب</span>
                <span
                  className={`chat-switch${(details?.muted ?? summary.muted) ? " chat-switch--on" : ""}`}
                  aria-hidden="true"
                >
                  <span />
                </span>
              </button>
              <button
                type="button"
                className="chat-info__row"
                onClick={() => applyFlags({ archived: !(details?.archived ?? summary.archived) })}
              >
                <Icon icon={ICONS.archive} size={20} />
                <span>
                  {(details?.archived ?? summary.archived) ? "إلغاء الأرشفة" : "أرشفة الجروب"}
                </span>
              </button>
            </section>

            <section className="chat-info__card">
              <button type="button" className="chat-info__row" onClick={() => setSearchOpen(true)}>
                <Icon icon={ICONS.search} size={20} />
                <span>البحث في رسائل الجروب</span>
              </button>
            </section>

            <section className="chat-info__card group-members" aria-label="أعضاء الجروب">
              <div className="group-members__head">
                <h3>الأعضاء · {memberCountLabel(members.length || memberCount)}</h3>
                {canModerate && memberCount < GROUP_MEMBER_LIMIT ? (
                  <button
                    type="button"
                    className="button button--quiet group-members__add"
                    onClick={() => setDialog({ kind: "add-members" })}
                  >
                    <Icon icon={ICONS.userPlus} size={17} /> ضيف أعضاء
                  </button>
                ) : null}
              </div>
              {canModerate && memberCount >= GROUP_MEMBER_LIMIT ? (
                <p className="group-members__note">الجروب ممتلئ: {GROUP_MEMBER_LIMIT} عضوًا.</p>
              ) : null}
              <ul className="group-members__list">
                {members.map((member) => {
                  const actionable =
                    member.userId !== userId &&
                    (myRole === "owner" || (myRole === "admin" && member.role === "member"));
                  return (
                    <li key={member.userId} className="group-member">
                      <Avatar name={member.displayName} username={member.username} />
                      <span className="group-member__text">
                        <span className="group-member__name">
                          {member.displayName}
                          {member.userId === userId ? " (إنت)" : ""}
                        </span>
                        <span dir="ltr" className="chat-username">
                          @{member.username}
                        </span>
                      </span>
                      <span className={`group-role group-role--${member.role}`}>
                        {member.role === "owner" ? <Icon icon={ICONS.crown} size={13} /> : null}
                        {GROUP_ROLE_LABELS[member.role]}
                      </span>
                      {actionable ? (
                        <button
                          type="button"
                          className="chat-icon-button group-member__menu"
                          aria-label={`خيارات ${member.displayName}`}
                          aria-haspopup="menu"
                          onClick={(event) =>
                            openMenu(event, (x, y) => ({ kind: "member", member, x, y }), 260)
                          }
                        >
                          <Icon icon={ICONS.dots} size={19} />
                        </button>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </section>

            <section className="chat-info__card">
              {myRole === "owner" && memberCount > 1 ? (
                <button
                  type="button"
                  className="chat-info__row"
                  onClick={() => setDialog({ kind: "transfer" })}
                >
                  <Icon icon={ICONS.crown} size={20} />
                  <span>نقل ملكية الجروب</span>
                </button>
              ) : null}
              <button
                type="button"
                className="chat-info__row chat-info__row--danger"
                onClick={() =>
                  setDialog(
                    myRole === "owner" && memberCount > 1
                      ? { kind: "transfer" }
                      : { kind: "leave" },
                  )
                }
              >
                <Icon icon={ICONS.leave} size={20} />
                <span>الخروج من الجروب</span>
              </button>
            </section>
            <p className="chat-info__note">
              الجروبات نصية بس دلوقتي: مفيش وسائط ولا مكالمات ولا روابط دعوة. اللي يتضاف بيشوف
              التاريخ كله، والقراءة بتظهر كعدد لآخر رسالة بس، مش مين قرا إيه.
            </p>
          </div>
        </aside>
      ) : null}

      {searchOpen ? (
        <ScopedMessageSearch
          gateway={gateway}
          conversationId={conversationId}
          userId={userId}
          onClose={() => setSearchOpen(false)}
          onJump={jumpTo}
          showToast={showToast}
        />
      ) : null}

      {menu ? (
        <>
          <button
            type="button"
            className="chat-pop-backdrop"
            aria-label="اقفل القائمة"
            onClick={() => setMenu(null)}
            onContextMenu={(event) => {
              event.preventDefault();
              setMenu(null);
            }}
          />
          <div
            className={`chat-pop${menu.kind === "message" ? " chat-pop--message" : ""}`}
            role="menu"
            aria-label={menu.kind === "message" ? "خيارات الرسالة" : undefined}
            style={{ left: menu.x, top: menu.y }}
          >
            {menu.kind === "header" ? (
              <>
                {menuItem(ICONS.info, "معلومات الجروب", () => {
                  setMenu(null);
                  onInfoOpen(true);
                })}
                {canModerate
                  ? menuItem(ICONS.userPlus, "ضيف أعضاء", () => {
                      setMenu(null);
                      setDialog({ kind: "add-members" });
                    })
                  : null}
                {menuItem(
                  (details?.muted ?? summary.muted) ? ICONS.bell : ICONS.bellOff,
                  (details?.muted ?? summary.muted) ? "إلغاء الكتم" : "كتم الجروب",
                  () => applyFlags({ muted: !(details?.muted ?? summary.muted) }),
                )}
                {menuItem(
                  ICONS.archive,
                  (details?.archived ?? summary.archived) ? "إلغاء الأرشفة" : "أرشفة الجروب",
                  () => applyFlags({ archived: !(details?.archived ?? summary.archived) }),
                )}
                {menuItem(
                  ICONS.leave,
                  "الخروج من الجروب",
                  () => {
                    setMenu(null);
                    setDialog(
                      myRole === "owner" && memberCount > 1
                        ? { kind: "transfer" }
                        : { kind: "leave" },
                    );
                  },
                  true,
                )}
              </>
            ) : menu.kind === "member" ? (
              <>
                {myRole === "owner" && menu.member.role === "member"
                  ? menuItem(ICONS.shield, "خليه مشرف", () =>
                      membership(
                        gateway.setGroupMemberRole(conversationId, menu.member.userId, "admin"),
                        `${menu.member.displayName} بقى مشرف`,
                      ),
                    )
                  : null}
                {myRole === "owner" && menu.member.role === "admin"
                  ? menuItem(ICONS.shield, "رجّعه عضو", () =>
                      membership(
                        gateway.setGroupMemberRole(conversationId, menu.member.userId, "member"),
                        `${menu.member.displayName} رجع عضو`,
                      ),
                    )
                  : null}
                {myRole === "owner"
                  ? menuItem(ICONS.crown, "نقل ملكية الجروب", () => {
                      setMenu(null);
                      setDialog({ kind: "transfer" });
                    })
                  : null}
                {menuItem(
                  ICONS.userMinus,
                  "إزالة من الجروب",
                  () => {
                    setMenu(null);
                    setDialog({ kind: "remove", member: menu.member });
                  },
                  true,
                )}
              </>
            ) : (
              (() => {
                const message =
                  messages.find((item) => item.id === menu.message.id) ?? menu.message;
                if (message.deletedAt) {
                  return menuItem(
                    ICONS.trash,
                    "حذف عندي",
                    () => {
                      setMenu(null);
                      setDialog({ kind: "delete", message });
                    },
                    true,
                  );
                }
                return (
                  <>
                    <fieldset className="chat-react-picker" aria-label="اتفاعل مع الرسالة">
                      {REACTION_EMOJIS.map((emoji) => (
                        <button
                          key={emoji}
                          type="button"
                          className={
                            message.myReaction === emoji ? "chat-react-picker__on" : undefined
                          }
                          aria-label={
                            message.myReaction === emoji
                              ? `شيل تفاعلك ${emoji}`
                              : `اتفاعل بـ${emoji}`
                          }
                          aria-pressed={message.myReaction === emoji}
                          onClick={() => react(message, emoji)}
                        >
                          {emoji}
                        </button>
                      ))}
                    </fieldset>
                    {menuItem(ICONS.reply, "رد", () => {
                      setMenu(null);
                      setReplyTo(message);
                      requestAnimationFrame(() => draftInput.current?.focus());
                    })}
                    {menuItem(ICONS.copy, "نسخ الرسالة", () => void copyText(message.body))}
                    {menuItem(ICONS.star, message.starred ? "إلغاء النجمة" : "تمييز بنجمة", () =>
                      toggleStar(message),
                    )}
                    {canModerate
                      ? pinned?.messageId === message.id
                        ? menuItem(ICONS.pinOff, "إلغاء التثبيت", unpin)
                        : menuItem(ICONS.pin, "تثبيت الرسالة", () => pin(message))
                      : null}
                    {canEdit(message)
                      ? menuItem(ICONS.edit, "تعديل", () => {
                          setMenu(null);
                          setDialog({ kind: "edit-message", message, body: message.body });
                        })
                      : null}
                    {menuItem(
                      ICONS.trash,
                      "حذف",
                      () => {
                        setMenu(null);
                        setDialog({ kind: "delete", message });
                      },
                      true,
                    )}
                  </>
                );
              })()
            )}
          </div>
        </>
      ) : null}

      {dialog?.kind === "edit-info" && details ? (
        <EditGroupDialog
          details={details}
          busy={busy}
          onClose={() => setDialog(null)}
          onSave={(nextTitle, nextDescription) =>
            membership(
              gateway.updateGroup(conversationId, nextTitle, nextDescription),
              "اتحفظت معلومات الجروب",
            )
          }
        />
      ) : null}

      {dialog?.kind === "add-members" ? (
        <AddMembersDialog
          gateway={gateway}
          members={members}
          memberCount={memberCount}
          busy={busy}
          onClose={() => setDialog(null)}
          onAdd={(ids) =>
            membership(gateway.addGroupMembers(conversationId, ids), "اتضاف الأعضاء للجروب")
          }
        />
      ) : null}

      {dialog?.kind === "transfer" ? (
        <div className="chat-dialog-backdrop">
          <div
            className="chat-dialog chat-sheet"
            role="dialog"
            aria-modal="true"
            aria-labelledby="mesup-transfer-title"
          >
            <div className="chat-sheet__head">
              <h2 id="mesup-transfer-title">نقل ملكية الجروب</h2>
              <button
                type="button"
                className="chat-icon-button"
                aria-label="اقفل نقل الملكية"
                onClick={() => setDialog(null)}
              >
                <Icon icon={ICONS.x} size={20} />
              </button>
            </div>
            <p className="chat-dialog__hint">
              المالك لازم ينقل الملكية قبل ما يخرج طول ما فيه أعضاء. اختار المالك الجديد؛ إنت هتفضل
              مشرف، وتقدر تخرج بعدها.
            </p>
            <ul className="chat-result-list chat-sheet__list">
              {members
                .filter((member) => member.userId !== userId)
                .map((member) => (
                  <li key={member.userId}>
                    <button
                      type="button"
                      className="chat-result"
                      disabled={busy}
                      onClick={() =>
                        membership(
                          gateway.transferGroupOwnership(conversationId, member.userId),
                          `${member.displayName} بقى مالك الجروب`,
                        )
                      }
                    >
                      <Avatar name={member.displayName} username={member.username} />
                      <span className="chat-result__text">
                        <span className="chat-result__row">
                          <strong>{member.displayName}</strong>
                        </span>
                        <span className="chat-result__body">{GROUP_ROLE_LABELS[member.role]}</span>
                      </span>
                      <Icon icon={ICONS.crown} size={19} />
                    </button>
                  </li>
                ))}
            </ul>
          </div>
        </div>
      ) : null}

      {dialog?.kind === "leave" ? (
        <div className="chat-dialog-backdrop">
          <div className="chat-dialog" role="alertdialog" aria-labelledby="mesup-leave-title">
            <span className="chat-dialog__icon">
              <Icon icon={ICONS.leave} size={24} />
            </span>
            <h2 id="mesup-leave-title">تخرج من {title}؟</h2>
            <p>
              {memberCount <= 1
                ? "إنت آخر عضو، فالجروب هيبقى فاضي ومش هيبقى متاح لحد. مفيش حذف جروب في النسخة دي."
                : "مش هتشوف الجروب ولا رسائله تاني، ورسائلك القديمة هتفضل عند الأعضاء باسمك. مالك أو مشرف يقدر يضيفك تاني."}
            </p>
            <div className="chat-dialog__actions">
              <button
                className="button button--quiet"
                type="button"
                disabled={busy}
                onClick={() => setDialog(null)}
              >
                إلغاء
              </button>
              <button
                className="button button--danger"
                type="button"
                disabled={busy}
                onClick={leave}
              >
                {busy ? "بنخرج…" : "أيوه، اخرج"}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {dialog?.kind === "remove" ? (
        <div className="chat-dialog-backdrop">
          <div className="chat-dialog" role="alertdialog" aria-labelledby="mesup-remove-title">
            <span className="chat-dialog__icon">
              <Icon icon={ICONS.userMinus} size={24} />
            </span>
            <h2 id="mesup-remove-title">تشيل {dialog.member.displayName} من الجروب؟</h2>
            <p>
              مش هيشوف الجروب ولا رسائله تاني، ورسائله القديمة هتفضل هنا باسمه. تقدر تضيفه تاني بعد
              كده، وساعتها هيشوف التاريخ كله.
            </p>
            <div className="chat-dialog__actions">
              <button
                className="button button--quiet"
                type="button"
                disabled={busy}
                onClick={() => setDialog(null)}
              >
                إلغاء
              </button>
              <button
                className="button button--danger"
                type="button"
                disabled={busy}
                onClick={() =>
                  membership(
                    gateway.removeGroupMember(conversationId, dialog.member.userId),
                    `اتشال ${dialog.member.displayName} من الجروب`,
                  )
                }
              >
                {busy ? "بنشيل…" : "أيوه، شيله"}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {dialog?.kind === "delete" ? (
        <div className="chat-dialog-backdrop">
          <div
            className="chat-dialog"
            role="alertdialog"
            aria-labelledby="mesup-group-delete-title"
          >
            <span className="chat-dialog__icon">
              <Icon icon={ICONS.trash} size={24} />
            </span>
            <h2 id="mesup-group-delete-title">تحذف الرسالة دي؟</h2>
            <p>
              {canDeleteEveryone(dialog.message)
                ? dialog.message.senderId === userId
                  ? "الحذف عند الجميع بيمسح نصها من الجروب ويسيب مكانها «رسالة محذوفة»؛ مش بيقدر يرجّع سكرين شوت اتاخدت قبل كده. الحذف عندك بيخفيها من عندك بس."
                  : "كمالك أو مشرف تقدر تحذفها عند الجميع في أي وقت، وهيفضل مكانها «رسالة محذوفة». الحذف عندك بيخفيها من عندك بس."
                : dialog.message.senderId === userId && !dialog.message.deletedAt
                  ? "عدّى وقت الحذف عند الجميع (يومين). تقدر تحذفها عندك بس، وهتفضل ظاهرة عند باقي الجروب."
                  : "هتختفي من عندك بس، وهتفضل ظاهرة عند باقي الجروب."}
            </p>
            <div className="chat-dialog__actions chat-dialog__actions--stack">
              {canDeleteEveryone(dialog.message) ? (
                <button
                  className="button button--danger"
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    const message = dialog.message;
                    setBusy(true);
                    gateway
                      .deleteGroupMessageForEveryone(conversationId, message.id)
                      .then(() => {
                        setDialog(null);
                        patch(message.id, (current) => ({
                          ...current,
                          body: "",
                          deletedAt: new Date().toISOString(),
                          replyToMessageId: null,
                          replyBody: null,
                          reactions: [],
                          myReaction: null,
                          starred: false,
                        }));
                        if (pinned?.messageId === message.id) setPinned(null);
                        onChanged();
                        showToast("اتحذفت عند الجميع");
                      })
                      .catch(fail)
                      .finally(() => setBusy(false));
                  }}
                >
                  حذف عند الجميع
                </button>
              ) : null}
              <button
                className="button button--secondary"
                type="button"
                disabled={busy}
                onClick={() => {
                  const message = dialog.message;
                  setBusy(true);
                  gateway
                    .deleteGroupMessageForMe(conversationId, message.id)
                    .then(() => {
                      setDialog(null);
                      setMessages((previous) => previous.filter((item) => item.id !== message.id));
                      if (pinned?.messageId === message.id) setPinned(null);
                      showToast("اتحذفت عندك بس");
                    })
                    .catch(fail)
                    .finally(() => setBusy(false));
                }}
              >
                حذف عندي
              </button>
              <button
                className="button button--quiet"
                type="button"
                disabled={busy}
                onClick={() => setDialog(null)}
              >
                إلغاء
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {dialog?.kind === "edit-message" ? (
        <div className="chat-dialog-backdrop">
          <div
            className="chat-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="mesup-group-edit-title"
          >
            <h2 id="mesup-group-edit-title">تعديل الرسالة</h2>
            <p className="chat-dialog__hint">التعديل متاح أول 15 دقيقة، وهيظهر عليها «معدّلة».</p>
            <textarea
              className="chat-edit-field"
              aria-label="نص الرسالة المعدّل"
              // biome-ignore lint/a11y/noAutofocus: the dialog was summoned to type in
              autoFocus
              rows={4}
              maxLength={MESSAGE_MAX_LENGTH}
              value={dialog.body}
              onChange={(event) => setDialog({ ...dialog, body: event.target.value })}
            />
            <div className="chat-dialog__actions">
              <button
                className="button button--quiet"
                type="button"
                disabled={busy}
                onClick={() => setDialog(null)}
              >
                إلغاء
              </button>
              <button
                className="button button--primary"
                type="button"
                disabled={busy || !dialog.body.trim() || dialog.body.trim() === dialog.message.body}
                onClick={() => {
                  const { message } = dialog;
                  const body = dialog.body.trim();
                  setBusy(true);
                  gateway
                    .editGroupMessage(conversationId, message.id, body)
                    .then((editedAt) => {
                      patch(message.id, (current) => ({ ...current, body, editedAt }));
                      setDialog(null);
                      onChanged();
                      showToast("اتعدّلت الرسالة");
                    })
                    .catch(fail)
                    .finally(() => setBusy(false));
                }}
              >
                {busy ? "بنحفظ…" : "احفظ التعديل"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}

function EditGroupDialog({
  details,
  busy,
  onClose,
  onSave,
}: {
  details: GroupDetails;
  busy: boolean;
  onClose: () => void;
  onSave: (title: string, description: string) => void;
}) {
  const [title, setTitle] = useState(details.title);
  const [description, setDescription] = useState(details.description);
  const tooLong = [...title.trim()].length > GROUP_TITLE_MAX;
  return (
    <div className="chat-dialog-backdrop">
      <div
        className="chat-dialog group-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="mesup-edit-group-title"
      >
        <h2 id="mesup-edit-group-title">تعديل معلومات الجروب</h2>
        <label className="group-field">
          <span>اسم الجروب</span>
          <input
            aria-label="اسم الجروب"
            // biome-ignore lint/a11y/noAutofocus: the dialog was summoned to type in
            autoFocus
            maxLength={GROUP_TITLE_MAX + 20}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
          />
          <small className={tooLong ? "group-field__over" : undefined}>
            {[...title.trim()].length} من {GROUP_TITLE_MAX} حرفًا
          </small>
        </label>
        <label className="group-field">
          <span>الوصف (اختياري)</span>
          <textarea
            aria-label="وصف الجروب"
            rows={3}
            maxLength={GROUP_DESCRIPTION_MAX}
            value={description}
            onChange={(event) => setDescription(event.target.value)}
          />
          <small>
            {[...description.trim()].length} من {GROUP_DESCRIPTION_MAX} حرفًا
          </small>
        </label>
        <div className="chat-dialog__actions">
          <button className="button button--quiet" type="button" disabled={busy} onClick={onClose}>
            إلغاء
          </button>
          <button
            className="button button--primary"
            type="button"
            disabled={busy || !title.trim() || tooLong}
            onClick={() => onSave(title, description)}
          >
            {busy ? "بنحفظ…" : "احفظ"}
          </button>
        </div>
      </div>
    </div>
  );
}

function AddMembersDialog({
  gateway,
  members,
  memberCount,
  busy,
  onClose,
  onAdd,
}: {
  gateway: ChatGateway;
  members: GroupMember[];
  memberCount: number;
  busy: boolean;
  onClose: () => void;
  onAdd: (ids: string[]) => void;
}) {
  const [selected, setSelected] = useState<Profile[]>([]);
  const room = Math.max(0, GROUP_MEMBER_LIMIT - memberCount);
  const max = Math.min(GROUP_ADD_BATCH_MAX, room);
  return (
    <div className="chat-dialog-backdrop">
      <div
        className="chat-dialog chat-sheet group-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="mesup-add-members-title"
      >
        <div className="chat-sheet__head">
          <h2 id="mesup-add-members-title">ضيف أعضاء</h2>
          <button
            type="button"
            className="chat-icon-button"
            aria-label="اقفل إضافة الأعضاء"
            onClick={onClose}
          >
            <Icon icon={ICONS.x} size={20} />
          </button>
        </div>
        <div className="group-dialog__scroll">
          {room === 0 ? (
            <p className="chat-sheet__empty">الجروب ممتلئ: {GROUP_MEMBER_LIMIT} عضوًا.</p>
          ) : (
            <>
              <ProfilePicker
                gateway={gateway}
                selected={selected}
                onSelected={setSelected}
                excludeIds={members.map((member) => member.userId)}
                max={max}
                maxNote={`لحد ${max} في المرة دي، والجروب فيه مكان لـ${room} من ${GROUP_MEMBER_LIMIT}`}
              />
              <p className="group-note">
                <Icon icon={ICONS.info} size={16} />
                <span>
                  اللي هتضيفه هيشوف تاريخ الجروب كله، بما فيه الرسائل اللي قبل انضمامه، وغير المقروء
                  عنده هيبدأ من لحظة الإضافة.
                </span>
              </p>
            </>
          )}
        </div>
        <div className="chat-dialog__actions">
          <button className="button button--quiet" type="button" disabled={busy} onClick={onClose}>
            إلغاء
          </button>
          <button
            className="button button--primary"
            type="button"
            disabled={busy || selected.length === 0}
            onClick={() => onAdd(selected.map((person) => person.userId))}
          >
            {busy ? "بنضيف…" : "ضيف المختارين"}
          </button>
        </div>
      </div>
    </div>
  );
}
