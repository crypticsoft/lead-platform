// Meta Conversions API. Copy into your plugins directory.
//
// config: pixelId (dataset id), accessToken (system user), graphVersion (default v27.0), actionSource (default "other"),
// testEventCode (events show in Events Manager's test view). `actions` in the engine config maps each result to a Meta
// event name, such as qualified: QualifiedLead. Set `requiresConsent` on the uploader.
// Meta refuses an event that happened more than 7 days ago: a result recorded that late is reported as failed, not sent.
//
// Tested against a fake API only. Run with testEventCode against your dataset first.

export default {
  type: "conversion",
  id: "meta-capi",
  facet: { adapterId: "meta-capi", kind: "destination", title: "Meta Conversions API", needs: [], setup: [], probes: [], scopes: [] },
  identifiers: ["fbclid", "email", "phone"],
  validate: (cfg) => ["pixelId", "accessToken"].filter((k) => !cfg[k]).map((k) => `config.${k} is required`),
  async upload(c, ctx, cfg) {
    if (ctx.now() - Date.parse(c.at) > 7 * 86_400_000) return { ok: false, retry: false, error: "older than Meta's 7 day limit" };
    const user_data = {
      ...(c.emailSha256 ? { em: [c.emailSha256] } : {}),
      ...(c.phoneDigitsSha256 ? { ph: [c.phoneDigitsSha256] } : {}),
      ...(c.clickIds.fbclid ? { fbc: `fb.1.${Date.parse(c.clickAt ?? c.receivedAt)}.${c.clickIds.fbclid}` } : {}),
    };
    const body = {
      data: [{
        event_name: c.action,
        event_time: Math.floor(Date.parse(c.at) / 1000),
        event_id: c.eventId,
        action_source: cfg.actionSource ?? "other",
        user_data,
        ...(c.valueCents === undefined ? {} : { custom_data: { value: c.valueCents / 100, currency: c.currency } }),
      }],
      ...(cfg.testEventCode ? { test_event_code: cfg.testEventCode } : {}),
      access_token: cfg.accessToken,
    };
    const res = await ctx.fetch(`https://graph.facebook.com/${cfg.graphVersion ?? "v27.0"}/${encodeURIComponent(cfg.pixelId)}/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: ctx.signal,
    });
    if (res.status === 200) return { ok: true };
    return { ok: false, retry: res.status === 408 || res.status === 429 || res.status >= 500, error: `events HTTP ${res.status}` };
  },
};
