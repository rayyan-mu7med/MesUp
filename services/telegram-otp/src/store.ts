/**
 * D1 access for the private Telegram link registry.
 *
 * Every state transition is a single conditional statement (or one D1
 * batch), so concurrent requests cannot claim, consume, or re-link the
 * same attempt twice. See migrations/0001_telegram_linking.sql.
 */

export interface ClaimedAttempt {
  tokenHash: string;
  phoneE164: string;
}

const PRUNE_AFTER_MS = 24 * 60 * 60 * 1000;

export class LinkStore {
  constructor(private readonly db: D1Database) {}

  /**
   * Insert a pending attempt only if both rate limits still allow it.
   * The counts and the insert are one statement, so parallel requests
   * cannot all pass a check-then-insert race. Returns false when limited.
   * Attempts expired for more than a day are pruned first; the rate-limit
   * window is far shorter, so pruning never resets a limit.
   */
  async createAttempt(input: {
    tokenHash: string;
    phoneE164: string;
    requesterHash: string;
    nowMs: number;
    expiresAtMs: number;
    windowStartMs: number;
    phoneLimit: number;
    requesterLimit: number;
  }): Promise<boolean> {
    await this.db
      .prepare("DELETE FROM telegram_link_attempts WHERE expires_at < ?")
      .bind(input.nowMs - PRUNE_AFTER_MS)
      .run();
    const result = await this.db
      .prepare(
        `INSERT INTO telegram_link_attempts
           (token_hash, phone_e164, requester_hash, status, created_at, expires_at)
         SELECT ?, ?, ?, 'pending', ?, ?
         WHERE (SELECT COUNT(*) FROM telegram_link_attempts
                 WHERE phone_e164 = ? AND created_at > ?) < ?
           AND (SELECT COUNT(*) FROM telegram_link_attempts
                 WHERE requester_hash = ? AND created_at > ?) < ?`,
      )
      .bind(
        input.tokenHash,
        input.phoneE164,
        input.requesterHash,
        input.nowMs,
        input.expiresAtMs,
        input.phoneE164,
        input.windowStartMs,
        input.phoneLimit,
        input.requesterHash,
        input.windowStartMs,
        input.requesterLimit,
      )
      .run();
    return result.meta.changes === 1;
  }

  /**
   * Claim a pending, unexpired attempt for one Telegram user and chat.
   * The same user claiming again is idempotent (Telegram retries updates
   * and people tap the link twice); a different user can never take over
   * a claimed attempt. On success, other pending attempts claimed by this
   * user are rejected so a later contact message is unambiguous.
   */
  async claimAttempt(input: {
    tokenHash: string;
    telegramUserId: number;
    telegramChatId: number;
    nowMs: number;
  }): Promise<boolean> {
    const result = await this.db
      .prepare(
        `UPDATE telegram_link_attempts
            SET telegram_user_id = ?, telegram_chat_id = ?,
                started_at = COALESCE(started_at, ?)
          WHERE token_hash = ? AND status = 'pending' AND expires_at > ?
            AND (telegram_user_id IS NULL
                 OR (telegram_user_id = ? AND telegram_chat_id = ?))`,
      )
      .bind(
        input.telegramUserId,
        input.telegramChatId,
        input.nowMs,
        input.tokenHash,
        input.nowMs,
        input.telegramUserId,
        input.telegramChatId,
      )
      .run();
    if (result.meta.changes !== 1) return false;
    await this.db
      .prepare(
        `UPDATE telegram_link_attempts SET status = 'rejected'
          WHERE telegram_user_id = ? AND status = 'pending' AND token_hash <> ?`,
      )
      .bind(input.telegramUserId, input.tokenHash)
      .run();
    return true;
  }

