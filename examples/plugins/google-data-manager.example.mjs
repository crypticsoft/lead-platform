// Google Ads conversions through the Data Manager API (events:ingest). Copy into your plugins directory.
//
// config: customerId (the Google Ads account that owns the conversion actions, 10 digits), loginCustomerId (the manager
// account you sign in to, if different), clientId, clientSecret, refreshToken (OAuth, scope
// https://www.googleapis.com/auth/datamanager), validateOnly (true: Google checks the request and records nothing).
// `actions` in the engine config maps each result to a conversion action id of type "Website (Import from clicks)".
// Set `requiresConsent` on the uploader: sending a person's data to Google needs their consent.
//
// Tested against a fake API only. Run with validateOnly: true against your account first.

const retryable = (s) => s === 408 || s === 429 || s >= 500;
const fail = (status, what) => ({ ok: false, retry: retryable(status), error: `${what} HTTP ${status}` });

async function accessToken(cfg, ctx) {
  const res = await ctx.fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", client_id: cfg.clientId, client_secret: cfg.clientSecret, refresh_token: cfg.refreshToken }).toString(),
    signal: ctx.signal,
  });
  if (res.status !== 200) return { error: fail(res.status, "token") };
  return { token: JSON.parse(await res.text()).access_token };
}

const account = (id) => ({ accountType: "GOOGLE_ADS", accountId: String(id).replace(/-/g, "") });

export default {
  type: "conversion",
  id: "google-data-manager",
  facet: { adapterId: "google-data-manager", kind: "destination", title: "Google Ads conversions (Data Manager API)", needs: [], setup: [], probes: [], scopes: ["https://www.googleapis.com/auth/datamanager"] },
  identifiers: ["gclid", "gbraid", "wbraid", "email", "phone"],
  validate: (cfg) => ["customerId", "clientId", "clientSecret", "refreshToken"].filter((k) => !cfg[k]).map((k) => `config.${k} is required`),
  async upload(c, ctx, cfg) {
    const auth = await accessToken(cfg, ctx);
    if (auth.error) return auth.error;
    // The engine hashes the address as typed. Google also wants gmail addresses without dots and "+tags", which a hash
    // cannot undo: those match on the click id or the phone instead.
    const userIdentifiers = [...(c.emailSha256 ? [{ emailAddress: c.emailSha256 }] : []), ...(c.phoneSha256 ? [{ phoneNumber: c.phoneSha256 }] : [])];
    const { gclid, gbraid, wbraid } = c.clickIds;
    const body = {
      destinations: [{ operatingAccount: account(cfg.customerId), loginAccount: account(cfg.loginCustomerId ?? cfg.customerId), productDestinationId: String(c.action) }],
      encoding: "HEX",
      // The engine only gets here for leads that passed `requiresConsent`.
      consent: { adUserData: "CONSENT_GRANTED", adPersonalization: "CONSENT_GRANTED" },
      events: [{
        transactionId: c.eventId,
        eventTimestamp: c.at,
        eventSource: "WEB",
        ...(gclid || gbraid || wbraid ? { adIdentifiers: { ...(gclid ? { gclid } : {}), ...(gbraid ? { gbraid } : {}), ...(wbraid ? { wbraid } : {}) } } : {}),
        ...(userIdentifiers.length ? { userData: { userIdentifiers } } : {}),
        ...(c.valueCents === undefined ? {} : { conversionValue: c.valueCents / 100, currency: c.currency }),
      }],
      ...(cfg.validateOnly ? { validateOnly: true } : {}),
    };
    const res = await ctx.fetch("https://datamanager.googleapis.com/v1/events:ingest", {
      method: "POST",
      headers: { authorization: `Bearer ${auth.token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: ctx.signal,
    });
    if (res.status !== 200) return fail(res.status, "events:ingest");
    const requestId = JSON.parse((await res.text()) || "{}").requestId;
    return { ok: true, ...(requestId ? { remoteId: requestId } : {}) };
  },
};
