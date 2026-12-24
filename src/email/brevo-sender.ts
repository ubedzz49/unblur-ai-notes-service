import { EmailSender } from "./sender.js";
import { SendgridEmailSender } from "./sendgrid-sender.js";

const BREVO_SEND_URL = "https://api.brevo.com/v3/smtp/email";

// Brevo's transactional email API, called directly with fetch (no SDK needed for one call).
// The sender address must be verified in the Brevo account first, or Brevo rejects the send.
export class BrevoEmailSender implements EmailSender {
  private readonly apiKey: string;
  private readonly fromEmail: string;
  private readonly fromName: string;

  constructor(
    env: NodeJS.ProcessEnv = process.env,
    private readonly fetchFn: typeof fetch = fetch,
  ) {
    const apiKey = env.BREVO_API_KEY;
    const fromEmail = env.EMAIL_FROM_ADDRESS;
    if (!apiKey) throw new Error("BREVO_API_KEY is not set");
    if (!fromEmail) throw new Error("EMAIL_FROM_ADDRESS is not set");
    this.apiKey = apiKey;
    this.fromEmail = fromEmail;
    this.fromName = env.EMAIL_FROM_NAME || "Unblur";
  }

  async send(to: string, subject: string, text: string): Promise<void> {
    const res = await this.fetchFn(BREVO_SEND_URL, {
      method: "POST",
      headers: {
        "api-key": this.apiKey,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        sender: { email: this.fromEmail, name: this.fromName },
        to: [{ email: to }],
        subject,
        textContent: text,
      }),
    });

    if (!res.ok) {
      // Brevo's error body names the problem (unverified sender, bad key, quota) and never
      // echoes the key back, so it is safe to include. The recipient address is left out.
      const body = await res.text().catch(() => "");
      throw new Error(`brevo send failed with status ${res.status}: ${body.slice(0, 300)}`);
    }
  }
}

// Picks the provider from EMAIL_PROVIDER ("brevo" or "sendgrid"). When unset it uses Brevo if
// a Brevo key is present and SendGrid otherwise, so an existing SendGrid setup keeps working.
export function createEmailSender(env: NodeJS.ProcessEnv = process.env): EmailSender {
  const provider = (env.EMAIL_PROVIDER || (env.BREVO_API_KEY ? "brevo" : "sendgrid")).toLowerCase();
  if (provider === "brevo") return new BrevoEmailSender(env);
  if (provider === "sendgrid") return new SendgridEmailSender();
  throw new Error(`unknown EMAIL_PROVIDER "${provider}" (expected brevo or sendgrid)`);
}
