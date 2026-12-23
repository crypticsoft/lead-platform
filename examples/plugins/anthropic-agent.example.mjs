/**
 * An agent adapter runs the model behind the SMS reply agent. This one uses the Claude Messages API over the engine's
 * `fetch`, so it needs no dependency. To use it, copy it into your `plugins/` directory and add:
 *   agent: { adapter: claude, config: { apiKey: "${ANTHROPIC_API_KEY}" } }
 * The lead's texts (phone numbers and emails masked) are sent to the provider.
 */
const URL = "https://api.anthropic.com/v1/messages";

export default {
  type: "agent",
  id: "claude",
  facet: { adapterId: "claude", kind: "agent", title: "Claude answers inbound texts", needs: [], scopes: [], setup: [], probes: [], costMicroUsd: 0, dataSources: [] },
  validate: (cfg) => (cfg.apiKey ? [] : ["config.apiKey is required"]),
  async respond({ system, prompt, tools, maxSteps }, { fetch, signal }, cfg) {
    const messages = [{ role: "user", content: prompt }];
    for (let step = 0; step < maxSteps; step++) {
      const res = await fetch(URL, {
        method: "POST",
        signal,
        headers: { "content-type": "application/json", "x-api-key": cfg.apiKey, "anthropic-version": "2026-10-21", "anthropic-beta": "server-side-fallback-2026-07-01" },
        body: JSON.stringify({
          model: cfg.model ?? "claude-opus-5-6",
          max_tokens: 16000,
          output_config: { effort: cfg.effort ?? "medium" },
          fallbacks: "default", // a declined request is retried on another model inside the same call
          system,
          tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema })),
          messages,
        }),
      });
      // Any HTTP failure throws: the engine retries the run, then hands the lead to a person.
      if (res.status !== 200) throw new Error(`messages api: HTTP ${res.status}`);
      const body = JSON.parse(await res.text());
      if (body.stop_reason === "tool_use") {
        // The assistant turn goes back exactly as received: thinking blocks must not be edited or dropped.
        messages.push({ role: "assistant", content: body.content });
        const results = [];
        for (const b of body.content.filter((b) => b.type === "tool_use")) {
          const tool = tools.find((t) => t.name === b.name);
          results.push({ type: "tool_result", tool_use_id: b.id, content: JSON.stringify(tool ? await tool.run(b.input) : { error: "unknown_tool" }), ...(tool ? {} : { is_error: true }) });
        }
        messages.push({ role: "user", content: results });
        continue;
      }
      // A refusal or a truncated answer is not something to text to a customer.
      if (body.stop_reason !== "end_turn") return { text: null };
      return { text: body.content.filter((b) => b.type === "text").map((b) => b.text).join("").trim() || null };
    }
    return { text: null, stepsExhausted: true };
  },
};