  /** The single pending, unexpired attempt this user claimed in this chat. */
  async findClaimedAttempt(input: {
    telegramUserId: number;
    telegramChatId: number;
    nowMs: number;
  }): Promise<ClaimedAttempt | null> {
    const row = await this.db
      .prepare(
        `SELECT token_hash, phone_e164 FROM telegram_link_attempts
          WHERE telegram_user_id = ? AND telegram_chat_id = ?
            AND status = 'pending' AND expires_at > ?
          ORDER BY started_at DESC LIMIT 1`,
      )
      .bind(input.telegramUserId, input.telegramChatId, input.nowMs)
      .first<{ token_hash: string; phone_e164: string }>();
    return row ? { tokenHash: row.token_hash, phoneE164: row.phone_e164 } : null;
  }

  /** Burn a pending attempt. A failed contact proof is never retryable. */
  async rejectAttempt(tokenHash: string): Promise<void> {
    await this.db
      .prepare(
        "UPDATE telegram_link_attempts SET status = 'rejected' WHERE token_hash = ? AND status = 'pending'",
      )
      .bind(tokenHash)
      .run();
  }

  /**
   * Consume the attempt and create the link in one D1 batch. The insert
   * selects from the attempt row this exact update consumed, so a stale,
   * expired, or replayed attempt inserts nothing. A phone or Telegram
   * user that is already linked violates a unique constraint and the
   * whole batch rolls back; the caller then burns the attempt. Links are
   * never transferred or overwritten.
   */
  async completeLink(input: {
    tokenHash: string;
    phoneE164: string;
    telegramUserId: number;
    telegramChatId: number;
    nowMs: number;
  }): Promise<"linked" | "conflict" | "stale"> {
    let results: D1Result[];
    try {
      results = await this.db.batch([
        this.db
          .prepare(
            `UPDATE telegram_link_attempts
                SET status = 'consumed', consumed_at = ?
              WHERE token_hash = ? AND status = 'pending' AND expires_at > ?
                AND phone_e164 = ? AND telegram_user_id = ? AND telegram_chat_id = ?`,
          )
          .bind(
            input.nowMs,
            input.tokenHash,
            input.nowMs,
            input.phoneE164,
            input.telegramUserId,
            input.telegramChatId,
          ),
        this.db
          .prepare(
            `INSERT INTO telegram_links
               (phone_e164, telegram_user_id, telegram_chat_id, contact_verified_at, created_at)
             SELECT phone_e164, telegram_user_id, telegram_chat_id, ?, ?
               FROM telegram_link_attempts
              WHERE token_hash = ? AND status = 'consumed' AND consumed_at = ?`,
          )
          .bind(input.nowMs, input.nowMs, input.tokenHash, input.nowMs),
      ]);
    } catch (error) {
      // Unique phone or Telegram user: already linked. The error text is
      // only matched against fixed words here and never logged, because a
      // provider error may contain row values. Anything else is a real
      // database failure and must surface as a retryable error upstream.
      if (error instanceof Error && /unique|constraint/i.test(error.message)) return "conflict";
      throw error;
    }
    return results[0]?.meta.changes === 1 && results[1]?.meta.changes === 1 ? "linked" : "stale";
  }

  /** Chat id for an already verified link, for OTP delivery. */
  async findChatByPhone(phoneE164: string): Promise<string | null> {
    const row = await this.db
      .prepare("SELECT telegram_chat_id FROM telegram_links WHERE phone_e164 = ?")
      .bind(phoneE164)
      .first<{ telegram_chat_id: number }>();
    return row ? String(row.telegram_chat_id) : null;
  }

  /**
   * True only when this exact phone is already linked to this exact
   * Telegram user. Used to answer a Telegram retry of an already accepted
   * contact with the same success, never to reveal links to anyone else.
   */
  async isLinkedTo(phoneE164: string, telegramUserId: number): Promise<boolean> {
    const row = await this.db
      .prepare(
        "SELECT 1 AS found FROM telegram_links WHERE phone_e164 = ? AND telegram_user_id = ?",
      )
      .bind(phoneE164, telegramUserId)
      .first<{ found: number }>();
    return row !== null;
  }
}
