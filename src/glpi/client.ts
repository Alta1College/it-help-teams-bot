/**
 * Small client for GLPI's high-level REST API (/api.php, v2).
 *
 * Authentication: OAuth password grant with a dedicated GLPI service user. GLPI only allows
 * the client_credentials grant for the "inventory" scope, so a real (service) user is needed
 * for the "api" scope. See docs/15-teams-bot-design.md.
 *
 * Routes and field names were read from the GLPI 12 source (ITILController,
 * AdministrationController). Anything marked VERIFY must be checked against
 * /api.php/doc on the test server before go-live.
 */
import { textToHtml } from './html.js';

export interface GlpiConfig {
  baseUrl: string; // e.g. https://glpi.example.org (no trailing /api.php)
  clientId: string;
  clientSecret: string;
  username: string;
  password: string;
  /** Optional: GLPI entity ID to work in (GLPI-Entity header). */
  entityId?: number;
  /** Optional: GLPI request source ("Request type") ID for tickets from Teams. */
  requestTypeId?: number;
}

export interface GlpiUser {
  id: number;
  username: string;
}

export interface GlpiTicket {
  id: number;
  name: string;
  status: number;
}

export class GlpiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

type FetchFn = typeof fetch;

/** GLPI ticket statuses (Ticket::INCOMING ... Ticket::CLOSED). */
export const TICKET_STATUS = { NEW: 1, ASSIGNED: 2, PLANNED: 3, WAITING: 4, SOLVED: 5, CLOSED: 6 } as const;

/** Escapes a value for an RSQL filter (GLPI's "filter" query parameter). */
export function rsqlQuote(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export class GlpiClient {
  private token: { value: string; expires: number } | null = null;
  private readonly api: string;

  constructor(
    private readonly config: GlpiConfig,
    private readonly fetchFn: FetchFn = fetch,
    private readonly now: () => number = Date.now,
  ) {
    this.api = config.baseUrl.replace(/\/+$/, '') + '/api.php';
  }

  /** The service user's own GLPI user ID, used to skip the bot's own follow-ups. */
  async whoAmI(): Promise<GlpiUser> {
    const session = await this.request<{ user_id?: number; id?: number; username?: string; name?: string }>('GET', '/v2/Session');
    // VERIFY: /Session returns the logged-in user's id; field name may differ by API version.
    return { id: Number(session.user_id ?? session.id ?? 0), username: String(session.username ?? session.name ?? '') };
  }

  /** Finds an active GLPI user by login (entrasync creates logins from the Entra UPN). */
  async findUserByLogin(login: string): Promise<GlpiUser | null> {
    const filter = `username==${rsqlQuote(login)};is_active==true`;
    const users = await this.request<Array<{ id: number; username: string }>>(
      'GET',
      `/v2/Administration/User?filter=${encodeURIComponent(filter)}&limit=2`,
    );
    return users.length === 1 && users[0] ? { id: users[0].id, username: users[0].username } : null;
  }

  async createTicket(title: string, description: string, requesterId: number): Promise<number> {
    const input: Record<string, unknown> = {
      name: title,
      content: textToHtml(description),
    };
    if (this.config.requestTypeId) {
      input.request_type = this.config.requestTypeId; // VERIFY: dropdown fields accept a plain ID on create
    }
    const created = await this.request<{ id: number }>('POST', '/v2/Assistance/Ticket', input);
    const ticketId = Number(created.id);

    // The HL API ticket schema has no writable requester field, so add the requester as a
    // team member, then remove the service user if GLPI made it the default requester.
    // Needs the service user's profile to allow assigning (Ticket::canAssign()).
    await this.request('POST', `/v2/Assistance/Ticket/${ticketId}/TeamMember`, {
      type: 'User',
      id: requesterId,
      role: 'requester',
    });
    await this.removeServiceRequester(ticketId, requesterId);

    return ticketId;
  }

  private async removeServiceRequester(ticketId: number, requesterId: number): Promise<void> {
    const me = await this.whoAmI();
    if (me.id === 0 || me.id === requesterId) {
      return;
    }
    try {
      // VERIFY: route and body for removing a team member on the test server.
      await this.request('DELETE', `/v2/Assistance/Ticket/${ticketId}/TeamMember`, {
        type: 'User',
        id: me.id,
        role: 'requester',
      });
    } catch (e) {
      if (!(e instanceof GlpiError && e.status === 404)) {
        throw e;
      }
    }
  }

  /**
   * Adds the Teams user's message as a public follow-up written in their name.
   * ITILFollowup only defaults users_id to the logged-in user when none is given, so the
   * "user" field makes it appear as the requester's own reply.
   */
  async addFollowup(ticketId: number, text: string, authorId: number): Promise<number> {
    const created = await this.request<{ id: number }>('POST', `/v2/Assistance/Ticket/${ticketId}/Timeline/Followup`, {
      content: textToHtml(text),
      is_private: false,
      user: authorId, // VERIFY: accepted on create (else the follow-up shows the service user as author)
    });
    return Number(created.id);
  }

  async getTicket(ticketId: number): Promise<GlpiTicket> {
    const t = await this.request<{ id: number; name: string; status: number | { id: number } }>(
      'GET',
      `/v2/Assistance/Ticket/${ticketId}`,
    );
    const status = typeof t.status === 'object' && t.status !== null ? t.status.id : t.status;
    return { id: Number(t.id), name: String(t.name ?? ''), status: Number(status) };
  }

  ticketUrl(ticketId: number): string {
    return `${this.config.baseUrl.replace(/\/+$/, '')}/front/ticket.form.php?id=${ticketId}`;
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expires > this.now() + 60_000) {
      return this.token.value;
    }
    const response = await this.fetchFn(`${this.api}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'password',
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
        username: this.config.username,
        password: this.config.password,
        scope: 'api',
      }),
    });
    if (!response.ok) {
      throw new GlpiError(`GLPI token request failed (HTTP ${response.status})`, response.status);
    }
    const json = (await response.json()) as { access_token?: string; expires_in?: number };
    if (!json.access_token) {
      throw new GlpiError('GLPI token response had no access_token', 500);
    }
    this.token = { value: json.access_token, expires: this.now() + (json.expires_in ?? 3600) * 1000 };

    return this.token.value;
  }

  private async request<T = unknown>(method: string, path: string, body?: unknown, retry = true): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${await this.accessToken()}`,
      Accept: 'application/json',
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (this.config.entityId !== undefined) {
      headers['GLPI-Entity'] = String(this.config.entityId);
      headers['GLPI-Entity-Recursive'] = 'true';
    }

    const response = await this.fetchFn(this.api + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    if (response.status === 401 && retry) {
      this.token = null; // token revoked or expired early: get a new one once
      return this.request<T>(method, path, body, false);
    }
    if (!response.ok) {
      // Don't include the response body: it can echo ticket content.
      throw new GlpiError(`GLPI ${method} ${path.split('?')[0]} failed (HTTP ${response.status})`, response.status);
    }
    if (response.status === 204) {
      return undefined as T;
    }
    const text = await response.text();
    return (text === '' ? undefined : JSON.parse(text)) as T;
  }
}
