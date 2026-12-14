import * as tus from "tus-js-client";
import { CONTACT_BATCH_MAX } from "../../lib/contacts";
import type { MesUpSupabaseClient } from "../../lib/supabase-client";

/**
 * Direct-chat data layer: browser -> Supabase RLS/RPC, and nothing else.
 *
 * Normal messaging makes zero Worker requests and never polls. Writes go
 * through the small security-definer RPCs in the Phase 3 schema
 * (Phase 3 plus 20261213160000_message_tools.sql: reply, reactions,
 * edit, delete, stars, one pin, forward, bounded search); the only
 * direct table access is
 * the caller's own profile row, which is all RLS grants. Reads are bounded
 * the way docs/reliability-and-quotas.md fixed them: 30 conversations, 40
 * messages, 20 search results, cursor pagination, no N+1.
 *
 * Realtime stays narrow, on the one shared client: the caller's own
 * coalesced user_inbox row, INSERTs for the open conversation only, and
 * one ephemeral typing broadcast channel for that same open conversation
 * (throttled to at most one "typing" event per two seconds, plus a single
 * stop). The postgres_changes bindings deliberately carry no server-side
 * eq filter — RLS already limits delivery to the caller's own inbox and
 * to messages in conversations they participate in, and filtered
 * postgres_changes has a history of silently dropping events; the client
 * re-checks user_id / conversation_id and drops anything else. Each
 * postgres_changes channel waits for the session token to be handed to
 * Realtime before subscribing, so a channel can never join as anon in an
 * auth race and then stay silent. Every subscription returns a cleanup
 * that removes its channel. No presence, no polling; missed events are
 * recovered by bounded refetches on subscribe, focus, and reconnect.
 *
 * Archive/mute use the own-row update grant on conversation_participants
 * (muted, archived columns only); block/unblock use the own-row
 * select/insert/delete grants on user_blocks, and the schema itself
 * refuses search, new direct conversations, and sends in either direction
 * while a block exists. Display-name edits use the own profile update
 * grant. Nothing here needs a schema change.
 *
 * Provider errors never reach the screen. They are reduced to fixed Arabic
 * copy, and a missing table or RPC — the schema not applied yet — is its
 * own honest "not ready" state, so a signed-in person is never bricked by a
 * migration that has not landed. No phone number, code, or message body is
 * logged anywhere in this file.
 */

export const CONVERSATION_PAGE_SIZE = 30;
export const MESSAGE_PAGE_SIZE = 40;
export const SEARCH_RESULT_LIMIT = 20;
export const MESSAGE_MAX_LENGTH = 4000;
export const STARRED_PAGE_SIZE = 30;
export const MESSAGE_SEARCH_LIMIT = 20;
export const MESSAGE_SEARCH_MIN = 2;
export const MESSAGE_SEARCH_MAX = 100;
/** Exactly the database constraint's allowlist, in its order. */
export const REACTION_EMOJIS = ["👍", "❤️", "😂", "😮", "😢", "😡", "🙏", "🔥"] as const;
export type ReactionEmoji = (typeof REACTION_EMOJIS)[number];
export const USERNAME_PATTERN = /^[a-z0-9_]{3,24}$/;
/** Small-group bounds, exactly as 20261213190000_small_groups.sql enforces. */
export const GROUP_MEMBER_LIMIT = 64;
export const GROUP_TITLE_MAX = 80;
export const GROUP_DESCRIPTION_MAX = 500;
export const GROUP_ADD_BATCH_MAX = 16;

export interface Profile {
  userId: string;
  username: string;
  displayName: string;
}

export interface ConversationSummary {
  conversationId: string;
  otherUserId: string;
  otherUsername: string;
  otherDisplayName: string;
  muted: boolean;
  archived: boolean;
  /** Migration A chat pin; null unpinned or pre-A. Parsers always set it. */
  pinnedAt?: string | null;
  unreadCount: number;
  lastMessageId: string | null;
  lastMessageSenderId: string | null;
  lastMessageBody: string | null;
  lastActivityAt: string;
}

export interface MessageReaction {
  userId: string;
  emoji: ReactionEmoji;
}

export type MessageKind = "text" | "image" | "voice" | "document";
export type MediaKind = Exclude<MessageKind, "text">;

export interface MessageAttachment {
  id: string;
  kind: MediaKind;
  mimeType: string;
  sizeBytes: number;
  objectPath: string;
  thumbnailPath: string | null;
  thumbnailMimeType: string | null;
  thumbnailSizeBytes: number | null;
  originalName: string | null;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  waveform: number[] | null;
}

export interface MediaCapabilities {
  bucketId: string;
  imageMaxBytes: number;
  thumbnailMaxBytes: number;
  voiceMaxBytes: number;
  voiceMaxDurationMs: number;
  documentMaxBytes: number;
  captionMaxLength: number;
}

export interface PreparedMedia {
  kind: MediaKind;
  blob: Blob;
  mimeType: string;
  thumbnailBlob: Blob | null;
  thumbnailMimeType: string | null;
  originalName: string | null;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  waveform: number[] | null;
}

export interface MediaReservation {
  attachmentId: string;
  bucketId: string;
  objectPath: string;
  thumbnailPath: string | null;
  expiresAt: string;
  state: string;
}

export type MediaUploadPart = "object" | "thumbnail";

export interface MediaUploadRequest {
  conversationId: string;
  clientMessageId: string;
  media: PreparedMedia;
  caption: string;
  replyToMessageId: string | null;
  reservation: MediaReservation | null;
  uploadedParts: MediaUploadPart[];
}

export interface MediaUploadHooks {
  onProgress(percent: number): void;
  onReservation(reservation: MediaReservation): void;
  onPartUploaded(part: MediaUploadPart): void;
  signal: AbortSignal;
}

export interface ChatMessage {
  id: string;
  conversationId: string;
  senderId: string;
  clientMessageId: string;
  kind: MessageKind;
  /** Text, a media caption, or empty on a tombstone / captionless media. */
  body: string;
  attachment: MessageAttachment | null;
  createdAt: string;
  editedAt: string | null;
  deletedAt: string | null;
  forwarded: boolean;
  replyToMessageId: string | null;
  replySenderId: string | null;
  /** Null when there is no quote, or the quoted message was deleted. */
  replyBody: string | null;
  starred: boolean;
  reactions: MessageReaction[];
}

export interface PinnedMessage {
  messageId: string;
  senderId: string;
  body: string;
  createdAt: string;
  pinnedBy: string;
  pinnedAt: string;
}

export interface StarredMessage {
  conversationId: string;
  messageId: string;
  senderId: string;
  body: string;
  createdAt: string;
  starredAt: string;
}

export interface MessageSearchResult {
  conversationId: string;
  messageId: string;
  senderId: string;
  body: string;
  createdAt: string;
}

export type GroupRole = "owner" | "admin" | "member";

/** One group row of list_conversations_v2 (the direct fields are null there). */
export interface GroupSummary {
  conversationId: string;
  title: string;
  description: string;
  memberCount: number;
  myRole: GroupRole;
  muted: boolean;
  archived: boolean;
  /** Migration A chat pin; null unpinned or pre-A. Parsers always set it. */
  pinnedAt?: string | null;
  unreadCount: number;
  lastMessageId: string | null;
  lastMessageSenderId: string | null;
  lastMessageSenderDisplayName: string | null;
  lastMessageBody: string | null;
  lastActivityAt: string;
}

export interface UnifiedConversations {
  direct: ConversationSummary[];
  groups: GroupSummary[];
}

export interface GroupDetails {
  conversationId: string;
  title: string;
  description: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  memberCount: number;
  memberLimit: number;
  myRole: GroupRole;
  muted: boolean;
  archived: boolean;
  unreadCount: number;
  lastMessageId: string | null;
  lastActivityAt: string;
}

export interface GroupMember {
  userId: string;
  username: string;
  displayName: string;
  role: GroupRole;
  joinedAt: string;
}

export interface GroupReactionSummary {
  emoji: ReactionEmoji;
  count: number;
}

/** Text only. Reactions are counts plus my own, never who reacted. */
export interface GroupMessage {
  id: string;
  conversationId: string;
  senderId: string;
  senderUsername: string;
  senderDisplayName: string;
  senderIsMember: boolean;
  clientMessageId: string;
  body: string;
  createdAt: string;
  editedAt: string | null;
  deletedAt: string | null;
  replyToMessageId: string | null;
  replySenderId: string | null;
  replySenderDisplayName: string | null;
  replyBody: string | null;
  starred: boolean;
  reactions: GroupReactionSummary[];
  myReaction: ReactionEmoji | null;
}

/** Counts for the last message only; there is no per-message receipt. */
export interface GroupReadSummary {
  conversationId: string;
  memberCount: number;
  lastMessageId: string | null;
  lastMessageSenderId: string | null;
  readByCount: number;
  readerTotal: number;
  myLastReadMessageId: string | null;
  unreadCount: number;
}

export interface GroupPinnedMessage extends PinnedMessage {
  senderDisplayName: string;
}

export interface ConversationFlags {
  muted: boolean;
  archived: boolean;
}

/** A live typing channel for one open conversation. */
export interface TypingChannel {
  /** Throttled inside: at most one true per 2s, and one stop. */
  sendTyping(typing: boolean): void;
  cleanup(): void;
}

export interface ConversationReadState {
  otherLastReadMessageId: string | null;
  otherLastReadAt: string | null;
}

export interface InboxEvent {
  conversationId: string | null;
  eventKind: "message" | "read";
}

/**
 * A messages INSERT reduced to the only two fields the screen needs. It is
 * a signal to refetch one bounded page, never a row to render, so it is
 * parsed leniently: a captionless media row, a new column, or any other
 * shape the strict message parser would refuse must still signal.
 * senderId is null when the payload did not carry a usable one.
 */
export interface ConversationMessageSignal {
  conversationId: string;
  senderId: string | null;
}

/** Supabase's subscribe callback: a status plus, on failure, the error. */
export type RealtimeStatusHandler = (status: string, error?: Error) => void;

export interface ConversationCursor {
  lastActivityAt: string;
  conversationId: string;
}

export interface MessageCursor {
  createdAt: string;
  id: string;
}

/* ------------- Rasha search/pin + contacts (Migrations A and B) --------
 * Prepared locally, feature-detected, never assumed. A = Arabic/partial
 * search, username check, chat pin, context reads; B = opt-in contacts
 * matching. Absence is cached per session only on a schema-absent
 * answer, never on network or rate errors. No A means the old behaviour
 * with honest flags for the screen; A without B means no contacts entry
 * and no discoverability toggle. Exact RPC contracts: the Stage 1
 * matrix and the two migration files. */

export type UsernameAvailability = "available" | "taken" | "own" | "invalid";

/** "legacy-username" is Migration A absent: username-prefix only, and
 *  the screen must say Arabic search is not ready. */
export interface PeopleSearchResult {
  mode: "v2" | "legacy-username";
  profiles: Profile[];
}

/** One list row, in the server's order. Splitting direct and groups
 *  into two arrays and re-sorting by activity would undo pinning. */
export type ConversationListRow =
  { kind: "direct"; summary: ConversationSummary } | { kind: "group"; summary: GroupSummary };

/** Opaque to screens: pass back exactly what a page returned. `pinned`
 *  is the v3 boundary flag, null in the legacy modes. */
export interface ConversationPageCursor {
  pinned: boolean | null;
  lastActivityAt: string;
  conversationId: string;
}

export interface ConversationPage {
  rows: ConversationListRow[];
  /** Migration A answered: pin UI may show, rows are pinned-first. */
  pinSupported: boolean;
  /** False only in the old direct-only fallback. */
  groupsSupported: boolean;
  /** Null when the page was not full: there is no next page to ask for. */
  nextCursor: ConversationPageCursor | null;
}

export type PinResult = { supported: true; pinnedAt: string | null } | { supported: false };

export interface ConversationSearchResult {
  conversationId: string;
  kind: "direct" | "group";
  otherUserId: string | null;
  otherUsername: string | null;
  otherDisplayName: string | null;
  groupTitle: string | null;
  groupDescription: string | null;
  groupMemberCount: number | null;
  myRole: GroupRole | null;
  muted: boolean;
  archived: boolean;
  pinnedAt: string | null;
  unreadCount: number;
  lastActivityAt: string;
}

/** A message with its chat and sender named by the server. In the
 *  legacy fallback the context fields are null and the screen names
 *  chats from the loaded list only, as today. */
export interface MessageContextResult {
  conversationId: string;
  kind: "direct" | "group" | null;
  otherUserId: string | null;
  otherUsername: string | null;
  otherDisplayName: string | null;
  groupTitle: string | null;
  messageId: string;
  senderId: string;
  senderUsername: string | null;
  senderDisplayName: string | null;
  body: string;
  createdAt: string;
}

export interface StarredContextResult extends MessageContextResult {
  starredAt: string;
}

export interface BlockedProfile extends Profile {
  blockedAt: string;
}

export interface SharedGroup {
  conversationId: string;
  title: string;
  memberCount: number;
}

