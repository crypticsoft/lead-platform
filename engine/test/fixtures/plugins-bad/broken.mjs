import { defineDestination } from "@lead-platform/adapters";
export default defineDestination({
  id: "broken",
  facet: { adapterId: "broken", kind: "destination", title: "Broken", needs: [], scopes: [], costMicroUsd: 0, dataSources: [], setup: [{ id: "s", summary: "x", probe: "ghost" }], probes: [{ id: "ping", summary: "x", effect: "read" }] },
  map: (l) => l,
  deliver: async () => ({ ok: true }),
});
