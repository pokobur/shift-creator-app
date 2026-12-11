// メール送信（UD-03: Resend API による実送信）

export interface MailSendInput {
  apiKey: string;
  from: string;
  to: string;
  subject: string;
  text: string;
}

export type MailSendOutcome =
  | { ok: true; id?: string }
  | { ok: false; error: string };

export interface Mailer {
  send(input: MailSendInput): Promise<MailSendOutcome>;
}

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<{ ok: boolean; status: number; json(): Promise<any>; text(): Promise<string> }>;

export class ResendMailer implements Mailer {
  private fetchImpl: FetchLike;

  constructor(fetchImpl: FetchLike = fetch as unknown as FetchLike) {
    this.fetchImpl = fetchImpl;
  }

  async send(input: MailSendInput): Promise<MailSendOutcome> {
    try {
      const res = await this.fetchImpl('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${input.apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          from: input.from,
          to: [input.to],
          subject: input.subject,
          text: input.text,
        }),
      });
      if (!res.ok) {
        const bodyText = await res.text().catch(() => '');
        return { ok: false, error: `Resend API error (${res.status}): ${bodyText || '送信に失敗しました'}` };
      }
      const json = await res.json().catch(() => null);
      return { ok: true, id: json?.id };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }
}
