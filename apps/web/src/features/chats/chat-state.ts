import type { ChatMessage, MessageReaction, ReactionEmoji } from "./chat-gateway";

/**
 * Merge messages from a page, a send response, and Realtime into one
 * ordered list with no duplicates. Identity is the row id, and also
 * (sender, client_message_id), the database's own idempotency key. An
 * incoming copy of a row we already hold WINS: a refetched page is the
 * authority on edits, tombstones, reactions, and stars, so keeping the
 * first copy would freeze the chat at whatever it first loaded. Order is
 * the schema's cursor order: created_at, then id.
 */
export function mergeMessages(existing: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  const byId = new Map<string, ChatMessage>();
  const clientKeys = new Map<string, string>();
  for (const message of existing) {
    byId.set(message.id, message);
    clientKeys.set(`${message.senderId}:${message.clientMessageId}`, message.id);
  }
  for (const message of incoming) {
    const clientKey = `${message.senderId}:${message.clientMessageId}`;
    const held = clientKeys.get(clientKey);
    // Same idempotency key under a different row id is the same send.
    if (held && held !== message.id) continue;
    byId.set(message.id, message);
    clientKeys.set(clientKey, message.id);
  }
  return [...byId.values()].sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
    if (a.id === b.id) return 0;
    return a.id < b.id ? -1 : 1;
  });
}

/**
 * The latest of my messages the other person has read, or null. Read state
 * is one pointer per participant, so everything at or before that pointer
 * in the loaded list counts as read; only the last such message of mine
 * carries the receipt on screen.
 */
export function lastReadOwnMessageId(
  messages: ChatMessage[],
  myUserId: string,
  otherLastReadMessageId: string | null,
): string | null {
  if (!otherLastReadMessageId) return null;
  const pointer = messages.findIndex((message) => message.id === otherLastReadMessageId);
  if (pointer < 0) return null;
  for (let index = pointer; index >= 0; index -= 1) {
    const message = messages[index];
    if (message && message.senderId === myUserId) return message.id;
  }
  return null;
}

/**
 * The server's windows, mirrored only to decide what to OFFER. The RPCs
 * enforce them again with the database clock, so a skewed device clock can
 * at most show a button that comes back with a calm Arabic refusal.
 * The database refuses at `created_at <= now() - interval`, so the edge
 * instant itself is already closed.
 */
export const EDIT_WINDOW_MS = 15 * 60 * 1000;
export const DELETE_FOR_EVERYONE_WINDOW_MS = 2 * 24 * 60 * 60 * 1000;

function within(message: ChatMessage, windowMs: number, now: number): boolean {
  const created = new Date(message.createdAt).getTime();
  return Number.isFinite(created) && now - created < windowMs;
}

export function canEditMessage(message: ChatMessage, myUserId: string, now: number): boolean {
  return (
    message.kind === "text" &&
    message.senderId === myUserId &&
    !message.deletedAt &&
    within(message, EDIT_WINDOW_MS, now)
  );
}

export function canDeleteForEveryone(message: ChatMessage, myUserId: string, now: number): boolean {
  return (
    message.senderId === myUserId &&
    !message.deletedAt &&
    within(message, DELETE_FOR_EVERYONE_WINDOW_MS, now)
  );
}

/** One reaction per person: picking again replaces, picking the same removes. */
export function nextReactions(
  reactions: MessageReaction[],
  myUserId: string,
  emoji: ReactionEmoji | null,
): MessageReaction[] {
  const others = reactions.filter((reaction) => reaction.userId !== myUserId);
  return emoji ? [...others, { userId: myUserId, emoji }] : others;
}

export interface ReactionGroup {
  emoji: ReactionEmoji;
  count: number;
  mine: boolean;
}

export function reactionGroups(reactions: MessageReaction[], myUserId: string): ReactionGroup[] {
  const groups = new Map<ReactionEmoji, ReactionGroup>();
  for (const reaction of reactions) {
    const group = groups.get(reaction.emoji) ?? { emoji: reaction.emoji, count: 0, mine: false };
    group.count += 1;
    if (reaction.userId === myUserId) group.mine = true;
    groups.set(reaction.emoji, group);
  }
  return [...groups.values()];
}

/** Honest one-line label where a body may be an empty media caption. */
export function messagePreview(message: ChatMessage): string {
  if (message.deletedAt) return "رسالة محذوفة";
  if (message.body.trim()) return message.body;
  if (message.kind === "image") return "صورة";
  if (message.kind === "voice") return "رسالة صوتية";
  if (message.kind === "document") return message.attachment?.originalName ?? "مستند";
  return message.body;
}
