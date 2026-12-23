import { CLICK_IDS, FacetSchema, type ConversionAdapter } from "@lead-platform/contracts";

/** Writes nothing anywhere: for trying the loop before an ad account is connected. */
export const logConversion: ConversionAdapter = {
  id: "log",
  facet: FacetSchema.parse({ adapterId: "log", kind: "destination", title: "Log conversions" }),
  identifiers: [...CLICK_IDS, "email", "phone"],
  async upload() {
    return { ok: true };
  },
};
