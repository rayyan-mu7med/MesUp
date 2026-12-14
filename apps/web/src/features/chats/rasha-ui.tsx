import { useEffect, useRef, useState } from "react";
import {
  type ContactPickResult,
  contactPickerSupported,
  type MatchedContact,
  pickPhoneContacts,
  prepareContactBatch,
  splitContactMatches,
} from "../../lib/contacts";
import type {
  BlockedProfile,
  ChatGateway,
  ConversationSearchResult,
  MessageContextResult,
  Profile,
  SharedGroup,
} from "./chat-gateway";
import {
  Avatar,
  errorMessage,
  formatListTime,
  ICONS,
  Icon,
  readJson,
  writeJson,
} from "./chat-shared";

/**
 * Rasha's full design, Stage 2B surfaces that did not exist before:
 * unified search (people / my conversations / messages), the phone
 * contacts entry, privacy settings, the other person's copy/share and
 * shared groups, and a conversation-scoped message search for groups.
 *
 * Real only, exactly as the Stage 1 matrix classified it. Migration A
 * absent means legacy username people search with honest copy, no
 * conversations tab, legacy message context, and no blocked/shared
 * sections. Migration B absent means no contacts entry and no
 * discoverability toggle at all — the first-use discoverability read is
 * the probe, so nothing spends the contacts rate limit to find out.
 * No presence, no photo, no bio, no report button, no invite link:
 * signups are closed in this test, so nothing here promises an account
 * to somebody outside it. Contact names and numbers live in memory for
 * the screen only; recent searches are the typed query only, capped,
 * clearable, and cleared on sign-out.
 */

export type SearchTab = "people" | "conversations" | "messages";

export const recentsKey = (userId: string) => `mesup-recents-${userId}`;

/** Exact occurrences only. A folded Arabic result whose typed fragment
 *  does not appear verbatim simply shows no mark — never a fake span. */
export function highlightedText(body: string, query: string) {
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

export async function copyPlainText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    document.body.appendChild(area);
    area.select();
    const ok = typeof document.execCommand === "function" && document.execCommand("copy");
    area.remove();
    return ok;
  }
}

/** Username plus the app's own address. No deep link, no invite token,
 *  and no claim that it opens a chat or an account. */
export async function shareUsername(
  username: string,
  showToast: (text: string) => void,
): Promise<void> {
  const text = `@${username} على MesUp: ${window.location.origin}`;
  if (typeof navigator.share === "function") {
    try {
      await navigator.share({ text });
      return;
    } catch {
      // A cancelled share sheet is a choice, not an error to announce.
      return;
    }
  }
  showToast((await copyPlainText(text)) ? "اتنسخ اسم المستخدم" : "ما قدرناش ننسخ اسم المستخدم");
}

function Skeletons({ label }: { label: string }) {
  return (
    <div className="chat-skeletons" role="status" aria-label={label}>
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
  );
}

/* --------------------------------------------------------- contacts */

export interface ContactPickerApi {
  supported: () => boolean;
  pick: () => Promise<ContactPickResult>;
}

type ContactsState =
  | { kind: "idle" }
  | { kind: "busy" }
  | { kind: "note"; text: string }
  | {
      kind: "done";
      matched: MatchedContact[];
      unmatchedNames: string[];
      unreadableNames: string[];
      truncated: boolean;
      distinctReadable: number;
      checked: number;
    };

/**
 * One explicitly picked batch. The system sheet is the permission; the
 * app never reads an address book by itself, stores no name or number,
 * logs none, and shows no number back. Unmatched says nothing about
 * why, on purpose.
 */
