/**
 * A lookup adapter answers one declared check about one value. This one checks MX records with Node's resolver.
 * To use it, copy it into your `plugins/` directory and add:  lookups: { email_mx: { adapter: dns-mx } }
 */
import { resolveMx } from "node:dns/promises";

export default {
  type: "lookup",
  id: "dns-mx",
  facet: { adapterId: "dns-mx", kind: "lookup", title: "Does the email domain accept mail", needs: [], scopes: [], setup: [], probes: [], costMicroUsd: 0, dataSources: [] },
  checks: ["email_mx"],
  async lookup(_check, domain) {
    try {
      const records = await resolveMx(domain);
      // A single "." exchange is the RFC 7505 way of saying "no mail here".
      return records.some((r) => r.exchange && r.exchange !== ".") ? "pass" : "fail";
    } catch (e) {
      // Only a definite "no such domain / no record" is a fail; a DNS outage is unknown.
      return e.code === "ENOTFOUND" || e.code === "ENODATA" ? "fail" : "unknown";
    }
  },
};
