/**
 * What the bot does with one Teams message. No Teams SDK code here, so it is unit tested
 * with a fake GLPI client and an in-memory store.
 */
import { GlpiError, TICKET_STATUS, type GlpiTicket, type GlpiUser } from './glpi/client.js';
import type { Store } from './store.js';

export type LoginFormat = 'upn' | 'upn_local';

/** Same rule as entrasync's UserMapper::login(). */
export function loginFromUpn(upn: string, format: LoginFormat): string {
  const clean = upn.trim();
  if (format === 'upn_local' && clean.includes('@')) {
    return clean.slice(0, clean.lastIndexOf('@'));
  }
  return clean;
}

const TITLE_MAX = 80;

/** Ticket title: the first line of the message, cut at a word near 80 characters. */
export function titleFrom(text: string): string {
  const first = (text.split(/\r?\n/).find((l) => l.trim() !== '') ?? '').trim().replace(/\s+/g, ' ');
  if (first.length <= TITLE_MAX) {
    return first;
  }
  const cut = first.slice(0, TITLE_MAX - 1);
  const space = cut.lastIndexOf(' ');
  return (space > TITLE_MAX / 2 ? cut.slice(0, space) : cut).trimEnd() + '…';
}

export interface GlpiPort {
  findUserByLogin(login: string): Promise<GlpiUser | null>;
  createTicket(title: string, description: string, requesterId: number): Promise<number>;
  addFollowup(ticketId: number, text: string, authorId: number): Promise<number>;
  getTicket(ticketId: number): Promise<GlpiTicket>;
}

export interface IncomingMessage {
  conversationId: string;
  aadObjectId: string;
  /** Looked up from Teams only when needed (it costs an API call). */
  getUpn: () => Promise<string | null>;
  text: string;
}

export type Outcome =
  | { kind: 'created'; ticketId: number }
  | { kind: 'added'; ticketId: number }
  | { kind: 'new_started' }
  | { kind: 'help' }
  | { kind: 'empty' }
  | { kind: 'no_account' }
  | { kind: 'error' };

export class ConversationHandler {
  constructor(
    private readonly glpi: GlpiPort,
    private readonly store: Store,
    private readonly loginFormat: LoginFormat,
    private readonly log: (message: string) => void = () => {},
  ) {}

  async handle(message: IncomingMessage): Promise<Outcome> {
    const text = message.text.trim();
    const command = text.toLowerCase().replace(/[.!]+$/, '');

    if (command === 'help' || command === '?') {
      return { kind: 'help' };
    }
    if (command === 'new' || command === 'new ticket') {
      this.store.clearCurrentTicket(message.conversationId);
      return { kind: 'new_started' };
    }
    if (text === '') {
      return { kind: 'empty' };
    }

    try {
      const known = this.store.getConversation(message.conversationId);
      // Same person as before (1:1 chats only): reuse the GLPI user ID, skip the lookups.
      let userId = known && known.aadObjectId === message.aadObjectId ? known.glpiUserId : 0;
      if (userId === 0) {
        const upn = await message.getUpn();
        const user = upn ? await this.glpi.findUserByLogin(loginFromUpn(upn, this.loginFormat)) : null;
        if (!user) {
          this.log('no GLPI user for this Teams user');
          return { kind: 'no_account' };
        }
        userId = user.id;
      }

      const current = known?.ticketId ?? null;
      if (current !== null && known?.aadObjectId === message.aadObjectId && (await this.stillOpen(current))) {
        const followupId = await this.glpi.addFollowup(current, text, userId);
        // The follow-up's author is the requester, so the webhook can't tell it came from
        // Teams: remember its ID so it is not echoed back into this chat.
        this.store.markSeen(`followup:${followupId}`);
        return { kind: 'added', ticketId: current };
      }

      const ticketId = await this.glpi.createTicket(titleFrom(text), text, userId);
      this.store.linkTicket(message.conversationId, message.aadObjectId, userId, ticketId);
      this.log(`created ticket ${ticketId}`);
      return { kind: 'created', ticketId };
    } catch (e) {
      // IDs and status codes only: never the message text.
      this.log(`GLPI call failed: ${e instanceof GlpiError ? `HTTP ${e.status}` : (e as Error).name}`);
      return { kind: 'error' };
    }
  }

  /** Open or solved tickets take follow-ups; closed (or deleted) ones start a new ticket. */
  private async stillOpen(ticketId: number): Promise<boolean> {
    try {
      const ticket = await this.glpi.getTicket(ticketId);
      return ticket.status > 0 && ticket.status < TICKET_STATUS.CLOSED;
    } catch (e) {
      if (e instanceof GlpiError && (e.status === 404 || e.status === 403)) {
        return false;
      }
      throw e;
    }
  }
}
