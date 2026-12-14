import {
  Archive,
  Ban,
  Bell,
  BellOff,
  Check,
  CheckCheck,
  ContactRound,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Clock3,
  Copy,
  EllipsisVertical,
  FileText,
  Forward,
  Image,
  Info,
  type LucideIcon,
  MessageCirclePlus,
  MessageCircle,
  Mic,
  Moon,
  Paperclip,
  Pencil,
  Pin,
  PinOff,
  Reply,
  RotateCw,
  Search,
  SendHorizontal,
  Settings,
  Share2,
  ShieldCheck,
  Smile,
  Star,
  Trash2,
  Type,
  Crown,
  LogOut,
  UserMinus,
  UserPlus,
  UserRound,
  Users,
  WifiOff,
  X,
} from "lucide-react";
import { ChatError } from "./chat-gateway";

/** Shared chat chrome: one icon set, avatars, time copy, and the fixed
 * bubble metadata footer, used by the direct chat and small groups alike
 * so the two panes can never drift into two designs. */

export const GENERIC_ERROR = "حصلت مشكلة غير متوقعة. استنى شوية وحاول تاني.";

export function errorMessage(caught: unknown): string {
  return caught instanceof ChatError ? caught.message : GENERIC_ERROR;
}

export function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

export function writeJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Blocked storage loses drafts and prefs, never the chat itself.
  }
}

/* One numeral system (Rasha design): Latin digits in times and dates,
 * like counts and OTP boxes; Arabic month/weekday words stay. */
export function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("ar-EG-u-nu-latn", { hour: "numeric", minute: "2-digit" }).format(
    date,
  );
}

export function dayKey(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

export function dayLabel(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (dayKey(iso) === dayKey(now.toISOString())) return "اليوم";
  if (dayKey(iso) === dayKey(yesterday.toISOString())) return "أمس";
  const withinWeek = now.getTime() - d.getTime() < 7 * 24 * 60 * 60 * 1000 && d <= now;
  return new Intl.DateTimeFormat("ar-EG-u-nu-latn", {
    ...(withinWeek ? { weekday: "long" as const } : {}),
    day: "numeric",
    month: "long",
    ...(d.getFullYear() === now.getFullYear() ? {} : { year: "numeric" as const }),
  }).format(d);
}

export function formatListTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  if (dayKey(iso) === dayKey(now.toISOString())) return formatTime(iso);
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (dayKey(iso) === dayKey(yesterday.toISOString())) return "أمس";
  if (now.getTime() - date.getTime() < 7 * 24 * 60 * 60 * 1000 && date <= now) {
    return new Intl.DateTimeFormat("ar-EG-u-nu-latn", { weekday: "long" }).format(date);
  }
  return new Intl.DateTimeFormat("ar-EG-u-nu-latn", {
    day: "numeric",
    month: "numeric",
    year: "numeric",
  }).format(date);
}

/* Own avatar gradients and inline SVG icons; no external or copied assets. */
const AVATAR_GRADIENTS = [
  "linear-gradient(145deg,#3b82c4,#1d4e89)",
  "linear-gradient(145deg,#7c6bc4,#4c3d99)",
  "linear-gradient(145deg,#c45b8a,#8e2f5e)",
  "linear-gradient(145deg,#2e9db4,#166b7d)",
  "linear-gradient(145deg,#d08a3e,#9a5a17)",
  "linear-gradient(145deg,#3aa07e,#1c6b52)",
  "linear-gradient(145deg,#cf6a4a,#96401f)",
  "linear-gradient(145deg,#5b6fc4,#33438e)",
  "linear-gradient(145deg,#4a9e5c,#256b35)",
  "linear-gradient(145deg,#a05fb8,#68307d)",
];
export const EMOJIS = [
  "😀",
  "😂",
  "🥰",
  "😍",
  "😊",
  "🙏",
  "💕",
  "🔥",
  "👍",
  "👏",
  "🎉",
  "😢",
  "😮",
  "🤔",
  "👋",
  "❤️",
  "✅",
  "⭐",
  "🌹",
  "☕",
  "🌙",
  "☀️",
  "💯",
  "🙂",
  "😎",
  "🥳",
  "😴",
  "🤲",
  "💪",
  "👌",
  "✌️",
  "🫶",
  "😅",
  "🤣",
  "😉",
  "🙃",
  "😌",
  "🤗",
  "🫡",
  "🤨",
  "😏",
  "🥱",
  "🤯",
  "🥺",
  "😭",
  "😤",
  "🙄",
  "😬",
  "👀",
  "💡",
  "📌",
  "🎯",
  "🚀",
  "💻",
  "📱",
  "🎧",
  "⚽",
  "🍕",
  "🎂",
  "🌿",
];

