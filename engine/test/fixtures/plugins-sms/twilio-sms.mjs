import { createHmac, timingSafeEqual } from "node:crypto";
import { defineMessaging } from "@lead-platform/adapters";

// The SMS plugin contract, with Twilio as the carrier. Ported from lgas plugins/lgas-twilio (signature, inbound parse,
// TwiML reply) plus the outbound Messages call. The engine owns consent, suppression, quiet hours and once-per-step;
// this file only sends one text, and verifies and parses the carrier's inbound webhook.
//
//   messaging:
//     adapter: twilio
//     config: { accountSid: ${TWILIO_ACCOUNT_SID}, authToken: ${TWILIO_AUTH_TOKEN} }
//     from: "+16235550100"
//     webhookSecret: ${TWILIO_AUTH_TOKEN}      # signs inbound webhooks (Twilio signs with the account auth token)
//     publicBaseUrl: https://leads.example.com # the URL Twilio calls: set the number's Messaging URL to
//                                              #   <publicBaseUrl>/v1/webhooks/sms/inbound
//     numbers: { "+16235550100": <tenant uuid> }

/** base64(HMAC-SHA1(token, url + each param's key and value, params sorted by key)). */
export function twilioSignature(authToken, url, params) {
  const data = url + [...params].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => k + v).join("");
  return createHmac("sha1", authToken).update(data).digest("base64");
}

const xml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export default defineMessaging({
  id: "twilio",
  facet: {
    adapterId: "twilio", kind: "messaging", title: "Twilio SMS",
    needs: [{ id: "accountSid", summary: "Account SID", secret: false }, { id: "authToken", summary: "Auth token (also signs inbound webhooks)", secret: true }, { id: "from", summary: "A Twilio number that can send texts (10DLC registered)", secret: false }],
    scopes: [], costMicroUsd: 8000, dataSources: [],
    setup: [{ id: "credentials", summary: "Check the account SID and token", probe: "account" }],
    probes: [{ id: "account", summary: "GET the account with the credentials", effect: "read" }],
  },
  channels: ["sms"],
  validate: (cfg) => [...(cfg.accountSid ? [] : ["accountSid is required"]), ...(cfg.authToken ? [] : ["authToken is required"])],
  async send(n, ctx, cfg) {
    const to = n.contact.phone;
    if (!to || !n.text || !n.from) return { status: "failed", retryable: false, error: "twilio_missing_fields" };
    const body = new URLSearchParams({ To: to, From: n.from, Body: n.text }).toString();
    let res;
    try {
      res = await ctx.fetch(`https://api.twilio.com/2010-04-01/Accounts/${cfg.accountSid}/Messages.json`, {
        method: "POST", body, ...(ctx.signal ? { signal: ctx.signal } : {}),
        headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${Buffer.from(`${cfg.accountSid}:${cfg.authToken}`).toString("base64")}` },
      });
    } catch (e) {
      return { status: "failed", retryable: true, error: e?.name === "TimeoutError" ? "timeout" : "twilio_network" };
    }
    const text = await res.text();
    let json = {};
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    if (res.status >= 200 && res.status < 300) return { status: "sent", providerMessageId: json.sid };
    // 21610: the person texted STOP to Twilio itself; it keeps refusing until they text START. Not retryable.
    return { status: "failed", retryable: res.status === 429 || res.status === 408 || res.status >= 500, error: json.code ? `twilio_${json.code}` : `twilio_${res.status}` };
  },
  inbound: {
    verify(req, secret) {
      const given = req.headers["x-twilio-signature"];
      if (!given) return undefined;
      const params = [...new URLSearchParams(req.rawBody).entries()];
      const want = Buffer.from(twilioSignature(secret, req.url, params));
      const got = Buffer.from(given);
      return got.length === want.length && timingSafeEqual(got, want) ? Object.fromEntries(params) : undefined;
    },
    parse(form) {
      if (!form.MessageSid || !form.To || !form.From) throw new Error("MessageSid, To and From are required");
      return { messageId: form.MessageSid, to: form.To, from: form.From, body: form.Body ?? "" };
    },
    reply(text) {
      const empty = '<?xml version="1.0" encoding="UTF-8"?><Response></Response>';
      return { contentType: "text/xml", body: text ? `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${xml(text)}</Message></Response>` : empty };
    },
  },
});
