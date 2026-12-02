import { Injectable, Logger } from '@nestjs/common';

export interface OutgoingMail { to: string; subject: string; text: string; category?: string }
export interface MailResult { ok: boolean; providerId?: string; error?: string }
export interface MailTransport { readonly name: string; send(m: OutgoingMail): Promise<MailResult> }

/**
 * Mailtrap's email sending API (https://send.api.mailtrap.io/api/send). For a Mailtrap sandbox inbox set
 * MAILTRAP_API_URL to https://sandbox.api.mailtrap.io/api/send/<inbox id>. Only the HTTPS API is used, so no SMTP port is needed.
 */
export class MailtrapTransport implements MailTransport {
  readonly name = 'mailtrap';
  constructor(private readonly token: string, private readonly from: { email: string; name: string }, private readonly url = 'https://send.api.mailtrap.io/api/send') {}

  async send(m: OutgoingMail): Promise<MailResult> {
    try {
      const res = await fetch(this.url, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ from: this.from, to: [{ email: m.to }], subject: m.subject, text: m.text, category: m.category ?? 'FinTrack credit control' }),
        signal: AbortSignal.timeout(15_000),
      });
      const body = (await res.json().catch(() => ({}))) as { success?: boolean; message_ids?: string[]; errors?: string[] };
      if (!res.ok || body.success === false) return { ok: false, error: `Mailtrap ${res.status}: ${(body.errors ?? []).join('; ') || res.statusText}` };
      return { ok: true, providerId: body.message_ids?.[0] };
    } catch (e) {
      return { ok: false, error: `Mailtrap unreachable: ${(e as Error).message}` };
    }
  }
}

/** Keeps messages in memory (tests and demos). */
export class MemoryTransport implements MailTransport {
  readonly name = 'memory';
  readonly sent: OutgoingMail[] = [];
  failNext = false;
  async send(m: OutgoingMail): Promise<MailResult> {
    if (this.failNext) {
      this.failNext = false;
      return { ok: false, error: 'Simulated failure' };
    }
    this.sent.push(m);
    return { ok: true, providerId: `mem-${this.sent.length}` };
  }
}

/**
 * Outgoing email. MAIL_TRANSPORT selects mailtrap (needs MAILTRAP_API_TOKEN and MAIL_FROM) or memory; with neither
 * configured, email is off and letters are printed instead.
 */
@Injectable()
export class MailerService {
  private readonly log = new Logger(MailerService.name);
  private transport: MailTransport | null;

  constructor() {
    const kind = process.env.MAIL_TRANSPORT ?? (process.env.MAILTRAP_API_TOKEN ? 'mailtrap' : 'none');
    if (kind === 'memory') this.transport = new MemoryTransport();
    else if (kind === 'mailtrap' && process.env.MAILTRAP_API_TOKEN && process.env.MAIL_FROM) {
      this.transport = new MailtrapTransport(process.env.MAILTRAP_API_TOKEN, { email: process.env.MAIL_FROM, name: process.env.MAIL_FROM_NAME ?? 'FinTrack Credit Control' }, process.env.MAILTRAP_API_URL || undefined);
    } else {
      if (kind === 'mailtrap') this.log.warn('MAIL_TRANSPORT=mailtrap needs MAILTRAP_API_TOKEN and MAIL_FROM; email is off');
      this.transport = null;
    }
  }

  get enabled() {
    return !!this.transport;
  }

  get transportName() {
    return this.transport?.name ?? 'none';
  }

  /** For tests: swap the transport. */
  use(t: MailTransport | null) {
    this.transport = t;
  }

  send(m: OutgoingMail): Promise<MailResult> {
    if (!this.transport) return Promise.resolve({ ok: false, error: 'Email is not configured (MAIL_TRANSPORT / MAILTRAP_API_TOKEN, MAIL_FROM)' });
    return this.transport.send(m);
  }
}
