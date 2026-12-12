import assert from "node:assert/strict";
import { test } from "vitest";

test("lean context is opt-in and only enabled by an explicit true", async () => {
	const { shouldUseLeanContext } = await import("../dist/agent/pi.js");
	assert.equal(shouldUseLeanContext({}), false);
	assert.equal(shouldUseLeanContext({ leanContext: false }), false);
	assert.equal(shouldUseLeanContext({ leanContext: "true" }), false);
	assert.equal(shouldUseLeanContext({ leanContext: true }), true);
});

test("lean tool sections keep only call-shaping guidance", async () => {
	const { buildActiveToolSections } = await import("../dist/agent/pi.js");
	const tools = ["ask_user", "bash", "read", "grep", "tool_search", "memory_search", "session_read", "swarm", "browser", "calendar"];
	const full = buildActiveToolSections(tools, {});
	const lean = buildActiveToolSections(tools, { lean: true });
	assert.ok(lean.capabilities.length > 0);
	assert.ok(lean.capabilities.length < full.capabilities.length / 2, `${lean.capabilities.length} vs ${full.capabilities.length}`);
	// Capabilities that only explain what a tool does are dropped; call-shaping ones stay.
	assert.ok(!lean.capabilities.includes("swarm coordinates"));
	assert.ok(!lean.capabilities.includes("session_list"));
	assert.ok(lean.capabilities.includes("tool_search"));
	assert.ok(lean.capabilities.includes("Batch independent tool calls"));
});
