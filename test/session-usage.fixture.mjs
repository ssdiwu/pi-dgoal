import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

const cwd = process.cwd();
const agentDir = process.env.PI_CODING_AGENT_DIR;
assert.ok(agentDir);
const rates = { input: 25000, output: 25000, cacheRead: 0, cacheWrite: 0 };
const model = { id: "offline", name: "Offline", input: ["text"], reasoning: false, contextWindow: 16000, maxTokens: 2000, cost: rates };
let requests = 0;
const server = createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += chunk;

  assert.ok(request.url.endsWith("/chat/completions"));
  assert.equal(JSON.parse(body).model, "offline");
  requests++;
  const chunk = { id: "audit", object: "chat.completion.chunk", model: "offline", created: 1 };
  const frames = [
    { ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: "<APPROVED>" }, finish_reason: null }] },
    { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    { ...chunk, choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } },
  ];
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n");
});
server.requestTimeout = 10_000;
await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
try {
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { "usage-audit": {
    api: "openai-completions", apiKey: "offline", baseUrl: `http://127.0.0.1:${server.address().port}/v1`, models: [model],
  } } }));
  writeFileSync(join(agentDir, "pi-dgoal.json"), JSON.stringify({ goalAuditorModels: ["usage-audit/offline"] }));
  const { default: registerDgoal, __setGoalForTest, __setCompletionAuditorOverrideForTest, __setSpawnManagedSubprocessForTest } = await import("../index.ts");
  // The SDK normally reuses the host script. Here the host is the fixture, so run the installed Pi CLI.
  const cli = fileURLToPath(new URL("./bundle/cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
  __setSpawnManagedSubprocessForTest((_command, args, cwd, stdin = "ignore") =>
    spawn("node", [cli, ...args.slice(1)], { cwd, timeout: 12_000, killSignal: "SIGKILL", stdio: [stdin, "pipe", "pipe"] })
  );
  const modelRuntime = await ModelRuntime.create({ agentDir });
  modelRuntime.registerProvider("usage-parent", {
    api: "usage-parent", baseUrl: "http://127.0.0.1:1", apiKey: "offline", models: [model],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream();
      const checks = context.messages.filter(message => message.role === "toolResult" && message.toolName === "goal_check");
      assert.ok(checks.every(check => check.details?.approved === true), JSON.stringify(checks));
      if (checks.length === 2) {
        // Deliver the second audit batch again with the same run ID and turn number.
        const last = parentManager.getEntries().filter(entry => entry.type === "usage").at(-1);
        assert.ok(last, "expected persisted audit usage before replay");
        const runId = /^goal_check (.+) #1$/.exec(last.note)[1];
        const { provider, model, usage } = last;
        __setCompletionAuditorOverrideForTest(async () => ({
          approved: true, aborted: false, output: "<APPROVED>", modelUsage: { runId, entries: [{ provider, model, usage }] },
        }));
      }
      const hasResult = checks.length === 3;
      const content = hasResult ? [{ type: "text", text: "parent done" }]
        : [{ type: "toolCall", id: "goal-check-offline", name: "goal_check", arguments: { summary: "done", verification: "offline smoke" } }];
      const message = { role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), content,
        stopReason: hasResult ? "stop" : "toolUse", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      stream.push({ type: "start", partial: { ...message, content: [] } });
      stream.push({ type: "done", reason: message.stopReason, message });
      stream.end();
      return stream;
    }
  });
  const parentManager = SessionManager.create(cwd, join(agentDir, "sessions"));
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noContextFiles: true, extensionFactories: [registerDgoal] });
  await resourceLoader.reload();
  const { session } = await createAgentSession({ cwd, agentDir, sessionManager: parentManager, modelRuntime, model: modelRuntime.getModel("usage-parent", "offline"), settingsManager, resourceLoader });
  try {
    __setGoalForTest({
      id: "offline-goal", objective: "offline", description: "Verify cost", status: "active", startedAt: 1, updatedAt: 1, iteration: 0,
      workList: { revision: 0, nextItemId: 2, nextPhaseId: 1, phases: [], items: [
        { id: 1, subject: "offline", description: "offline", status: "done", evidence: "offline" },
      ] },
      contract: { id: "offline-plan", profile: "goal_check", startedAt: 1, revision: 0, transitions: [{ to: "goal_check", at: 1, revision: 0 }],
        verification: "offline", acceptanceCriteria: [{ criterion: "offline", evidence: "offline" }] },
    });
    await session.prompt("Check the goal.");
    const entries = parentManager.getEntries();
    const checks = entries.filter(e => e.type === "message" && e.message.role === "toolResult" && e.message.toolName === "goal_check");
    assert.equal(checks.length, 3, JSON.stringify(checks));
    assert.ok(checks.every(e => e.message.toolCallId === "goal-check-offline" && e.message.details.approved));
    assert.equal(requests, 2);
    assert.equal(session.getSessionStats().cost, 0.25);
  } finally { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); session.dispose(); }
  const reopened = SessionManager.open(parentManager.getSessionFile());
  const usage = reopened.getEntries().filter(entry => entry.type === "usage");
  assert.equal(usage.length, 2);
  assert.equal(new Set(usage.map(entry => entry.note)).size, 2);
  assert.ok(usage.every(e => e.kind === "dgoal_audit" && e.provider === "usage-audit" && e.model === "offline" && e.usage.totalTokens === 5));
  const { session: resumed } = await createAgentSession({ cwd, agentDir, sessionManager: reopened, modelRuntime, settingsManager, resourceLoader });
  try {
    const stats = resumed.getSessionStats();
    assert.equal(stats.tokens.total, 10);
    assert.equal(stats.cost, 0.25);
  } finally { resumed.dispose(); }
} finally {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
