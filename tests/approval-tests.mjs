// tests/approval-tests.mjs - unit tests for the per-application approval gate.
//
// The Host half is plain ESM with no cordis import, so it can be exercised with
// a fake context: register the listener, then dispatch synthetic tool calls and
// assert which ones reach the approval seam.
//
// Run: node tests/approval-tests.mjs

import { apply, createAppResolver } from "../dsh/index.js";

let pass = 0;
let fail = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    pass++;
    console.log("  PASS  " + name);
  } catch (error) {
    fail++;
    failures.push(`${name}: ${error.message}`);
    console.log("  FAIL  " + name + ": " + error.message);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function makeCtx({ policy = "ask", outcome = "allowed-once", approvalDelay = 0 } = {}) {
  const state = { listeners: [], asked: [], policy, outcome };
  const ctx = {
    on(event, listener) {
      state.listeners.push({ event, listener });
      return () => {};
    },
    approval: {
      effectivePolicy: () => state.policy,
      async request(req) {
        state.asked.push(req);
        if (approvalDelay > 0) await new Promise((resolve) => setTimeout(resolve, approvalDelay));
        return state.outcome;
      },
    },
  };
  return { ctx, state };
}

function makeExec(toolName, args = {}, sessionId = "session-1") {
  return {
    name: toolName,
    arguments: args,
    callId: "call-1",
    agent: { session: { id: sessionId } },
    signal: undefined,
  };
}

const allow = async () => ({ kind: "allow" });

async function dispatch(state, exec) {
  const entry = state.listeners.find((item) => item.event === "tools/pre-execute");
  assert(entry, "pre-execute listener was not registered");
  return entry.listener(exec, allow);
}

await test("mode off registers no listener", () => {
  const { ctx, state } = makeCtx();
  apply(ctx, { mode: "off" });
  assert(state.listeners.length === 0, "expected no listener when mode is off");
});

await test("non-computer-use tools pass through untouched", async () => {
  const { ctx, state } = makeCtx();
  apply(ctx, { mode: "per-app" });
  const decision = await dispatch(state, makeExec("read_file", {}));
  assert(decision.kind === "allow", "expected allow");
  assert(state.asked.length === 0, "approval should not be asked");
});

await test("perception tools need no approval", async () => {
  const { ctx, state } = makeCtx();
  apply(ctx, { mode: "per-app" });
  const decision = await dispatch(state, makeExec("mcp__computer-use__get_ui_tree", {}));
  assert(decision.kind === "allow", "expected allow");
  assert(state.asked.length === 0, "perception must not prompt");
});

await test("first mutating call asks once, repeats reuse the grant", async () => {
  const { ctx, state } = makeCtx();
  apply(ctx, { mode: "per-app" });

  const first = await dispatch(state, makeExec("mcp__computer-use__mouse_click", {}));
  assert(first.kind === "allow", "approved call should proceed");
  assert(state.asked.length === 1, "expected exactly one approval request");
  assert(state.asked[0].toolName === "mcp__computer-use__mouse_click", "tool name must be audited");
  assert(typeof state.asked[0].reason === "string" && state.asked[0].reason.length > 0, "reason required");
  assert(state.asked[0].displayReason?.zh, "localized prompt text expected");

  const second = await dispatch(state, makeExec("mcp__computer-use__key_type", { text: "x" }));
  assert(second.kind === "allow", "second call should proceed");
  assert(state.asked.length === 1, "grant should be cached per session+app");
});

await test("concurrent mutating calls share one pending approval", async () => {
  const { ctx, state } = makeCtx({ approvalDelay: 150 });
  apply(ctx, { mode: "per-app" });

  const decisions = await Promise.all([
    dispatch(state, makeExec("mcp__computer-use__mouse_click", {})),
    dispatch(state, makeExec("mcp__computer-use__key_type", { text: "x" })),
  ]);

  assert(decisions.every((decision) => decision.kind === "allow"), "both approved calls should proceed");
  assert(state.asked.length === 1, "concurrent calls should create one approval request");
});

await test("foreground app is re-probed after it may have changed", async () => {
  let foregroundApp = "notepad";
  let probes = 0;
  const resolveApp = createAppResolver(async () => {
    probes++;
    return foregroundApp;
  });

  assert((await resolveApp(0)) === "notepad", "expected the initial foreground app");
  foregroundApp = "chrome";
  assert((await resolveApp(0)) === "chrome", "foreground app changes must be observed");
  assert(probes === 2, `expected a fresh probe, got ${probes}`);
});

await test("concurrent app probes share one in-flight lookup", async () => {
  let probes = 0;
  const resolveApp = createAppResolver(async () => {
    probes++;
    await new Promise((resolve) => setTimeout(resolve, 50));
    return "notepad";
  });

  const apps = await Promise.all([resolveApp(0), resolveApp(0)]);
  assert(apps.every((app) => app === "notepad"), "both calls should resolve the same app");
  assert(probes === 1, `expected one shared probe, got ${probes}`);
});

await test("a rejected prompt denies the call", async () => {
  const { ctx, state } = makeCtx({ outcome: "rejected" });
  apply(ctx, { mode: "per-app" });
  const decision = await dispatch(state, makeExec("mcp__computer-use__mouse_click", {}));
  assert(decision.kind === "deny", "expected deny");
  assert(/not approved/i.test(decision.reason), `unexpected reason: ${decision.reason}`);
});

await test("session mode keys the grant on the session only", async () => {
  const { ctx, state } = makeCtx();
  apply(ctx, { mode: "session" });
  await dispatch(state, makeExec("mcp__computer-use__mouse_click", {}, "s-a"));
  await dispatch(state, makeExec("mcp__computer-use__key_type", { text: "y" }, "s-a"));
  assert(state.asked.length === 1, "one ask per session");
  await dispatch(state, makeExec("mcp__computer-use__mouse_click", {}, "s-b"));
  assert(state.asked.length === 2, "a different session asks again");
});

await test("policy never: skip lets the call through without prompting", async () => {
  const { ctx, state } = makeCtx({ policy: "never" });
  apply(ctx, { mode: "per-app", onNever: "skip" });
  const decision = await dispatch(state, makeExec("mcp__computer-use__mouse_click", {}));
  assert(decision.kind === "allow", "expected allow under skip");
  assert(state.asked.length === 0, "no prompt can be answered under never");
});

await test("policy never: deny fails closed with an actionable reason", async () => {
  const { ctx, state } = makeCtx({ policy: "never" });
  apply(ctx, { mode: "per-app", onNever: "deny" });
  const decision = await dispatch(state, makeExec("mcp__computer-use__mouse_click", {}));
  assert(decision.kind === "deny", "expected deny under onNever=deny");
  assert(/never/.test(decision.reason), "reason should mention the policy");
});

await test("an approval service failure fails closed", async () => {
  const { ctx, state } = makeCtx();
  ctx.approval.request = async () => {
    throw new Error("answerer exploded");
  };
  apply(ctx, { mode: "per-app" });
  const decision = await dispatch(state, makeExec("mcp__computer-use__mouse_click", {}));
  assert(decision.kind === "deny", "expected deny");
  assert(/failed closed/i.test(decision.reason), `unexpected reason: ${decision.reason}`);
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) {
  for (const failure of failures) console.log("  - " + failure);
  process.exit(1);
}