export function ContactsPanel({
  gateway,
  onStartPerson,
  picker,
}: {
  gateway: ChatGateway;
  onStartPerson: (person: Profile) => void;
  picker?: ContactPickerApi | undefined;
}) {
  const api = picker ?? { supported: contactPickerSupported, pick: pickPhoneContacts };
  const [state, setState] = useState<ContactsState>({ kind: "idle" });

  if (!api.supported()) {
    return (
      <section className="rasha-contacts" aria-label="جهات اتصال الهاتف">
        <h3>
          <Icon icon={ICONS.contacts} size={19} /> جهات اتصال الهاتف
        </h3>
        <p>
          المتصفح ده ما بيسمحش للويب يفتح جهات اتصالك. دي بتشتغل أساسًا في كروم على أندرويد، وبتختار
          فيها بنفسك مين يتفحص. دوّر بالاسم أو باسم المستخدم فوق دلوقتي.
        </p>
      </section>
    );
  }

  const run = async () => {
    if (state.kind === "busy") return;
    setState({ kind: "busy" });
    const picked = await api.pick();
    if (picked.status === "cancelled") {
      setState({ kind: "note", text: "ما اخترتش حد، وما اتبعتش أي حاجة." });
      return;
    }
    if (picked.status !== "picked") {
      setState({
        kind: "note",
        text: "ما قدرناش نفتح جهات الاتصال دلوقتي. جرّب تاني، أو دوّر بالاسم فوق.",
      });
      return;
    }
    if (picked.contacts.length === 0) {
      setState({ kind: "note", text: "الاختيار فاضي، وما اتبعتش أي حاجة." });
      return;
    }
    const batch = prepareContactBatch(picked.contacts);
    if (batch.entries.length === 0) {
      setState({
        kind: "note",
        text: "الأرقام اللي اخترتها ما اتقريتش بأمان، فما اتبعتش أي حاجة. اختار جهات أرقامها كاملة.",
      });
      return;
    }
    try {
      const matches = await gateway.matchPhoneContacts(
        batch.entries.map((entry) => entry.phoneE164),
      );
      if (matches === null) {
        setState({ kind: "note", text: "فحص جهات الاتصال لسه مش جاهز في نسخة الاختبار دي." });
        return;
      }
      const split = splitContactMatches(batch.entries, matches);
      setState({
        kind: "done",
        ...split,
        unreadableNames: batch.unreadableNames,
        truncated: batch.truncated,
        distinctReadable: batch.distinctReadable,
        checked: batch.entries.length,
      });
    } catch (caught) {
      setState({ kind: "note", text: errorMessage(caught) });
    }
  };

  return (
    <section className="rasha-contacts" aria-label="جهات اتصال الهاتف">
      <h3>
        <Icon icon={ICONS.contacts} size={19} /> جهات اتصال الهاتف
      </h3>
      <p>
        اختار بنفسك من جهات اتصالك، وهنشوف مين منهم على MesUp وموافق يتلاقى برقمه. اللي بتختاره
        بيتبعت مرة واحدة للفحص ومش بيتخزن، لا الأسماء ولا الأرقام، ومفيش رقم بيظهر لحد.
      </p>
      <button
        className="button button--secondary"
        type="button"
        disabled={state.kind === "busy"}
        onClick={() => void run()}
      >
        {state.kind === "busy" ? "بنشوف…" : "اختار من جهات اتصالي"}
      </button>
      {state.kind === "note" ? (
        <p className="rasha-note" role="status">
          {state.text}
        </p>
      ) : null}
      {state.kind === "done" ? (
        <div className="rasha-contacts__results">
          {state.truncated ? (
            <p className="rasha-note" role="status">
              اخترت {state.distinctReadable} رقمًا مختلفًا، واتفحص أول {state.checked} بس. اختار أقل
              المرة الجاية عشان تشوف الباقي.
            </p>
          ) : null}
          {state.matched.length ? (
            <ul className="chat-result-list">
              {state.matched.map((person) => (
                <li key={person.userId}>
                  <button
                    type="button"
                    className="chat-result"
                    onClick={() =>
                      onStartPerson({
                        userId: person.userId,
                        username: person.username,
                        displayName: person.displayName,
                      })
                    }
                  >
                    <Avatar name={person.displayName} username={person.username} />
                    <span className="chat-result__text">
                      <span className="chat-result__row">
                        <strong>{person.contactName || person.displayName}</strong>
                      </span>
                      <span className="chat-result__body">
                        {person.displayName} ·{" "}
                        <span dir="ltr" className="chat-username">
                          @{person.username}
                        </span>
                      </span>
                    </span>
                    <span className="chat-list__action">ابدأ محادثة</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="rasha-note">مفيش حد من اللي اخترتهم ظهر على MesUp.</p>
          )}
          {state.unmatchedNames.length ? (
            <>
              <h4>ما ظهروش</h4>
              <p className="rasha-note">
                ممكن ما يكونش عندهم حساب، أو مش موافقين يتلاقوا برقمهم. التسجيل مقفول في نسخة
                الاختبار دي، فمفيش دعوة نقدر نبعتها بجد دلوقتي.
              </p>
              <ul className="rasha-names">
                {state.unmatchedNames.map((name, index) => (
                  // Device names can repeat; position is the only identity.
                  // biome-ignore lint/suspicious/noArrayIndexKey: names can repeat
                  <li key={`${name}-${index}`}>{name}</li>
                ))}
              </ul>
            </>
          ) : null}
          {state.unreadableNames.length ? (
            <p className="rasha-note">
              أرقام ما اتقريتش بأمان وما اتبعتتش: {state.unreadableNames.join("، ")}
            </p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

/* --------------------------------------------------- unified search */

type SearchResults =
  | { tab: "people"; mode: "v2" | "legacy-username"; profiles: Profile[] }
  | { tab: "conversations"; rows: ConversationSearchResult[] }
  | { tab: "messages"; context: boolean; rows: MessageContextResult[] };

export function UnifiedSearch({
  gateway,
  userId,
  aSupported,
  initialTab,
  onClose,
  onStartPerson,
  onOpenConversation,
  onOpenMessage,
  loadedName,
  startingUserId,
  picker,
}: {
  gateway: ChatGateway;
  userId: string;
  /** Migration A answered the list probe: the conversations tab exists. */
  aSupported: boolean;
  initialTab: SearchTab;
  onClose: () => void;
  onStartPerson: (person: Profile) => void;
  onOpenConversation: (result: ConversationSearchResult) => void;
  onOpenMessage: (result: MessageContextResult) => void;
  loadedName: (conversationId: string) => { name: string; seed: string } | undefined;
  startingUserId: string | null;
  picker?: ContactPickerApi | undefined;
}) {
  const [tab, setTab] = useState<SearchTab>(
    initialTab === "conversations" && !aSupported ? "people" : initialTab,
  );
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchResults | null>(null);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [recents, setRecents] = useState<string[]>(() => readJson(recentsKey(userId), []));
  // Null until the first-use read answers; false is Migration B absent.
  const [contactsReady, setContactsReady] = useState<boolean | null>(null);
  const sequence = useRef(0);
  const input = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    input.current?.focus();
  }, []);

  useEffect(() => {
    let live = true;
    gateway
      .getDiscoverableByPhone(userId)
      .then((value) => {
        if (live) setContactsReady(value !== null);
      })
      .catch(() => {
        if (live) setContactsReady(false);
      });
    return () => {
      live = false;
    };
  }, [gateway, userId]);

  // One debounced request per active tab, never three per keystroke;
  // the query goes as typed and stale answers are dropped.
  useEffect(() => {
    sequence.current += 1;
    const mine = sequence.current;
    setError(null);
    const typed = query.trim();
    if (typed.length < 2) {
      setResults(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    const timer = setTimeout(() => {
      const request: Promise<SearchResults | null> =
        tab === "people"
          ? gateway.searchPeople(typed).then((found) => ({ tab, ...found }))
          : tab === "conversations"
            ? gateway
                .searchMyConversations(typed)
                .then((rows) => (rows === null ? null : { tab, rows }))
            : gateway
                .searchMessagesWithContext(typed)
                .then((found) => ({ tab, context: found.context, rows: found.results }));
      request
        .then((found) => {
          if (mine !== sequence.current) return;
          setResults(found);
          if (found === null) setError("بحث المحادثات لسه مش جاهز في نسخة الاختبار دي.");
          setRecents((previous) => {
            const next = [typed, ...previous.filter((item) => item !== typed)].slice(0, 8);
            writeJson(recentsKey(userId), next);
            return next;
          });
        })
        .catch((caught: unknown) => {
          if (mine === sequence.current) setError(errorMessage(caught));
        })
        .finally(() => {
          if (mine === sequence.current) setSearching(false);
        });
    }, 350);
    return () => clearTimeout(timer);
  }, [gateway, query, tab, userId]);

  const tabs: [SearchTab, string][] = aSupported
    ? [
        ["people", "الناس"],
        ["conversations", "المحادثات"],
        ["messages", "الرسائل"],
      ]
    : [
        ["people", "الناس"],
        ["messages", "الرسائل"],
      ];
  const count =
    results === null ? 0 : results.tab === "people" ? results.profiles.length : results.rows.length;

  return (
    <div className="rasha-search">
      <div className="chat-settings__head">
        <button className="chat-icon-button" type="button" aria-label="رجوع" onClick={onClose}>
          <Icon icon={ICONS.back} />
        </button>
        <h2>البحث</h2>
      </div>
      <div className="rasha-search__controls">
        <label className="chat-search">
          <span className="chat-search__icon">
            <Icon icon={ICONS.search} size={18} />
          </span>
          <span className="chat-visually-hidden">دوّر في MesUp</span>
          <input
            ref={input}
            className="chat-search__input"
            aria-label="دوّر في MesUp"
            autoCorrect="off"
            spellCheck={false}
            maxLength={100}
            placeholder="دوّر على حد أو محادثة أو رسالة"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          {query ? (
            <button
              className="chat-search__clear"
              type="button"
              aria-label="امسح البحث"
              onClick={() => setQuery("")}
            >
              <Icon icon={ICONS.x} size={16} />
            </button>
          ) : null}
        </label>
        <div className="rasha-tabs" role="tablist" aria-label="نوع البحث">
          {tabs.map(([value, label]) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={tab === value}
              className={tab === value ? "chat-chip chat-chip--active" : "chat-chip"}
              onClick={() => setTab(value)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      <div className="chat-sidebar__scroll">
        {error ? (
          <p className="auth-alert auth-alert--error" role="alert">
            {error}
          </p>
        ) : null}
        {query.trim().length < 2 ? (
          <>
            <p className="rasha-note">
              {query.trim()
                ? "اكتب حرفين على الأقل."
                : aSupported
                  ? "دوّر بجزء من الاسم بالعربي أو اسم المستخدم، أو في محادثاتك ورسائلك إنت بس."
                  : "دوّر باسم المستخدم، أو في رسائلك إنت بس. البحث بالعربي لسه مش جاهز في نسخة الاختبار دي."}
            </p>
            {recents.length ? (
              <section aria-label="عمليات بحث أخيرة" className="rasha-recents">
                <div className="rasha-recents__head">
                  <h3>بحثت عنهم قبل كده</h3>
                  <button
                    type="button"
                    className="button button--quiet"
                    onClick={() => {
                      setRecents([]);
                      writeJson(recentsKey(userId), []);
                    }}
                  >
                    امسح الكل
                  </button>
                </div>
                <p className="rasha-note">دول على الجهاز ده بس، وبيتمسحوا لما تسجّل خروج.</p>
                <ul>
                  {recents.map((item) => (
                    <li key={item}>
                      <button type="button" onClick={() => setQuery(item)}>
                        <Icon icon={ICONS.search} size={17} /> {item}
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
            {contactsReady ? (
              <ContactsPanel gateway={gateway} onStartPerson={onStartPerson} picker={picker} />
            ) : null}
          </>
        ) : searching ? (
          <Skeletons label="بندوّر" />
        ) : results && results.tab === tab ? (
          <>
            <p className="rasha-note" role="status">
              {count === 0
                ? "مفيش نتائج للكلام ده."
                : count >= 20
                  ? "دول أول 20 نتيجة ظهرت؛ زوّد كلمة عشان تضيّق البحث."
                  : `${count} نتيجة ظهرت.`}
              {results.tab === "people" && results.mode === "legacy-username"
                ? " البحث بالعربي لسه مش جاهز، فده بحث باسم المستخدم بس."
                : ""}
              {results.tab === "messages"
                ? " بحث الرسائل بيطابق الكلام زي ما هو مكتوب بالظبط."
                : ""}
            </p>
            {results.tab === "people" ? (
              <ul className="chat-list">
                {results.profiles.map((person) => (
                  <li key={person.userId}>
                    <button
                      className="chat-list__item"
                      type="button"
                      disabled={startingUserId !== null}
                      onClick={() => onStartPerson(person)}
                    >
                      <Avatar name={person.displayName} username={person.username} />
                      <span className="chat-list__text">
                        <span className="chat-list__row">
                          <span className="chat-list__name">
                            {highlightedText(person.displayName, query)}
                          </span>
                        </span>
                        <span className="chat-list__row">
                          <span dir="ltr" className="chat-list__preview chat-list__handle">
                            @{person.username}
                          </span>
                          <span className="chat-list__action">
                            {startingUserId === person.userId ? "بنفتح…" : "ابدأ محادثة"}
                          </span>
                        </span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : results.tab === "conversations" ? (
              <ul className="chat-result-list">
                {results.rows.map((item) => {
                  const name =
                    item.kind === "group"
                      ? (item.groupTitle ?? "جروب")
                      : (item.otherDisplayName ?? "محادثة");
                  return (
                    <li key={item.conversationId}>
                      <button
                        type="button"
                        className="chat-result"
                        onClick={() => onOpenConversation(item)}
                      >
                        <Avatar name={name} username={item.otherUsername ?? item.conversationId} />
                        <span className="chat-result__text">
                          <span className="chat-result__row">
                            <strong>{highlightedText(name, query)}</strong>
                            <time dateTime={item.lastActivityAt}>
                              {formatListTime(item.lastActivityAt)}
                            </time>
                          </span>
                          <span className="chat-result__body">
                            {item.kind === "group"
                              ? `جروب · ${item.groupMemberCount ?? 0} عضوًا`
                              : `@${item.otherUsername ?? ""}`}
                            {item.pinnedAt ? " · مثبتة" : ""}
                            {item.muted ? " · مكتومة" : ""}
                            {item.archived ? " · مؤرشفة" : ""}
                            {item.unreadCount ? ` · ${item.unreadCount} غير مقروءة` : ""}
                          </span>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <MessageResultList
                rows={results.rows}
                userId={userId}
                query={query}
                loadedName={loadedName}
                onOpen={onOpenMessage}
              />
            )}
          </>
        ) : null}
      </div>
    </div>
  );
}

export function messageChatName(
  item: MessageContextResult,
  loadedName: (conversationId: string) => { name: string; seed: string } | undefined,
): { name: string; seed: string } | undefined {
  if (item.kind === "group" && item.groupTitle) {
    return { name: item.groupTitle, seed: item.conversationId };
  }
  if (item.otherDisplayName) {
    return { name: item.otherDisplayName, seed: item.otherUsername ?? item.conversationId };
  }
  return loadedName(item.conversationId);
}

function MessageResultList({
  rows,
  userId,
  query,
  loadedName,
  onOpen,
}: {
  rows: MessageContextResult[];
  userId: string;
  query: string;
  loadedName: (conversationId: string) => { name: string; seed: string } | undefined;
  onOpen: (result: MessageContextResult) => void;
}) {
  return (
    <ul className="chat-result-list">
      {rows.map((item) => {
        const chat = messageChatName(item, loadedName);
        const sender =
          item.senderId === userId ? "إنت" : (item.senderDisplayName ?? chat?.name ?? null);
        return (
          <li key={item.messageId}>
            <button type="button" className="chat-result" onClick={() => onOpen(item)}>
              {chat ? (
                <Avatar name={chat.name} username={chat.seed} />
              ) : (
                <span className="chat-result__glyph">
                  <Icon icon={ICONS.chats} size={20} />
                </span>
              )}
              <span className="chat-result__text">
                <span className="chat-result__row">
                  <strong>{chat?.name ?? "محادثة"}</strong>
                  <time dateTime={item.createdAt}>{formatListTime(item.createdAt)}</time>
                </span>
                <span className="chat-result__body u-break">
                  {sender ? `${sender}: ` : ""}
                  {highlightedText(item.body, query)}
                </span>
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** Real server search inside one conversation (the group info action).
 *  Jump is partial and says so: older than the loaded page needs the
 *  older-messages button, exactly as the matrix records. */
export function ScopedMessageSearch({
  gateway,
  conversationId,
  userId,
  onClose,
  onJump,
  showToast,
}: {
  gateway: ChatGateway;
  conversationId: string;
  userId: string;
  onClose: () => void;
  onJump: (messageId: string) => boolean;
  showToast: (text: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [rows, setRows] = useState<MessageContextResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sequence = useRef(0);

  useEffect(() => {
    sequence.current += 1;
    const mine = sequence.current;
    setError(null);
    if (query.trim().length < 2) {
      setRows([]);
      setSearching(false);
      return;
    }
    setSearching(true);
    const timer = setTimeout(() => {
      gateway
        .searchMessagesWithContext(query.trim(), conversationId)
        .then((found) => {
          if (mine === sequence.current) setRows(found.results);
        })
        .catch((caught: unknown) => {
          if (mine === sequence.current) setError(errorMessage(caught));
        })
        .finally(() => {
          if (mine === sequence.current) setSearching(false);
        });
    }, 350);
    return () => clearTimeout(timer);
  }, [gateway, query, conversationId]);

  return (
    <div className="chat-dialog-backdrop chat-dialog-backdrop--top">
      <div
        className="chat-dialog chat-sheet chat-sheet--search"
        role="dialog"
        aria-modal="true"
        aria-labelledby="mesup-scoped-search-title"
      >
        <div className="chat-sheet__head">
          <h2 id="mesup-scoped-search-title">البحث في الجروب</h2>
          <button
            type="button"
            className="chat-icon-button"
            aria-label="اقفل البحث في الجروب"
            onClick={onClose}
          >
            <Icon icon={ICONS.x} size={20} />
          </button>
        </div>
        <label className="chat-search chat-sheet__search">
          <span className="chat-search__icon">
            <Icon icon={ICONS.search} size={18} />
          </span>
          <span className="chat-visually-hidden">دوّر في رسائل الجروب</span>
          <input
            className="chat-search__input"
            aria-label="دوّر في رسائل الجروب"
            // biome-ignore lint/a11y/noAutofocus: the dialog was summoned to type in
            autoFocus
            maxLength={100}
            placeholder="دوّر في رسائل الجروب"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <div className="chat-sheet__results">
          {error ? (
            <p className="auth-alert auth-alert--error" role="alert">
              {error}
            </p>
          ) : query.trim().length < 2 ? (
            <p className="chat-sheet__empty">
              اكتب حرفين على الأقل. البحث بيطابق الكلام زي ما هو مكتوب، لحد 20 نتيجة.
            </p>
          ) : searching ? (
            <Skeletons label="بندوّر في الجروب" />
          ) : rows.length === 0 ? (
            <p className="chat-sheet__empty">مفيش رسالة فيها الكلام ده في الجروب.</p>
          ) : (
            <MessageResultList
              rows={rows}
              userId={userId}
              query={query}
              loadedName={() => undefined}
              onOpen={(item) => {
                onClose();
                if (!onJump(item.messageId)) {
                  showToast("الرسالة أقدم من اللي اتحمّل دلوقتي. دوس «رسائل أقدم» عشان توصلها.");
                }
              }}
            />
          )}
        </div>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------- privacy */

export function PrivacySettings({
  gateway,
  userId,
  showToast,
  onUnblocked,
}: {
  gateway: ChatGateway;
  userId: string;
  showToast: (text: string) => void;
  onUnblocked: (otherUserId: string) => void;
}) {
  const [discoverable, setDiscoverable] = useState<boolean | null>(null);
  const [blocked, setBlocked] = useState<BlockedProfile[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    gateway
      .getDiscoverableByPhone(userId)
      .then((value) => {
        if (live) setDiscoverable(value);
      })
      .catch(() => {});
    gateway
      .listBlockedProfiles()
      .then((rows) => {
        if (live) setBlocked(rows);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [gateway, userId]);

  const toggle = () => {
    if (discoverable === null || busy) return;
    const next = !discoverable;
    setBusy(true);
    setError(null);
    gateway
      .setDiscoverableByPhone(userId, next)
      .then((saved) => {
        setDiscoverable(saved);
        if (saved !== null) {
          showToast(
            saved ? "بقيت تتلاقى من جهات اتصال اللي معاهم رقمك" : "اتقفلت، ومش هتتلاقى برقمك",
          );
        }
      })
      .catch((caught: unknown) => setError(errorMessage(caught)))
      .finally(() => setBusy(false));
  };

  return (
    <section className="chat-settings__card" aria-label="الخصوصية">
      <h3>
        <Icon icon={ICONS.shield} size={19} /> الخصوصية
      </h3>
      <p className="chat-settings__note">
        رقم هاتفك للدخول بس ومش بيظهر لحد أبدًا؛ دي مش إعدادات تقدر تغيّرها.
      </p>
      {error ? (
        <p className="auth-alert auth-alert--error" role="alert">
          {error}
        </p>
      ) : null}
      {discoverable !== null ? (
        <>
          <button
            type="button"
            className="chat-info__row rasha-toggle-row"
            aria-pressed={discoverable}
            disabled={busy}
            onClick={toggle}
          >
            <Icon icon={ICONS.contacts} size={20} />
            <span>اللي معاهم رقمي يلاقوني من جهات اتصالهم</span>
            <span
              className={`chat-switch${discoverable ? " chat-switch--on" : ""}`}
              aria-hidden="true"
            >
              <span />
            </span>
          </button>
          <p className="chat-settings__note">
            مقفولة لحد ما تفتحها بنفسك. ولو فتحتها، اللي معاه رقمك أصلًا هيشوف اسمك واسم المستخدم بس؛
            الرقم نفسه مش بيظهر، والمحظورين مش بيشوفوك.
          </p>
        </>
      ) : null}
      {blocked !== null ? (
        <>
          <h3 className="chat-settings__sub">
            <Icon icon={ICONS.block} size={19} /> المحظورين
          </h3>
          {blocked.length === 0 ? (
            <p className="chat-settings__note">مش حاظر حد.</p>
          ) : (
            <ul className="rasha-blocked">
              {blocked.map((person) => (
                <li key={person.userId}>
                  <Avatar name={person.displayName} username={person.username} size="sm" />
                  <span className="rasha-blocked__text">
                    <strong>{person.displayName}</strong>
                    <span dir="ltr" className="chat-username">
                      @{person.username}
                    </span>
                  </span>
                  <button
                    type="button"
                    className="button button--quiet"
                    onClick={() =>
                      gateway
                        .unblockUser(userId, person.userId)
                        .then(() => {
                          setBlocked((previous) =>
                            (previous ?? []).filter((item) => item.userId !== person.userId),
                          );
                          onUnblocked(person.userId);
                          showToast(`اتلغى حظر ${person.displayName}`);
                        })
                        .catch((caught: unknown) => setError(errorMessage(caught)))
                    }
                  >
                    إلغاء الحظر
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      ) : null}
    </section>
  );
}

/* ------------------------------------------- other person's profile */

export function ProfileExtras({
  gateway,
  otherUserId,
  username,
  showToast,
  onOpenGroup,
}: {
  gateway: ChatGateway;
  otherUserId: string;
  username: string;
  showToast: (text: string) => void;
  onOpenGroup: (conversationId: string) => void;
}) {
  const [shared, setShared] = useState<SharedGroup[] | null>(null);

  useEffect(() => {
    let live = true;
    setShared(null);
    gateway
      .listSharedGroups(otherUserId)
      .then((rows) => {
        if (live) setShared(rows);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [gateway, otherUserId]);

  return (
    <>
      <div className="rasha-quick-actions">
        <button
          type="button"
          onClick={() =>
            void copyPlainText(`@${username}`).then((ok) =>
              showToast(ok ? "اتنسخ اسم المستخدم" : "ما قدرناش ننسخ اسم المستخدم"),
            )
          }
        >
          <Icon icon={ICONS.copy} size={20} /> نسخ اسم المستخدم
        </button>
        <button type="button" onClick={() => void shareUsername(username, showToast)}>
          <Icon icon={ICONS.share} size={20} /> مشاركة
        </button>
      </div>
      {shared !== null ? (
        <section className="chat-info__card" aria-label="جروبات مشتركة">
          <h3 className="rasha-card-title">
            <Icon icon={ICONS.users} size={19} /> جروبات مشتركة
          </h3>
          {shared.length === 0 ? (
            <p className="rasha-note">مفيش جروبات مشتركة بينكم.</p>
          ) : (
            shared.map((group) => (
              <button
                key={group.conversationId}
                type="button"
                className="chat-info__row"
                onClick={() => onOpenGroup(group.conversationId)}
              >
                <Avatar name={group.title} username={group.conversationId} size="sm" />
                <span>
                  {group.title} · {group.memberCount} عضوًا
                </span>
              </button>
            ))
          )}
        </section>
      ) : null}
    </>
  );
}
