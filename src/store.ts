/**
 * The bot's own small database: which Teams chat belongs to which GLPI ticket.
 *
 * Holds IDs only: no message text and no names (some users are students).
 * Uses Node's built-in SQLite (node:sqlite), so there is nothing native to build.
 */
import { DatabaseSync } from 'node:sqlite';

export interface ConversationRow {
  conversationId: string;
  aadObjectId: string;
  glpiUserId: number;
  ticketId: number | null;
}

const SEEN_DAYS = 30;

export class Store {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS conversations (
        conversation_id TEXT PRIMARY KEY,
        aad_object_id   TEXT NOT NULL,
        glpi_user_id    INTEGER NOT NULL,
        ticket_id       INTEGER,
        updated_at      INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tickets (
        ticket_id       INTEGER PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        created_at      INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS seen (
        event_key TEXT PRIMARY KEY,
        seen_at   INTEGER NOT NULL
      );
    `);
  }

  getConversation(conversationId: string): ConversationRow | null {
    const row = this.db
      .prepare('SELECT conversation_id, aad_object_id, glpi_user_id, ticket_id FROM conversations WHERE conversation_id = ?')
      .get(conversationId) as
      | { conversation_id: string; aad_object_id: string; glpi_user_id: number; ticket_id: number | null }
      | undefined;

    return row
      ? {
          conversationId: row.conversation_id,
          aadObjectId: row.aad_object_id,
          glpiUserId: Number(row.glpi_user_id),
          ticketId: row.ticket_id === null ? null : Number(row.ticket_id),
        }
      : null;
  }

  /** Links a new ticket to the chat and makes it the chat's current ticket. */
  linkTicket(conversationId: string, aadObjectId: string, glpiUserId: number, ticketId: number, now = Date.now()): void {
    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(
          `INSERT INTO conversations (conversation_id, aad_object_id, glpi_user_id, ticket_id, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(conversation_id) DO UPDATE SET
             aad_object_id = excluded.aad_object_id, glpi_user_id = excluded.glpi_user_id,
             ticket_id = excluded.ticket_id, updated_at = excluded.updated_at`,
        )
        .run(conversationId, aadObjectId, glpiUserId, ticketId, now);
      this.db
        .prepare('INSERT OR REPLACE INTO tickets (ticket_id, conversation_id, created_at) VALUES (?, ?, ?)')
        .run(ticketId, conversationId, now);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /** "new": the next message starts a fresh ticket. Old tickets still post replies to this chat. */
  clearCurrentTicket(conversationId: string, now = Date.now()): void {
    this.db.prepare('UPDATE conversations SET ticket_id = NULL, updated_at = ? WHERE conversation_id = ?').run(now, conversationId);
  }

  conversationForTicket(ticketId: number): string | null {
    const row = this.db.prepare('SELECT conversation_id FROM tickets WHERE ticket_id = ?').get(ticketId) as
      | { conversation_id: string }
      | undefined;
    return row?.conversation_id ?? null;
  }

  hasSeen(eventKey: string): boolean {
    return this.db.prepare('SELECT 1 FROM seen WHERE event_key = ?').get(eventKey) !== undefined;
  }

  markSeen(eventKey: string, now = Date.now()): void {
    this.db.prepare('INSERT OR IGNORE INTO seen (event_key, seen_at) VALUES (?, ?)').run(eventKey, now);
  }

  pruneSeen(now = Date.now()): number {
    const result = this.db.prepare('DELETE FROM seen WHERE seen_at < ?').run(now - SEEN_DAYS * 86_400_000);
    return Number(result.changes);
  }

  close(): void {
    this.db.close();
  }
}
