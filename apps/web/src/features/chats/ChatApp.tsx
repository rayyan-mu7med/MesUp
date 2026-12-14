import type { LucideIcon } from "lucide-react";
import {
  type FormEvent,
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
import { MesUpMark } from "../../components/MesUpMark";
import { StatePanel } from "../../components/StatePanel";
import { applyThemePreference, type ThemePreference, themePreference } from "../../lib/theme";
import {
  CHAT_MESSAGES,
  ChatError,
  type ChatGateway,
  type ChatMessage,
  type ConversationFlags,
  type ConversationPageCursor,
  type ConversationReadState,
  type ConversationSearchResult,
  type ConversationSummary,
  type GroupSummary,
  MESSAGE_MAX_LENGTH,
  MESSAGE_PAGE_SIZE,
  type MediaCapabilities,
  type MediaReservation,
  type MediaUploadPart,
  type MessageContextResult,
  normalizeUsername,
  type PinnedMessage,
  type PreparedMedia,
  type Profile,
  REACTION_EMOJIS,
  type ReactionEmoji,
  type StarredContextResult,
  type TypingChannel,
  type UsernameAvailability,
  USERNAME_PATTERN,
} from "./chat-gateway";
import {
  canDeleteForEveryone,
  canEditMessage,
  lastReadOwnMessageId,
  mergeMessages,
  messagePreview,
  nextReactions,
  reactionGroups,
} from "./chat-state";
import {
  formatBytes,
  formatDuration,
  MEDIA_MESSAGES,
  prepareAttachment,
  voiceRecordingSupported,
} from "./media";
import {
  Avatar,
  dayKey,
  dayLabel,
  EMOJIS,
  errorMessage,
  formatListTime,
  GENERIC_ERROR,
  ICONS,
  Icon,
  menuPoint,
  MessageMeta,
  readJson,
  Ticks,
  writeJson,
} from "./chat-shared";
import { CreateGroupDialog, GroupChat, GroupListRow } from "./groups-ui";
import { MediaContent, VoiceRecorderBar } from "./media-ui";
import {
  messageChatName,
  PrivacySettings,
  ProfileExtras,
  recentsKey,
  type SearchTab,
  shareUsername,
  UnifiedSearch,
} from "./rasha-ui";

/**
 * The signed-in MesUp: profile setup once, then direct text chat with
 * MesUp's own name, mark, icons, and pattern.
 *
 * Everything shown works. Real here: direct text with optimistic send and
 * retry (same idempotency key), quoted replies (menu, long-press, or a
 * touch swipe), the database's eight reactions, edit within 15 minutes,
 * delete for everyone within two days as a tombstone, delete for me,
 * stars with their own screen, one pinned message per chat, forward to an
 * existing chat, copy, bounded message search across my chats, Realtime
 * (shared changes ride the inbox signal and refetch one bounded page),
 * a throttled typing broadcast for the open conversation only,
 * unread/read state, per-chat drafts on this device, search inside the
 * loaded messages, emoji, archive/mute, block/unblock, contact info, and
 * settings (theme, wallpaper, font size, display name). Direct media
 * (image, voice, document) appears only when the one capability probe
 * proves the backend exists; otherwise this is a text-only v2 chat with
 * no mic and no paperclip. Small text groups appear only when the
 * unified list proves their schema exists (see groups-ui.tsx); without
 * it this is exactly the old direct app. There are no calls, and no
 * encryption claim, because this is
 * not end-to-end encrypted. Presence is omitted on purpose: a safe narrow
 * presence needs its own quota review, and a fake "online" is worse than
 * none.
 *
 * Data comes only from the injected gateway — Supabase RLS/RPC directly,
 * zero Worker requests, no polling. If the chat schema is not applied yet,
 * the session stays signed in and this screen says so, with a retry.
 */

const TYPING_IDLE_MS = 2600;
const TYPING_EXPIRE_MS = 3800;
const PREFS_KEY = "mesup-chat-prefs";

interface SelectedConversation {
  conversationId: string;
  otherUserId: string;
  otherUsername: string;
  otherDisplayName: string;
}

type ProfileState =
  | { kind: "loading" }
  | { kind: "missing" }
  | { kind: "ready"; profile: Profile }
  | { kind: "error"; message: string; notReady: boolean };

interface PendingMessage {
  clientMessageId: string;
  conversationId: string;
  body: string;
  createdAt: string;
  status: "sending" | "failed";
  error: string | null;
  replyTo: { id: string; senderId: string; body: string } | null;
}

interface PendingUpload {
  clientMessageId: string;
  conversationId: string;
  media: PreparedMedia;
  caption: string;
  createdAt: string;
  progress: number;
  status: "uploading" | "failed";
  error: string | null;
  replyTo: { id: string; senderId: string; body: string } | null;
  reservation: MediaReservation | null;
  uploadedParts: MediaUploadPart[];
  previewUrl: string | null;
}

type Wallpaper = "pattern" | "plain" | "sage" | "sand" | "slate";
type FontSize = "small" | "medium" | "large";
interface ChatPrefs {
  wallpaper: Wallpaper;
  fontSize: FontSize;
}

type ListEntry =
  { kind: "direct"; item: ConversationSummary } | { kind: "group"; item: GroupSummary };

type MenuState =
  | { kind: "conversation"; item: ConversationSummary; x: number; y: number }
  | { kind: "group"; item: GroupSummary; x: number; y: number }
  | { kind: "message"; message: ChatMessage; x: number; y: number }
  | { kind: "header"; x: number; y: number }
  | { kind: "main"; x: number; y: number };

export interface ChatAppProps {
  userId: string;
  gateway: ChatGateway;
  /** Rejects only with Arabic copy that is safe to show as-is. */
  onSignOut: (scope: "local" | "global") => Promise<void>;
}

function highlighted(body: string, query: string) {
  const needle = query.trim().toLowerCase();
  if (!needle) return body;
  const lower = body.toLowerCase();
  const parts: (string | { hit: string; at: number })[] = [];
  let from = 0;
  for (;;) {
    const at = lower.indexOf(needle, from);
    if (at < 0) break;
    if (at > from) parts.push(body.slice(from, at));
    parts.push({ hit: body.slice(at, at + needle.length), at });
    from = at + needle.length;
  }
  if (parts.length === 0) return body;
  if (from < body.length) parts.push(body.slice(from));
  return parts.map((part) =>
    typeof part === "string" ? part : <mark key={part.at}>{part.hit}</mark>,
  );
}

function AccountControls({ onSignOut }: { onSignOut: ChatAppProps["onSignOut"] }) {
  const [busy, setBusy] = useState(false);
  const [confirmGlobal, setConfirmGlobal] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const signOut = async (scope: "local" | "global") => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onSignOut(scope);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : GENERIC_ERROR);
      setBusy(false);
    }
  };

  return (
    <div className="chat-account">
      {error ? (
        <p className="auth-alert auth-alert--error" role="alert">
          {error}
        </p>
      ) : null}
      {confirmGlobal ? (
        <>
          <p className="chat-account__note">
            ده هيسجّل خروجك من كل الأجهزة اللي إنت داخل منها، ومنها الجهاز ده.
          </p>
          <button
            className="button button--danger"
            type="button"
            disabled={busy}
            onClick={() => void signOut("global")}
          >
            أيوه، سجّل خروج من كل الأجهزة
          </button>
          <button
            className="button button--quiet"
            type="button"
            disabled={busy}
            onClick={() => setConfirmGlobal(false)}
          >
            إلغاء
          </button>
        </>
      ) : (
        <>
          <button
            className="button button--quiet"
            type="button"
            disabled={busy}
            onClick={() => void signOut("local")}
          >
            سجّل خروج من الجهاز ده
          </button>
          <button
            className="button button--quiet"
            type="button"
            disabled={busy}
            onClick={() => setConfirmGlobal(true)}
          >
            سجّل خروج من كل الأجهزة
          </button>
        </>
      )}
    </div>
  );
}

function ProfileSetup({
  userId,
  gateway,
  onCreated,
  onSignOut,
}: {
  userId: string;
  gateway: ChatGateway;
  onCreated: (profile: Profile) => void;
  onSignOut: ChatAppProps["onSignOut"];
}) {
  const [displayName, setDisplayName] = useState("");
  const [username, setUsername] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [availability, setAvailability] = useState<UsernameAvailability | null>(null);
  const checkSequence = useRef(0);

  // Exact-name check, debounced, pattern-valid names only (30/hour
  // server-side). Null is Migration A absent: no hint at all, and the
  // insert conflict still decides. Stale answers are dropped.
  useEffect(() => {
    checkSequence.current += 1;
    const mine = checkSequence.current;
    setAvailability(null);
    const name = normalizeUsername(username);
    if (!USERNAME_PATTERN.test(name)) return;
    const timer = setTimeout(() => {
      gateway
        .checkUsernameAvailable(name)
        .then((status) => {
          if (mine === checkSequence.current) setAvailability(status);
        })
        .catch(() => {});
    }, 400);
    return () => clearTimeout(timer);
  }, [gateway, username]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (!USERNAME_PATTERN.test(normalizeUsername(username))) {
      setError(CHAT_MESSAGES.invalidUsername);
      return;
    }
    if (displayName.trim().length < 1 || displayName.trim().length > 60) {
      setError(CHAT_MESSAGES.invalidDisplayName);
      return;
    }
    setBusy(true);
    setError(null);
    gateway
      .createProfile(userId, username, displayName)
      .then(onCreated)
      .catch((caught: unknown) => setError(errorMessage(caught)))
      .finally(() => setBusy(false));
  };

  return (
    <main className="auth-main">
      <section className="auth-card" aria-labelledby="profile-title">
        <p className="auth-card__eyebrow">ملفك في MesUp</p>
        <h1 className="auth-card__title" id="profile-title">
          اختار اسمك واسم المستخدم
        </h1>
        <p className="auth-card__lead">
          الناس هتلاقيك بالاسم أو باسم المستخدم، ورقم هاتفك مش هيظهر لحد أبدًا. اسم المستخدم بيتثبت
          ومش هيتغير في النسخة دي، فاختاره على مهلك. مفيش صورة ملف لسه؛ حرفين من اسمك هيبقوا صورتك،
          والتسجيل مقفول في نسخة الاختبار دي فمفيش دعوة أصدقاء دلوقتي.
        </p>
        {error ? (
          <p className="auth-alert auth-alert--error" role="alert">
            {error}
          </p>
        ) : null}
        <form className="auth-form" onSubmit={submit}>
          <label className="auth-field">
            <span>اسم العرض</span>
            <input
              autoComplete="name"
              maxLength={60}
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
              disabled={busy}
            />
          </label>
          <label className="auth-field">
            <span>اسم المستخدم</span>
            <input
              dir="ltr"
              autoComplete="username"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              maxLength={24}
              placeholder="username"
              value={username}
              onChange={(event) => setUsername(event.target.value.toLowerCase())}
              disabled={busy}
            />
            <small>من 3 لـ24 حرفًا: حروف إنجليزية صغيرة وأرقام وشرطة سفلية بس.</small>
            {availability === "available" ? (
              <small className="rasha-available" role="status">
                اسم المستخدم ده متاح دلوقتي.
              </small>
            ) : availability === "taken" ? (
              <small className="rasha-taken" role="status">
                اسم المستخدم ده مش متاح. جرّب اسمًا تاني.
              </small>
            ) : null}
          </label>
          <button className="button button--primary" type="submit" disabled={busy}>
            {busy ? "بنحفظ ملفك…" : "احفظ وابدأ"}
          </button>
        </form>
        <div className="auth-actions">
          <AccountControls onSignOut={onSignOut} />
        </div>
      </section>
    </main>
  );
}

const WALLPAPERS: { id: Wallpaper; label: string }[] = [
  { id: "pattern", label: "نقاط خفيفة" },
  { id: "plain", label: "سادة" },
  { id: "sage", label: "سماوية" },
  { id: "sand", label: "بنفسجية هادية" },
  { id: "slate", label: "كحلية رمادية" },
];

function SettingsPanel({
  gateway,
  userId,
  showToast,
  onUnblocked,
  profile,
  themePref,
  onTheme,
  prefs,
  onPrefs,
  onSaveName,
  onSignOut,
  onClose,
}: {
  gateway: ChatGateway;
  userId: string;
  showToast: (text: string) => void;
  onUnblocked: (otherUserId: string) => void;
  profile: Profile;
  themePref: ThemePreference;
  onTheme: (pref: ThemePreference) => void;
  prefs: ChatPrefs;
  onPrefs: (prefs: ChatPrefs) => void;
  onSaveName: (name: string) => Promise<void>;
  onSignOut: ChatAppProps["onSignOut"];
  onClose: () => void;
}) {
  const [name, setName] = useState(profile.displayName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setName(profile.displayName), [profile.displayName]);

  return (
    <div className="chat-settings">
      <div className="chat-settings__head">
        <button className="chat-icon-button" type="button" aria-label="رجوع" onClick={onClose}>
          <Icon icon={ICONS.back} />
        </button>
        <h2>الإعدادات</h2>
      </div>
      <div className="chat-settings__scroll">
        <section className="chat-settings__card chat-settings__me" aria-label="ملفك">
          <Avatar name={profile.displayName} username={profile.username} size="lg" />
          <div className="chat-settings__me-text">
            <strong>{profile.displayName}</strong>
            <span dir="ltr" className="chat-username">
              @{profile.username}
            </span>
          </div>
          <button
            type="button"
            className="chat-icon-button"
            aria-label="مشاركة اسم المستخدم"
            onClick={() => void shareUsername(profile.username, showToast)}
          >
            <Icon icon={ICONS.share} size={20} />
          </button>
        </section>

        <section className="chat-settings__card" aria-label="اسم العرض">
          <h3>
            <Icon icon={ICONS.user} size={19} /> اسم العرض
          </h3>
          <p className="chat-settings__note">
            اسم المستخدم ثابت في النسخة دي، واسم العرض تقدر تغيّره في أي وقت.
          </p>
          {error ? (
            <p className="auth-alert auth-alert--error" role="alert">
              {error}
            </p>
          ) : null}
          <div className="chat-settings__name-row">
            <input
              aria-label="اسم العرض الجديد"
              maxLength={60}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
            <button
              className="button button--primary chat-settings__save"
              type="button"
              disabled={busy || name.trim() === profile.displayName || name.trim() === ""}
              onClick={() => {
                setBusy(true);
                setError(null);
                onSaveName(name)
                  .catch((caught: unknown) => setError(errorMessage(caught)))
                  .finally(() => setBusy(false));
              }}
            >
              {busy ? "بنحفظ…" : "احفظ"}
            </button>
          </div>
        </section>

        <section className="chat-settings__card" aria-label="المظهر">
          <h3>
            <Icon icon={ICONS.moon} size={19} /> المظهر
          </h3>
          <fieldset className="chat-segmented" aria-label="وضع المظهر">
            {(
              [
                ["light", "فاتح"],
                ["dark", "غامق"],
                ["system", "حسب الجهاز"],
              ] as [ThemePreference, string][]
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                aria-pressed={themePref === value}
                className={themePref === value ? "chat-segmented__on" : undefined}
                onClick={() => onTheme(value)}
              >
                {label}
              </button>
            ))}
          </fieldset>
          <div className="rasha-appearance-preview">
            <span className="rasha-preview-bubble rasha-preview-bubble--in">
              كده هتبان الرسائل اللي بتوصلك
            </span>
            <span className="rasha-preview-bubble rasha-preview-bubble--out">وكده رسائلك إنت</span>
          </div>
          <h3 className="chat-settings__sub">
            <Icon icon={ICONS.image} size={19} /> خلفية المحادثة
          </h3>
          <div className="chat-wallpapers">
            {WALLPAPERS.map((option) => (
              <button
                key={option.id}
                type="button"
                aria-pressed={prefs.wallpaper === option.id}
                aria-label={`خلفية ${option.label}`}
                className={`chat-wallpaper chat-wallpaper--${option.id}${prefs.wallpaper === option.id ? " chat-wallpaper--on" : ""}`}
                onClick={() => onPrefs({ ...prefs, wallpaper: option.id })}
              >
                {prefs.wallpaper === option.id ? (
                  <span className="chat-wallpaper__check">
                    <Icon icon={ICONS.check} size={15} width={2.6} />
                  </span>
                ) : null}
                <span>{option.label}</span>
              </button>
            ))}
          </div>
          <h3 className="chat-settings__sub">
            <Icon icon={ICONS.type} size={19} /> حجم خط الرسائل
          </h3>
          <fieldset className="chat-segmented" aria-label="حجم خط الرسائل">
            {(
              [
                ["small", "صغير"],
                ["medium", "متوسط"],
                ["large", "كبير"],
              ] as [FontSize, string][]
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                aria-pressed={prefs.fontSize === value}
                className={prefs.fontSize === value ? "chat-segmented__on" : undefined}
                onClick={() => onPrefs({ ...prefs, fontSize: value })}
              >
                {label}
              </button>
            ))}
          </fieldset>
          <p className="chat-settings__note">
            الخلفية وحجم الخط والمسودات بيتخزنوا على الجهاز ده بس.
          </p>
        </section>

        <PrivacySettings
          gateway={gateway}
          userId={userId}
          showToast={showToast}
          onUnblocked={onUnblocked}
        />

        <section className="chat-settings__card" aria-label="الحساب">
          <h3>
            <Icon icon={ICONS.user} size={19} /> الحساب
          </h3>
          <p className="chat-settings__note">
            {profile.displayName} ·{" "}
            <span dir="ltr" className="chat-username">
              @{profile.username}
            </span>{" "}
            · نسخة اختبار، والتسجيل مقفول دلوقتي.
          </p>
          <AccountControls onSignOut={onSignOut} />
        </section>
        <p className="chat-settings__brand">
          <MesUpMark size={22} /> MesUp — نسخة اختبار
        </p>
      </div>
    </div>
  );
}