export function avatarBackground(username: string): string {
  let hash = 0;
  for (const ch of username) hash = (hash * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
  return (
    AVATAR_GRADIENTS[hash % AVATAR_GRADIENTS.length] ?? "linear-gradient(140deg,#0b7fe0,#0a2e9e)"
  );
}
export function initials(name: string): string {
  return (
    name
      .trim()
      .split(/\s+/)
      .slice(0, 2)
      .map((w) => w.charAt(0))
      .join("") || "؟"
  );
}
export function Avatar({
  name,
  username,
  size = "md",
}: {
  name: string;
  username: string;
  size?: "sm" | "md" | "lg" | "xl";
}) {
  return (
    <span
      className={`chat-avatar chat-avatar--${size}`}
      style={{ background: avatarBackground(username) }}
      aria-hidden="true"
    >
      {initials(name)}
    </span>
  );
}

/* One professional icon set (Lucide), one stroke, one size language. */
export const ICONS = {
  search: Search,
  chats: MessageCircle,
  settings: Settings,
  newChat: MessageCirclePlus,
  dots: EllipsisVertical,
  back: ChevronRight,
  smile: Smile,
  send: SendHorizontal,
  x: X,
  chevron: ChevronDown,
  archive: Archive,
  bell: Bell,
  bellOff: BellOff,
  block: Ban,
  copy: Copy,
  info: Info,
  clock: Clock3,
  retry: RotateCw,
  down: ChevronDown,
  up: ChevronUp,
  moon: Moon,
  check: Check,
  shield: ShieldCheck,
  image: Image,
  type: Type,
  user: UserRound,
  reply: Reply,
  forward: Forward,
  edit: Pencil,
  trash: Trash2,
  star: Star,
  pin: Pin,
  pinOff: PinOff,
  mic: Mic,
  paperclip: Paperclip,
  file: FileText,
  users: Users,
  userPlus: UserPlus,
  userMinus: UserMinus,
  crown: Crown,
  leave: LogOut,
  share: Share2,
  contacts: ContactRound,
  offline: WifiOff,
} as const;

export function Icon({
  icon: Glyph,
  size = 22,
  width = 2,
  filled = false,
}: {
  icon: LucideIcon;
  size?: number;
  width?: number;
  filled?: boolean;
}) {
  return (
    <Glyph
      size={size}
      strokeWidth={width}
      fill={filled ? "currentColor" : "none"}
      aria-hidden="true"
      focusable="false"
    />
  );
}

export function Ticks({ read, single = false }: { read: boolean; single?: boolean }) {
  const Glyph = single ? Check : CheckCheck;
  return (
    <span className={read ? "chat-ticks chat-ticks--read" : "chat-ticks"} aria-hidden="true">
      <Glyph size={single ? 15 : 18} strokeWidth={2.2} aria-hidden="true" />
    </span>
  );
}

/**
 * The one fixed metadata footer of every bubble. It is a block row after
 * all content (text, quote, media, reactions, failure row) — never inline
 * with, floated beside, or absolutely positioned over the text — so the
 * time and ticks sit in the same inline-end corner for short, long,
 * multiline, media, tombstone, pending, and failed messages alike, in
 * RTL incoming and outgoing, light and dark, phone and desktop.
 */
export function MessageMeta({
  createdAt,
  mine = false,
  read = false,
  edited = false,
  starred = false,
  pending = false,
  readReceipt = false,
}: {
  createdAt: string;
  mine?: boolean;
  read?: boolean;
  edited?: boolean;
  starred?: boolean;
  pending?: boolean;
  readReceipt?: boolean;
}) {
  return (
    <footer className="chat-bubble__meta">
      {starred ? (
        <span className="chat-bubble__star" title="مميزة بنجمة">
          <Icon icon={ICONS.star} size={12} filled />
        </span>
      ) : null}
      {edited ? <span>معدّلة</span> : null}
      <time dateTime={createdAt}>{formatTime(createdAt)}</time>
      {pending ? (
        <span className="chat-clock" title="بنبعت">
          <Icon icon={ICONS.clock} size={13} />
          <span className="chat-visually-hidden">بنبعت</span>
        </span>
      ) : mine ? (
        <Ticks read={read} />
      ) : null}
      {readReceipt ? <span className="chat-visually-hidden">اتقرت</span> : null}
    </footer>
  );
}

/** Keep a popover on screen, opening from where it was summoned. */
export function menuPoint(
  x: number,
  y: number,
  height = 300,
  width = 252,
): { x: number; y: number } {
  return {
    x: Math.max(8, Math.min(x, window.innerWidth - width - 8)),
    y: Math.max(8, Math.min(y, window.innerHeight - height - 8)),
  };
}