/** Position only, never a number: 1-based into the batch as sent. */
export interface ContactMatch {
  matchedIndex: number;
  userId: string;
  username: string;
  displayName: string;
}

export type ChatErrorKind =
  | "not-ready"
  | "username-taken"
  | "invalid"
  | "conversation-unavailable"
  | "rate-limited"
  | "owner-must-transfer"
  | "unavailable";

/** A failure whose message is already safe to show a person. */
export class ChatError extends Error {
  readonly kind: ChatErrorKind;

  constructor(kind: ChatErrorKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

export const CHAT_MESSAGES = {
  notReady:
    "المحادثات لسه مش جاهزة في نسخة الاختبار دي. جلستك لسه شغالة ومش هتحتاج تدخل من جديد؛ جرّب تاني بعد شوية.",
  unavailable: "ما قدرناش نوصل للمحادثات دلوقتي. اتأكد من الاتصال وحاول تاني.",
  usernameTaken: "اسم المستخدم ده مش متاح. جرّب اسمًا تاني.",
  invalidUsername:
    "اسم المستخدم لازم يبقى من 3 لـ24 حرفًا: حروف إنجليزية صغيرة وأرقام وشرطة سفلية بس.",
  invalidDisplayName: "اسم العرض لازم يبقى من حرف واحد لـ60 حرفًا.",
  invalidMessage: "الرسالة فاضية أو أطول من المسموح. قصّرها وحاول تاني.",
  conversationUnavailable: "المحادثة دي مش متاحة دلوقتي.",
  rateLimited: "بعت رسائل كتير في وقت قصير. استنى دقيقة وحاول تاني.",
  messageUnavailable: "الرسالة دي مش متاحة دلوقتي. حدّث المحادثة وحاول تاني.",
  editWindowExpired: "عدّى وقت تعديل الرسالة. التعديل متاح أول 15 دقيقة بس.",
  deleteWindowExpired: "عدّى وقت الحذف عند الجميع. تقدر لسه تحذفها عندك.",
  invalidReaction: "التفاعل ده مش متاح.",
  mediaUnavailable: "الوسائط مش متاحة دلوقتي. الرسائل النصية لسه شغالة.",
  mediaInvalid: "الملف ده مش مناسب للإرسال. راجع نوعه وحجمه وحاول تاني.",
  mediaUploadFailed: "ما قدرناش نرفع الملف. اتأكد من الاتصال وحاول تاني يدويًا.",
  mediaQuota: "وصلت لحد الوسائط المسموح دلوقتي. استنى شوية أو امسح وسائط قديمة.",
  groupUnavailable: "الجروب ده مش متاح دلوقتي، أو الشخص اللي اخترته ما ينفعش يتضاف.",
  groupForbidden: "دورك في الجروب ما يسمحش بالخطوة دي.",
  invalidGroup:
    "اسم الجروب من حرف لـ80 حرفًا، والوصف لحد 500 حرف، والجروب لحد 64 عضوًا. راجع وحاول تاني.",
  groupFull: "الجروب وصل لآخره: 64 عضوًا. ما ينفعش نضيف حد تاني دلوقتي.",
  groupLimitReached: "وصلنا لحد الجروبات المسموح: 25 جروبًا تملكهم، و100 عضوية جروب نشطة للشخص.",
  ownerMustTransfer: "إنت مالك الجروب، فانقل الملكية لعضو تاني الأول وبعدين اخرج.",
  groupRateLimited: "عمليات جروبات كتير في وقت قصير. استنى شوية وحاول تاني.",
  groupMessageRateLimited: "رسائل كتير في وقت قصير في الجروب ده. استنى دقيقة وحاول تاني.",
  searchRateLimited: "بحثت كتير في وقت قصير. استنى شوية وحاول تاني.",
  usernameCheckRateLimited: "جرّبت أسماء كتير في وقت قصير. استنى شوية وبعدين كمّل.",
  contactsRateLimited: "وصلت لحد فحص جهات الاتصال النهاردة. جرّب تاني بكرة.",
  contactsInvalid: "الأرقام اللي اخترتها ما اتقريتش كلها. اختار جهات اتصال أقل وحاول تاني.",
  contactsUnavailable: "فحص جهات الاتصال مش متاح دلوقتي. كمّل ملفك الشخصي الأول وحاول تاني.",
  invalidRequest: "الطلب ده مش مكتمل. حدّث الشاشة وحاول تاني.",
  sessionRequired: "جلستك مش شغالة دلوقتي. ادخل تاني برقم هاتفك.",
} as const;

export interface ChatGateway {
  /** The caller's own profile, or null when they have not set one up. */
  ownProfile(userId: string): Promise<Profile | null>;
  createProfile(userId: string, username: string, displayName: string): Promise<Profile>;
  /** Username-prefix search; under two valid characters makes no request. */
  searchProfiles(query: string): Promise<Profile[]>;
  /** Creates or returns the one direct conversation with that person. */
  createDirectConversation(otherUserId: string): Promise<string>;
  listConversations(cursor?: ConversationCursor): Promise<ConversationSummary[]>;
  /** One page, oldest first, ready to render. Cursor walks to older pages. */
  getMessages(conversationId: string, cursor?: MessageCursor): Promise<ChatMessage[]>;
  /**
   * Idempotent send: retrying with the same clientMessageId returns the
   * same message from the database instead of duplicating it.
   */
  sendMessage(conversationId: string, clientMessageId: string, body: string): Promise<ChatMessage>;
  /** Quoted reply in the same conversation; same idempotency key rules. */
  sendReply(
    conversationId: string,
    clientMessageId: string,
    body: string,
    replyToMessageId: string,
  ): Promise<ChatMessage>;
  /** Own live message, server-enforced 15-minute window. Returns edited_at. */
  editMessage(conversationId: string, messageId: string, body: string): Promise<string>;
  /** Own message, server-enforced 2-day window; leaves a tombstone. */
  deleteMessageForEveryone(conversationId: string, messageId: string): Promise<boolean>;
  /** Private hide; the other person sees nothing change. */
  deleteMessageForMe(conversationId: string, messageId: string): Promise<boolean>;
  setReaction(conversationId: string, messageId: string, emoji: ReactionEmoji): Promise<boolean>;
  removeReaction(conversationId: string, messageId: string): Promise<boolean>;
  setStarred(conversationId: string, messageId: string, starred: boolean): Promise<boolean>;
  pinMessage(conversationId: string, messageId: string): Promise<boolean>;
  unpinMessage(conversationId: string): Promise<boolean>;
  pinnedMessage(conversationId: string): Promise<PinnedMessage | null>;
  /** Text only, to an existing direct conversation, idempotent by key. */
  forwardMessage(
    sourceConversationId: string,
    sourceMessageId: string,
    targetConversationId: string,
    clientMessageId: string,
  ): Promise<ChatMessage>;
  listStarred(): Promise<StarredMessage[]>;
  /** Own conversations only; under two characters makes no request. */
  searchMessages(query: string, conversationId?: string): Promise<MessageSearchResult[]>;
  /** Probed at most once per gateway/session; null means text-only v2. */
  mediaCapabilities(): Promise<MediaCapabilities | null>;
  sendMedia(request: MediaUploadRequest, hooks: MediaUploadHooks): Promise<ChatMessage>;
  cancelMediaUpload(reservation: MediaReservation): Promise<void>;
  /** Batch signed thumbnail URLs (300s), keyed by object path. */
  signedThumbnailUrls(paths: string[]): Promise<Record<string, string>>;
  signedMediaUrl(
    path: string,
    options: { expiresIn: number; download?: string; refresh?: boolean },
  ): Promise<string>;
  deleteMediaForEveryone(
    conversationId: string,
    messageId: string,
    attachment: MessageAttachment,
  ): Promise<{ cleanupPending: boolean }>;
  markRead(conversationId: string, messageId: string): Promise<boolean>;
  /** Own participant row only; RLS keeps the other person's flags private. */
  updateConversationFlags(
    userId: string,
    conversationId: string,
    flags: Partial<ConversationFlags>,
  ): Promise<ConversationFlags>;
  /** People the caller has blocked (own user_blocks rows only). */
  listBlockedUserIds(userId: string): Promise<string[]>;
  blockUser(userId: string, otherUserId: string): Promise<void>;
  unblockUser(userId: string, otherUserId: string): Promise<void>;
  /** The username stays fixed; only the display name has an update grant. */
  updateDisplayName(userId: string, displayName: string): Promise<Profile>;
  /**
   * Ephemeral typing broadcast for the open conversation only. The channel
   * name is the unguessable conversation id and the payload is just a
   * boolean plus the sender id; events from anyone but the other
   * participant are dropped, and nothing is stored.
   */
  subscribeTyping(
    conversationId: string,
    userId: string,
    otherUserId: string,
    onTyping: (typing: boolean) => void,
  ): TypingChannel;
  readState(conversationId: string): Promise<ConversationReadState | null>;
  /** Own inbox signal only. Returns the channel cleanup. */
  subscribeInbox(
    userId: string,
    onEvent: (event: InboxEvent) => void,
    onStatus?: RealtimeStatusHandler,
  ): () => void;

  /* ---------------- small groups (feature-detected, text only) -------- */
  /**
   * The unified direct+group page, or null when list_conversations_v2 is
   * absent (schema not applied yet). Absence is cached for the session so
   * the live direct app makes at most one extra probe and then runs the
   * old direct list with no group entry points; a transient failure is
   * thrown, never cached and never disguised as "no groups".
   */
  listConversationsV2(cursor?: ConversationCursor): Promise<UnifiedConversations | null>;
  /** Idempotent by clientRequestId: a retried create is the same group. */
  createGroup(
    title: string,
    description: string,
    memberIds: string[],
    clientRequestId: string,
  ): Promise<string>;
  getGroup(conversationId: string): Promise<GroupDetails | null>;
  listGroupMembers(conversationId: string): Promise<GroupMember[]>;
  /** Owner/admin, batch of at most 16; returns how many actually joined. */
  addGroupMembers(conversationId: string, memberIds: string[]): Promise<number>;
  removeGroupMember(conversationId: string, userId: string): Promise<boolean>;
  setGroupMemberRole(
    conversationId: string,
    userId: string,
    role: "admin" | "member",
  ): Promise<boolean>;
  transferGroupOwnership(conversationId: string, userId: string): Promise<boolean>;
  leaveGroup(conversationId: string): Promise<boolean>;
  updateGroup(conversationId: string, title: string, description: string): Promise<string>;
  setGroupPreferences(
    conversationId: string,
    flags: Partial<ConversationFlags>,
  ): Promise<ConversationFlags>;
  getGroupMessages(conversationId: string, cursor?: MessageCursor): Promise<GroupMessage[]>;
  getGroupReadSummary(conversationId: string): Promise<GroupReadSummary | null>;
  getGroupPinnedMessage(conversationId: string): Promise<GroupPinnedMessage | null>;
  /** Text (optionally a quoted reply); idempotent by clientMessageId. */
  sendGroupMessage(
    conversationId: string,
    clientMessageId: string,
    body: string,
    replyToMessageId?: string | null,
  ): Promise<{ id: string; createdAt: string; body: string; replyToMessageId: string | null }>;
  editGroupMessage(conversationId: string, messageId: string, body: string): Promise<string>;
  deleteGroupMessageForEveryone(conversationId: string, messageId: string): Promise<boolean>;
  deleteGroupMessageForMe(conversationId: string, messageId: string): Promise<boolean>;
  setGroupReaction(
    conversationId: string,
    messageId: string,
    emoji: ReactionEmoji,
  ): Promise<boolean>;
  removeGroupReaction(conversationId: string, messageId: string): Promise<boolean>;
  setGroupStarred(conversationId: string, messageId: string, starred: boolean): Promise<boolean>;
  pinGroupMessage(conversationId: string, messageId: string): Promise<boolean>;
  unpinGroupMessage(conversationId: string): Promise<boolean>;
  /**
   * The same ephemeral typing broadcast as direct, on the open group's
   * channel. The payload is only a user id plus a boolean; the screen
   * resolves the name from the member list it already holds and drops
   * ids that are not members, so a name can never be spoofed on the wire.
   */
  subscribeGroupTyping(
    conversationId: string,
    userId: string,
    onTyping: (typingUserId: string, typing: boolean) => void,
  ): TypingChannel;
  /**
   * INSERT signals for one open conversation only (see
   * ConversationMessageSignal). Returns the channel cleanup.
   */
  subscribeConversation(
    conversationId: string,
    onSignal: (signal: ConversationMessageSignal) => void,
    onStatus?: RealtimeStatusHandler,
  ): () => void;
  /* ------------- Rasha search/pin + contacts (feature-detected) ------- */
  /**
   * Arabic/partial people search (search_profiles_v2), query sent as
   * typed — never lowercased or mangled; the server folds it. Under two
   * characters makes no request. Migration A absent falls back to the
   * old username-prefix search and says so in `mode`. 60 per 10 minutes
   * server-side: debounce, drop stale answers, one request per tab.
   */
  searchPeople(query: string): Promise<PeopleSearchResult>;
  /**
   * Exact-name check for profile setup, or null when Migration A is
   * absent (no hint; the insert conflict still works). Pattern-invalid
   * names answer locally. Call only for pattern-valid names, debounced;
   * 30/hour server-side. The unique constraint stays the race arbiter.
   */
  checkUsernameAvailable(username: string): Promise<UsernameAvailability | null>;
  /**
   * The chat list for the new screens, server order preserved:
   * list_conversations_v3 (pinned first) when A answers, else
   * list_conversations_v2, else the old direct list. One bounded page
   * of 30; `nextCursor` walks it, boundary-safe across the pin line.
   * This first list call is also the cheap Migration A probe.
   */
  listConversationsPage(cursor?: ConversationPageCursor): Promise<ConversationPage>;
  /** Own participant row only; idempotent pin keeps the first time.
   *  Show pin UI only when a page said pinSupported. */
  setConversationPinned(conversationId: string, pinned: boolean): Promise<PinResult>;
  /** My chats by name/title, Arabic-folded; null when A is absent. */
  searchMyConversations(query: string): Promise<ConversationSearchResult[] | null>;
  /** Message search with sender/chat context; `context: false` is the
   *  old RPC (loaded-list names only). Exact substring, as today. */
  searchMessagesWithContext(
    query: string,
    conversationId?: string,
  ): Promise<{ context: boolean; results: MessageContextResult[] }>;
  /** Starred with context, at most 30, no pagination yet — copy must
   *  not promise all of them forever. Legacy shape when A is absent. */
  listStarredWithContext(): Promise<{ context: boolean; results: StarredContextResult[] }>;
  /** Who I blocked, named; null when A is absent (no section). */
  listBlockedProfiles(): Promise<BlockedProfile[] | null>;
  /** Groups we are both in, own memberships only; null without A. */
  listSharedGroups(otherUserId: string): Promise<SharedGroup[] | null>;
  /**
   * One explicitly picked contacts batch (lib/contacts prepares it):
   * 1-50 E.164 numbers, sent once, stored and logged nowhere, answered
   * by position. Null when Migration B is absent — learned on first
   * use, never by a startup call that spends rate limit. 200 distinct
   * numbers a day server-side.
   */
  matchPhoneContacts(phonesE164: string[]): Promise<ContactMatch[] | null>;
  /**
   * The one real privacy toggle (B): people who already have my number
   * may find me from their contacts. The number itself is never shown.
   * Null means not available (B absent, or no profile row) — render no
   * toggle. ownProfile never selects the column; this first-use read
   * is the probe, so A without B costs nothing at startup.
   */
  getDiscoverableByPhone(userId: string): Promise<boolean | null>;
  setDiscoverableByPhone(userId: string, discoverable: boolean): Promise<boolean | null>;
}

/** The small slice of the Supabase client this layer uses, for testable fakes. */
export interface SupabaseChannelLike {
  on(
    type: "postgres_changes",
    // No server-side `filter` on purpose: RLS scopes delivery, and the
    // client re-checks ids (see the file header).
    binding: { event: string; schema: string; table: string },
    callback: (payload: { new: unknown }) => void,
  ): SupabaseChannelLike;
  on(
    type: "broadcast",
    filter: { event: string },
    callback: (payload: { payload: unknown }) => void,
  ): SupabaseChannelLike;
  subscribe(callback?: RealtimeStatusHandler): SupabaseChannelLike;
  send(message: {
    type: "broadcast";
    event: string;
    payload: Record<string, unknown>;
  }): Promise<unknown> | unknown;
}

interface SupabaseResult {
  data: unknown;
  error: unknown;
}

/** A PostgREST builder: chainable filters, and awaitable for the result. */
export interface SupabaseQueryLike extends PromiseLike<SupabaseResult> {
  select(columns: string): SupabaseQueryLike;
  eq(column: string, value: string): SupabaseQueryLike;
  maybeSingle(): Promise<SupabaseResult>;
  single(): Promise<SupabaseResult>;
}

export interface SupabaseChatLike {
  rpc(name: string, params: Record<string, unknown>): Promise<SupabaseResult>;
  from(table: string): {
    select(columns: string): SupabaseQueryLike;
    insert(row: Record<string, unknown>): SupabaseQueryLike;
    update(row: Record<string, unknown>): SupabaseQueryLike;
    delete(): SupabaseQueryLike;
  };
  channel(
    name: string,
    options?: { config: { broadcast: { self: boolean } } },
  ): SupabaseChannelLike;
  removeChannel(channel: SupabaseChannelLike): Promise<unknown> | unknown;
  auth?: { getSession(): Promise<SupabaseResult> };
  /** The shared connection's auth, so channels never join as anon. */
  realtime?: { setAuth(token: string): Promise<void> | void };
  storage?: {
    from(bucket: string): {
      createSignedUrls(paths: string[], expiresIn: number): Promise<SupabaseResult>;
      createSignedUrl(
        path: string,
        expiresIn: number,
        options?: { download?: string },
      ): Promise<SupabaseResult>;
      remove(paths: string[]): Promise<SupabaseResult>;
    };
  };
}

export interface TusUploadLike {
  start(): void;
  abort(shouldTerminate?: boolean): Promise<void>;
}

export interface TusUploadOptionsLike {
  endpoint: string;
  retryDelays: number[];
  headers: Record<string, string>;
  uploadDataDuringCreation: boolean;
  removeFingerprintOnSuccess: boolean;
  storeFingerprintForResuming: boolean;
  metadata: Record<string, string>;
  chunkSize: number;
  onProgress(bytesSent: number, bytesTotal: number): void;
  onSuccess(): void;
  onError(error: Error): void;
}

export interface ChatGatewayConfig {
  supabaseUrl: string;
  anonKey: string;
  /** Injectable only so tests can prove the contract without a network. */
  tusUploadFactory?: (blob: Blob, options: TusUploadOptionsLike) => TusUploadLike;
  now?: () => number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function errorCode(error: unknown): string | null {
  return isRecord(error) && typeof error.code === "string" ? error.code : null;
}

/**
 * Schema-not-applied-yet, in every dialect PostgREST and Postgres use for
 * it: table or function missing from the schema cache (PGRST205/PGRST202),
 * undefined table/function/column (42P01/42883/42703). This is a state to
 * show calmly with a retry, not a crash and not a sign-out.
 */
const NOT_READY_CODES = new Set(["PGRST202", "PGRST204", "PGRST205", "42P01", "42883", "42703"]);

/** Known RPC tokens only; the provider's own words never reach the screen. */
const RPC_TOKENS: Record<string, ChatError> = {
  message_unavailable: new ChatError("conversation-unavailable", CHAT_MESSAGES.messageUnavailable),
  edit_window_expired: new ChatError("invalid", CHAT_MESSAGES.editWindowExpired),
  delete_window_expired: new ChatError("invalid", CHAT_MESSAGES.deleteWindowExpired),
  invalid_reaction: new ChatError("invalid", CHAT_MESSAGES.invalidReaction),
  media_quota_exceeded: new ChatError("rate-limited", CHAT_MESSAGES.mediaQuota),
  media_pending_limit: new ChatError("rate-limited", CHAT_MESSAGES.mediaQuota),
  media_rate_limited: new ChatError("rate-limited", CHAT_MESSAGES.mediaQuota),
  media_upload_expired: new ChatError("unavailable", CHAT_MESSAGES.mediaUploadFailed),
  media_upload_incomplete: new ChatError("unavailable", CHAT_MESSAGES.mediaUploadFailed),
  media_metadata_mismatch: new ChatError("unavailable", CHAT_MESSAGES.mediaUploadFailed),
  invalid_media: new ChatError("invalid", CHAT_MESSAGES.mediaInvalid),
  media_unavailable: new ChatError("conversation-unavailable", CHAT_MESSAGES.mediaUnavailable),
  group_unavailable: new ChatError("conversation-unavailable", CHAT_MESSAGES.groupUnavailable),
  group_forbidden: new ChatError("conversation-unavailable", CHAT_MESSAGES.groupForbidden),
  invalid_group: new ChatError("invalid", CHAT_MESSAGES.invalidGroup),
  invalid_message: new ChatError("invalid", CHAT_MESSAGES.invalidMessage),
  group_full: new ChatError("invalid", CHAT_MESSAGES.groupFull),
  group_limit_reached: new ChatError("rate-limited", CHAT_MESSAGES.groupLimitReached),
  owner_must_transfer: new ChatError("owner-must-transfer", CHAT_MESSAGES.ownerMustTransfer),
  conversation_unavailable: new ChatError(
    "conversation-unavailable",
    CHAT_MESSAGES.conversationUnavailable,
  ),
  contacts_unavailable: new ChatError("unavailable", CHAT_MESSAGES.contactsUnavailable),
  invalid_contacts: new ChatError("invalid", CHAT_MESSAGES.contactsInvalid),
  invalid_request: new ChatError("invalid", CHAT_MESSAGES.invalidRequest),
  auth_required: new ChatError("unavailable", CHAT_MESSAGES.sessionRequired),
};

function toChatError(error: unknown, invalidMessage?: string, rateMessage?: string): ChatError {
  const token = isRecord(error) && typeof error.message === "string" ? error.message : "";
  const known = RPC_TOKENS[token];
  if (known) return known;
  const code = errorCode(error);
  if (code && NOT_READY_CODES.has(code)) return new ChatError("not-ready", CHAT_MESSAGES.notReady);
  if (code === "54000") {
    return new ChatError("rate-limited", rateMessage ?? CHAT_MESSAGES.rateLimited);
  }
  if (code === "42501") {
    return new ChatError("conversation-unavailable", CHAT_MESSAGES.conversationUnavailable);
  }
  if ((code === "22023" || code === "23514") && invalidMessage) {
    return new ChatError("invalid", invalidMessage);
  }
  return new ChatError("unavailable", CHAT_MESSAGES.unavailable);
}

function requiredString(row: Record<string, unknown>, key: string): string {
  const value = row[key];
  if (typeof value !== "string" || value === "") {
    throw new ChatError("unavailable", CHAT_MESSAGES.unavailable);
  }
  return value;
}

function optionalString(row: Record<string, unknown>, key: string): string | null {
  const value = row[key];
  return typeof value === "string" && value !== "" ? value : null;
}

function rowsOf(data: unknown): Record<string, unknown>[] {
  if (!Array.isArray(data)) throw new ChatError("unavailable", CHAT_MESSAGES.unavailable);
  return data.filter(isRecord);
}

function parseProfile(row: Record<string, unknown>): Profile {
  return {
    userId: requiredString(row, "user_id"),
    username: requiredString(row, "username"),
    displayName: requiredString(row, "display_name"),
  };
}

function parseConversation(row: Record<string, unknown>): ConversationSummary {
  // unread_count is bigint; PostgREST may hand it over as a number or,
  // for very large values, a string.
  const unread = Number(row.unread_count ?? 0);
  return {
    conversationId: requiredString(row, "conversation_id"),
    otherUserId: requiredString(row, "other_user_id"),
    otherUsername: requiredString(row, "other_username"),
    otherDisplayName: requiredString(row, "other_display_name"),
    muted: row.muted === true,
    archived: row.archived === true,
    pinnedAt: optionalString(row, "pinned_at"),
    unreadCount: Number.isFinite(unread) && unread > 0 ? Math.floor(unread) : 0,
    lastMessageId: optionalString(row, "last_message_id"),
    lastMessageSenderId: optionalString(row, "last_message_sender_id"),
    lastMessageBody: optionalString(row, "last_message_body"),
    lastActivityAt: requiredString(row, "last_activity_at"),
  };
}

/**
 * get_direct_messages_v2 does not return conversation_id (the caller named
 * it), while send_direct_message rows do. The known id fills the gap, and
 * a row naming a different conversation is refused. (Realtime payloads
 * never reach this parser; they are lenient signals only.)
 */
function parseReactions(value: unknown): MessageReaction[] {
  if (!Array.isArray(value)) return [];
  const reactions: MessageReaction[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const userId = optionalString(item, "user_id");
    const emoji = REACTION_EMOJIS.find((candidate) => candidate === item.emoji);
    if (userId && emoji && !reactions.some((entry) => entry.userId === userId)) {
      reactions.push({ userId, emoji });
    }
  }
  return reactions;
}

function finiteNumber(value: unknown): number | null {
  const number = typeof value === "string" ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) ? number : null;
}

function parseAttachment(value: unknown): MessageAttachment | null {
  if (!isRecord(value)) return null;
  const kind = value.kind;
  if (kind !== "image" && kind !== "voice" && kind !== "document") return null;
  const id = optionalString(value, "id");
  const mimeType = optionalString(value, "mime_type");
  const objectPath = optionalString(value, "object_path");
  const sizeBytes = finiteNumber(value.size_bytes);
  if (!id || !mimeType || !objectPath || sizeBytes === null || sizeBytes <= 0) return null;
  const waveform = Array.isArray(value.waveform)
    ? value.waveform
        .map((item) => finiteNumber(item))
        .filter((item): item is number => item !== null)
        .map((item) => Math.max(0, Math.min(100, Math.round(item))))
    : null;
  return {
    id,
    kind,
    mimeType,
    sizeBytes,
    objectPath,
    thumbnailPath: optionalString(value, "thumbnail_path"),
    thumbnailMimeType: optionalString(value, "thumbnail_mime_type"),
    thumbnailSizeBytes: finiteNumber(value.thumbnail_size_bytes),
    originalName: optionalString(value, "original_name"),
    width: finiteNumber(value.width),
    height: finiteNumber(value.height),
    durationMs: finiteNumber(value.duration_ms),
    waveform: waveform && waveform.length >= 16 && waveform.length <= 64 ? waveform : null,
  };
}

function parseMessage(row: Record<string, unknown>, conversationId: string): ChatMessage {
  const rowConversation = optionalString(row, "conversation_id");
  if (rowConversation && rowConversation !== conversationId) {
    throw new ChatError("unavailable", CHAT_MESSAGES.unavailable);
  }
  const deletedAt = optionalString(row, "deleted_at");
  const rawKind = row.kind;
  const kind: MessageKind =
    rawKind === "image" || rawKind === "voice" || rawKind === "document" ? rawKind : "text";
  // Media captions may legitimately be empty; live text must still have text.
  const body = deletedAt
    ? ""
    : kind === "text"
      ? requiredString(row, "body")
      : typeof row.body === "string"
        ? row.body
        : "";
  const attachment = deletedAt ? null : parseAttachment(row.attachment);
  return {
    id: requiredString(row, "id"),
    conversationId,
    senderId: requiredString(row, "sender_id"),
    clientMessageId: requiredString(row, "client_message_id"),
    kind,
    body,
    attachment: attachment?.kind === kind ? attachment : null,
    createdAt: requiredString(row, "created_at"),
    editedAt: optionalString(row, "edited_at"),
    deletedAt,
    forwarded: row.forwarded === true,
    replyToMessageId: optionalString(row, "reply_to_message_id"),
    replySenderId: optionalString(row, "reply_sender_id"),
    replyBody: optionalString(row, "reply_body"),
    starred: row.starred === true,
    reactions: parseReactions(row.reactions),
  };
}

/** A live media row without its attachment is incomplete, never rendered. */
function completeMessage(message: ChatMessage): boolean {
  return Boolean(message.deletedAt) || message.kind === "text" || message.attachment !== null;
}

function countOf(value: unknown): number {
  const number = finiteNumber(value);
  return number !== null && number > 0 ? Math.floor(number) : 0;
}

function parseGroupRole(value: unknown): GroupRole {
  if (value === "owner" || value === "admin" || value === "member") return value;
  throw new ChatError("unavailable", CHAT_MESSAGES.unavailable);
}

function parseGroupSummary(row: Record<string, unknown>): GroupSummary {
  return {
    conversationId: requiredString(row, "conversation_id"),
    title: requiredString(row, "group_title"),
    description: typeof row.group_description === "string" ? row.group_description : "",
    memberCount: countOf(row.group_member_count),
    myRole: parseGroupRole(row.my_role),
    muted: row.muted === true,
    archived: row.archived === true,
    pinnedAt: optionalString(row, "pinned_at"),
    unreadCount: countOf(row.unread_count),
    lastMessageId: optionalString(row, "last_message_id"),
    lastMessageSenderId: optionalString(row, "last_message_sender_id"),
    lastMessageSenderDisplayName: optionalString(row, "last_message_sender_display_name"),
    lastMessageBody: optionalString(row, "last_message_body"),
    lastActivityAt: requiredString(row, "last_activity_at"),
  };
}

function parseConversationRows(data: unknown): ConversationListRow[] {
  return rowsOf(data).map((row) => {
    if (row.kind === "group") return { kind: "group" as const, summary: parseGroupSummary(row) };
    if (row.kind === "direct") {
      return { kind: "direct" as const, summary: parseConversation(row) };
    }
    throw new ChatError("unavailable", CHAT_MESSAGES.unavailable);
  });
}

function parseConversationSearch(row: Record<string, unknown>): ConversationSearchResult {
  if (row.kind !== "direct" && row.kind !== "group") {
    throw new ChatError("unavailable", CHAT_MESSAGES.unavailable);
  }
  return {
    conversationId: requiredString(row, "conversation_id"),
    kind: row.kind,
    otherUserId: optionalString(row, "other_user_id"),
    otherUsername: optionalString(row, "other_username"),
    otherDisplayName: optionalString(row, "other_display_name"),
    groupTitle: optionalString(row, "group_title"),
    groupDescription: typeof row.group_description === "string" ? row.group_description : null,
    groupMemberCount: finiteNumber(row.group_member_count),
    myRole: typeof row.my_role === "string" && row.my_role ? parseGroupRole(row.my_role) : null,
    muted: row.muted === true,
    archived: row.archived === true,
    pinnedAt: optionalString(row, "pinned_at"),
    unreadCount: countOf(row.unread_count),
    lastActivityAt: requiredString(row, "last_activity_at"),
  };
}

function parseMessageContext(
  row: Record<string, unknown>,
  bodyRequired: boolean,
): MessageContextResult {
  if (row.kind !== "direct" && row.kind !== "group") {
    throw new ChatError("unavailable", CHAT_MESSAGES.unavailable);
  }
  return {
    conversationId: requiredString(row, "conversation_id"),
    kind: row.kind,
    otherUserId: optionalString(row, "other_user_id"),
    otherUsername: optionalString(row, "other_username"),
    otherDisplayName: optionalString(row, "other_display_name"),
    groupTitle: optionalString(row, "group_title"),
    messageId: requiredString(row, "message_id"),
    senderId: requiredString(row, "sender_id"),
    senderUsername: optionalString(row, "sender_username"),
    senderDisplayName: optionalString(row, "sender_display_name"),
    body: bodyRequired ? requiredString(row, "body") : typeof row.body === "string" ? row.body : "",
    createdAt: requiredString(row, "created_at"),
  };
}

/** A legacy row in the context shape: the nulls are the honesty. */
function withoutContext(row: MessageSearchResult): MessageContextResult {
  return {
    ...row,
    kind: null,
    otherUserId: null,
    otherUsername: null,
    otherDisplayName: null,
    groupTitle: null,
    senderUsername: null,
    senderDisplayName: null,
  };
}

/** Code points, like the server's char_length, not UTF-16 units. */
function queryLength(value: string): number {
  return [...value].length;
}

function parseGroupReactions(value: unknown): GroupReactionSummary[] {
  if (!Array.isArray(value)) return [];
  const reactions: GroupReactionSummary[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const emoji = REACTION_EMOJIS.find((candidate) => candidate === item.emoji);
    const count = countOf(item.count);
    if (emoji && count > 0 && !reactions.some((entry) => entry.emoji === emoji)) {
      reactions.push({ emoji, count });
    }
  }
  return reactions.slice(0, REACTION_EMOJIS.length);
}

function parseGroupMessage(row: Record<string, unknown>, conversationId: string): GroupMessage {
  const rowConversation = optionalString(row, "conversation_id");
  if (rowConversation && rowConversation !== conversationId) {
    throw new ChatError("unavailable", CHAT_MESSAGES.unavailable);
  }
  const deletedAt = optionalString(row, "deleted_at");
  return {
    id: requiredString(row, "id"),
    conversationId,
    senderId: requiredString(row, "sender_id"),
    senderUsername: requiredString(row, "sender_username"),
    senderDisplayName: requiredString(row, "sender_display_name"),
    senderIsMember: row.sender_is_member === true,
    clientMessageId: requiredString(row, "client_message_id"),
    body: deletedAt ? "" : requiredString(row, "body"),
    createdAt: requiredString(row, "created_at"),
    editedAt: optionalString(row, "edited_at"),
    deletedAt,
    replyToMessageId: deletedAt ? null : optionalString(row, "reply_to_message_id"),
    replySenderId: optionalString(row, "reply_sender_id"),
    replySenderDisplayName: optionalString(row, "reply_sender_display_name"),
    replyBody: optionalString(row, "reply_body"),
    starred: !deletedAt && row.starred === true,
    reactions: deletedAt ? [] : parseGroupReactions(row.reaction_summary),
    myReaction: deletedAt
      ? null
      : (REACTION_EMOJIS.find((candidate) => candidate === row.my_reaction) ?? null),
  };
}

/** The server's group-name rules, mirrored only to refuse before asking. */
function cleanGroupText(
  title: string,
  description: string,
): { title: string; description: string } {
  const cleanTitle = title.trim();
  const cleanDescription = description.trim();
  if (
    cleanTitle.length < 1 ||
    cleanTitle.length > GROUP_TITLE_MAX ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
    /[\u0000-\u001f\u007f]/.test(cleanTitle) ||
    cleanDescription.length > GROUP_DESCRIPTION_MAX
  ) {
    throw new ChatError("invalid", CHAT_MESSAGES.invalidGroup);
  }
  return { title: cleanTitle, description: cleanDescription };
}

/** Normalize a username the way the schema stores it: trimmed, lowercase. */
export function normalizeUsername(value: string): string {
  return value.trim().replace(/^@+/, "").toLowerCase();
}

// Channel names carry a per-subscription suffix: removing a channel is
// asynchronous, and reusing a name still being removed (StrictMode, fast
// navigation between chats) makes Supabase refuse new bindings.
let channelSequence = 0;

export function createChatGateway(
  client: SupabaseChatLike,
  config?: ChatGatewayConfig,
): ChatGateway {
  async function rpc(
    name: string,
    params: Record<string, unknown>,
    invalidMessage?: string,
    rateMessage?: string,
  ): Promise<unknown> {
    let result: SupabaseResult;
    try {
      result = await client.rpc(name, params);
    } catch {
      throw new ChatError("unavailable", CHAT_MESSAGES.unavailable);
    }
    if (result.error) throw toChatError(result.error, invalidMessage, rateMessage);
    return result.data;
  }

  async function table(query: PromiseLike<SupabaseResult>): Promise<unknown> {
    let result: SupabaseResult;
    try {
      result = await query;
    } catch {
      throw new ChatError("unavailable", CHAT_MESSAGES.unavailable);
    }
    if (result.error) throw toChatError(result.error);
    return result.data;
  }

  /* ---------------- direct media (private Storage, zero Worker) ----------------
   * Capabilities are probed once per gateway. Any failure (missing RPC,
   * malformed row, no public config/storage) is a calm text-only session:
   * v2 messages, no mic, no paperclip, no repeated probing or polling.
   * Signed URLs live only in this in-memory map until shortly before they
   * expire; nothing signed is persisted or logged, and the session token
   * is read per upload and handed only to the TUS request headers. */
  let capabilitiesPromise: Promise<MediaCapabilities | null> | null = null;
  let cleanupStarted = false;
  const signedCache = new Map<string, { url: string; usableUntil: number }>();
  const now = () => config?.now?.() ?? Date.now();

  function storageBucket(bucket: string) {
    if (!client.storage) throw new ChatError("unavailable", CHAT_MESSAGES.mediaUnavailable);
    return client.storage.from(bucket);
  }

  async function removeObjects(bucket: string, paths: (string | null)[]): Promise<void> {
    const wanted = [...new Set(paths.filter((path): path is string => Boolean(path)))];
    if (wanted.length === 0) return;
    const result = await storageBucket(bucket).remove(wanted);
    if (result.error) throw new ChatError("unavailable", CHAT_MESSAGES.mediaUnavailable);
    for (const key of [...signedCache.keys()]) {
      if (wanted.some((path) => key.includes(`\n${path}\n`))) signedCache.delete(key);
    }
  }

  async function runMediaCleanup(): Promise<void> {
    // Bounded, once, own cancelled/deleted objects only (the RPC scopes
    // it). Every failure is swallowed by the caller: cleanup never blocks
    // or breaks the chat, and a later session can try again.
    const data = await rpc("list_direct_media_cleanup", { p_limit: 10 });
    for (const row of rowsOf(data).slice(0, 10)) {
      const attachmentId = optionalString(row, "attachment_id");
      const bucket = optionalString(row, "bucket_id");
      if (!attachmentId || !bucket) continue;
      try {
        await removeObjects(bucket, [
          optionalString(row, "object_path"),
          optionalString(row, "thumbnail_path"),
        ]);
        await rpc("acknowledge_direct_media_cleanup", { p_attachment_id: attachmentId });
      } catch {
        // Leave this one listed for a later bounded cleanup.
      }
    }
  }

  function probeCapabilities(): Promise<MediaCapabilities | null> {
    if (!capabilitiesPromise) {
      capabilitiesPromise = (async () => {
        if (!config || !client.storage || !client.auth) return null;
        let data: unknown;
        try {
          data = await rpc("get_direct_media_capabilities", {});
        } catch {
          return null;
        }
        const [row] = Array.isArray(data) ? data.filter(isRecord) : [];
        if (!row) return null;
        const bucketId = optionalString(row, "bucket_id");
        const values = {
          imageMaxBytes: finiteNumber(row.image_max_bytes),
          thumbnailMaxBytes: finiteNumber(row.thumbnail_max_bytes),
          voiceMaxBytes: finiteNumber(row.voice_max_bytes),
          voiceMaxDurationMs: finiteNumber(row.voice_max_duration_ms),
          documentMaxBytes: finiteNumber(row.document_max_bytes),
          captionMaxLength: finiteNumber(row.caption_max_length),
        };
        if (!bucketId || Object.values(values).some((value) => value === null || value <= 0)) {
          return null;
        }
        const capabilities = { bucketId, ...values } as MediaCapabilities;
        if (!cleanupStarted) {
          cleanupStarted = true;
          void runMediaCleanup().catch(() => {});
        }
        return capabilities;
      })();
    }
    return capabilitiesPromise;
  }

  async function requireCapabilities(): Promise<MediaCapabilities> {
    const capabilities = await probeCapabilities();
    if (!capabilities) throw new ChatError("unavailable", CHAT_MESSAGES.mediaUnavailable);
    return capabilities;
  }

  function cacheKey(bucket: string, path: string, download?: string): string {
    return `${bucket}\n${path}\n${download ?? ""}`;
  }

  function rememberSigned(
    bucket: string,
    path: string,
    url: string,
    expiresIn: number,
    download?: string,
  ): void {
    // Stop reusing it with a safety margin, so a click never races expiry.
    const margin = Math.min(30, Math.floor(expiresIn / 3));
    signedCache.set(cacheKey(bucket, path, download), {
      url,
      usableUntil: now() + Math.max(1, expiresIn - margin) * 1000,
    });
  }

  function cachedSigned(bucket: string, path: string, download?: string): string | null {
    const hit = signedCache.get(cacheKey(bucket, path, download));
    return hit && hit.usableUntil > now() ? hit.url : null;
  }

  async function sessionToken(): Promise<string> {
    if (!client.auth) throw new ChatError("unavailable", CHAT_MESSAGES.mediaUnavailable);
    let result: SupabaseResult;
    try {
      result = await client.auth.getSession();
    } catch {
      throw new ChatError("unavailable", CHAT_MESSAGES.mediaUploadFailed);
    }
    const session = isRecord(result.data) ? result.data.session : null;
    const token = isRecord(session) ? optionalString(session, "access_token") : null;
    if (result.error || !token) {
      throw new ChatError("unavailable", CHAT_MESSAGES.mediaUploadFailed);
    }
    return token;
  }

  /** One TUS part. No automatic retries: retry is a person's button. */
  function uploadPart(
    blob: Blob,
    bucket: string,
    path: string,
    contentType: string,
    token: string,
    signal: AbortSignal,
    onBytes: (sent: number) => void,
  ): Promise<void> {
    if (!config)
      return Promise.reject(new ChatError("unavailable", CHAT_MESSAGES.mediaUnavailable));
    if (signal.aborted) return Promise.reject(new DOMException("aborted", "AbortError"));
    const factory =
      config.tusUploadFactory ??
      ((file: Blob, options: TusUploadOptionsLike) =>
        new tus.Upload(file, options) as unknown as TusUploadLike);
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else resolve();
      };
      const upload = factory(blob, {
        endpoint: `${config.supabaseUrl}/storage/v1/upload/resumable`,
        retryDelays: [],
        headers: {
          authorization: `Bearer ${token}`,
          apikey: config.anonKey,
          "x-upsert": "false",
        },
        uploadDataDuringCreation: true,
        removeFingerprintOnSuccess: true,
        storeFingerprintForResuming: false,
        metadata: {
          bucketName: bucket,
          objectName: path,
          contentType,
          cacheControl: "3600",
        },
        // Supabase requires exactly 6 MiB chunks (official TUS guide).
        chunkSize: 6 * 1024 * 1024,
        onProgress: (bytesSent) => onBytes(bytesSent),
        onSuccess: () => finish(),
        onError: (error) => {
          // 409 with x-upsert:false can mean an earlier manual attempt
          // already landed this exact reserved path. Do not overwrite it:
          // finalize is the authority and verifies exact object metadata,
          // so a wrong object still cannot become a message.
          const response = (error as { originalResponse?: { getStatus?: () => number } })
            .originalResponse;
          if (response?.getStatus?.() === 409) {
            onBytes(blob.size);
            finish();
            return;
          }
          finish(new ChatError("unavailable", CHAT_MESSAGES.mediaUploadFailed));
        },
      });
      const onAbort = () => {
        void Promise.resolve(upload.abort(true)).catch(() => {});
        finish(new DOMException("aborted", "AbortError"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      upload.start();
    });
  }

  /**
   * Subscribe one postgres_changes channel, but only after the session
   * token has been handed to the shared Realtime connection. Supabase
   * normally does this itself; doing it explicitly closes the race where
   * a channel joins before auth lands, is authorized as anon, and then
   * never delivers an RLS-scoped event while looking SUBSCRIBED. The
   * token goes to setAuth and nowhere else — never logged, never stored.
   *
   * Cleanup can arrive before the session read finishes (fast navigation,
   * StrictMode): a cleaned-up channel is never subscribed afterwards, and
   * its late statuses (a stale CLOSED above all) are dropped instead of
   * marking the live replacement channel down.
   */
  function subscribePostgresChannel(
    channel: SupabaseChannelLike,
    onStatus?: RealtimeStatusHandler,
  ): () => void {
    let cleaned = false;
    const handleStatus: RealtimeStatusHandler = (status, error) => {
      if (cleaned) return;
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
        // Status only: no token, no payload, no provider detail.
        console.warn(`MesUp Realtime channel ${status}`);
      }
      onStatus?.(status, error);
    };
    void (async () => {
      try {
        const auth = client.auth;
        const realtime = client.realtime;
        if (auth?.getSession && realtime?.setAuth) {
          const result = await auth.getSession();
          if (cleaned) return;
          const session = isRecord(result.data) ? result.data.session : null;
          const token = isRecord(session) ? optionalString(session, "access_token") : null;
          if (!result.error && token) await realtime.setAuth(token);
        }
      } catch {
        // A failed local session read must not leave the chat with no
        // channel at all: subscribe anyway and let the status banner and
        // the focus/subscribe refetches cover whatever auth could not.
      }
      if (cleaned) return;
      try {
        channel.subscribe(handleStatus);
      } catch (caught) {
        handleStatus("CHANNEL_ERROR", caught instanceof Error ? caught : undefined);
      }
    })();
    return () => {
      if (cleaned) return;
      cleaned = true;
      void Promise.resolve(client.removeChannel(channel)).catch(() => {});
    };
  }

  /**
   * One ephemeral typing broadcast for the open conversation (direct or
   * group), on the tab's one Realtime connection. Deterministic name on
   * purpose: every participant must land on the same channel, and the
   * conversation id is an unguessable uuid. The payload is a user id plus
   * a boolean — no message text, no display name, nothing stored.
   */
  function typingChannelFor(
    conversationId: string,
    userId: string,
    onEvent: (typingUserId: string, typing: boolean) => void,
  ): TypingChannel {
    const channel = client.channel(`mesup-typing-${conversationId}`, {
      config: { broadcast: { self: false } },
    });
    channel.on("broadcast", { event: "typing" }, ({ payload }) => {
      if (!isRecord(payload) || typeof payload.userId !== "string") return;
      if (payload.userId === userId) return;
      onEvent(payload.userId, payload.typing === true);
    });
    channel.subscribe();
    let lastSentAt = 0;
    let announced = false;
    let closed = false;
    const send = (typing: boolean) => {
      try {
        void Promise.resolve(
          channel.send({ type: "broadcast", event: "typing", payload: { userId, typing } }),
        ).catch(() => {});
      } catch {
        // Typing is decoration; a dead channel never blocks the chat.
      }
    };
    return {
      sendTyping(typing) {
        if (closed) return;
        if (typing) {
          const at = Date.now();
          if (announced && at - lastSentAt < 2000) return;
          lastSentAt = at;
          announced = true;
          send(true);
        } else if (announced) {
          announced = false;
          send(false);
        }
      },
      cleanup() {
        if (announced) {
          announced = false;
          send(false);
        }
        closed = true;
        void Promise.resolve(client.removeChannel(channel)).catch(() => {});
      },
    };
  }

  // Feature detection for small groups: "unknown" until the first
  // list_conversations_v2 answer, then fixed for this gateway/session.
  // Only a schema-absent answer caches "absent"; anything else throws.
  let groupsSchema: "unknown" | "present" | "absent" = "unknown";

  // Migrations A (search/pin) and B (contacts), same rule as groups:
  // only a schema-absent answer caches "absent" for this session. A
  // network or rate failure throws and caches nothing. B depends on A,
  // so a known-absent A means no contacts call is ever made.
  let searchPinSchema: "unknown" | "present" | "absent" = "unknown";
  let contactsSchema: "unknown" | "present" | "absent" = "unknown";

  /** One Migration A RPC; null when A is absent. The wrapper keeps a
   *  legitimate null answer (an unpin) distinct from absence. */
  async function searchPinRpc(
    name: string,
    params: Record<string, unknown>,
    invalidMessage?: string,
    rateMessage?: string,
  ): Promise<{ data: unknown } | null> {
    if (searchPinSchema === "absent") return null;
    let data: unknown;
    try {
      data = await rpc(name, params, invalidMessage, rateMessage);
    } catch (caught) {
      if (caught instanceof ChatError && caught.kind === "not-ready") {
        searchPinSchema = "absent";
        return null;
      }
      throw caught;
    }
    searchPinSchema = "present";
    return { data };
  }

  const gateway: ChatGateway = {
    async ownProfile(userId) {
      let result: SupabaseResult;
      try {
        result = await client
          .from("profiles")
          .select("user_id, username, display_name")
          .eq("user_id", userId)
          .maybeSingle();
      } catch {
        throw new ChatError("unavailable", CHAT_MESSAGES.unavailable);
      }
      if (result.error) throw toChatError(result.error);
      return isRecord(result.data) ? parseProfile(result.data) : null;
    },

    async createProfile(userId, username, displayName) {
      const normalized = normalizeUsername(username);
      if (!USERNAME_PATTERN.test(normalized)) {
        throw new ChatError("invalid", CHAT_MESSAGES.invalidUsername);
      }
      const name = displayName.trim();
      if (name.length < 1 || name.length > 60) {
        throw new ChatError("invalid", CHAT_MESSAGES.invalidDisplayName);
      }
      let result: SupabaseResult;
      try {
        result = await client
          .from("profiles")
          .insert({ user_id: userId, username: normalized, display_name: name })
          .select("user_id, username, display_name")
          .single();
      } catch {
        throw new ChatError("unavailable", CHAT_MESSAGES.unavailable);
      }
      if (result.error) {
        if (errorCode(result.error) === "23505") {
          // Unique violation is either the username or our own row from a
          // racing tab. Our own row wins quietly; anything else is one
          // generic "not available", with no detail about who holds it.
          const existing = await gateway.ownProfile(userId).catch(() => null);
          if (existing) return existing;
          throw new ChatError("username-taken", CHAT_MESSAGES.usernameTaken);
        }
        throw toChatError(result.error);
      }
      if (!isRecord(result.data)) throw new ChatError("unavailable", CHAT_MESSAGES.unavailable);
      return parseProfile(result.data);
    },

    async searchProfiles(query) {
      const normalized = normalizeUsername(query);
      // The RPC also enforces this; not asking at all saves the request.
      if (!/^[a-z0-9_]{2,24}$/.test(normalized)) return [];
      const data = await rpc("search_profiles", { p_query: normalized });
      return rowsOf(data).slice(0, SEARCH_RESULT_LIMIT).map(parseProfile);
    },

    async createDirectConversation(otherUserId) {
      const data = await rpc("create_direct_conversation", { p_other_user_id: otherUserId });
      if (typeof data !== "string" || data === "") {
        throw new ChatError("unavailable", CHAT_MESSAGES.unavailable);
      }
      return data;
    },

    async listConversations(cursor) {
      const data = await rpc("list_direct_conversations", {
        p_cursor_activity: cursor?.lastActivityAt ?? null,
        p_cursor_id: cursor?.conversationId ?? null,
        p_limit: CONVERSATION_PAGE_SIZE,
      });
      return rowsOf(data).map(parseConversation);
    },

    async getMessages(conversationId, cursor) {
      // If the one capability probe is already in flight (ChatApp starts
      // it when the profile is ready), wait for it so an early open does
      // not read text-only v2 in a media session. No probe, no request.
      const capabilities = capabilitiesPromise ? await capabilitiesPromise : null;
      const data = await rpc(capabilities ? "get_direct_messages_v3" : "get_direct_messages_v2", {
        p_conversation_id: conversationId,
        p_cursor_created: cursor?.createdAt ?? null,
        p_cursor_id: cursor?.id ?? null,
        p_limit: MESSAGE_PAGE_SIZE,
      });
      // The RPC pages newest-first for the cursor; screens read oldest-first.
      return rowsOf(data)
        .map((row) => parseMessage(row, conversationId))
        .filter(completeMessage)
        .reverse();
    },

    async sendMessage(conversationId, clientMessageId, body) {
      const trimmed = body.trim();
      if (trimmed.length < 1 || trimmed.length > MESSAGE_MAX_LENGTH) {
        throw new ChatError("invalid", CHAT_MESSAGES.invalidMessage);
      }
      const data = await rpc(
        "send_direct_message",
        {
          p_conversation_id: conversationId,
          p_client_message_id: clientMessageId,
          p_body: trimmed,
        },
        CHAT_MESSAGES.invalidMessage,
      );
      const [row] = rowsOf(data);
      if (!row) throw new ChatError("unavailable", CHAT_MESSAGES.unavailable);
      return parseMessage(row, conversationId);
    },

    async sendReply(conversationId, clientMessageId, body, replyToMessageId) {
      const trimmed = body.trim();
      if (trimmed.length < 1 || trimmed.length > MESSAGE_MAX_LENGTH) {
        throw new ChatError("invalid", CHAT_MESSAGES.invalidMessage);
      }
      const data = await rpc(
        "send_direct_reply",
        {
          p_conversation_id: conversationId,
          p_client_message_id: clientMessageId,
          p_body: trimmed,
          p_reply_to_message_id: replyToMessageId,
        },
        CHAT_MESSAGES.invalidMessage,
      );
      const [row] = rowsOf(data);
      if (!row) throw new ChatError("unavailable", CHAT_MESSAGES.unavailable);
      return parseMessage(row, conversationId);
    },

    async editMessage(conversationId, messageId, body) {
      const trimmed = body.trim();
      if (trimmed.length < 1 || trimmed.length > MESSAGE_MAX_LENGTH) {
        throw new ChatError("invalid", CHAT_MESSAGES.invalidMessage);
      }
      const data = await rpc(
        "edit_direct_message",
        { p_conversation_id: conversationId, p_message_id: messageId, p_body: trimmed },
        CHAT_MESSAGES.invalidMessage,
      );
      if (typeof data !== "string" || data === "") {
        throw new ChatError("unavailable", CHAT_MESSAGES.unavailable);
      }
      return data;
    },

    async deleteMessageForEveryone(conversationId, messageId) {
      return (
        (await rpc("delete_message_for_everyone", {
          p_conversation_id: conversationId,
          p_message_id: messageId,
        })) === true
      );
    },

    async deleteMessageForMe(conversationId, messageId) {
      return (
        (await rpc("delete_message_for_me", {
          p_conversation_id: conversationId,
          p_message_id: messageId,
        })) === true
      );
    },

    async setReaction(conversationId, messageId, emoji) {
      if (!REACTION_EMOJIS.includes(emoji)) {
        throw new ChatError("invalid", CHAT_MESSAGES.invalidReaction);
      }
      return (
        (await rpc("set_message_reaction", {
          p_conversation_id: conversationId,
          p_message_id: messageId,
          p_emoji: emoji,
        })) === true
      );
    },

    async removeReaction(conversationId, messageId) {
      return (
        (await rpc("remove_message_reaction", {
          p_conversation_id: conversationId,
          p_message_id: messageId,
        })) === true
      );
    },

    async setStarred(conversationId, messageId, starred) {
      return (
        (await rpc("set_message_starred", {
          p_conversation_id: conversationId,
          p_message_id: messageId,
          p_starred: starred,
        })) === true
      );
    },

    async pinMessage(conversationId, messageId) {
      return (
        (await rpc("pin_direct_message", {
          p_conversation_id: conversationId,
          p_message_id: messageId,
        })) === true
      );
    },

    async unpinMessage(conversationId) {
      return (await rpc("unpin_direct_message", { p_conversation_id: conversationId })) === true;
    },

    async pinnedMessage(conversationId) {
      const data = await rpc("get_pinned_direct_message", {
        p_conversation_id: conversationId,
      });
      const [row] = rowsOf(data);
      if (!row) return null;
      return {
        messageId: requiredString(row, "message_id"),
        senderId: requiredString(row, "sender_id"),
        body: typeof row.body === "string" ? row.body : "",
        createdAt: requiredString(row, "created_at"),
        pinnedBy: requiredString(row, "pinned_by"),
        pinnedAt: requiredString(row, "pinned_at"),
      };
    },

    async forwardMessage(
      sourceConversationId,
      sourceMessageId,
      targetConversationId,
      clientMessageId,
    ) {
      const data = await rpc(
        "forward_direct_message",
        {
          p_source_conversation_id: sourceConversationId,
          p_source_message_id: sourceMessageId,
          p_target_conversation_id: targetConversationId,
          p_client_message_id: clientMessageId,
        },
        CHAT_MESSAGES.invalidMessage,
      );
      const [row] = rowsOf(data);
      if (!row) throw new ChatError("unavailable", CHAT_MESSAGES.unavailable);
      return parseMessage(row, targetConversationId);
    },

    async listStarred() {
      const data = await rpc("list_starred_messages", { p_limit: STARRED_PAGE_SIZE });
      return rowsOf(data)
        .slice(0, STARRED_PAGE_SIZE)
        .map((row) => ({
          conversationId: requiredString(row, "conversation_id"),
          messageId: requiredString(row, "message_id"),
          senderId: requiredString(row, "sender_id"),
          body: typeof row.body === "string" ? row.body : "",
          createdAt: requiredString(row, "created_at"),
          starredAt: requiredString(row, "starred_at"),
        }));
    },

    async searchMessages(query, conversationId) {
      const trimmed = query.trim();
      // The RPC enforces 2..100 too; not asking at all saves the request.
      if (trimmed.length < MESSAGE_SEARCH_MIN || trimmed.length > MESSAGE_SEARCH_MAX) return [];
      const data = await rpc("search_messages", {
        p_query: trimmed,
        p_conversation_id: conversationId ?? null,
        p_limit: MESSAGE_SEARCH_LIMIT,
      });
      return rowsOf(data)
        .slice(0, MESSAGE_SEARCH_LIMIT)
        .map((row) => ({
          conversationId: requiredString(row, "conversation_id"),
          messageId: requiredString(row, "message_id"),
          senderId: requiredString(row, "sender_id"),
          body: requiredString(row, "body"),
          createdAt: requiredString(row, "created_at"),
        }));
    },

    mediaCapabilities() {
      return probeCapabilities();
    },

    async sendMedia(request, hooks) {
      const capabilities = await requireCapabilities();
      const caption = request.caption.trim();
      if (caption.length > capabilities.captionMaxLength) {
        throw new ChatError("invalid", CHAT_MESSAGES.mediaInvalid);
      }
      let reservation = request.reservation;
      if (!reservation) {
        const media = request.media;
        const data = await rpc(
          "reserve_direct_media_upload",
          {
            p_conversation_id: request.conversationId,
            p_client_message_id: request.clientMessageId,
            p_kind: media.kind,
            p_mime_type: media.mimeType,
            p_size_bytes: media.blob.size,
            p_thumbnail_mime_type: media.thumbnailMimeType,
            p_thumbnail_size_bytes: media.thumbnailBlob?.size ?? null,
            p_original_name: media.originalName,
            p_width: media.width,
            p_height: media.height,
            p_duration_ms: media.durationMs,
            p_waveform: media.waveform,
          },
          CHAT_MESSAGES.mediaInvalid,
        );
        const [row] = rowsOf(data);
        if (!row) throw new ChatError("unavailable", CHAT_MESSAGES.mediaUploadFailed);
        reservation = {
          attachmentId: requiredString(row, "attachment_id"),
          bucketId: requiredString(row, "bucket_id"),
          objectPath: requiredString(row, "object_path"),
          thumbnailPath: optionalString(row, "thumbnail_path"),
          expiresAt: requiredString(row, "expires_at"),
          state: optionalString(row, "state") ?? "",
        };
        hooks.onReservation(reservation);
      }
      if (hooks.signal.aborted) throw new DOMException("aborted", "AbortError");
      const parts: { part: MediaUploadPart; blob: Blob; path: string; type: string }[] = [
        {
          part: "object",
          blob: request.media.blob,
          path: reservation.objectPath,
          type: request.media.mimeType,
        },
      ];
      if (request.media.thumbnailBlob && reservation.thumbnailPath) {
        parts.push({
          part: "thumbnail",
          blob: request.media.thumbnailBlob,
          path: reservation.thumbnailPath,
          type: request.media.thumbnailMimeType ?? request.media.thumbnailBlob.type,
        });
      } else if (request.media.thumbnailBlob || reservation.thumbnailPath) {
        throw new ChatError("unavailable", CHAT_MESSAGES.mediaUploadFailed);
      }
      const total = parts.reduce((sum, item) => sum + item.blob.size, 0) || 1;
      const sent = new Map<MediaUploadPart, number>(
        parts.map((item) => [
          item.part,
          request.uploadedParts.includes(item.part) ? item.blob.size : 0,
        ]),
      );
      const report = () =>
        hooks.onProgress(
          Math.min(100, Math.round(([...sent.values()].reduce((a, b) => a + b, 0) / total) * 100)),
        );
      report();
      const pendingParts = parts.filter((item) => !request.uploadedParts.includes(item.part));
      if (pendingParts.length > 0) {
        const token = await sessionToken();
        for (const item of pendingParts) {
          await uploadPart(
            item.blob,
            reservation.bucketId,
            item.path,
            item.type,
            token,
            hooks.signal,
            (bytes) => {
              sent.set(item.part, Math.min(item.blob.size, bytes));
              report();
            },
          );
          sent.set(item.part, item.blob.size);
          report();
          hooks.onPartUploaded(item.part);
        }
      }
      if (hooks.signal.aborted) throw new DOMException("aborted", "AbortError");
      const data = await rpc(
        "finalize_direct_media_upload",
        {
          p_attachment_id: reservation.attachmentId,
          p_caption: caption,
          p_reply_to_message_id: request.replyToMessageId,
        },
        CHAT_MESSAGES.mediaInvalid,
      );
      const [row] = rowsOf(data);
      if (!row) throw new ChatError("unavailable", CHAT_MESSAGES.mediaUploadFailed);
      const message = parseMessage(row, request.conversationId);
      if (!completeMessage(message)) {
        throw new ChatError("unavailable", CHAT_MESSAGES.mediaUploadFailed);
      }
      hooks.onProgress(100);
      return message;
    },

    async cancelMediaUpload(reservation) {
      await rpc("cancel_direct_media_upload", { p_attachment_id: reservation.attachmentId });
      await removeObjects(reservation.bucketId, [
        reservation.objectPath,
        reservation.thumbnailPath,
      ]);
      await rpc("acknowledge_direct_media_cleanup", {
        p_attachment_id: reservation.attachmentId,
      });
    },

    async signedThumbnailUrls(paths) {
      const capabilities = await requireCapabilities();
      const wanted = [...new Set(paths.filter(Boolean))].slice(0, MESSAGE_PAGE_SIZE * 2);
      const result: Record<string, string> = {};
      const missing: string[] = [];
      for (const path of wanted) {
        const hit = cachedSigned(capabilities.bucketId, path);
        if (hit) result[path] = hit;
        else missing.push(path);
      }
      if (missing.length > 0) {
        const response = await storageBucket(capabilities.bucketId).createSignedUrls(missing, 300);
        if (response.error || !Array.isArray(response.data)) {
          throw new ChatError("unavailable", CHAT_MESSAGES.mediaUnavailable);
        }
        for (const item of response.data.filter(isRecord)) {
          const path = optionalString(item, "path");
          const url = optionalString(item, "signedUrl");
          if (path && url && missing.includes(path)) {
            rememberSigned(capabilities.bucketId, path, url, 300);
            result[path] = url;
          }
        }
      }
      return result;
    },

    async signedMediaUrl(path, options) {
      const capabilities = await requireCapabilities();
      if (!options.refresh) {
        const hit = cachedSigned(capabilities.bucketId, path, options.download);
        if (hit) return hit;
      }
      const response = await storageBucket(capabilities.bucketId).createSignedUrl(
        path,
        options.expiresIn,
        options.download ? { download: options.download } : undefined,
      );
      const url = isRecord(response.data) ? optionalString(response.data, "signedUrl") : null;
      if (response.error || !url) {
        throw new ChatError("unavailable", CHAT_MESSAGES.mediaUnavailable);
      }
      rememberSigned(capabilities.bucketId, path, url, options.expiresIn, options.download);
      return url;
    },

    async deleteMediaForEveryone(conversationId, messageId, attachment) {
      const capabilities = await requireCapabilities();
      const data = await rpc("delete_direct_media_for_everyone", {
        p_conversation_id: conversationId,
        p_message_id: messageId,
      });
      if (data === false) {
        throw new ChatError("conversation-unavailable", CHAT_MESSAGES.messageUnavailable);
      }
      // The message is tombstoned server-side from here. Storage cleanup
      // is best-effort now and honestly reported; the bounded cleanup
      // list can finish it in a later session.
      try {
        await removeObjects(capabilities.bucketId, [
          attachment.objectPath,
          attachment.thumbnailPath,
        ]);
        await rpc("acknowledge_direct_media_cleanup", { p_attachment_id: attachment.id });
        return { cleanupPending: false };
      } catch {
        return { cleanupPending: true };
      }
    },

    async markRead(conversationId, messageId) {
      const data = await rpc("mark_conversation_read", {
        p_conversation_id: conversationId,
        p_message_id: messageId,
      });
      return data === true;
    },

    async readState(conversationId) {
      const data = await rpc("get_conversation_read_state", {
        p_conversation_id: conversationId,
      });
      const [row] = rowsOf(data);
      if (!row) return null;
      return {
        otherLastReadMessageId: optionalString(row, "other_last_read_message_id"),
        otherLastReadAt: optionalString(row, "other_last_read_at"),
      };
    },

    async updateConversationFlags(userId, conversationId, flags) {
      const row: Record<string, unknown> = {};
      if (flags.muted !== undefined) row.muted = flags.muted;
      if (flags.archived !== undefined) row.archived = flags.archived;
      if (Object.keys(row).length === 0) {
        throw new ChatError("unavailable", CHAT_MESSAGES.unavailable);
      }
      const data = await table(
        client
          .from("conversation_participants")
          .update(row)
          .eq("conversation_id", conversationId)
          .eq("user_id", userId)
          .select("muted, archived")
          .maybeSingle(),
      );
      // No own row back means RLS matched nothing; never pretend it saved.
      if (!isRecord(data)) {
        throw new ChatError("conversation-unavailable", CHAT_MESSAGES.conversationUnavailable);
      }
      return { muted: data.muted === true, archived: data.archived === true };
    },

    async listBlockedUserIds(userId) {
      const data = await table(
        client.from("user_blocks").select("blocked_id").eq("blocker_id", userId),
      );
      return rowsOf(data)
        .map((row) => optionalString(row, "blocked_id"))
        .filter((id): id is string => id !== null);
    },

    async blockUser(userId, otherUserId) {
      let result: SupabaseResult;
      try {
        result = await client
          .from("user_blocks")
          .insert({ blocker_id: userId, blocked_id: otherUserId });
      } catch {
        throw new ChatError("unavailable", CHAT_MESSAGES.unavailable);
      }
      // Blocking someone already blocked is the state the person asked for.
      if (result.error && errorCode(result.error) !== "23505") throw toChatError(result.error);
    },

    async unblockUser(userId, otherUserId) {
      await table(
        client.from("user_blocks").delete().eq("blocker_id", userId).eq("blocked_id", otherUserId),
      );
    },

    async updateDisplayName(userId, displayName) {
      const name = displayName.trim();
      if (name.length < 1 || name.length > 60) {
        throw new ChatError("invalid", CHAT_MESSAGES.invalidDisplayName);
      }
      const data = await table(
        client
          .from("profiles")
          .update({ display_name: name })
          .eq("user_id", userId)
          .select("user_id, username, display_name")
          .single(),
      );
      if (!isRecord(data)) throw new ChatError("unavailable", CHAT_MESSAGES.unavailable);
      return parseProfile(data);
    },

    subscribeTyping(conversationId, userId, otherUserId, onTyping) {
      // Events from anyone but the other participant are dropped.
      return typingChannelFor(conversationId, userId, (typingUserId, typing) => {
        if (typingUserId === otherUserId) onTyping(typing);
      });
    },

    subscribeInbox(userId, onEvent, onStatus) {
      channelSequence += 1;
      const channel = client.channel(`mesup-inbox-${userId}-${channelSequence}`);
      const handle = (payload: { new: unknown }) => {
        if (!isRecord(payload.new)) return;
        // No server-side user_id filter (see the file header): RLS already
        // delivers only the caller's own inbox row, and a row naming
        // anyone else is dropped here rather than trusted.
        if (payload.new.user_id !== userId) return;
        const kind = payload.new.event_kind;
        if (kind !== "message" && kind !== "read") return;
        onEvent({
          conversationId: optionalString(payload.new, "conversation_id"),
          eventKind: kind,
        });
      };
      for (const event of ["INSERT", "UPDATE"]) {
        channel.on("postgres_changes", { event, schema: "public", table: "user_inbox" }, handle);
      }
      return subscribePostgresChannel(channel, onStatus);
    },

    async listConversationsV2(cursor) {
      if (groupsSchema === "absent") return null;
      let data: unknown;
      try {
        data = await rpc("list_conversations_v2", {
          p_cursor_activity: cursor?.lastActivityAt ?? null,
          p_cursor_id: cursor?.conversationId ?? null,
          p_limit: CONVERSATION_PAGE_SIZE,
        });
      } catch (caught) {
        // Missing RPC/table/column only: the migration has not landed, so
        // this session is the old direct app. A network or server failure
        // is a real error with a retry, never a silent loss of groups.
        if (caught instanceof ChatError && caught.kind === "not-ready") {
          groupsSchema = "absent";
          return null;
        }
        throw caught;
      }
      groupsSchema = "present";
      const direct: ConversationSummary[] = [];
      const groups: GroupSummary[] = [];
      for (const row of rowsOf(data)) {
        if (row.kind === "group") groups.push(parseGroupSummary(row));
        else if (row.kind === "direct") direct.push(parseConversation(row));
        else throw new ChatError("unavailable", CHAT_MESSAGES.unavailable);
      }
      return { direct, groups };
    },

    async createGroup(title, description, memberIds, clientRequestId) {
      const clean = cleanGroupText(title, description);
      const members = [...new Set(memberIds)];
      if (members.length > GROUP_MEMBER_LIMIT - 1) {
        throw new ChatError("invalid", CHAT_MESSAGES.groupFull);
      }
      const data = await rpc(
        "create_group",
        {
          p_title: clean.title,
          p_client_request_id: clientRequestId,
          p_description: clean.description,
          p_member_ids: members,
        },
        CHAT_MESSAGES.invalidGroup,
        CHAT_MESSAGES.groupRateLimited,
      );
      if (typeof data !== "string" || data === "") {
        throw new ChatError("unavailable", CHAT_MESSAGES.unavailable);
      }
      return data;
    },

    async getGroup(conversationId) {
      const data = await rpc("get_group", { p_conversation_id: conversationId });
      const [row] = rowsOf(data);
      if (!row) return null;
      return {
        conversationId: requiredString(row, "conversation_id"),
        title: requiredString(row, "title"),
        description: typeof row.description === "string" ? row.description : "",
        createdBy: requiredString(row, "created_by"),
        createdAt: requiredString(row, "created_at"),
        updatedAt: requiredString(row, "updated_at"),
        memberCount: countOf(row.member_count),
        memberLimit: countOf(row.member_limit) || GROUP_MEMBER_LIMIT,
        myRole: parseGroupRole(row.my_role),
        muted: row.muted === true,
        archived: row.archived === true,
        unreadCount: countOf(row.unread_count),
        lastMessageId: optionalString(row, "last_message_id"),
        lastActivityAt: requiredString(row, "last_activity_at"),
      };
    },

    async listGroupMembers(conversationId) {
      const data = await rpc("list_group_members", { p_conversation_id: conversationId });
      return rowsOf(data)
        .slice(0, GROUP_MEMBER_LIMIT)
        .map((row) => ({
          userId: requiredString(row, "user_id"),
          username: requiredString(row, "username"),
          displayName: requiredString(row, "display_name"),
          role: parseGroupRole(row.role),
          joinedAt: requiredString(row, "joined_at"),
        }));
    },

    async addGroupMembers(conversationId, memberIds) {
      const members = [...new Set(memberIds)];
      if (members.length < 1 || members.length > GROUP_ADD_BATCH_MAX) {
        throw new ChatError("invalid", CHAT_MESSAGES.invalidGroup);
      }
      const data = await rpc(
        "add_group_members",
        { p_conversation_id: conversationId, p_member_ids: members },
        CHAT_MESSAGES.invalidGroup,
        CHAT_MESSAGES.groupRateLimited,
      );
      return countOf(data);
    },

    async removeGroupMember(conversationId, userId) {
      return (
        (await rpc(
          "remove_group_member",
          { p_conversation_id: conversationId, p_user_id: userId },
          undefined,
          CHAT_MESSAGES.groupRateLimited,
        )) === true
      );
    },

    async setGroupMemberRole(conversationId, userId, role) {
      return (
        (await rpc(
          "set_group_member_role",
          { p_conversation_id: conversationId, p_user_id: userId, p_role: role },
          CHAT_MESSAGES.invalidGroup,
          CHAT_MESSAGES.groupRateLimited,
        )) === true
      );
    },

    async transferGroupOwnership(conversationId, userId) {
      return (
        (await rpc(
          "transfer_group_ownership",
          { p_conversation_id: conversationId, p_user_id: userId },
          undefined,
          CHAT_MESSAGES.groupRateLimited,
        )) === true
      );
    },

    async leaveGroup(conversationId) {
      return (await rpc("leave_group", { p_conversation_id: conversationId })) === true;
    },

    async updateGroup(conversationId, title, description) {
      const clean = cleanGroupText(title, description);
      const data = await rpc(
        "update_group",
        {
          p_conversation_id: conversationId,
          p_title: clean.title,
          p_description: clean.description,
        },
        CHAT_MESSAGES.invalidGroup,
        CHAT_MESSAGES.groupRateLimited,
      );
      if (typeof data !== "string" || data === "") {
        throw new ChatError("unavailable", CHAT_MESSAGES.unavailable);
      }
      return data;
    },

    async setGroupPreferences(conversationId, flags) {
      const data = await rpc("set_group_preferences", {
        p_conversation_id: conversationId,
        p_muted: flags.muted ?? null,
        p_archived: flags.archived ?? null,
      });
      const [row] = rowsOf(data);
      if (!row) throw new ChatError("unavailable", CHAT_MESSAGES.unavailable);
      return { muted: row.muted === true, archived: row.archived === true };
    },

    async getGroupMessages(conversationId, cursor) {
      const data = await rpc("get_group_messages", {
        p_conversation_id: conversationId,
        p_cursor_created: cursor?.createdAt ?? null,
        p_cursor_id: cursor?.id ?? null,
        p_limit: MESSAGE_PAGE_SIZE,
      });
      return rowsOf(data)
        .map((row) => parseGroupMessage(row, conversationId))
        .reverse();
    },

    async getGroupReadSummary(conversationId) {
      const data = await rpc("get_group_read_summary", {
        p_conversation_id: conversationId,
      });
      const [row] = rowsOf(data);
      if (!row) return null;
      return {
        conversationId: requiredString(row, "conversation_id"),
        memberCount: countOf(row.member_count),
        lastMessageId: optionalString(row, "last_message_id"),
        lastMessageSenderId: optionalString(row, "last_message_sender_id"),
        readByCount: countOf(row.read_by_count),
        readerTotal: countOf(row.reader_total),
        myLastReadMessageId: optionalString(row, "my_last_read_message_id"),
        unreadCount: countOf(row.unread_count),
      };
    },

    async getGroupPinnedMessage(conversationId) {
      const data = await rpc("get_group_pinned_message", {
        p_conversation_id: conversationId,
      });
      const [row] = rowsOf(data);
      if (!row) return null;
      return {
        messageId: requiredString(row, "message_id"),
        senderId: requiredString(row, "sender_id"),
        senderDisplayName: requiredString(row, "sender_display_name"),
        body: typeof row.body === "string" ? row.body : "",
        createdAt: requiredString(row, "created_at"),
        pinnedBy: requiredString(row, "pinned_by"),
        pinnedAt: requiredString(row, "pinned_at"),
      };
    },

    async sendGroupMessage(conversationId, clientMessageId, body, replyToMessageId) {
      const trimmed = body.trim();
      if (trimmed.length < 1 || trimmed.length > MESSAGE_MAX_LENGTH) {
        throw new ChatError("invalid", CHAT_MESSAGES.invalidMessage);
      }
      const data = await rpc(
        "send_group_message",
        {
          p_conversation_id: conversationId,
          p_client_message_id: clientMessageId,
          p_body: trimmed,
          p_reply_to_message_id: replyToMessageId ?? null,
        },
        CHAT_MESSAGES.invalidMessage,
        CHAT_MESSAGES.groupMessageRateLimited,
      );
      const [row] = rowsOf(data);
      if (!row) throw new ChatError("unavailable", CHAT_MESSAGES.unavailable);
      return {
        id: requiredString(row, "id"),
        createdAt: requiredString(row, "created_at"),
        body: requiredString(row, "body"),
        replyToMessageId: optionalString(row, "reply_to_message_id"),
      };
    },

    async editGroupMessage(conversationId, messageId, body) {
      const trimmed = body.trim();
      if (trimmed.length < 1 || trimmed.length > MESSAGE_MAX_LENGTH) {
        throw new ChatError("invalid", CHAT_MESSAGES.invalidMessage);
      }
      const data = await rpc(
        "edit_group_message",
        { p_conversation_id: conversationId, p_message_id: messageId, p_body: trimmed },
        CHAT_MESSAGES.invalidMessage,
      );
      if (typeof data !== "string" || data === "") {
        throw new ChatError("unavailable", CHAT_MESSAGES.unavailable);
      }
      return data;
    },

    async deleteGroupMessageForEveryone(conversationId, messageId) {
      return (
        (await rpc("delete_group_message_for_everyone", {
          p_conversation_id: conversationId,
          p_message_id: messageId,
        })) === true
      );
    },

    async deleteGroupMessageForMe(conversationId, messageId) {
      return (
        (await rpc("delete_group_message_for_me", {
          p_conversation_id: conversationId,
          p_message_id: messageId,
        })) === true
      );
    },

    async setGroupReaction(conversationId, messageId, emoji) {
      if (!REACTION_EMOJIS.includes(emoji)) {
        throw new ChatError("invalid", CHAT_MESSAGES.invalidReaction);
      }
      return (
        (await rpc(
          "set_group_message_reaction",
          { p_conversation_id: conversationId, p_message_id: messageId, p_emoji: emoji },
          undefined,
          CHAT_MESSAGES.groupRateLimited,
        )) === true
      );
    },

    async removeGroupReaction(conversationId, messageId) {
      return (
        (await rpc("remove_group_message_reaction", {
          p_conversation_id: conversationId,
          p_message_id: messageId,
        })) === true
      );
    },

    async setGroupStarred(conversationId, messageId, starred) {
      return (
        (await rpc("set_group_message_starred", {
          p_conversation_id: conversationId,
          p_message_id: messageId,
          p_starred: starred,
        })) === true
      );
    },

    async pinGroupMessage(conversationId, messageId) {
      return (
        (await rpc("pin_group_message", {
          p_conversation_id: conversationId,
          p_message_id: messageId,
        })) === true
      );
    },

    async unpinGroupMessage(conversationId) {
      return (await rpc("unpin_group_message", { p_conversation_id: conversationId })) === true;
    },

    /* ------------- Rasha search/pin + contacts (feature-detected) ----- */

    async searchPeople(query) {
      const trimmed = query.trim();
      // The server folds before it measures, so only the one gate that
      // can never pass is local; everything else is its call, as typed.
      if (queryLength(trimmed.replace(/^@/, "").trim()) < 2) {
        return { mode: searchPinSchema === "absent" ? "legacy-username" : "v2", profiles: [] };
      }
      const answer = await searchPinRpc(
        "search_profiles_v2",
        { p_query: trimmed },
        undefined,
        CHAT_MESSAGES.searchRateLimited,
      );
      if (!answer) {
        return { mode: "legacy-username", profiles: await gateway.searchProfiles(trimmed) };
      }
      return {
        mode: "v2",
        profiles: rowsOf(answer.data).slice(0, SEARCH_RESULT_LIMIT).map(parseProfile),
      };
    },

    async checkUsernameAvailable(username) {
      if (searchPinSchema === "absent") return null;
      const normalized = normalizeUsername(username);
      if (!USERNAME_PATTERN.test(normalized)) return "invalid";
      const answer = await searchPinRpc(
        "check_username_available",
        { p_username: normalized },
        undefined,
        CHAT_MESSAGES.usernameCheckRateLimited,
      );
      if (!answer) return null;
      const value = answer.data;
      if (value === "available" || value === "taken" || value === "own" || value === "invalid") {
        return value;
      }
      throw new ChatError("unavailable", CHAT_MESSAGES.unavailable);
    },

    async listConversationsPage(cursor) {
      const page = (
        rows: ConversationListRow[],
        pinSupported: boolean,
        groupsSupported: boolean,
      ): ConversationPage => {
        const last = rows.at(-1)?.summary;
        return {
          rows,
          pinSupported,
          groupsSupported,
          nextCursor:
            last && rows.length >= CONVERSATION_PAGE_SIZE
              ? {
                  pinned: pinSupported ? last.pinnedAt != null : null,
                  lastActivityAt: last.lastActivityAt,
                  conversationId: last.conversationId,
                }
              : null,
        };
      };
      // A legacy cursor (pinned: null) stays in its own mode: feeding it
      // to v3 with an invented flag could skip pinned chats.
      if (!cursor || cursor.pinned !== null) {
        const answer = await searchPinRpc("list_conversations_v3", {
          p_cursor_pinned: cursor?.pinned ?? null,
          p_cursor_activity: cursor?.lastActivityAt ?? null,
          p_cursor_id: cursor?.conversationId ?? null,
          p_limit: CONVERSATION_PAGE_SIZE,
        });
        if (answer) {
          groupsSchema = "present";
          return page(parseConversationRows(answer.data), true, true);
        }
      }
      if (groupsSchema !== "absent") {
        let data: unknown = null;
        let answered = false;
        try {
          data = await rpc("list_conversations_v2", {
            p_cursor_activity: cursor?.lastActivityAt ?? null,
            p_cursor_id: cursor?.conversationId ?? null,
            p_limit: CONVERSATION_PAGE_SIZE,
          });
          answered = true;
        } catch (caught) {
          if (!(caught instanceof ChatError && caught.kind === "not-ready")) throw caught;
          groupsSchema = "absent";
        }
        if (answered) {
          groupsSchema = "present";
          return page(parseConversationRows(data), false, true);
        }
      }
      const direct = await gateway.listConversations(
        cursor
          ? { lastActivityAt: cursor.lastActivityAt, conversationId: cursor.conversationId }
          : undefined,
      );
      return page(
        direct.map((summary) => ({ kind: "direct" as const, summary })),
        false,
        false,
      );
    },

    async setConversationPinned(conversationId, pinned) {
      const answer = await searchPinRpc(
        "set_conversation_pinned",
        { p_conversation_id: conversationId, p_pinned: pinned },
        CHAT_MESSAGES.invalidRequest,
      );
      if (!answer) return { supported: false };
      return {
        supported: true,
        pinnedAt: typeof answer.data === "string" && answer.data ? answer.data : null,
      };
    },

    async searchMyConversations(query) {
      const trimmed = query.trim();
      if (queryLength(trimmed) < 2) return searchPinSchema === "absent" ? null : [];
      const answer = await searchPinRpc(
        "search_my_conversations",
        { p_query: trimmed },
        undefined,
        CHAT_MESSAGES.searchRateLimited,
      );
      if (!answer) return null;
      return rowsOf(answer.data).slice(0, SEARCH_RESULT_LIMIT).map(parseConversationSearch);
    },

    async searchMessagesWithContext(query, conversationId) {
      const trimmed = query.trim();
      const length = queryLength(trimmed);
      if (length < MESSAGE_SEARCH_MIN || length > MESSAGE_SEARCH_MAX) {
        return { context: searchPinSchema !== "absent", results: [] };
      }
      const answer = await searchPinRpc(
        "search_messages_v2",
        {
          p_query: trimmed,
          p_conversation_id: conversationId ?? null,
          p_limit: MESSAGE_SEARCH_LIMIT,
        },
        undefined,
        CHAT_MESSAGES.searchRateLimited,
      );
      if (!answer) {
        const legacy = await gateway.searchMessages(trimmed, conversationId);
        return { context: false, results: legacy.map(withoutContext) };
      }
      return {
        context: true,
        results: rowsOf(answer.data)
          .slice(0, MESSAGE_SEARCH_LIMIT)
          .map((row) => parseMessageContext(row, true)),
      };
    },

    async listStarredWithContext() {
      const answer = await searchPinRpc("list_starred_messages_v2", {
        p_limit: STARRED_PAGE_SIZE,
      });
      if (!answer) {
        const legacy = await gateway.listStarred();
        return {
          context: false,
          results: legacy.map((row) => ({ ...withoutContext(row), starredAt: row.starredAt })),
        };
      }
      return {
        context: true,
        results: rowsOf(answer.data)
          .slice(0, STARRED_PAGE_SIZE)
          .map((row) => ({
            ...parseMessageContext(row, false),
            starredAt: requiredString(row, "starred_at"),
          })),
      };
    },

    async listBlockedProfiles() {
      const answer = await searchPinRpc("list_blocked_profiles", {});
      if (!answer) return null;
      return rowsOf(answer.data)
        .slice(0, 100)
        .map((row) => ({ ...parseProfile(row), blockedAt: requiredString(row, "blocked_at") }));
    },

    async listSharedGroups(otherUserId) {
      const answer = await searchPinRpc("list_shared_groups", {
        p_other_user_id: otherUserId,
      });
      if (!answer) return null;
      return rowsOf(answer.data)
        .slice(0, SEARCH_RESULT_LIMIT)
        .map((row) => ({
          conversationId: requiredString(row, "conversation_id"),
          title: requiredString(row, "title"),
          memberCount: countOf(row.member_count),
        }));
    },

    async matchPhoneContacts(phonesE164) {
      // Shape-checked here too, so a malformed batch never leaves the
      // device; the numbers themselves are never logged or stored.
      if (
        phonesE164.length < 1 ||
        phonesE164.length > CONTACT_BATCH_MAX ||
        phonesE164.some((phone) => !/^\+[1-9]\d{7,14}$/.test(phone))
      ) {
        throw new ChatError("invalid", CHAT_MESSAGES.contactsInvalid);
      }
      if (contactsSchema === "absent" || searchPinSchema === "absent") return null;
      let data: unknown;
      try {
        data = await rpc(
          "match_phone_contacts",
          { p_phones: phonesE164 },
          CHAT_MESSAGES.contactsInvalid,
          CHAT_MESSAGES.contactsRateLimited,
        );
      } catch (caught) {
        if (caught instanceof ChatError && caught.kind === "not-ready") {
          contactsSchema = "absent";
          return null;
        }
        throw caught;
      }
      contactsSchema = "present";
      return rowsOf(data).flatMap((row) => {
        const matchedIndex = finiteNumber(row.matched_index);
        if (matchedIndex === null || matchedIndex < 1 || matchedIndex > phonesE164.length) {
          return [];
        }
        return [{ matchedIndex, ...parseProfile(row) }];
      });
    },

    async getDiscoverableByPhone(userId) {
      if (contactsSchema === "absent" || searchPinSchema === "absent") return null;
      let data: unknown;
      try {
        data = await table(
          client
            .from("profiles")
            .select("discoverable_by_phone")
            .eq("user_id", userId)
            .maybeSingle(),
        );
      } catch (caught) {
        if (caught instanceof ChatError && caught.kind === "not-ready") {
          contactsSchema = "absent";
          return null;
        }
        throw caught;
      }
      contactsSchema = "present";
      return isRecord(data) ? data.discoverable_by_phone === true : null;
    },

    async setDiscoverableByPhone(userId, discoverable) {
      if (contactsSchema === "absent" || searchPinSchema === "absent") return null;
      let data: unknown;
      try {
        data = await table(
          client
            .from("profiles")
            .update({ discoverable_by_phone: discoverable })
            .eq("user_id", userId)
            .select("discoverable_by_phone")
            .maybeSingle(),
        );
      } catch (caught) {
        if (caught instanceof ChatError && caught.kind === "not-ready") {
          contactsSchema = "absent";
          return null;
        }
        throw caught;
      }
      contactsSchema = "present";
      // No own row back means RLS matched nothing; never pretend it saved.
      if (!isRecord(data)) throw new ChatError("unavailable", CHAT_MESSAGES.unavailable);
      return data.discoverable_by_phone === true;
    },

    subscribeGroupTyping(conversationId, userId, onTyping) {
      return typingChannelFor(conversationId, userId, onTyping);
    },

    subscribeConversation(conversationId, onSignal, onStatus) {
      channelSequence += 1;
      const channel = client.channel(`mesup-messages-${conversationId}-${channelSequence}`);
      channel.on(
        "postgres_changes",
        // No server-side conversation_id filter (see the file header):
        // RLS delivers only participant messages, the id is re-checked
        // below, and other conversations' INSERTs are ignored.
        { event: "INSERT", schema: "public", table: "messages" },
        (payload) => {
          if (!isRecord(payload.new)) return;
          if (payload.new.conversation_id !== conversationId) return;
          // Lenient on purpose: this is only a signal to refetch one
          // bounded page, never a row to render. A captionless media
          // INSERT with no attachment yet, a missing field, or a future
          // column must still signal — strict-parsing the full message
          // here used to swallow exactly the events that mattered.
          onSignal({
            conversationId,
            senderId: optionalString(payload.new, "sender_id"),
          });
        },
      );
      return subscribePostgresChannel(channel, onStatus);
    },
  };

  return gateway;
}

/**
 * The real gateway, on the tab's one Supabase client — the same instance
 * auth uses, so messaging shares its session and Realtime connection.
 * The cast narrows the official client's generics to the slice above;
 * every value coming back is still parsed as unknown.
 */
export function createSupabaseChatGateway(
  client: MesUpSupabaseClient,
  config?: ChatGatewayConfig,
): ChatGateway {
  return createChatGateway(client as unknown as SupabaseChatLike, config);
}