export function ChatApp({ userId, gateway, onSignOut }: ChatAppProps) {
  const [profileState, setProfileState] = useState<ProfileState>({ kind: "loading" });
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [groupConversations, setGroupConversations] = useState<GroupSummary[]>([]);
  // False until list_conversations_v2 answers: no group entry point is
  // rendered on a backend that does not have the groups schema yet.
  const [groupsAvailable, setGroupsAvailable] = useState(false);
  const [selectedGroup, setSelectedGroup] = useState<{
    summary: GroupSummary;
    initialUnread: number;
    jumpMessageId: string | null;
  } | null>(null);
  const [createGroupOpen, setCreateGroupOpen] = useState(false);
  const [groupRefreshSignal, setGroupRefreshSignal] = useState(0);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [selected, setSelected] = useState<SelectedConversation | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [messagesError, setMessagesError] = useState<string | null>(null);
  const [hasOlder, setHasOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [readState, setReadState] = useState<ConversationReadState | null>(null);
  const [startingUserId, setStartingUserId] = useState<string | null>(null);
  const [filter, setFilter] = useState<"all" | "unread" | "groups" | "archived">("all");
  const [section, setSection] = useState<"chats" | "search" | "settings" | "starred">("chats");
  const [searchEntry, setSearchEntry] = useState<{ tab: SearchTab; nonce: number }>({
    tab: "people",
    nonce: 0,
  });
  // The server's row order, kept as ids: pinned first when Migration A
  // answers. Nothing here re-sorts by activity, or pinning breaks.
  const [listOrder, setListOrder] = useState<string[]>([]);
  const [pinSupported, setPinSupported] = useState(false);
  const [nextCursor, setNextCursor] = useState<ConversationPageCursor | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [fabOpen, setFabOpen] = useState(false);
  const [online, setOnline] = useState(() => navigator.onLine);
  const [infoOpen, setInfoOpen] = useState(false);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [confirmBlock, setConfirmBlock] = useState<SelectedConversation | null>(null);
  const [blockedIds, setBlockedIds] = useState<string[]>([]);
  const [pending, setPending] = useState<PendingMessage[]>([]);
  const [otherTyping, setOtherTyping] = useState(false);
  const [chatSearchOpen, setChatSearchOpen] = useState(false);
  const [chatQuery, setChatQuery] = useState("");
  const [chatMatch, setChatMatch] = useState(0);
  const [unreadDividerId, setUnreadDividerId] = useState<string | null>(null);
  const [showDown, setShowDown] = useState(false);
  const [newBelow, setNewBelow] = useState(0);
  const [pinned, setPinned] = useState<PinnedMessage | null>(null);
  const [replyTo, setReplyTo] = useState<ChatMessage | null>(null);
  const [editing, setEditing] = useState<{ message: ChatMessage; body: string } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<ChatMessage | null>(null);
  const [forwardOf, setForwardOf] = useState<ChatMessage | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [starred, setStarred] = useState<StarredContextResult[]>([]);
  const [starredLoading, setStarredLoading] = useState(false);
  const [starredError, setStarredError] = useState<string | null>(null);
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const [mediaCaps, setMediaCaps] = useState<MediaCapabilities | null>(null);
  const [uploads, setUploads] = useState<PendingUpload[]>([]);
  const [thumbnails, setThumbnails] = useState<Record<string, string>>({});
  const [recording, setRecording] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [attachmentDraft, setAttachmentDraft] = useState<{
    media: PreparedMedia;
    previewUrl: string | null;
    caption: string;
  } | null>(null);
  const [swipe, setSwipe] = useState<{ id: string; dx: number } | null>(null);
  const [themePref, setThemePref] = useState<ThemePreference>(themePreference);
  const [prefs, setPrefs] = useState<ChatPrefs>(() =>
    readJson(PREFS_KEY, { wallpaper: "pattern", fontSize: "medium" } as ChatPrefs),
  );
  const draftsKey = `mesup-drafts-${userId}`;
  const [drafts, setDrafts] = useState<Record<string, string>>(() => readJson(draftsKey, {}));
  const draftInput = useRef<HTMLTextAreaElement | null>(null);
  const chatSearchInput = useRef<HTMLInputElement | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const uploadControllers = useRef(new Map<string, AbortController>());
  const cancellingUploads = useRef(new Set<string>());
  const thumbnailRequested = useRef(new Set<string>());
  const [realtimeChannelsDown, setRealtimeChannelsDown] = useState({
    inbox: false,
    conversation: false,
  });
  const realtimeDown = realtimeChannelsDown.inbox || realtimeChannelsDown.conversation;

  const selectedRef = useRef<SelectedConversation | null>(null);
  selectedRef.current = selected;
  const conversationsRef = useRef<ConversationSummary[]>([]);
  conversationsRef.current = conversations;
  const groupConversationsRef = useRef<GroupSummary[]>([]);
  groupConversationsRef.current = groupConversations;
  const selectedGroupRef = useRef(selectedGroup);
  selectedGroupRef.current = selectedGroup;
  const listSequence = useRef(0);
  const profileSequence = useRef(0);
  const conversationSequence = useRef(0);
  const messagesPane = useRef<HTMLDivElement | null>(null);
  const skipNextScroll = useRef(false);
  const stickToBottom = useRef(true);
  const previousCount = useRef(0);
  const unreadSnapshot = useRef(0);
  const typingChannel = useRef<TypingChannel | null>(null);
  const typingExpire = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const recoveryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadConversationRef = useRef<() => Promise<void>>(async () => {});
  const pendingJump = useRef<{ conversationId: string; messageId: string } | null>(null);
  const forwardKeys = useRef(new Map<string, string>());
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryFailedRef = useRef<() => void>(() => {});
  const nextCursorRef = useRef<ConversationPageCursor | null>(null);
  nextCursorRef.current = nextCursor;
  const touch = useRef<{
    id: string;
    x: number;
    y: number;
    timer: ReturnType<typeof setTimeout>;
    longFired: boolean;
  } | null>(null);

  const profile = profileState.kind === "ready" ? profileState.profile : null;
  const selectedId = selected?.conversationId ?? null;
  const selectedOtherId = selected?.otherUserId ?? null;
  const draft = selectedId ? (drafts[selectedId] ?? "") : "";

  const showToast = useCallback((text: string) => {
    setToast(text);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 3600);
  }, []);

  // Recent searches are this device's only, and they go with the session.
  const handleSignOut = useCallback(
    async (scope: "local" | "global") => {
      await onSignOut(scope);
      try {
        localStorage.removeItem(recentsKey(userId));
      } catch {
        // Blocked storage held no recents either.
      }
    },
    [onSignOut, userId],
  );

  const openSearch = useCallback((tab: SearchTab) => {
    setSearchEntry((previous) => ({ tab, nonce: previous.nonce + 1 }));
    setSection("search");
  }, []);

  // Calm offline bar from the browser's own events — no polling to
  // detect state. Coming back retries each failed text once, in order,
  // with its idempotency key; the queue is in memory only, and the copy
  // never promises it survives a reload.
  useEffect(() => {
    const up = () => {
      setOnline(true);
      retryFailedRef.current();
    };
    const down = () => setOnline(false);
    window.addEventListener("online", up);
    window.addEventListener("offline", down);
    return () => {
      window.removeEventListener("online", up);
      window.removeEventListener("offline", down);
    };
  }, []);

  useEffect(() => writeJson(draftsKey, drafts), [draftsKey, drafts]);
  useEffect(() => writeJson(PREFS_KEY, prefs), [prefs]);

  // "System" keeps following the system while the app is open.
  useEffect(() => {
    if (themePref !== "system") return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => applyThemePreference("system");
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, [themePref]);

  useEffect(() => {
    if (!menu && !confirmBlock && !confirmDelete && !editing && !forwardOf && !fabOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenu(null);
        setConfirmBlock(null);
        setConfirmDelete(null);
        setEditing(null);
        setForwardOf(null);
        setFabOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [menu, confirmBlock, confirmDelete, editing, forwardOf, fabOpen]);

  const jumpToMessage = useCallback((messageId: string): boolean => {
    const el = document.getElementById(`mesup-msg-${messageId}`);
    if (!el) return false;
    stickToBottom.current = false;
    if (typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "center", behavior: "smooth" });
    }
    setHighlightId(messageId);
    if (highlightTimer.current) clearTimeout(highlightTimer.current);
    highlightTimer.current = setTimeout(() => setHighlightId(null), 2200);
    return true;
  }, []);

  /** Shared changes arrive as signals; one coalesced bounded refetch answers. */
  const scheduleOpenRefresh = useCallback(() => {
    if (refreshTimer.current) clearTimeout(refreshTimer.current);
    refreshTimer.current = setTimeout(() => void loadConversationRef.current(), 150);
  }, []);

  const setDraft = useCallback((value: string) => {
    const id = selectedRef.current?.conversationId;
    if (!id) return;
    setDrafts((previous) => {
      const next = { ...previous };
      if (value) next[id] = value;
      else delete next[id];
      return next;
    });
  }, []);

  const loadProfile = useCallback(async () => {
    profileSequence.current += 1;
    const sequence = profileSequence.current;
    setProfileState({ kind: "loading" });
    try {
      const own = await gateway.ownProfile(userId);
      if (sequence !== profileSequence.current) return;
      setProfileState(own ? { kind: "ready", profile: own } : { kind: "missing" });
    } catch (caught) {
      if (sequence !== profileSequence.current) return;
      setProfileState({
        kind: "error",
        message: errorMessage(caught),
        notReady: caught instanceof ChatError && caught.kind === "not-ready",
      });
    }
  }, [gateway, userId]);

  useEffect(() => {
    void loadProfile();
  }, [loadProfile]);

  // Media is probed once, after the profile is ready (the gateway caches
  // the one probe per session). Null — backend not applied yet — keeps a
  // text-only v2 chat with no mic and no paperclip, never a fake button.
  const profileId = profile?.userId ?? null;
  useEffect(() => {
    if (!profileId) return;
    let live = true;
    gateway
      .mediaCapabilities()
      .then((capabilities) => {
        if (live) setMediaCaps(capabilities);
      })
      .catch(() => {
        if (live) setMediaCaps(null);
      });
    return () => {
      live = false;
    };
  }, [gateway, profileId]);

  // One batch of signed thumbnail URLs per loaded page of images.
  useEffect(() => {
    if (!mediaCaps) return;
    const paths = messages
      .map((message) => message.attachment?.thumbnailPath)
      .filter(
        (path): path is string =>
          Boolean(path) &&
          !thumbnails[path as string] &&
          !thumbnailRequested.current.has(path as string),
      );
    if (paths.length === 0) return;
    for (const path of paths) thumbnailRequested.current.add(path);
    gateway
      .signedThumbnailUrls(paths)
      .then((urls) => setThumbnails((previous) => ({ ...previous, ...urls })))
      .catch(() => {
        // Bubbles keep their calm loading state; an explicit retry refetches.
        for (const path of paths) thumbnailRequested.current.delete(path);
      });
  }, [gateway, mediaCaps, messages, thumbnails]);

  /**
   * One list page, server order preserved. listConversationsPage is the
   * cheap Migration A probe: v3 pinned-first when A answers, else the
   * unified v2, else the old direct list — and the flags say exactly
   * which entry points may render. A transient failure throws into the
   * list error with a retry, never disguised as "no groups" or "no pin".
   * A refresh is the first page again; load-more appends behind it.
   */
  const refreshConversations = useCallback(async () => {
    listSequence.current += 1;
    const sequence = listSequence.current;
    try {
      const page = await gateway.listConversationsPage();
      if (sequence !== listSequence.current) return null;
      const openId = selectedRef.current?.conversationId;
      const openGroupId = selectedGroupRef.current?.summary.conversationId;
      const direct = page.rows
        .filter((row) => row.kind === "direct")
        .map((row) =>
          row.summary.conversationId === openId ? { ...row.summary, unreadCount: 0 } : row.summary,
        ) as ConversationSummary[];
      const groups = page.rows
        .filter((row) => row.kind === "group")
        .map((row) =>
          row.summary.conversationId === openGroupId
            ? { ...row.summary, unreadCount: 0 }
            : row.summary,
        ) as GroupSummary[];
      setGroupsAvailable(page.groupsSupported);
      setPinSupported(page.pinSupported);
      setNextCursor(page.nextCursor);
      setListOrder(page.rows.map((row) => row.summary.conversationId));
      setConversations(direct);
      setGroupConversations(groups);
      setListError(null);
      return { direct, groups };
    } catch (caught) {
      if (sequence === listSequence.current) setListError(errorMessage(caught));
      return null;
    } finally {
      if (sequence === listSequence.current) setListLoading(false);
    }
  }, [gateway]);

  /** The next bounded page, appended in server order, never re-sorted. */
  const loadMoreConversations = useCallback(async () => {
    const cursor = nextCursorRef.current;
    if (!cursor) return;
    setLoadingMore(true);
    try {
      const page = await gateway.listConversationsPage(cursor);
      // A refresh that landed meanwhile owns the list; its cursor differs.
      if (nextCursorRef.current !== cursor) return;
      setNextCursor(page.nextCursor);
      setListOrder((previous) => [
        ...previous,
        ...page.rows
          .map((row) => row.summary.conversationId)
          .filter((id) => !previous.includes(id)),
      ]);
      setConversations((previous) => [
        ...previous,
        ...(page.rows
          .filter((row) => row.kind === "direct")
          .map((row) => row.summary)
          .filter(
            (item) => !previous.some((entry) => entry.conversationId === item.conversationId),
          ) as ConversationSummary[]),
      ]);
      setGroupConversations((previous) => [
        ...previous,
        ...(page.rows
          .filter((row) => row.kind === "group")
          .map((row) => row.summary)
          .filter(
            (item) => !previous.some((entry) => entry.conversationId === item.conversationId),
          ) as GroupSummary[]),
      ]);
    } catch (caught) {
      setListError(errorMessage(caught));
    } finally {
      setLoadingMore(false);
    }
  }, [gateway]);

  const groupChanged = useCallback(() => void refreshConversations(), [refreshConversations]);

  /** Refetch whichever pane is open — direct page or group — coalesced. */
  const refreshOpenPane = useCallback(() => {
    if (selectedRef.current) scheduleOpenRefresh();
    if (selectedGroupRef.current) setGroupRefreshSignal((value) => value + 1);
  }, [scheduleOpenRefresh]);

  /**
   * One bounded recovery for events Realtime may have missed: the list
   * plus the open pane. A burst (focus + visibility + online, or two
   * channels subscribing together) collapses into a single run, and the
   * pane refetches coalesce again inside their own timers. Event-driven
   * only — this is never periodic polling.
   */
  const scheduleRecoveryRefresh = useCallback(() => {
    if (recoveryTimer.current) return;
    recoveryTimer.current = setTimeout(() => {
      recoveryTimer.current = null;
      void refreshConversations();
      refreshOpenPane();
    }, 150);
  }, [refreshConversations, refreshOpenPane]);

  const noteRealtimeStatus = useCallback(
    (source: "inbox" | "conversation", status: string) => {
      if (status === "SUBSCRIBED") {
        setRealtimeChannelsDown((previous) => ({ ...previous, [source]: false }));
        // Anything sent between the last fetch and this join (or during a
        // drop and rejoin) produced no event we could see. The inbox
        // channel recovers the list and the open pane; the conversation
        // channels refetch their own pane where they subscribe.
        if (source === "inbox") scheduleRecoveryRefresh();
      }
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
        // CLOSED is down too, not a shrug. Stale channels cannot reach
        // here: the gateway drops statuses after cleanup, and each effect
        // below ignores callbacks once it has been cleaned up.
        setRealtimeChannelsDown((previous) => ({ ...previous, [source]: true }));
      }
    },
    [scheduleRecoveryRefresh],
  );

  // A backgrounded tab, a sleeping phone, or a dropped socket can miss
  // events without ever reporting an error. Coming back — focus, visible
  // again, or back online — earns exactly one coalesced recovery.
  useEffect(() => {
    if (!profileId) return;
    const recover = () => scheduleRecoveryRefresh();
    const onVisibility = () => {
      if (document.visibilityState === "visible") scheduleRecoveryRefresh();
    };
    window.addEventListener("focus", recover);
    window.addEventListener("online", recover);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", recover);
      window.removeEventListener("online", recover);
      document.removeEventListener("visibilitychange", onVisibility);
      if (recoveryTimer.current) {
        clearTimeout(recoveryTimer.current);
        recoveryTimer.current = null;
      }
    };
  }, [profileId, scheduleRecoveryRefresh]);

  const groupRealtimeStatus = useCallback(
    (status: string) => noteRealtimeStatus("conversation", status),
    [noteRealtimeStatus],
  );

  // With no pane open there is no conversation channel, so a down flag
  // left by the last one must not keep the banner up over the list.
  useEffect(() => {
    if (selectedId || selectedGroup) return;
    setRealtimeChannelsDown((previous) =>
      previous.conversation ? { ...previous, conversation: false } : previous,
    );
  }, [selectedId, selectedGroup]);

  // Keyed on profileId, not the profile object: a display-name edit hands
  // back a fresh object, and that must not tear the inbox channel down and
  // resubscribe (a gap events can fall into) for no reason.
  useEffect(() => {
    if (!profileId) return;
    void refreshConversations();
    gateway
      .listBlockedUserIds(userId)
      .then(setBlockedIds)
      .catch(() => {});
    let live = true;
    const unsubscribe = gateway.subscribeInbox(
      userId,
      (event) => {
        if (!live) return;
        void refreshConversations();
        if (event.conversationId === null) {
          // A signal that names no conversation cannot be matched, so it
          // refreshes the open pane too instead of being half-dropped.
          refreshOpenPane();
          return;
        }
        const open = selectedRef.current;
        if (event.eventKind === "message" && open && event.conversationId === open.conversationId) {
          // Edits, tombstones, reactions, and pins all ride this signal;
          // the bounded page, not a wire payload, is the source of truth.
          scheduleOpenRefresh();
        }
        const openGroup = selectedGroupRef.current;
        if (openGroup && event.conversationId === openGroup.summary.conversationId) {
          // Same signal, same bounded refetch, inside the group pane.
          setGroupRefreshSignal((value) => value + 1);
        }
        if (event.eventKind === "read" && open && event.conversationId === open.conversationId) {
          gateway
            .readState(open.conversationId)
            .then((state) => {
              if (selectedRef.current?.conversationId === open.conversationId) {
                setReadState(state);
              }
            })
            .catch(() => {});
        }
      },
      (status) => {
        if (live) noteRealtimeStatus("inbox", status);
      },
    );
    return () => {
      live = false;
      unsubscribe();
    };
  }, [
    gateway,
    userId,
    profileId,
    refreshConversations,
    noteRealtimeStatus,
    scheduleOpenRefresh,
    refreshOpenPane,
  ]);

  const loadConversation = useCallback(async () => {
    if (!selectedId) return;
    conversationSequence.current += 1;
    const sequence = conversationSequence.current;
    const current = () =>
      sequence === conversationSequence.current &&
      selectedRef.current?.conversationId === selectedId;
    setMessagesLoading(true);
    setMessagesError(null);
    try {
      const [page, state, pin] = await Promise.all([
        gateway.getMessages(selectedId),
        gateway.readState(selectedId).catch(() => undefined),
        gateway.pinnedMessage(selectedId).catch(() => undefined),
      ]);
      if (!current()) return;
      // The unread divider is exact when the unread incoming messages are
      // inside this page: unread_count counts only the other person's
      // messages after my read pointer, so it names the first of them.
      if (unreadSnapshot.current > 0) {
        const incoming = page.filter((message) => message.senderId !== userId);
        const first = incoming[incoming.length - unreadSnapshot.current];
        setUnreadDividerId(first?.id ?? null);
        unreadSnapshot.current = 0;
      }
      setMessages((previous) =>
        mergeMessages(
          page,
          previous.filter((message) => message.conversationId === selectedId),
        ),
      );
      setHasOlder(page.length === MESSAGE_PAGE_SIZE);
      if (state !== undefined) setReadState(state);
      if (pin !== undefined) setPinned(pin);
      const jump = pendingJump.current;
      if (jump?.conversationId === selectedId) {
        pendingJump.current = null;
        if (page.some((message) => message.id === jump.messageId)) {
          stickToBottom.current = false;
          requestAnimationFrame(() => requestAnimationFrame(() => jumpToMessage(jump.messageId)));
        } else {
          showToast("الرسالة أقدم من اللي اتحمّل دلوقتي. دوس «رسائل أقدم» عشان توصلها.");
        }
      }
      const latest = page[page.length - 1];
      if (latest) {
        try {
          await gateway.markRead(selectedId, latest.id);
          if (current()) {
            setConversations((previous) =>
              previous.map((item) =>
                item.conversationId === selectedId ? { ...item, unreadCount: 0 } : item,
              ),
            );
          }
        } catch {
          // Reading still works; the badge catches up on the next open.
        }
      }
    } catch (caught) {
      if (current()) setMessagesError(errorMessage(caught));
    } finally {
      if (current()) setMessagesLoading(false);
    }
  }, [gateway, selectedId, userId, jumpToMessage, showToast]);
  loadConversationRef.current = loadConversation;

  useEffect(() => {
    void loadConversation();
  }, [loadConversation]);

  const bumpConversation = useCallback((message: ChatMessage) => {
    setConversations((previous) => {
      if (!previous.some((item) => item.conversationId === message.conversationId)) {
        return previous;
      }
      // Preview only: the row order is the server's, and the next
      // bounded refresh is what moves a chat (pinned stays pinned).
      return previous.map((item) =>
        item.conversationId === message.conversationId
          ? {
              ...item,
              lastMessageId: message.id,
              lastMessageSenderId: message.senderId,
              lastMessageBody: messagePreview(message),
              lastActivityAt: message.createdAt,
            }
          : item,
      );
    });
  }, []);

  useEffect(() => {
    if (!selectedId) return;
    let live = true;
    const unsubscribe = gateway.subscribeConversation(
      selectedId,
      (signal) => {
        if (!live) return;
        // A signal, not a row to trust: the INSERT payload has no quoted
        // body, reactions, or star, so refetch the one bounded page.
        if (signal.senderId !== userId) setOtherTyping(false);
        scheduleOpenRefresh();
      },
      (status) => {
        if (!live) return;
        noteRealtimeStatus("conversation", status);
        // Cover anything sent between the open fetch and this join, or
        // during a drop and rejoin, that no event ever announced.
        if (status === "SUBSCRIBED") scheduleOpenRefresh();
      },
    );
    return () => {
      live = false;
      unsubscribe();
    };
  }, [gateway, selectedId, userId, scheduleOpenRefresh, noteRealtimeStatus]);

  // Typing: one ephemeral broadcast channel for the open conversation only.
  useEffect(() => {
    setOtherTyping(false);
    if (!selectedId || !selectedOtherId) return;
    const channel = gateway.subscribeTyping(selectedId, userId, selectedOtherId, (typing) => {
      setOtherTyping(typing);
      if (typingExpire.current) clearTimeout(typingExpire.current);
      if (typing) {
        typingExpire.current = setTimeout(() => setOtherTyping(false), TYPING_EXPIRE_MS);
      }
    });
    typingChannel.current = channel;
    return () => {
      channel.cleanup();
      if (typingChannel.current === channel) typingChannel.current = null;
      if (typingExpire.current) clearTimeout(typingExpire.current);
    };
  }, [gateway, selectedId, selectedOtherId, userId]);

  useEffect(() => {
    const channel = typingChannel.current;
    if (!channel || !selectedId) return;
    if (!draft.trim()) {
      channel.sendTyping(false);
      return;
    }
    channel.sendTyping(true);
    const idle = setTimeout(() => channel.sendTyping(false), TYPING_IDLE_MS);
    return () => clearTimeout(idle);
  }, [draft, selectedId]);

  useEffect(() => {
    if (section !== "starred" || !profile) return;
    let live = true;
    setStarredLoading(true);
    setStarredError(null);
    gateway
      .listStarredWithContext()
      .then((found) => {
        if (live) setStarred(found.results);
      })
      .catch((caught: unknown) => {
        if (live) setStarredError(errorMessage(caught));
      })
      .finally(() => {
        if (live) setStarredLoading(false);
      });
    return () => {
      live = false;
    };
  }, [gateway, section, profile]);

  const chooseConversation = useCallback((next: SelectedConversation | null, unread = 0) => {
    unreadSnapshot.current = unread;
    stickToBottom.current = true;
    previousCount.current = 0;
    setMessages([]);
    setMessagesError(null);
    setHasOlder(false);
    setReadState(null);
    setEmojiOpen(false);
    setInfoOpen(false);
    setChatSearchOpen(false);
    setChatQuery("");
    setUnreadDividerId(null);
    setShowDown(false);
    setNewBelow(0);
    setMenu(null);
    setPinned(null);
    setReplyTo(null);
    setEditing(null);
    setConfirmDelete(null);
    setForwardOf(null);
    setHighlightId(null);
    setRecording(false);
    setAttachmentDraft((previous) => {
      if (previous?.previewUrl) URL.revokeObjectURL(previous.previewUrl);
      return null;
    });
    setSelected(next);
    setSelectedGroup(null);
  }, []);

  const openGroup = useCallback(
    (item: GroupSummary, jumpMessageId: string | null = null) => {
      chooseConversation(null);
      setSelectedGroup({ summary: item, initialUnread: item.unreadCount, jumpMessageId });
    },
    [chooseConversation],
  );

  const scrollToBottom = useCallback((smooth: boolean) => {
    const pane = messagesPane.current;
    if (!pane) return;
    if (typeof pane.scrollTo === "function") {
      pane.scrollTo({ top: pane.scrollHeight, behavior: smooth ? "smooth" : "auto" });
    } else {
      pane.scrollTop = pane.scrollHeight;
    }
  }, []);

  const openPending = useMemo(
    () =>
      pending.filter(
        (item) =>
          item.conversationId === selectedId &&
          !messages.some((message) => message.clientMessageId === item.clientMessageId),
      ),
    [pending, selectedId, messages],
  );

  const openUploads = useMemo(
    () =>
      uploads.filter(
        (item) =>
          item.conversationId === selectedId &&
          !messages.some((message) => message.clientMessageId === item.clientMessageId),
      ),
    [uploads, selectedId, messages],
  );

  useEffect(() => {
    const count = messages.length + openPending.length + openUploads.length;
    if (skipNextScroll.current) {
      skipNextScroll.current = false;
      previousCount.current = count;
      return;
    }
    if (count === 0) return;
    const grew = count - previousCount.current;
    previousCount.current = count;
    if (stickToBottom.current) {
      scrollToBottom(grew > 0 && grew <= 2);
    } else if (grew > 0) {
      setNewBelow((value) => value + grew);
      setShowDown(true);
    }
  }, [messages, openPending, openUploads, scrollToBottom]);

  // Opening a panel shrinks the pane; a reader parked at the bottom
  // stays at the bottom instead of watching the last message clip.
  const panelState = `${infoOpen}-${emojiOpen}-${chatSearchOpen}-${otherTyping}`;
  useEffect(() => {
    if (panelState && stickToBottom.current) scrollToBottom(false);
  }, [panelState, scrollToBottom]);

  useEffect(() => {
    const el = draftInput.current;
    if (!el || draft === undefined || !selectedId || section !== "chats") return;
    el.style.height = "auto";
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 24), 132)}px`;
  }, [draft, selectedId, section]);

  const chatMatches = useMemo(() => {
    const needle = chatQuery.trim().toLowerCase();
    if (!needle) return [];
    return messages
      .filter((message) => message.body.toLowerCase().includes(needle))
      .map((message) => message.id);
  }, [messages, chatQuery]);

  if (profileState.kind === "loading") {
    return (
      <main className="auth-main">
        <StatePanel kind="loading" title="بنجيب ملفك" description="ثانية واحدة." />
      </main>
    );
  }
  if (profileState.kind === "missing") {
    return (
      <ProfileSetup
        userId={userId}
        gateway={gateway}
        onCreated={(created) => setProfileState({ kind: "ready", profile: created })}
        onSignOut={handleSignOut}
      />
    );
  }
  if (profileState.kind === "error" || !profile) {
    const message = profileState.kind === "error" ? profileState.message : GENERIC_ERROR;
    return (
      <main className="auth-main">
        <section className="auth-card" aria-labelledby="chat-unavailable-title">
          <p className="auth-card__eyebrow">MesUp</p>
          <h1 className="auth-card__title" id="chat-unavailable-title">
            {profileState.kind === "error" && profileState.notReady
              ? "المحادثات لسه مش جاهزة"
              : "المحادثات مش متاحة دلوقتي"}
          </h1>
          <p className="auth-card__lead" role="alert">
            {message}
          </p>
          <div className="auth-actions">
            <button
              className="button button--primary"
              type="button"
              onClick={() => void loadProfile()}
            >
              جرّب تاني
            </button>
            <AccountControls onSignOut={handleSignOut} />
          </div>
        </section>
      </main>
    );
  }

  const startConversation = (person: Profile) => {
    if (startingUserId) return;
    setStartingUserId(person.userId);
    gateway
      .createDirectConversation(person.userId)
      .then((conversationId) => {
        const known = conversationsRef.current.find(
          (item) => item.conversationId === conversationId,
        );
        chooseConversation(
          {
            conversationId,
            otherUserId: person.userId,
            otherUsername: person.username,
            otherDisplayName: person.displayName,
          },
          known?.unreadCount ?? 0,
        );
        setSection("chats");
        setFilter("all");
        void refreshConversations();
      })
      .catch((caught: unknown) => showToast(errorMessage(caught)))
      .finally(() => setStartingUserId(null));
  };

  const loadOlder = () => {
    const oldest = messages[0];
    if (!selected || !oldest || loadingOlder) return;
    setLoadingOlder(true);
    const pane = messagesPane.current;
    const beforeHeight = pane?.scrollHeight ?? 0;
    const beforeTop = pane?.scrollTop ?? 0;
    skipNextScroll.current = true;
    const conversationId = selected.conversationId;
    gateway
      .getMessages(conversationId, { createdAt: oldest.createdAt, id: oldest.id })
      .then((page) => {
        if (selectedRef.current?.conversationId !== conversationId) return;
        setMessages((previous) => mergeMessages(previous, page));
        setHasOlder(page.length === MESSAGE_PAGE_SIZE);
        // Keep the reader on the same message after older ones land above.
        requestAnimationFrame(() => {
          const now = messagesPane.current;
          if (now) now.scrollTop = beforeTop + (now.scrollHeight - beforeHeight);
        });
      })
      .catch((caught: unknown) => {
        if (selectedRef.current?.conversationId === conversationId) {
          setMessagesError(errorMessage(caught));
        }
      })
      .finally(() => setLoadingOlder(false));
  };

  const deliver = (item: PendingMessage) => {
    const request = item.replyTo
      ? gateway.sendReply(item.conversationId, item.clientMessageId, item.body, item.replyTo.id)
      : gateway.sendMessage(item.conversationId, item.clientMessageId, item.body);
    request
      .then((sent) => {
        // The reply RPC returns the pointer; the quote we already hold
        // fills the bubble until the next bounded page confirms it.
        const message = item.replyTo
          ? { ...sent, replySenderId: item.replyTo.senderId, replyBody: item.replyTo.body }
          : sent;
        setPending((previous) =>
          previous.filter((entry) => entry.clientMessageId !== item.clientMessageId),
        );
        if (selectedRef.current?.conversationId === message.conversationId) {
          setMessages((previous) => mergeMessages(previous, [message]));
        }
        if (conversationsRef.current.some((c) => c.conversationId === message.conversationId)) {
          bumpConversation(message);
        } else {
          void refreshConversations();
        }
      })
      .catch((caught: unknown) => {
        // The bubble stays, marked failed, with its idempotency key: a
        // retry after a disconnect can never duplicate the message.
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
    if (!selected || !body || blockedIds.includes(selected.otherUserId)) return;
    const item: PendingMessage = {
      clientMessageId: crypto.randomUUID(),
      conversationId: selected.conversationId,
      body,
      createdAt: new Date().toISOString(),
      status: "sending",
      error: null,
      replyTo: replyTo
        ? { id: replyTo.id, senderId: replyTo.senderId, body: messagePreview(replyTo) }
        : null,
    };
    stickToBottom.current = true;
    setPending((previous) => [...previous, item]);
    setDraft("");
    setReplyTo(null);
    typingChannel.current?.sendTyping(false);
    deliver(item);
  };

  const retry = (item: PendingMessage) => {
    const next = { ...item, status: "sending" as const, error: null };
    setPending((previous) =>
      previous.map((entry) => (entry.clientMessageId === item.clientMessageId ? next : entry)),
    );
    deliver(next);
  };

  retryFailedRef.current = () => {
    for (const item of pending.filter((entry) => entry.status === "failed")) retry(item);
  };

  /* ------------------------------------------------------ media uploads
   * Reserve -> TUS to the exact reserved paths -> finalize, all inside
   * the gateway. Retry is manual and reuses the same client_message_id,
   * reservation, and finished parts; cancel aborts the TUS upload, then
   * cancels the reservation and removes its objects. No retry storm. */
  const patchUpload = (id: string, patch: (item: PendingUpload) => PendingUpload) =>
    setUploads((previous) =>
      previous.map((item) => (item.clientMessageId === id ? patch(item) : item)),
    );

  const startUpload = (item: PendingUpload) => {
    const controller = new AbortController();
    uploadControllers.current.set(item.clientMessageId, controller);
    patchUpload(item.clientMessageId, (current) => ({
      ...current,
      status: "uploading",
      error: null,
    }));
    gateway
      .sendMedia(
        {
          conversationId: item.conversationId,
          clientMessageId: item.clientMessageId,
          media: item.media,
          caption: item.caption,
          replyToMessageId: item.replyTo?.id ?? null,
          reservation: item.reservation,
          uploadedParts: item.uploadedParts,
        },
        {
          signal: controller.signal,
          onProgress: (progress) =>
            patchUpload(item.clientMessageId, (current) => ({ ...current, progress })),
          onReservation: (reservation) => {
            // Cancelled while the reservation was in flight: clean it up
            // instead of leaving an orphan to expire.
            if (cancellingUploads.current.has(item.clientMessageId)) {
              void gateway.cancelMediaUpload(reservation).catch(() => {});
              return;
            }
            patchUpload(item.clientMessageId, (current) => ({ ...current, reservation }));
          },
          onPartUploaded: (part) =>
            patchUpload(item.clientMessageId, (current) => ({
              ...current,
              uploadedParts: current.uploadedParts.includes(part)
                ? current.uploadedParts
                : [...current.uploadedParts, part],
            })),
        },
      )
      .then((sent) => {
        const message =
          item.replyTo && !sent.replyBody
            ? { ...sent, replySenderId: item.replyTo.senderId, replyBody: item.replyTo.body }
            : sent;
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
        setUploads((previous) =>
          previous.filter((entry) => entry.clientMessageId !== item.clientMessageId),
        );
        if (selectedRef.current?.conversationId === message.conversationId) {
          setMessages((previous) => mergeMessages(previous, [message]));
        }
        if (conversationsRef.current.some((c) => c.conversationId === message.conversationId)) {
          bumpConversation(message);
        } else {
          void refreshConversations();
        }
      })
      .catch((caught: unknown) => {
        if (cancellingUploads.current.has(item.clientMessageId)) return;
        if (caught instanceof DOMException && caught.name === "AbortError") return;
        patchUpload(item.clientMessageId, (current) => ({
          ...current,
          status: "failed",
          error: errorMessage(caught),
        }));
      })
      .finally(() => uploadControllers.current.delete(item.clientMessageId));
  };

  const enqueueMedia = (media: PreparedMedia, caption: string, previewUrl: string | null) => {
    if (!selected || blockedIds.includes(selected.otherUserId)) return;
    const item: PendingUpload = {
      clientMessageId: crypto.randomUUID(),
      conversationId: selected.conversationId,
      media,
      caption: caption.trim(),
      createdAt: new Date().toISOString(),
      progress: 0,
      status: "uploading",
      error: null,
      replyTo: replyTo
        ? { id: replyTo.id, senderId: replyTo.senderId, body: messagePreview(replyTo) }
        : null,
      reservation: null,
      uploadedParts: [],
      previewUrl,
    };
    stickToBottom.current = true;
    setUploads((previous) => [...previous, item]);
    setReplyTo(null);
    setRecording(false);
    setAttachmentDraft(null);
    startUpload(item);
  };

  const cancelUpload = (item: PendingUpload) => {
    cancellingUploads.current.add(item.clientMessageId);
    uploadControllers.current.get(item.clientMessageId)?.abort();
    if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    setUploads((previous) =>
      previous.filter((entry) => entry.clientMessageId !== item.clientMessageId),
    );
    if (item.reservation) {
      gateway
        .cancelMediaUpload(item.reservation)
        .catch(() => showToast("اتلغى الرفع من عندك، وتنضيف الملف من التخزين هيتحاول تاني لاحقًا."))
        .finally(() => cancellingUploads.current.delete(item.clientMessageId));
    } else {
      cancellingUploads.current.delete(item.clientMessageId);
    }
  };

  const pickFile = (file: File | undefined) => {
    if (!file || !mediaCaps || preparing) return;
    setPreparing(true);
    prepareAttachment(file, mediaCaps)
      .then((media) =>
        setAttachmentDraft({
          media,
          previewUrl: media.kind === "image" ? URL.createObjectURL(media.blob) : null,
          caption: "",
        }),
      )
      .catch((caught: unknown) => showToast(errorMessage(caught)))
      .finally(() => setPreparing(false));
  };

  const applyFlags = (conversationId: string, flags: Partial<ConversationFlags>) => {
    setMenu(null);
    gateway
      .updateConversationFlags(userId, conversationId, flags)
      .then((saved) => {
        setConversations((previous) =>
          previous.map((item) =>
            item.conversationId === conversationId ? { ...item, ...saved } : item,
          ),
        );
        showToast(
          flags.archived !== undefined
            ? saved.archived
              ? "اتأرشفت المحادثة"
              : "رجعت المحادثة من الأرشيف"
            : saved.muted
              ? "اتكتمت المحادثة"
              : "اتلغى كتم المحادثة",
        );
      })
      .catch((caught: unknown) => showToast(errorMessage(caught)));
  };

  const applyGroupFlags = (item: GroupSummary, flags: Partial<ConversationFlags>) => {
    setMenu(null);
    gateway
      .setGroupPreferences(item.conversationId, flags)
      .then((saved) => {
        setGroupConversations((previous) =>
          previous.map((entry) =>
            entry.conversationId === item.conversationId ? { ...entry, ...saved } : entry,
          ),
        );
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
      .catch((caught: unknown) => showToast(errorMessage(caught)));
  };

  const doBlock = (person: SelectedConversation) => {
    setConfirmBlock(null);
    setMenu(null);
    gateway
      .blockUser(userId, person.otherUserId)
      .then(() => {
        setBlockedIds((previous) =>
          previous.includes(person.otherUserId) ? previous : [...previous, person.otherUserId],
        );
        showToast(`حظرت ${person.otherDisplayName}`);
      })
      .catch((caught: unknown) => showToast(errorMessage(caught)));
  };

  const doUnblock = (person: SelectedConversation) => {
    setMenu(null);
    gateway
      .unblockUser(userId, person.otherUserId)
      .then(() => {
        setBlockedIds((previous) => previous.filter((id) => id !== person.otherUserId));
        showToast(`اتلغى حظر ${person.otherDisplayName}`);
      })
      .catch((caught: unknown) => showToast(errorMessage(caught)));
  };

  const copyText = async (body: string) => {
    setMenu(null);
    try {
      await navigator.clipboard.writeText(body);
      showToast("اتنسخت الرسالة");
    } catch {
      const area = document.createElement("textarea");
      area.value = body;
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand("copy");
      area.remove();
      showToast(ok ? "اتنسخت الرسالة" : "ما قدرناش ننسخ الرسالة");
    }
  };

  const jumpToMatch = (index: number) => {
    if (chatMatches.length === 0) return;
    const next = ((index % chatMatches.length) + chatMatches.length) % chatMatches.length;
    setChatMatch(next);
    stickToBottom.current = false;
    const el = document.getElementById(`mesup-msg-${chatMatches[next]}`);
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  };

  const openMenu = (
    event: ReactMouseEvent,
    build: (x: number, y: number) => MenuState,
    height = 300,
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

  /* ------------------------------------------------ message tools */
  const patchMessage = (id: string, patch: (message: ChatMessage) => ChatMessage) =>
    setMessages((previous) =>
      previous.map((message) => (message.id === id ? patch(message) : message)),
    );

  const startReply = (message: ChatMessage) => {
    setMenu(null);
    setReplyTo(message);
    requestAnimationFrame(() => draftInput.current?.focus());
  };

  const react = (message: ChatMessage, emoji: ReactionEmoji) => {
    setMenu(null);
    const mine = message.reactions.find((reaction) => reaction.userId === userId);
    const removing = mine?.emoji === emoji;
    const before = message.reactions;
    patchMessage(message.id, (current) => ({
      ...current,
      reactions: nextReactions(current.reactions, userId, removing ? null : emoji),
    }));
    const request = removing
      ? gateway.removeReaction(message.conversationId, message.id)
      : gateway.setReaction(message.conversationId, message.id, emoji);
    request.catch((caught: unknown) => {
      patchMessage(message.id, (current) => ({ ...current, reactions: before }));
      showToast(errorMessage(caught));
    });
  };

  const toggleStar = (message: ChatMessage) => {
    setMenu(null);
    const next = !message.starred;
    gateway
      .setStarred(message.conversationId, message.id, next)
      .then(() => {
        patchMessage(message.id, (current) => ({ ...current, starred: next }));
        if (!next)
          setStarred((previous) => previous.filter((item) => item.messageId !== message.id));
        showToast(next ? "اتضافت للمميزة بنجمة" : "اتشالت النجمة");
      })
      .catch((caught: unknown) => showToast(errorMessage(caught)));
  };

  const pin = (message: ChatMessage) => {
    setMenu(null);
    gateway
      .pinMessage(message.conversationId, message.id)
      .then(() => {
        setPinned({
          messageId: message.id,
          senderId: message.senderId,
          body: messagePreview(message),
          createdAt: message.createdAt,
          pinnedBy: userId,
          pinnedAt: new Date().toISOString(),
        });
        showToast("اتثبتت الرسالة فوق المحادثة");
      })
      .catch((caught: unknown) => showToast(errorMessage(caught)));
  };

  const unpin = () => {
    setMenu(null);
    if (!selected) return;
    gateway
      .unpinMessage(selected.conversationId)
      .then(() => {
        setPinned(null);
        showToast("اتلغى تثبيت الرسالة");
      })
      .catch((caught: unknown) => showToast(errorMessage(caught)));
  };

  const deleteForMe = (message: ChatMessage) => {
    if (actionBusy) return;
    setActionBusy(true);
    gateway
      .deleteMessageForMe(message.conversationId, message.id)
      .then(() => {
        setConfirmDelete(null);
        setMessages((previous) => previous.filter((item) => item.id !== message.id));
        setStarred((previous) => previous.filter((item) => item.messageId !== message.id));
        if (pinned?.messageId === message.id) setPinned(null);
        if (replyTo?.id === message.id) setReplyTo(null);
        showToast("اتحذفت عندك بس");
      })
      .catch((caught: unknown) => showToast(errorMessage(caught)))
      .finally(() => setActionBusy(false));
  };

  const deleteForEveryone = (message: ChatMessage) => {
    if (actionBusy) return;
    setActionBusy(true);
    const request =
      message.attachment && message.kind !== "text"
        ? gateway
            .deleteMediaForEveryone(message.conversationId, message.id, message.attachment)
            .then(({ cleanupPending }) => cleanupPending)
        : gateway.deleteMessageForEveryone(message.conversationId, message.id).then(() => false);
    request
      .then((cleanupPending) => {
        setConfirmDelete(null);
        patchMessage(message.id, (current) => ({
          ...current,
          body: "",
          attachment: null,
          deletedAt: new Date().toISOString(),
          replyToMessageId: null,
          replySenderId: null,
          replyBody: null,
          reactions: [],
          starred: false,
        }));
        setStarred((previous) => previous.filter((item) => item.messageId !== message.id));
        if (pinned?.messageId === message.id) setPinned(null);
        if (replyTo?.id === message.id) setReplyTo(null);
        void refreshConversations();
        showToast(
          cleanupPending
            ? "اتحذفت الرسالة عند الجميع، ومسح الملف من التخزين هيتحاول تاني لاحقًا."
            : "اتحذفت عند الجميع",
        );
      })
      .catch((caught: unknown) => showToast(errorMessage(caught)))
      .finally(() => setActionBusy(false));
  };

  const saveEdit = () => {
    if (!editing || actionBusy || !editing.body.trim()) return;
    setActionBusy(true);
    const { message } = editing;
    const body = editing.body.trim();
    gateway
      .editMessage(message.conversationId, message.id, body)
      .then((editedAt) => {
        patchMessage(message.id, (current) => ({ ...current, body, editedAt }));
        if (pinned?.messageId === message.id) setPinned({ ...pinned, body });
        setEditing(null);
        void refreshConversations();
        showToast("اتعدّلت الرسالة");
      })
      .catch((caught: unknown) => showToast(errorMessage(caught)))
      .finally(() => setActionBusy(false));
  };

  const doForward = (message: ChatMessage, target: ConversationSummary) => {
    if (actionBusy) return;
    setActionBusy(true);
    // One idempotency key per message+target until it lands, so an
    // ambiguous network failure can be retried without a duplicate.
    const keyName = `${message.id}:${target.conversationId}`;
    const key = forwardKeys.current.get(keyName) ?? crypto.randomUUID();
    forwardKeys.current.set(keyName, key);
    gateway
      .forwardMessage(message.conversationId, message.id, target.conversationId, key)
      .then(() => {
        forwardKeys.current.delete(keyName);
        setForwardOf(null);
        void refreshConversations();
        showToast(`اتحوّلت الرسالة لـ${target.otherDisplayName}`);
      })
      .catch((caught: unknown) => showToast(errorMessage(caught)))
      .finally(() => setActionBusy(false));
  };

  /** A group outside the loaded pages, named by the server: fetch its
   *  real details once, then open it like any listed group. */
  const openGroupById = (conversationId: string, jumpMessageId: string | null = null) => {
    const known = groupConversationsRef.current.find(
      (entry) => entry.conversationId === conversationId,
    );
    setSection("chats");
    if (known) {
      openGroup(known, jumpMessageId);
      return;
    }
    gateway
      .getGroup(conversationId)
      .then((details) => {
        if (!details) {
          showToast("الجروب ده مش متاح دلوقتي.");
          return;
        }
        openGroup(
          {
            conversationId: details.conversationId,
            title: details.title,
            description: details.description,
            memberCount: details.memberCount,
            myRole: details.myRole,
            muted: details.muted,
            archived: details.archived,
            pinnedAt: null,
            unreadCount: details.unreadCount,
            lastMessageId: details.lastMessageId,
            lastMessageSenderId: null,
            lastMessageSenderDisplayName: null,
            lastMessageBody: null,
            lastActivityAt: details.lastActivityAt,
          },
          jumpMessageId,
        );
      })
      .catch((caught: unknown) => showToast(errorMessage(caught)));
  };

  /** Search / starred jump. Context rows open a chat outside the loaded
   *  list; a message older than the loaded page still says so honestly
   *  (no messages-around RPC exists, per the matrix). */
  const openContextMessage = (item: MessageContextResult) => {
    if (item.kind === "group") {
      openGroupById(item.conversationId, item.messageId);
      return;
    }
    const loadedGroup = groupConversationsRef.current.find(
      (entry) => entry.conversationId === item.conversationId,
    );
    if (loadedGroup) {
      setSection("chats");
      openGroup(loadedGroup, item.messageId);
      return;
    }
    const loaded = conversationsRef.current.find(
      (entry) => entry.conversationId === item.conversationId,
    );
    const person = loaded
      ? {
          conversationId: loaded.conversationId,
          otherUserId: loaded.otherUserId,
          otherUsername: loaded.otherUsername,
          otherDisplayName: loaded.otherDisplayName,
        }
      : item.otherUserId && item.otherUsername && item.otherDisplayName
        ? {
            conversationId: item.conversationId,
            otherUserId: item.otherUserId,
            otherUsername: item.otherUsername,
            otherDisplayName: item.otherDisplayName,
          }
        : null;
    if (!person) {
      showToast("المحادثة دي مش في القائمة المحملة دلوقتي. حمّل محادثات أقدم وحاول تاني.");
      return;
    }
    setSection("chats");
    if (selectedRef.current?.conversationId === item.conversationId) {
      if (!jumpToMessage(item.messageId)) {
        showToast("الرسالة أقدم من اللي اتحمّل دلوقتي. دوس «رسائل أقدم» عشان توصلها.");
      }
      return;
    }
    pendingJump.current = { conversationId: item.conversationId, messageId: item.messageId };
    chooseConversation(person, loaded?.unreadCount ?? 0);
  };

  const openSearchConversation = (item: ConversationSearchResult) => {
    setSection("chats");
    setFilter("all");
    if (item.kind === "group") {
      openGroupById(item.conversationId);
      return;
    }
    if (!item.otherUserId || !item.otherUsername || !item.otherDisplayName) return;
    chooseConversation(
      {
        conversationId: item.conversationId,
        otherUserId: item.otherUserId,
        otherUsername: item.otherUsername,
        otherDisplayName: item.otherDisplayName,
      },
      item.unreadCount,
    );
  };

  /** Own participant row only; the refreshed first page carries the
   *  server's new order, so a pin is never a local re-sort. */
  const togglePinChat = (conversationId: string, pinned: boolean) => {
    setMenu(null);
    gateway
      .setConversationPinned(conversationId, !pinned)
      .then((result) => {
        if (!result.supported) {
          setPinSupported(false);
          return;
        }
        showToast(pinned ? "اتلغى تثبيت المحادثة" : "اتثبتت المحادثة فوق القائمة");
        void refreshConversations();
      })
      .catch((caught: unknown) => showToast(errorMessage(caught)));
  };

  const unstarCard = (item: StarredContextResult) => {
    const request =
      item.kind === "group" ||
      groupConversationsRef.current.some((entry) => entry.conversationId === item.conversationId)
        ? gateway.setGroupStarred(item.conversationId, item.messageId, false)
        : gateway.setStarred(item.conversationId, item.messageId, false);
    request
      .then(() => {
        setStarred((previous) => previous.filter((entry) => entry.messageId !== item.messageId));
        patchMessage(item.messageId, (current) => ({ ...current, starred: false }));
        showToast("اتشالت النجمة");
      })
      .catch((caught: unknown) => showToast(errorMessage(caught)));
  };

  /** Touch only: long-press opens the menu, a left swipe replies. Vertical
   * scrolling stays with the browser through touch-action: pan-y. */
  const bubbleTouch = (message: ChatMessage, blocked: boolean) => ({
    onPointerDown: (event: ReactPointerEvent) => {
      if (event.pointerType === "mouse") return;
      const { clientX: x, clientY: y } = event;
      const timer = setTimeout(() => {
        if (touch.current?.id !== message.id) return;
        touch.current.longFired = true;
        const point = menuPoint(x, y, 470, 280);
        setMenu({ kind: "message", message, x: point.x, y: point.y });
      }, 480);
      touch.current = { id: message.id, x, y, timer, longFired: false };
    },
    onPointerMove: (event: ReactPointerEvent) => {
      const current = touch.current;
      if (!current || current.id !== message.id || current.longFired) return;
      const dx = event.clientX - current.x;
      if (Math.abs(dx) > 10 || Math.abs(event.clientY - current.y) > 10) {
        clearTimeout(current.timer);
      }
      if (!message.deletedAt && !blocked) {
        setSwipe({ id: message.id, dx: Math.max(-76, Math.min(0, dx)) });
      }
    },
    onPointerUp: (event: ReactPointerEvent) => {
      const current = touch.current;
      if (!current || current.id !== message.id) return;
      clearTimeout(current.timer);
      const dx = event.clientX - current.x;
      touch.current = null;
      setSwipe(null);
      if (!current.longFired && dx <= -56 && !message.deletedAt && !blocked) {
        startReply(message);
      }
    },
    onPointerCancel: () => {
      if (touch.current) clearTimeout(touch.current.timer);
      touch.current = null;
      setSwipe(null);
    },
  });

  const readReceiptId = lastReadOwnMessageId(
    messages,
    userId,
    readState?.otherLastReadMessageId ?? null,
  );
  const archivedCount =
    conversations.filter((item) => item.archived).length +
    groupConversations.filter((item) => item.archived).length;
  // Unread chats, not messages, over the loaded pages — labelled as
  // loaded whenever another page exists, never an account total.
  const unreadChats = [...conversations, ...groupConversations].filter(
    (item) => !item.archived && item.unreadCount > 0,
  ).length;
  const passesFilter = (
    kind: "direct" | "group",
    item: { archived: boolean; unreadCount: number },
  ) =>
    filter === "archived"
      ? item.archived
      : filter === "unread"
        ? !item.archived && item.unreadCount > 0
        : filter === "groups"
          ? kind === "group" && !item.archived
          : !item.archived;
  // Server order exactly (pinned first with Migration A); filters only
  // hide rows from the loaded pages, they never re-sort them.
  const visibleEntries = listOrder.flatMap<ListEntry>((id) => {
    const direct = conversations.find((item) => item.conversationId === id);
    if (direct) {
      return passesFilter("direct", direct) ? [{ kind: "direct" as const, item: direct }] : [];
    }
    const group = groupConversations.find((item) => item.conversationId === id);
    return group && passesFilter("group", group) ? [{ kind: "group" as const, item: group }] : [];
  });
  const listCount = conversations.length + groupConversations.length;
  const readPointer = readState?.otherLastReadMessageId
    ? messages.findIndex((message) => message.id === readState.otherLastReadMessageId)
    : -1;
  const selectedSummary = conversations.find((item) => item.conversationId === selectedId);
  const selectedBlocked = selected ? blockedIds.includes(selected.otherUserId) : false;
  const mobileView = section !== "chats" ? "settings" : selected || selectedGroup ? "chat" : "list";
  const nameOf = (conversationId: string) => {
    const direct = conversations.find((item) => item.conversationId === conversationId);
    if (direct) return { name: direct.otherDisplayName, seed: direct.otherUsername };
    const group = groupConversations.find((item) => item.conversationId === conversationId);
    return group ? { name: group.title, seed: group.conversationId } : undefined;
  };

  const menuItem = (icon: LucideIcon, label: string, onClick: () => void, danger = false) => (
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

  const conversationActions = (
    person: SelectedConversation,
    flags: ConversationFlags & { pinnedAt?: string | null },
    withInfo: boolean,
  ) => {
    const blocked = blockedIds.includes(person.otherUserId);
    return (
      <>
        {withInfo
          ? menuItem(ICONS.info, "معلومات جهة الاتصال", () => {
              setMenu(null);
              if (selectedRef.current?.conversationId !== person.conversationId) {
                chooseConversation(person);
              }
              setInfoOpen(true);
            })
          : null}
        {pinSupported
          ? menuItem(
              flags.pinnedAt ? ICONS.pinOff : ICONS.pin,
              flags.pinnedAt ? "إلغاء تثبيت المحادثة" : "تثبيت المحادثة فوق",
              () => togglePinChat(person.conversationId, Boolean(flags.pinnedAt)),
            )
          : null}
        {menuItem(
          flags.muted ? ICONS.bell : ICONS.bellOff,
          flags.muted ? "إلغاء الكتم" : "كتم المحادثة",
          () => applyFlags(person.conversationId, { muted: !flags.muted }),
        )}
        {menuItem(ICONS.archive, flags.archived ? "إلغاء الأرشفة" : "أرشفة المحادثة", () =>
          applyFlags(person.conversationId, { archived: !flags.archived }),
        )}
        {blocked
          ? menuItem(ICONS.block, "إلغاء الحظر", () => doUnblock(person))
          : menuItem(
              ICONS.block,
              "حظر",
              () => {
                setMenu(null);
                setConfirmBlock(person);
              },
              true,
            )}
      </>
    );
  };

  return (
    <main className="chat-main" data-wallpaper={prefs.wallpaper} data-font-size={prefs.fontSize}>
      {!online ? (
        <div className="rasha-offline" role="status">
          <Icon icon={ICONS.offline} size={18} />
          <span>
            مفيش اتصال دلوقتي. اللي قدامك آخر حاجة اتحملت، والرسالة اللي ما اتبعتش هتفضل في مكانها
            وهنحاول نبعتها مرة لما النت يرجع، طول ما الشاشة مفتوحة.
          </span>
        </div>
      ) : null}
      <div
        className={`chat-layout${infoOpen && (selected || selectedGroup) ? " chat-layout--info" : ""}`}
        data-mobile-view={mobileView}
      >
        {/* One rail: icons on desktop, the bottom bar on a phone. Only
            sections that really exist. */}
        <nav className="chat-rail" aria-label="أقسام MesUp">
          <span className="chat-rail__mark">
            <MesUpMark size={36} />
          </span>
          <button
            type="button"
            className={
              section === "chats" ? "chat-rail__item chat-rail__item--on" : "chat-rail__item"
            }
            aria-label="المحادثات"
            aria-current={section === "chats" ? "page" : undefined}
            onClick={() => setSection("chats")}
          >
            <span className="chat-rail__icon">
              <Icon icon={ICONS.chats} size={24} />
              {unreadChats > 0 ? (
                <span className="chat-rail__badge" aria-hidden="true">
                  {unreadChats > 99 ? "99+" : unreadChats}
                </span>
              ) : null}
            </span>
            <span className="chat-rail__label">المحادثات</span>
          </button>
          <button
            type="button"
            className={
              section === "search" ? "chat-rail__item chat-rail__item--on" : "chat-rail__item"
            }
            aria-label="البحث"
            aria-current={section === "search" ? "page" : undefined}
            onClick={() => openSearch("people")}
          >
            <span className="chat-rail__icon">
              <Icon icon={ICONS.search} size={23} />
            </span>
            <span className="chat-rail__label">البحث</span>
          </button>
          <button
            type="button"
            className={
              section === "starred" ? "chat-rail__item chat-rail__item--on" : "chat-rail__item"
            }
            aria-label="المميزة بنجمة"
            aria-current={section === "starred" ? "page" : undefined}
            onClick={() => setSection("starred")}
          >
            <span className="chat-rail__icon">
              <Icon icon={ICONS.star} size={23} filled={section === "starred"} />
            </span>
            <span className="chat-rail__label">المميزة</span>
          </button>
          <span className="chat-rail__spacer" />
          <button
            type="button"
            className={
              section === "settings" ? "chat-rail__item chat-rail__item--on" : "chat-rail__item"
            }
            aria-label="الإعدادات"
            aria-current={section === "settings" ? "page" : undefined}
            onClick={() => setSection("settings")}
          >
            <span className="chat-rail__icon">
              <Icon icon={ICONS.settings} size={24} />
            </span>
            <span className="chat-rail__label">الإعدادات</span>
          </button>
          <button
            type="button"
            className="chat-rail__profile"
            aria-label="ملفك"
            onClick={() => setSection("settings")}
          >
            <Avatar name={profile.displayName} username={profile.username} size="sm" />
          </button>
        </nav>

        <aside
          className="chat-sidebar"
          aria-label={
            section === "settings"
              ? "الإعدادات"
              : section === "starred"
                ? "الرسائل المميزة بنجمة"
                : section === "search"
                  ? "البحث"
                  : "قائمة المحادثات"
          }
        >
          {section === "search" ? (
            <UnifiedSearch
              key={`${searchEntry.tab}-${searchEntry.nonce}`}
              gateway={gateway}
              userId={userId}
              aSupported={pinSupported}
              initialTab={searchEntry.tab}
              onClose={() => setSection("chats")}
              onStartPerson={startConversation}
              onOpenConversation={openSearchConversation}
              onOpenMessage={openContextMessage}
              loadedName={nameOf}
              startingUserId={startingUserId}
            />
          ) : section === "starred" ? (
            <div className="chat-starred">
              <div className="chat-settings__head">
                <button
                  className="chat-icon-button"
                  type="button"
                  aria-label="رجوع"
                  onClick={() => setSection("chats")}
                >
                  <Icon icon={ICONS.back} />
                </button>
                <h2>المميزة بنجمة</h2>
              </div>
              <div className="chat-sidebar__scroll">
                {starredError ? (
                  <p className="auth-alert auth-alert--error" role="alert">
                    {starredError}
                  </p>
                ) : starredLoading ? (
                  <div className="chat-skeletons" role="status" aria-label="بنجيب المميزة">
                    {[0, 1, 2].map((n) => (
                      <div key={n} className="chat-skeleton">
                        <span className="chat-skeleton__avatar" />
                        <span className="chat-skeleton__lines">
                          <span />
                          <span />
                        </span>
                      </div>
                    ))}
                  </div>
                ) : starred.length === 0 ? (
                  <div className="chat-empty-state">
                    <span className="chat-empty-state__icon">
                      <Icon icon={ICONS.star} size={27} />
                    </span>
                    <p>
                      مفيش رسائل مميزة بنجمة لسه. علّم على أي رسالة مهمة من قائمتها وهتلاقيها هنا.
                    </p>
                    <button
                      className="button button--primary"
                      type="button"
                      onClick={() => setSection("chats")}
                    >
                      افتح المحادثات
                    </button>
                  </div>
                ) : (
                  <>
                    <p className="rasha-note">
                      أحدث 30 رسالة مميزة بنجمة؛ لسه مفيش تحميل للأقدم منها.
                    </p>
                    <ul className="chat-result-list">
                      {starred.map((item) => {
                        const chat = messageChatName(item, nameOf);
                        const sender =
                          item.senderId === userId
                            ? "إنت"
                            : (item.senderDisplayName ?? chat?.name ?? null);
                        return (
                          <li key={item.messageId} className="rasha-starred-row">
                            <button
                              type="button"
                              className="chat-result"
                              onClick={() => openContextMessage(item)}
                            >
                              {chat ? (
                                <Avatar name={chat.name} username={chat.seed} />
                              ) : (
                                <span className="chat-result__glyph">
                                  <Icon icon={ICONS.star} size={20} filled />
                                </span>
                              )}
                              <span className="chat-result__text">
                                <span className="chat-result__row">
                                  <strong>{chat?.name ?? "محادثة"}</strong>
                                  <time dateTime={item.createdAt}>
                                    {formatListTime(item.createdAt)}
                                  </time>
                                </span>
                                <span className="chat-result__body u-break">
                                  {sender ? `${sender}: ` : ""}
                                  {item.body || "وسائط"}
                                </span>
                              </span>
                            </button>
                            <button
                              type="button"
                              className="rasha-unstar"
                              aria-label="شيل النجمة"
                              onClick={() => unstarCard(item)}
                            >
                              <Icon icon={ICONS.star} size={18} filled />
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </>
                )}
              </div>
            </div>
          ) : section === "settings" ? (
            <SettingsPanel
              gateway={gateway}
              userId={userId}
              showToast={showToast}
              onUnblocked={(id) =>
                setBlockedIds((previous) => previous.filter((entry) => entry !== id))
              }
              profile={profile}
              themePref={themePref}
              onTheme={(pref) => {
                applyThemePreference(pref);
                setThemePref(pref);
              }}
              prefs={prefs}
              onPrefs={setPrefs}
              onSaveName={async (name) => {
                const saved = await gateway.updateDisplayName(userId, name);
                setProfileState({ kind: "ready", profile: saved });
                showToast("اتحفظ اسم العرض");
              }}
              onSignOut={handleSignOut}
              onClose={() => setSection("chats")}
            />
          ) : (
            <>
              <div className="chat-sidebar__head">
                <div className="chat-sidebar__brand">
                  <MesUpMark size={34} />
                  <h1 className="chat-sidebar__title" lang="en" dir="ltr">
                    MesUp
                  </h1>
                </div>
                <div className="chat-head-actions">
                  <button
                    className="chat-icon-button"
                    type="button"
                    aria-label="البحث في الرسائل"
                    title="البحث في الرسائل"
                    onClick={() => openSearch("messages")}
                  >
                    <Icon icon={ICONS.search} size={22} />
                  </button>
                  <button
                    className="chat-icon-button"
                    type="button"
                    aria-label="محادثة جديدة"
                    title="محادثة جديدة"
                    onClick={() => openSearch("people")}
                  >
                    <Icon icon={ICONS.newChat} />
                  </button>
                  {groupsAvailable ? (
                    <button
                      className="chat-icon-button"
                      type="button"
                      aria-label="جروب جديد"
                      title="جروب جديد"
                      onClick={() => setCreateGroupOpen(true)}
                    >
                      <Icon icon={ICONS.users} />
                    </button>
                  ) : null}
                  <button
                    className="chat-icon-button"
                    type="button"
                    aria-label="القائمة"
                    aria-haspopup="menu"
                    onClick={(event) => openMenu(event, (x, y) => ({ kind: "main", x, y }))}
                  >
                    <Icon icon={ICONS.dots} width={2.6} />
                  </button>
                </div>
              </div>

              <div className="chat-search-wrap">
                <button
                  type="button"
                  className="chat-search rasha-search-entry"
                  aria-label="ابحث في MesUp"
                  onClick={() => openSearch("people")}
                >
                  <span className="chat-search__icon">
                    <Icon icon={ICONS.search} size={18} />
                  </span>
                  <span>ابحث أو ابدأ محادثة جديدة</span>
                </button>
                <div className="chat-filters">
                  {(
                    [
                      ["all", "الكل"],
                      ["unread", unreadChats ? `غير المقروءة ${unreadChats}` : "غير المقروءة"],
                      ...(groupsAvailable ? ([["groups", "الجروبات"]] as const) : []),
                      ["archived", archivedCount ? `المؤرشفة ${archivedCount}` : "المؤرشفة"],
                    ] as const
                  ).map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      className={filter === value ? "chat-chip chat-chip--active" : "chat-chip"}
                      aria-pressed={filter === value}
                      onClick={() => setFilter(value)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                {nextCursor ? (
                  <p className="rasha-note rasha-loaded-note">
                    الفلاتر والعدّادات على المحادثات المحملة بس؛ حمّل أقدم عشان تشوف الباقي.
                  </p>
                ) : null}
              </div>

              {realtimeDown ? (
                <div className="chat-realtime-note" role="status">
                  <p>التحديث الفوري واقف دلوقتي. اللي قدامك آخر حاجة اتحملت.</p>
                  <button
                    className="button button--quiet"
                    type="button"
                    onClick={() => {
                      void refreshConversations();
                      void loadConversation();
                      setGroupRefreshSignal((value) => value + 1);
                    }}
                  >
                    حدّث يدويًا
                  </button>
                </div>
              ) : null}

              <div className="chat-sidebar__scroll">
                {listError && listCount > 0 ? (
                  <p className="auth-alert auth-alert--error" role="alert">
                    {listError}
                  </p>
                ) : null}
                {listLoading ? (
                  <div className="chat-skeletons" role="status" aria-label="بنجيب محادثاتك">
                    {[0, 1, 2, 3, 4, 5].map((n) => (
                      <div key={n} className="chat-skeleton">
                        <span className="chat-skeleton__avatar" />
                        <span className="chat-skeleton__lines">
                          <span />
                          <span />
                        </span>
                      </div>
                    ))}
                  </div>
                ) : listError && listCount === 0 ? (
                  <div className="chat-list-error">
                    <p className="auth-alert auth-alert--error" role="alert">
                      {listError}
                    </p>
                    <button
                      className="button button--secondary"
                      type="button"
                      onClick={() => void refreshConversations()}
                    >
                      جرّب تاني
                    </button>
                  </div>
                ) : visibleEntries.length === 0 ? (
                  <div className="chat-empty-state">
                    <span className="chat-empty-state__icon">
                      <Icon icon={filter === "archived" ? ICONS.archive : ICONS.chats} size={28} />
                    </span>
                    <p>
                      {filter === "unread"
                        ? "مفيش محادثات غير مقروءة في اللي اتحمّل. كله تمام."
                        : filter === "archived"
                          ? "مفيش محادثات مؤرشفة في اللي اتحمّل."
                          : filter === "groups"
                            ? "مفيش جروبات في اللي اتحمّل لسه."
                            : "لسه مفيش محادثات. دوّر على حد فوق وابدأ أول محادثة."}
                    </p>
                  </div>
                ) : (
                  <ul className="chat-list">
                    {visibleEntries.map((entry) => {
                      if (entry.kind === "group") {
                        return (
                          <GroupListRow
                            key={entry.item.conversationId}
                            item={entry.item}
                            userId={userId}
                            selected={
                              selectedGroup?.summary.conversationId === entry.item.conversationId
                            }
                            onOpen={() => openGroup(entry.item)}
                            onMenu={(event) =>
                              openMenu(event, (x, y) => ({ kind: "group", item: entry.item, x, y }))
                            }
                          />
                        );
                      }
                      const item = entry.item;
                      const itemDraft =
                        item.conversationId === selectedId
                          ? ""
                          : (drafts[item.conversationId] ?? "");
                      const blocked = blockedIds.includes(item.otherUserId);
                      return (
                        <li key={item.conversationId} className="chat-list__wrap">
                          <button
                            className={`chat-list__item${item.conversationId === selectedId ? " chat-list__item--on" : ""}`}
                            type="button"
                            aria-current={item.conversationId === selectedId ? "true" : undefined}
                            onClick={() =>
                              chooseConversation(
                                {
                                  conversationId: item.conversationId,
                                  otherUserId: item.otherUserId,
                                  otherUsername: item.otherUsername,
                                  otherDisplayName: item.otherDisplayName,
                                },
                                item.unreadCount,
                              )
                            }
                            onContextMenu={(event) =>
                              openMenu(event, (x, y) => ({ kind: "conversation", item, x, y }))
                            }
                          >
                            <Avatar name={item.otherDisplayName} username={item.otherUsername} />
                            <span className="chat-list__text">
                              <span className="chat-list__row">
                                <span
                                  className={`chat-list__name${item.unreadCount ? " chat-list__name--unread" : ""}`}
                                >
                                  {item.otherDisplayName}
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
                                  {blocked ? (
                                    <span className="chat-list__blocked">
                                      <Icon icon={ICONS.block} size={14} /> محظور
                                    </span>
                                  ) : itemDraft.trim() ? (
                                    <>
                                      <span className="chat-list__draft">مسودة: </span>
                                      {itemDraft}
                                    </>
                                  ) : item.lastMessageBody ? (
                                    <>
                                      {item.lastMessageSenderId === userId ? (
                                        <Ticks read={false} single />
                                      ) : null}
                                      <span
                                        className={
                                          item.unreadCount
                                            ? "chat-list__preview--unread"
                                            : undefined
                                        }
                                      >
                                        {item.lastMessageBody}
                                      </span>
                                    </>
                                  ) : item.lastMessageId ? (
                                    <span className="chat-list__deleted">
                                      <Icon icon={ICONS.block} size={14} /> رسالة محذوفة
                                    </span>
                                  ) : (
                                    "محادثة جديدة، لسه مفيش رسائل"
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
                                    <span className="chat-list__muted" title="مكتومة">
                                      <Icon icon={ICONS.bellOff} size={16} />
                                      <span className="chat-visually-hidden">مكتومة</span>
                                    </span>
                                  ) : null}
                                  {item.unreadCount > 0 ? (
                                    <span
                                      className={`chat-badge${item.muted ? " chat-badge--muted" : ""}`}
                                    >
                                      <span aria-hidden="true">
                                        {item.unreadCount > 99 ? "99+" : item.unreadCount}
                                      </span>
                                      <span className="chat-visually-hidden">
                                        {item.unreadCount} رسالة غير مقروءة
                                      </span>
                                    </span>
                                  ) : null}
                                </span>
                              </span>
                            </span>
                          </button>
                          <button
                            type="button"
                            className="chat-list__menu"
                            aria-label={`خيارات المحادثة مع @${item.otherUsername}`}
                            aria-haspopup="menu"
                            onClick={(event) =>
                              openMenu(event, (x, y) => ({ kind: "conversation", item, x, y }))
                            }
                          >
                            <Icon icon={ICONS.chevron} size={18} />
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
                {nextCursor && !listLoading ? (
                  <button
                    type="button"
                    className="button button--secondary rasha-load-more"
                    disabled={loadingMore}
                    onClick={() => void loadMoreConversations()}
                  >
                    {loadingMore ? "بنجيب الأقدم…" : "حمّل محادثات أقدم"}
                  </button>
                ) : null}
              </div>
              <button
                type="button"
                className="chat-fab"
                aria-label={groupsAvailable ? "ابدأ محادثة أو جروب جديد" : "ابدأ محادثة جديدة"}
                aria-haspopup="dialog"
                onClick={() => setFabOpen(true)}
              >
                <Icon icon={ICONS.newChat} size={24} />
              </button>
            </>
          )}
        </aside>

        {selectedGroup ? (
          <GroupChat
            key={`${selectedGroup.summary.conversationId}:${selectedGroup.jumpMessageId ?? ""}`}
            userId={userId}
            profile={profile}
            gateway={gateway}
            summary={
              groupConversations.find(
                (item) => item.conversationId === selectedGroup.summary.conversationId,
              ) ?? selectedGroup.summary
            }
            initialUnread={selectedGroup.initialUnread}
            jumpMessageId={selectedGroup.jumpMessageId}
            refreshSignal={groupRefreshSignal}
            infoOpen={infoOpen}
            onInfoOpen={setInfoOpen}
            onBack={() => {
              setSelectedGroup(null);
              setInfoOpen(false);
            }}
            onChanged={groupChanged}
            onLeft={() => {
              setSelectedGroup(null);
              setInfoOpen(false);
              void refreshConversations();
            }}
            showToast={showToast}
            onRealtimeStatus={groupRealtimeStatus}
          />
        ) : (
          <>
            <section className="chat-pane" aria-label="المحادثة المفتوحة">
              {!selected ? (
                <div className="chat-pane__placeholder">
                  <div className="chat-placeholder-art" aria-hidden="true">
                    <span className="chat-placeholder-bubble chat-placeholder-bubble--in">
                      <span />
                      <span />
                    </span>
                    <span className="chat-placeholder-bubble chat-placeholder-bubble--out">
                      <span />
                    </span>
                    <span className="chat-placeholder-mark">
                      <MesUpMark size={74} />
                    </span>
                  </div>
                  <h2 lang="en" dir="ltr">
                    MesUp
                  </h2>
                  <p>اختار محادثة من القائمة، أو دوّر على حد وابدأ محادثة جديدة.</p>
                  <button
                    className="button button--primary chat-placeholder__cta"
                    type="button"
                    onClick={() => openSearch("people")}
                  >
                    ابدأ محادثة جديدة
                  </button>
                </div>
              ) : (
                <>
                  <header className="chat-pane__head">
                    <button
                      className="chat-back"
                      type="button"
                      aria-label="رجوع للمحادثات"
                      onClick={() => chooseConversation(null)}
                    >
                      <Icon icon={ICONS.back} />
                    </button>
                    <button
                      type="button"
                      className="chat-pane__person"
                      aria-label="معلومات جهة الاتصال"
                      onClick={() => setInfoOpen((open) => !open)}
                    >
                      <Avatar
                        name={selected.otherDisplayName}
                        username={selected.otherUsername}
                        size="sm"
                      />
                      <span className="chat-pane__who">
                        <span className="chat-pane__name">{selected.otherDisplayName}</span>
                        {otherTyping && !selectedBlocked ? (
                          <span className="chat-pane__typing" role="status">
                            بيكتب…
                          </span>
                        ) : (
                          <span dir="ltr" className="chat-username">
                            @{selected.otherUsername}
                          </span>
                        )}
                      </span>
                    </button>
                    <div className="chat-head-actions">
                      <button
                        className="chat-icon-button"
                        type="button"
                        aria-label="البحث في المحادثة"
                        aria-expanded={chatSearchOpen}
                        onClick={() => {
                          setChatSearchOpen((open) => !open);
                          requestAnimationFrame(() => chatSearchInput.current?.focus());
                        }}
                      >
                        <Icon icon={ICONS.search} />
                      </button>
                      <button
                        className="chat-icon-button"
                        type="button"
                        aria-label="خيارات المحادثة المفتوحة"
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
                          if (!jumpToMessage(pinned.messageId)) {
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
                            {pinned.senderId === userId ? "إنت: " : ""}
                            {pinned.body || "وسائط"}
                          </span>
                        </span>
                      </button>
                      <button
                        type="button"
                        className="chat-icon-button chat-pinned__unpin"
                        aria-label="إلغاء تثبيت الرسالة"
                        onClick={unpin}
                      >
                        <Icon icon={ICONS.x} size={18} />
                      </button>
                    </div>
                  ) : null}

                  {chatSearchOpen ? (
                    <div className="chat-insearch">
                      <Icon icon={ICONS.search} size={18} />
                      <input
                        ref={chatSearchInput}
                        aria-label="دوّر في الرسائل المحملة"
                        placeholder="دوّر في الرسائل المحملة"
                        value={chatQuery}
                        onChange={(event) => {
                          setChatQuery(event.target.value);
                          setChatMatch(0);
                        }}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") jumpToMatch(chatMatch + 1);
                          if (event.key === "Escape") {
                            setChatSearchOpen(false);
                            setChatQuery("");
                          }
                        }}
                      />
                      <span className="chat-insearch__count" role="status">
                        {chatQuery.trim()
                          ? chatMatches.length
                            ? `${chatMatch + 1} من ${chatMatches.length}`
                            : "مفيش نتائج"
                          : ""}
                      </span>
                      <button
                        className="chat-icon-button"
                        type="button"
                        aria-label="النتيجة اللي قبلها"
                        disabled={chatMatches.length === 0}
                        onClick={() => jumpToMatch(chatMatch - 1)}
                      >
                        <Icon icon={ICONS.up} size={19} />
                      </button>
                      <button
                        className="chat-icon-button"
                        type="button"
                        aria-label="النتيجة اللي بعدها"
                        disabled={chatMatches.length === 0}
                        onClick={() => jumpToMatch(chatMatch + 1)}
                      >
                        <Icon icon={ICONS.down} size={19} />
                      </button>
                      <button
                        className="chat-icon-button"
                        type="button"
                        aria-label="اقفل البحث في المحادثة"
                        onClick={() => {
                          setChatSearchOpen(false);
                          setChatQuery("");
                        }}
                      >
                        <Icon icon={ICONS.x} size={19} />
                      </button>
                    </div>
                  ) : null}

                  <div className="chat-messages-wrap">
                    <div
                      className="chat-messages"
                      ref={messagesPane}
                      aria-live="polite"
                      onScroll={(event) => {
                        const pane = event.currentTarget;
                        const near = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 150;
                        stickToBottom.current = near;
                        setShowDown(!near);
                        if (near) setNewBelow(0);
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
                        {messagesError && messages.length > 0 ? (
                          <p className="auth-alert auth-alert--error" role="alert">
                            {messagesError}
                          </p>
                        ) : null}
                        {messagesLoading && messages.length === 0 ? (
                          <div
                            className="chat-msg-skeletons"
                            role="status"
                            aria-label="بنجيب الرسائل"
                          >
                            <span className="chat-msg-skeleton chat-msg-skeleton--in" />
                            <span className="chat-msg-skeleton chat-msg-skeleton--out" />
                            <span className="chat-msg-skeleton chat-msg-skeleton--in chat-msg-skeleton--short" />
                          </div>
                        ) : messagesError && messages.length === 0 ? (
                          <div className="chat-list-error">
                            <p className="auth-alert auth-alert--error" role="alert">
                              {messagesError}
                            </p>
                            <button
                              className="button button--secondary"
                              type="button"
                              onClick={() => void loadConversation()}
                            >
                              جرّب تاني
                            </button>
                          </div>
                        ) : messages.length === 0 &&
                          openPending.length === 0 &&
                          openUploads.length === 0 ? (
                          <div className="chat-first">
                            <Avatar
                              name={selected.otherDisplayName}
                              username={selected.otherUsername}
                              size="lg"
                            />
                            <strong>{selected.otherDisplayName}</strong>
                            <span dir="ltr" className="chat-username">
                              @{selected.otherUsername}
                            </span>
                            <p>لسه مفيش رسائل هنا. ابعت أول رسالة.</p>
                          </div>
                        ) : (
                          messages.map((message, index) => {
                            const mine = message.senderId === userId;
                            const previous = messages[index - 1];
                            const next = messages[index + 1];
                            const newDay =
                              !previous || dayKey(previous.createdAt) !== dayKey(message.createdAt);
                            const gap = (other?: ChatMessage) =>
                              !other ||
                              other.senderId !== message.senderId ||
                              dayKey(other.createdAt) !== dayKey(message.createdAt) ||
                              Math.abs(
                                new Date(other.createdAt).getTime() -
                                  new Date(message.createdAt).getTime(),
                              ) >
                                5 * 60 * 1000;
                            const groupStart = gap(previous);
                            const groupEnd = gap(next);
                            const read = mine && readPointer >= 0 && index <= readPointer;
                            const activeMatch = chatMatches[chatMatch] === message.id;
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
                                {/* biome-ignore lint/a11y/noStaticElementInteractions: right-click, long-press, and swipe are shortcuts; the real menu button is inside */}
                                <div
                                  id={`mesup-msg-${message.id}`}
                                  className={[
                                    "chat-bubble",
                                    mine ? "chat-bubble--outgoing" : "chat-bubble--incoming",
                                    groupStart ? "chat-bubble--start" : "",
                                    groupEnd ? "chat-bubble--end" : "",
                                    message.deletedAt ? "chat-bubble--deleted" : "",
                                    !message.deletedAt && message.kind !== "text"
                                      ? `chat-bubble--media chat-bubble--${message.kind}`
                                      : "",
                                    message.reactions.length ? "chat-bubble--reacted" : "",
                                    highlightId === message.id ? "chat-bubble--found" : "",
                                    activeMatch && chatQuery.trim() ? "chat-bubble--found" : "",
                                  ]
                                    .filter(Boolean)
                                    .join(" ")}
                                  style={
                                    swipe?.id === message.id && swipe.dx
                                      ? { transform: `translateX(${swipe.dx}px)` }
                                      : undefined
                                  }
                                  onContextMenu={(event) =>
                                    openMenu(
                                      event,
                                      (x, y) => ({ kind: "message", message, x, y }),
                                      470,
                                      280,
                                    )
                                  }
                                  {...bubbleTouch(message, selectedBlocked)}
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
                                  {message.deletedAt ? (
                                    <>
                                      <p className="chat-bubble__body chat-bubble__tombstone">
                                        <Icon icon={ICONS.block} size={15} />
                                        <span>
                                          {mine ? "حذفت الرسالة دي" : "الرسالة دي اتحذفت"}
                                        </span>
                                      </p>
                                      <MessageMeta
                                        createdAt={message.createdAt}
                                        mine={mine}
                                        read={read}
                                      />
                                    </>
                                  ) : (
                                    <>
                                      {message.forwarded ? (
                                        <p className="chat-bubble__forwarded">
                                          <Icon icon={ICONS.forward} size={13} /> تم تحويلها
                                        </p>
                                      ) : null}
                                      {message.replyToMessageId ? (
                                        <button
                                          type="button"
                                          className="chat-quote"
                                          onClick={() => {
                                            if (
                                              message.replyToMessageId &&
                                              !jumpToMessage(message.replyToMessageId)
                                            ) {
                                              showToast("الرسالة الأصلية مش في اللي اتحمّل دلوقتي.");
                                            }
                                          }}
                                        >
                                          <strong>
                                            {message.replySenderId === userId
                                              ? "إنت"
                                              : selected.otherDisplayName}
                                          </strong>
                                          <span>
                                            {message.replyBody ?? "الرسالة الأصلية مش متاحة"}
                                          </span>
                                        </button>
                                      ) : null}
                                      {message.attachment ? (
                                        <MediaContent
                                          message={message}
                                          gateway={gateway}
                                          thumbnailUrl={
                                            message.attachment.thumbnailPath
                                              ? (thumbnails[message.attachment.thumbnailPath] ??
                                                null)
                                              : null
                                          }
                                          onThumbnailRetry={() => {
                                            const path = message.attachment?.thumbnailPath;
                                            if (!path) return;
                                            gateway
                                              .signedMediaUrl(path, {
                                                expiresIn: 300,
                                                refresh: true,
                                              })
                                              .then((url) =>
                                                setThumbnails((previous) => ({
                                                  ...previous,
                                                  [path]: url,
                                                })),
                                              )
                                              .catch((caught: unknown) =>
                                                showToast(errorMessage(caught)),
                                              );
                                          }}
                                          showToast={showToast}
                                        />
                                      ) : null}
                                      {message.body ? (
                                        <p className="chat-bubble__body">
                                          {chatSearchOpen && chatQuery.trim() ? (
                                            highlighted(message.body, chatQuery)
                                          ) : (
                                            <LinkedText text={message.body} />
                                          )}
                                        </p>
                                      ) : null}
                                      {message.reactions.length ? (
                                        <div className="chat-reactions">
                                          {reactionGroups(message.reactions, userId).map(
                                            (group) => (
                                              <button
                                                key={group.emoji}
                                                type="button"
                                                className={`chat-reaction${group.mine ? " chat-reaction--mine" : ""}`}
                                                aria-label={
                                                  group.mine
                                                    ? `شيل تفاعلك ${group.emoji}`
                                                    : `اتفاعل بـ${group.emoji}`
                                                }
                                                aria-pressed={group.mine}
                                                disabled={selectedBlocked && !group.mine}
                                                onClick={() => react(message, group.emoji)}
                                              >
                                                <span aria-hidden="true">{group.emoji}</span>
                                                {group.count > 1 ? (
                                                  <span>{group.count}</span>
                                                ) : null}
                                              </button>
                                            ),
                                          )}
                                        </div>
                                      ) : null}
                                      <MessageMeta
                                        createdAt={message.createdAt}
                                        mine={mine}
                                        read={read}
                                        edited={Boolean(message.editedAt)}
                                        starred={message.starred}
                                        readReceipt={mine && message.id === readReceiptId}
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
                                <strong>
                                  {item.replyTo.senderId === userId
                                    ? "إنت"
                                    : selected.otherDisplayName}
                                </strong>
                                <span>{item.replyTo.body}</span>
                              </div>
                            ) : null}
                            <p className="chat-bubble__body">
                              <LinkedText text={item.body} />
                            </p>
                            {item.status === "failed" ? (
                              <p className="chat-bubble__failed" role="alert">
                                <span>ما اتبعتش. {item.error}</span>
                                <button type="button" onClick={() => retry(item)}>
                                  <Icon icon={ICONS.retry} size={14} /> حاول تبعت تاني
                                </button>
                              </p>
                            ) : null}
                            <MessageMeta
                              createdAt={item.createdAt}
                              pending={item.status === "sending"}
                            />
                          </div>
                        ))}
                        {openUploads.map((item) => (
                          <div
                            key={item.clientMessageId}
                            className={`chat-bubble chat-bubble--outgoing chat-bubble--start chat-bubble--end chat-bubble--media chat-bubble--${item.media.kind} chat-bubble--pending${item.status === "failed" ? " chat-bubble--failed" : ""}`}
                          >
                            {item.replyTo ? (
                              <div className="chat-quote chat-quote--static">
                                <strong>
                                  {item.replyTo.senderId === userId
                                    ? "إنت"
                                    : selected.otherDisplayName}
                                </strong>
                                <span>{item.replyTo.body}</span>
                              </div>
                            ) : null}
                            {item.media.kind === "image" && item.previewUrl ? (
                              <div
                                className="chat-media-image"
                                style={{
                                  aspectRatio:
                                    item.media.width && item.media.height
                                      ? `${item.media.width} / ${item.media.height}`
                                      : "4 / 3",
                                }}
                              >
                                <img src={item.previewUrl} alt={item.caption || "صورة بتترفع"} />
                              </div>
                            ) : item.media.kind === "voice" ? (
                              <p className="chat-upload__label">
                                <Icon icon={ICONS.mic} size={18} /> رسالة صوتية ·{" "}
                                <span dir="ltr">{formatDuration(item.media.durationMs ?? 0)}</span>
                              </p>
                            ) : (
                              <p className="chat-upload__label">
                                <Icon icon={ICONS.file} size={18} />{" "}
                                {item.media.originalName ?? "مستند"} ·{" "}
                                {formatBytes(item.media.blob.size)}
                              </p>
                            )}
                            {item.caption ? (
                              <p className="chat-bubble__body">
                                <LinkedText text={item.caption} />
                              </p>
                            ) : null}
                            {item.status === "uploading" ? (
                              <div className="chat-upload">
                                <span
                                  className="chat-upload__track"
                                  role="progressbar"
                                  aria-label="تقدم الرفع"
                                  aria-valuenow={item.progress}
                                  aria-valuemin={0}
                                  aria-valuemax={100}
                                >
                                  <span style={{ width: `${item.progress}%` }} />
                                </span>
                                <span dir="ltr">{item.progress}%</span>
                                <button type="button" onClick={() => cancelUpload(item)}>
                                  إلغاء
                                </button>
                              </div>
                            ) : (
                              <p className="chat-bubble__failed" role="alert">
                                <span>ما اترفعش. {item.error}</span>
                                <button type="button" onClick={() => startUpload(item)}>
                                  <Icon icon={ICONS.retry} size={14} /> حاول تاني
                                </button>
                                <button type="button" onClick={() => cancelUpload(item)}>
                                  إلغاء
                                </button>
                              </p>
                            )}
                            <MessageMeta
                              createdAt={item.createdAt}
                              pending={item.status === "uploading"}
                            />
                          </div>
                        ))}
                        {otherTyping && !selectedBlocked ? (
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
                        aria-label={newBelow ? `${newBelow} رسالة جديدة تحت` : "انزل لآخر المحادثة"}
                        onClick={() => {
                          stickToBottom.current = true;
                          setNewBelow(0);
                          setShowDown(false);
                          scrollToBottom(true);
                        }}
                      >
                        <Icon icon={ICONS.down} size={20} />
                        {newBelow ? (
                          <span className="chat-scroll-down__badge">{newBelow}</span>
                        ) : null}
                      </button>
                    ) : null}
                  </div>

                  {selectedBlocked ? (
                    <div className="chat-blocked-bar" role="status">
                      <p>
                        <Icon icon={ICONS.block} size={17} /> حظرت {selected.otherDisplayName}. مش
                        هتقدروا تبعتوا رسائل لبعض، والرسائل القديمة لسه قدامك.
                      </p>
                      <button
                        className="button button--secondary"
                        type="button"
                        onClick={() => doUnblock(selected)}
                      >
                        إلغاء الحظر
                      </button>
                    </div>
                  ) : (
                    <>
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
                            <strong>
                              {replyTo.senderId === userId ? "إنت" : selected.otherDisplayName}
                            </strong>
                            <span>{messagePreview(replyTo)}</span>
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
                      {recording && mediaCaps ? (
                        <VoiceRecorderBar
                          capabilities={mediaCaps}
                          onCancel={() => setRecording(false)}
                          onSend={(media) => enqueueMedia(media, "", null)}
                        />
                      ) : (
                        <form
                          className="chat-composer"
                          onSubmit={(event) => {
                            event.preventDefault();
                            setEmojiOpen(false);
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
                              <span className="chat-visually-hidden">رسالتك</span>
                              <textarea
                                ref={draftInput}
                                rows={1}
                                maxLength={MESSAGE_MAX_LENGTH}
                                placeholder="اكتب رسالة"
                                aria-label="رسالتك"
                                value={draft}
                                onChange={(event) => setDraft(event.target.value)}
                                onKeyDown={(event) => {
                                  if (
                                    event.key === "Enter" &&
                                    !event.shiftKey &&
                                    !event.nativeEvent.isComposing
                                  ) {
                                    event.preventDefault();
                                    setEmojiOpen(false);
                                    send();
                                  }
                                }}
                              />
                            </label>
                            {mediaCaps ? (
                              <>
                                <input
                                  ref={fileInput}
                                  type="file"
                                  hidden
                                  aria-label="اختار صورة أو مستند"
                                  accept="image/jpeg,image/png,image/webp,.pdf,.txt,.csv,.docx,.xlsx,.pptx,.odt,.ods,.odp"
                                  onChange={(event) => {
                                    pickFile(event.target.files?.[0]);
                                    event.target.value = "";
                                  }}
                                />
                                <button
                                  className="chat-icon-button chat-attach-button"
                                  type="button"
                                  aria-label="أرفق صورة أو مستند"
                                  disabled={preparing}
                                  onClick={() => fileInput.current?.click()}
                                >
                                  <Icon icon={ICONS.paperclip} size={22} />
                                </button>
                              </>
                            ) : null}
                          </div>
                          {mediaCaps && !draft.trim() && !editing ? (
                            <button
                              key="mic"
                              className="chat-send chat-send--ready chat-action-swap chat-mic"
                              type="button"
                              aria-label="سجّل رسالة صوتية"
                              onClick={() => {
                                setEmojiOpen(false);
                                if (!voiceRecordingSupported()) {
                                  showToast(MEDIA_MESSAGES.voiceUnsupported);
                                  return;
                                }
                                setRecording(true);
                              }}
                            >
                              <Icon icon={ICONS.mic} size={22} width={2} />
                            </button>
                          ) : (
                            <button
                              key="send"
                              className={`chat-send chat-action-swap${draft.trim() ? " chat-send--ready" : ""}`}
                              type="submit"
                              aria-label="ابعت"
                              disabled={draft.trim() === ""}
                            >
                              <Icon icon={ICONS.send} size={21} width={2} />
                            </button>
                          )}
                        </form>
                      )}
                    </>
                  )}
                </>
              )}
            </section>

            {infoOpen && selected ? (
              <aside className="chat-info" aria-label="معلومات جهة الاتصال">
                <div className="chat-info__head">
                  <button
                    className="chat-icon-button"
                    type="button"
                    aria-label="اقفل المعلومات"
                    onClick={() => setInfoOpen(false)}
                  >
                    <Icon icon={ICONS.x} />
                  </button>
                  <h2>معلومات جهة الاتصال</h2>
                </div>
                <div className="chat-info__scroll">
                  <div className="chat-info__person">
                    <Avatar
                      name={selected.otherDisplayName}
                      username={selected.otherUsername}
                      size="xl"
                    />
                    <strong>{selected.otherDisplayName}</strong>
                    <span dir="ltr" className="chat-username">
                      @{selected.otherUsername}
                    </span>
                  </div>
                  <ProfileExtras
                    gateway={gateway}
                    otherUserId={selected.otherUserId}
                    username={selected.otherUsername}
                    showToast={showToast}
                    onOpenGroup={(id) => {
                      setInfoOpen(false);
                      openGroupById(id);
                    }}
                  />
                  <section className="chat-info__card">
                    <button
                      type="button"
                      className="chat-info__row"
                      onClick={() => {
                        setChatSearchOpen(true);
                        requestAnimationFrame(() => chatSearchInput.current?.focus());
                      }}
                    >
                      <Icon icon={ICONS.search} size={20} />
                      <span>البحث في المحادثة</span>
                    </button>
                    <button
                      type="button"
                      className="chat-info__row"
                      onClick={() => setSection("starred")}
                    >
                      <Icon icon={ICONS.star} size={20} />
                      <span>الرسائل المميزة بنجمة</span>
                    </button>
                    <button
                      type="button"
                      className="chat-info__row"
                      aria-pressed={selectedSummary?.muted ?? false}
                      onClick={() =>
                        applyFlags(selected.conversationId, { muted: !selectedSummary?.muted })
                      }
                    >
                      <Icon icon={selectedSummary?.muted ? ICONS.bellOff : ICONS.bell} size={20} />
                      <span>كتم المحادثة</span>
                      <span
                        className={`chat-switch${selectedSummary?.muted ? " chat-switch--on" : ""}`}
                        aria-hidden="true"
                      >
                        <span />
                      </span>
                    </button>
                    <button
                      type="button"
                      className="chat-info__row"
                      onClick={() =>
                        applyFlags(selected.conversationId, {
                          archived: !selectedSummary?.archived,
                        })
                      }
                    >
                      <Icon icon={ICONS.archive} size={20} />
                      <span>{selectedSummary?.archived ? "إلغاء الأرشفة" : "أرشفة المحادثة"}</span>
                    </button>
                  </section>
                  <section className="chat-info__card">
                    {selectedBlocked ? (
                      <button
                        type="button"
                        className="chat-info__row"
                        onClick={() => doUnblock(selected)}
                      >
                        <Icon icon={ICONS.block} size={20} />
                        <span>إلغاء الحظر</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="chat-info__row chat-info__row--danger"
                        onClick={() => setConfirmBlock(selected)}
                      >
                        <Icon icon={ICONS.block} size={20} />
                        <span>حظر {selected.otherDisplayName}</span>
                      </button>
                    )}
                  </section>
                  <p className="chat-info__note">
                    رقم الهاتف مش بيظهر في MesUp أبدًا، والحظر بيوقف التواصل المباشر والبحث، لكنه مش
                    بيخفي تاريخ جروب مشترك.
                  </p>
                </div>
              </aside>
            ) : null}
          </>
        )}
      </div>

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
            {menu.kind === "main" ? (
              <>
                <div className="chat-pop__me">
                  <Avatar name={profile.displayName} username={profile.username} size="sm" />
                  <div>
                    <strong>{profile.displayName}</strong>
                    <span dir="ltr" className="chat-username">
                      @{profile.username}
                    </span>
                  </div>
                </div>
                {menuItem(ICONS.newChat, "محادثة جديدة", () => {
                  setMenu(null);
                  openSearch("people");
                })}
                {groupsAvailable
                  ? menuItem(ICONS.users, "جروب جديد", () => {
                      setMenu(null);
                      setCreateGroupOpen(true);
                    })
                  : null}
                {menuItem(ICONS.search, "البحث في الرسائل", () => {
                  setMenu(null);
                  openSearch("messages");
                })}
                {menuItem(ICONS.star, "المميزة بنجمة", () => {
                  setMenu(null);
                  setSection("starred");
                })}
                {menuItem(ICONS.archive, "المؤرشفة", () => {
                  setMenu(null);
                  setFilter("archived");
                })}
                {menuItem(ICONS.settings, "الإعدادات", () => {
                  setMenu(null);
                  setSection("settings");
                })}
              </>
            ) : menu.kind === "group" ? (
              <>
                {menuItem(ICONS.info, "معلومات الجروب", () => {
                  setMenu(null);
                  if (
                    selectedGroupRef.current?.summary.conversationId !== menu.item.conversationId
                  ) {
                    openGroup(menu.item);
                  }
                  setInfoOpen(true);
                })}
                {pinSupported
                  ? menuItem(
                      menu.item.pinnedAt ? ICONS.pinOff : ICONS.pin,
                      menu.item.pinnedAt ? "إلغاء تثبيت المحادثة" : "تثبيت المحادثة فوق",
                      () => togglePinChat(menu.item.conversationId, Boolean(menu.item.pinnedAt)),
                    )
                  : null}
                {menuItem(
                  menu.item.muted ? ICONS.bell : ICONS.bellOff,
                  menu.item.muted ? "إلغاء الكتم" : "كتم الجروب",
                  () => applyGroupFlags(menu.item, { muted: !menu.item.muted }),
                )}
                {menuItem(
                  ICONS.archive,
                  menu.item.archived ? "إلغاء الأرشفة" : "أرشفة الجروب",
                  () => applyGroupFlags(menu.item, { archived: !menu.item.archived }),
                )}
              </>
            ) : menu.kind === "conversation" ? (
              conversationActions(
                {
                  conversationId: menu.item.conversationId,
                  otherUserId: menu.item.otherUserId,
                  otherUsername: menu.item.otherUsername,
                  otherDisplayName: menu.item.otherDisplayName,
                },
                {
                  muted: menu.item.muted,
                  archived: menu.item.archived,
                  pinnedAt: menu.item.pinnedAt ?? null,
                },
                true,
              )
            ) : menu.kind === "header" && selected ? (
              <>
                {menuItem(ICONS.search, "البحث في المحادثة", () => {
                  setMenu(null);
                  setChatSearchOpen(true);
                  requestAnimationFrame(() => chatSearchInput.current?.focus());
                })}
                {conversationActions(
                  selected,
                  {
                    muted: selectedSummary?.muted ?? false,
                    archived: selectedSummary?.archived ?? false,
                    pinnedAt: selectedSummary?.pinnedAt ?? null,
                  },
                  true,
                )}
              </>
            ) : menu.kind === "message" ? (
              (() => {
                const message =
                  messages.find((item) => item.id === menu.message.id) ?? menu.message;
                const now = Date.now();
                if (message.deletedAt) {
                  return (
                    <>
                      {menuItem(
                        ICONS.trash,
                        "حذف عندي",
                        () => {
                          setMenu(null);
                          setConfirmDelete(message);
                        },
                        true,
                      )}
                    </>
                  );
                }
                const myReaction = message.reactions.find((reaction) => reaction.userId === userId);
                return (
                  <>
                    {!selectedBlocked ? (
                      <fieldset className="chat-react-picker" aria-label="اتفاعل مع الرسالة">
                        {REACTION_EMOJIS.map((emoji) => (
                          <button
                            key={emoji}
                            type="button"
                            className={
                              myReaction?.emoji === emoji ? "chat-react-picker__on" : undefined
                            }
                            aria-label={
                              myReaction?.emoji === emoji
                                ? `شيل تفاعلك ${emoji}`
                                : `اتفاعل بـ${emoji}`
                            }
                            aria-pressed={myReaction?.emoji === emoji}
                            onClick={() => react(message, emoji)}
                          >
                            {emoji}
                          </button>
                        ))}
                      </fieldset>
                    ) : null}
                    {!selectedBlocked
                      ? menuItem(ICONS.reply, "رد", () => startReply(message))
                      : null}
                    {message.body.trim()
                      ? menuItem(
                          ICONS.copy,
                          message.kind === "text" ? "نسخ الرسالة" : "نسخ الوصف",
                          () => void copyText(message.body),
                        )
                      : null}
                    {message.kind === "text"
                      ? menuItem(ICONS.forward, "تحويل", () => {
                          setMenu(null);
                          setForwardOf(message);
                        })
                      : null}
                    {menuItem(ICONS.star, message.starred ? "إلغاء النجمة" : "تمييز بنجمة", () =>
                      toggleStar(message),
                    )}
                    {pinned?.messageId === message.id
                      ? menuItem(ICONS.pinOff, "إلغاء التثبيت", unpin)
                      : !selectedBlocked
                        ? menuItem(ICONS.pin, "تثبيت الرسالة", () => pin(message))
                        : null}
                    {canEditMessage(message, userId, now)
                      ? menuItem(ICONS.edit, "تعديل", () => {
                          setMenu(null);
                          setEditing({ message, body: message.body });
                        })
                      : null}
                    {menuItem(
                      ICONS.trash,
                      "حذف",
                      () => {
                        setMenu(null);
                        setConfirmDelete(message);
                      },
                      true,
                    )}
                  </>
                );
              })()
            ) : null}
          </div>
        </>
      ) : null}

      {confirmBlock ? (
        <div className="chat-dialog-backdrop">
          <div className="chat-dialog" role="alertdialog" aria-labelledby="mesup-block-title">
            <span className="chat-dialog__icon">
              <Icon icon={ICONS.block} size={26} />
            </span>
            <h2 id="mesup-block-title">تحظر {confirmBlock.otherDisplayName}؟</h2>
            <p>
              مش هتقدروا تبعتوا رسائل لبعض، ومش هيظهر أي واحد فيكم للتاني في البحث. الرسائل القديمة
              هتفضل قدامك، وتقدر تلغي الحظر في أي وقت من معلومات جهة الاتصال.
            </p>
            <div className="chat-dialog__actions">
              <button
                className="button button--quiet"
                type="button"
                onClick={() => setConfirmBlock(null)}
              >
                إلغاء
              </button>
              <button
                className="button button--danger"
                type="button"
                onClick={() => doBlock(confirmBlock)}
              >
                أيوه، احظر
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {confirmDelete ? (
        <div className="chat-dialog-backdrop">
          <div className="chat-dialog" role="alertdialog" aria-labelledby="mesup-delete-title">
            <span className="chat-dialog__icon">
              <Icon icon={ICONS.trash} size={24} />
            </span>
            <h2 id="mesup-delete-title">تحذف الرسالة دي؟</h2>
            <p>
              {canDeleteForEveryone(confirmDelete, userId, Date.now())
                ? "الحذف عند الجميع بيمسح نصها من المحادثة عند الطرفين ويسيب مكانها «رسالة محذوفة»؛ مش بيقدر يرجّع سكرين شوت اتاخدت قبل كده. الحذف عندك بيخفيها من عندك بس."
                : confirmDelete.senderId === userId && !confirmDelete.deletedAt
                  ? "عدّى وقت الحذف عند الجميع (يومين). تقدر تحذفها عندك بس، وهتفضل ظاهرة عند الطرف التاني."
                  : "هتختفي من عندك بس، وهتفضل ظاهرة عند الطرف التاني."}
            </p>
            <div className="chat-dialog__actions chat-dialog__actions--stack">
              {canDeleteForEveryone(confirmDelete, userId, Date.now()) ? (
                <button
                  className="button button--danger"
                  type="button"
                  disabled={actionBusy}
                  onClick={() => deleteForEveryone(confirmDelete)}
                >
                  حذف عند الجميع
                </button>
              ) : null}
              <button
                className="button button--secondary"
                type="button"
                disabled={actionBusy}
                onClick={() => deleteForMe(confirmDelete)}
              >
                حذف عندي
              </button>
              <button
                className="button button--quiet"
                type="button"
                disabled={actionBusy}
                onClick={() => setConfirmDelete(null)}
              >
                إلغاء
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {editing ? (
        <div className="chat-dialog-backdrop">
          <div
            className="chat-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="mesup-edit-title"
          >
            <h2 id="mesup-edit-title">تعديل الرسالة</h2>
            <p className="chat-dialog__hint">التعديل متاح أول 15 دقيقة، وهيظهر عليها «معدّلة».</p>
            <textarea
              className="chat-edit-field"
              aria-label="نص الرسالة المعدّل"
              // biome-ignore lint/a11y/noAutofocus: the dialog was summoned to type in
              autoFocus
              rows={4}
              maxLength={MESSAGE_MAX_LENGTH}
              value={editing.body}
              onChange={(event) => setEditing({ ...editing, body: event.target.value })}
            />
            <div className="chat-dialog__actions">
              <button
                className="button button--quiet"
                type="button"
                disabled={actionBusy}
                onClick={() => setEditing(null)}
              >
                إلغاء
              </button>
              <button
                className="button button--primary"
                type="button"
                disabled={
                  actionBusy || !editing.body.trim() || editing.body.trim() === editing.message.body
                }
                onClick={saveEdit}
              >
                {actionBusy ? "بنحفظ…" : "احفظ التعديل"}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {forwardOf ? (
        <div className="chat-dialog-backdrop">
          <div
            className="chat-dialog chat-sheet"
            role="dialog"
            aria-modal="true"
            aria-labelledby="mesup-forward-title"
          >
            <div className="chat-sheet__head">
              <h2 id="mesup-forward-title">تحويل الرسالة</h2>
              <button
                type="button"
                className="chat-icon-button"
                aria-label="اقفل التحويل"
                onClick={() => setForwardOf(null)}
              >
                <Icon icon={ICONS.x} size={20} />
              </button>
            </div>
            <div className="chat-quote chat-quote--static chat-sheet__quote">
              <span>{forwardOf.body}</span>
            </div>
            {(() => {
              const targets = conversations.filter(
                (item) =>
                  item.conversationId !== forwardOf.conversationId &&
                  !blockedIds.includes(item.otherUserId),
              );
              return targets.length === 0 ? (
                <p className="chat-sheet__empty">
                  مفيش محادثة تانية تحوّل ليها لسه. ابدأ محادثة مع حد تاني الأول، وبعدين ارجع حوّل
                  الرسالة.
                </p>
              ) : (
                <ul className="chat-result-list chat-sheet__list">
                  {targets.map((item) => (
                    <li key={item.conversationId}>
                      <button
                        type="button"
                        className="chat-result"
                        disabled={actionBusy}
                        onClick={() => doForward(forwardOf, item)}
                      >
                        <Avatar name={item.otherDisplayName} username={item.otherUsername} />
                        <span className="chat-result__text">
                          <span className="chat-result__row">
                            <strong>{item.otherDisplayName}</strong>
                          </span>
                          <span dir="ltr" className="chat-result__body chat-username">
                            @{item.otherUsername}
                          </span>
                        </span>
                        <Icon icon={ICONS.forward} size={19} />
                      </button>
                    </li>
                  ))}
                </ul>
              );
            })()}
          </div>
        </div>
      ) : null}

      {fabOpen ? (
        <div className="chat-dialog-backdrop">
          <div
            className="chat-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="mesup-new-title"
          >
            <h2 id="mesup-new-title">تبدأ إيه؟</h2>
            <div className="rasha-fab-choices">
              <button
                type="button"
                onClick={() => {
                  setFabOpen(false);
                  openSearch("people");
                }}
              >
                <Icon icon={ICONS.newChat} size={22} />
                <span>
                  <strong>محادثة جديدة</strong>
                  <small>دوّر على حد بالاسم أو اسم المستخدم</small>
                </span>
              </button>
              {groupsAvailable ? (
                <button
                  type="button"
                  onClick={() => {
                    setFabOpen(false);
                    setCreateGroupOpen(true);
                  }}
                >
                  <Icon icon={ICONS.users} size={22} />
                  <span>
                    <strong>جروب جديد</strong>
                    <small>جروب نصي لحد 64 عضوًا</small>
                  </span>
                </button>
              ) : null}
            </div>
            <div className="chat-dialog__actions">
              <button
                className="button button--quiet"
                type="button"
                onClick={() => setFabOpen(false)}
              >
                إلغاء
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {attachmentDraft && mediaCaps ? (
        <div className="chat-dialog-backdrop">
          <div
            className="chat-dialog chat-attachment-preview"
            role="dialog"
            aria-modal="true"
            aria-labelledby="mesup-attachment-title"
          >
            <h2 id="mesup-attachment-title">
              {attachmentDraft.media.kind === "image" ? "ابعت الصورة دي؟" : "ابعت المستند ده؟"}
            </h2>
            {attachmentDraft.previewUrl ? (
              <img
                className="chat-attachment-preview__image"
                src={attachmentDraft.previewUrl}
                alt="معاينة الصورة"
              />
            ) : (
              <p className="chat-upload__label chat-attachment-preview__file">
                <Icon icon={ICONS.file} size={22} /> {attachmentDraft.media.originalName} ·{" "}
                {formatBytes(attachmentDraft.media.blob.size)}
              </p>
            )}
            <p className="chat-dialog__hint">
              {attachmentDraft.media.kind === "image"
                ? "الصورة اتصغّرت واتشالت بياناتها الوصفية على جهازك قبل الرفع. الحد الأقصى بعد المعالجة 2 ميجابايت."
                : "المستندات لحد 10 ميجابايت، وبتتنزّل عند الطرف التاني مش بتتفتح جوه MesUp. مفيش فحص فيروسات؛ ابعت ملفات تثق فيها بس."}
            </p>
            <textarea
              className="chat-edit-field"
              aria-label="وصف اختياري"
              placeholder="وصف اختياري…"
              rows={2}
              maxLength={mediaCaps.captionMaxLength}
              value={attachmentDraft.caption}
              onChange={(event) =>
                setAttachmentDraft({ ...attachmentDraft, caption: event.target.value })
              }
            />
            <div className="chat-dialog__actions">
              <button
                className="button button--quiet"
                type="button"
                onClick={() => {
                  if (attachmentDraft.previewUrl) URL.revokeObjectURL(attachmentDraft.previewUrl);
                  setAttachmentDraft(null);
                }}
              >
                إلغاء
              </button>
              <button
                className="button button--primary"
                type="button"
                onClick={() =>
                  enqueueMedia(
                    attachmentDraft.media,
                    attachmentDraft.caption,
                    attachmentDraft.previewUrl,
                  )
                }
              >
                ابعت
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {createGroupOpen && groupsAvailable ? (
        <CreateGroupDialog
          gateway={gateway}
          userId={userId}
          onClose={() => setCreateGroupOpen(false)}
          onCreated={(conversationId) => {
            setCreateGroupOpen(false);
            void refreshConversations().then((page) => {
              const item = page?.groups.find((entry) => entry.conversationId === conversationId);
              if (item) {
                setSection("chats");
                setFilter("all");
                openGroup(item);
              } else {
                showToast("اتعمل الجروب، وهتلاقيه في قائمتك بعد التحديث.");
              }
            });
          }}
        />
      ) : null}

      {toast ? (
        <div className="chat-toast" role="status">
          {toast}
        </div>
      ) : null}
    </main>
  );
}
