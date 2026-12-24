import { describe, expect, it, vi } from "vitest";
import { BrevoEmailSender, createEmailSender } from "./brevo-sender.js";

const env = { BREVO_API_KEY: "test-key", EMAIL_FROM_ADDRESS: "hello@example.com" };

describe("BrevoEmailSender", () => {
  it("posts the message to Brevo with the key in the api-key header", async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response("{}", { status: 201 }));
    const sender = new BrevoEmailSender(env, fetchFn as unknown as typeof fetch);

    await sender.send("user@example.com", "Your code", "123456");

    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe("https://api.brevo.com/v3/smtp/email");
    expect(init.method).toBe("POST");
    expect(init.headers["api-key"]).toBe("test-key");
    expect(JSON.parse(init.body)).toEqual({
      sender: { email: "hello@example.com", name: "Unblur" },
      to: [{ email: "user@example.com" }],
      subject: "Your code",
      textContent: "123456",
    });
  });

  it("uses EMAIL_FROM_NAME when set", async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response("{}", { status: 201 }));
    const sender = new BrevoEmailSender({ ...env, EMAIL_FROM_NAME: "Unblur Team" }, fetchFn as unknown as typeof fetch);
    await sender.send("user@example.com", "s", "t");
    expect(JSON.parse(fetchFn.mock.calls[0][1].body).sender.name).toBe("Unblur Team");
  });

  it("throws with Brevo's status when the send is rejected, without the recipient", async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValue(new Response('{"code":"unauthorized","message":"sender not verified"}', { status: 400 }));
    const sender = new BrevoEmailSender(env, fetchFn as unknown as typeof fetch);
    const err = await sender.send("user@example.com", "s", "t").catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("status 400");
    expect((err as Error).message).toContain("sender not verified");
    expect((err as Error).message).not.toContain("user@example.com");
  });

  it("refuses to start without a key or a sender address", () => {
    expect(() => new BrevoEmailSender({ EMAIL_FROM_ADDRESS: "a@b.c" })).toThrow("BREVO_API_KEY");
    expect(() => new BrevoEmailSender({ BREVO_API_KEY: "k" })).toThrow("EMAIL_FROM_ADDRESS");
  });
});

describe("createEmailSender", () => {
  it("picks Brevo when a Brevo key is present and no provider is named", () => {
    expect(createEmailSender(env)).toBeInstanceOf(BrevoEmailSender);
  });

  it("honours an explicit EMAIL_PROVIDER, case-insensitively", () => {
    expect(createEmailSender({ ...env, EMAIL_PROVIDER: "Brevo" })).toBeInstanceOf(BrevoEmailSender);
  });

  it("falls back to SendGrid when there is no Brevo key", () => {
    expect(() => createEmailSender({})).toThrow("SENDGRID_API_KEY is not set");
  });

  it("rejects an unknown provider name", () => {
    expect(() => createEmailSender({ EMAIL_PROVIDER: "mailgun" })).toThrow('unknown EMAIL_PROVIDER "mailgun"');
  });
});
