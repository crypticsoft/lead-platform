export * from "./types.js";
export * from "./define.js";
export * from "./lib/util.js";
export * from "./delivery/core.js";
export * from "./delivery/signing.js";
export * from "./sources/index.js";
export * from "./destinations/webhook.js";
export * from "./destinations/log.js";
export * from "./destinations/mock.js";
export * from "./messaging/log.js";
export * from "./messaging/mock.js";
export * from "./enrichment.js";
export * from "./conversions.js";
import { logConversion } from "./conversions.js";
/** The conversion uploaders that ship in the box. Ad platforms are plugins; see examples/plugins. */
export const BUILTIN_CONVERSIONS: AdapterDefinition[] = [{ type: "conversion" as const, ...logConversion } as unknown as AdapterDefinition];

import type { AdapterDefinition } from "@lead-platform/contracts";
import { webhookDestination } from "./destinations/webhook.js";
import { logDestination } from "./destinations/log.js";
import { mockDestination } from "./destinations/mock.js";
/** The destinations that ship in the box. Agents add more through plugins; nothing else is built in. */
export const BUILTIN_DESTINATIONS: AdapterDefinition[] = [webhookDestination, logDestination, mockDestination].map((d) => ({ type: "destination" as const, ...d }) as unknown as AdapterDefinition);
import { logMessaging } from "./messaging/log.js";
import { mockMessaging } from "./messaging/mock.js";
/** The messaging adapters that ship in the box. A carrier (Twilio and others) is a plugin; see examples/plugins. */
export const BUILTIN_MESSAGING: AdapterDefinition[] = [logMessaging, mockMessaging].map((m) => ({ type: "messaging" as const, ...m }) as unknown as AdapterDefinition);
