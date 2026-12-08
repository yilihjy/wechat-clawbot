#!/usr/bin/env node
/**
 * Offline checks for the phone's model pick (D56): the state helpers in
 * `src/state.ts` and the bridge methods that make `#模型 N` a durable switch.
 *
 * The whole point of D56 is that the plugin pins a model and re-imposes it on
 * every wake, so nothing the host recorded per-session survived the next
 * message. These checks prove the three halves of the fix against `lib/`:
 * the state file round-trips, the bridge adopts/releases through the agent's
 * own selection, and the pick outlives the bridge instance that made it.
 *
 *   node test/model-choice.mjs
 *
 * Exits non-zero when any check fails.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");

const { readModelChoice, saveModelChoice, clearModelChoice, modelChoicePath } = await import(join(ROOT, "lib/state.js"));
const { DEFAULT_CONFIG } = await import(join(ROOT, "lib/config.js"));
const { WechatBridge } = await import(join(ROOT, "lib/bridge.js"));
const { PendingRegistry } = await import(join(ROOT, "lib/pending.js"));

let pass = 0;
const failures = [];
/** Record one check. */
function check(name, ok, detail) {
  if (ok) pass += 1;
  else failures.push(`${name}${detail === undefined ? "" : `\n      ${detail}`}`);
}
/** Let queued microtasks (recordSelection defers one) run before asserting. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

// The state file must be hermetic: these tests never touch the real
// ~/.dsh/clawbot.
const previousState = process.env.CLAWBOT_STATE_DIR;
const STATE = mkdtempSync(join(tmpdir(), "clawbot-model-choice-"));
process.env.CLAWBOT_STATE_DIR = STATE;

try {
  // ------------------------------------------------------------ state round-trip

  check("a fresh state dir has no choice", readModelChoice() === undefined, JSON.stringify(readModelChoice()));

  saveModelChoice({ provider: " opencode-go ", model: "glm-5.3", reasoningEffort: " high ", at: 12345 });
  const stored = readModelChoice();
  check("a saved choice round-trips", stored?.provider === "opencode-go" && stored?.model === "glm-5.3", JSON.stringify(stored));
  check("the effort round-trips trimmed", stored?.reasoningEffort === "high", JSON.stringify(stored));
  check("the timestamp round-trips", stored?.at === 12345, JSON.stringify(stored));

  saveModelChoice({ provider: "opencode-go", model: "glm-5.3", reasoningEffort: "" });
  check("an empty effort is dropped, not stored as \"\"", readModelChoice()?.reasoningEffort === undefined, JSON.stringify(readModelChoice()));

  writeFileSync(modelChoicePath(), "{not json", "utf-8");
  check("a corrupt file reads as no choice", readModelChoice() === undefined, JSON.stringify(readModelChoice()));

  saveModelChoice({ provider: "opencode-go", model: "glm-5.3" });
  clearModelChoice();
  check("a cleared choice is gone", readModelChoice() === undefined, JSON.stringify(readModelChoice()));
  clearModelChoice();
  check("clearing twice is fine", readModelChoice() === undefined);

  // ------------------------------------------------------------ the bridge half

  /**
   * One fake host: an agent whose durable selection we can watch, a
   * deployment default service, and nothing else. `agents.get` answers only
   * for the WeChat session id, like the real host.
   */
  const makeHost = () => {
    const selected = [];
    const agent = {
      status: "idle",
      session: { requestHeader: () => null },
      options: { provider: "harness", model: "harness-default" },
      model: { current: () => selected.at(-1), select: (s) => selected.push(s) },
    };
    const ctx = {
      agents: { get: (id) => (id === "model-test" ? agent : undefined) },
      get: (name) =>
        name === "agentDefaultModel"
          ? { currentSelection: () => ({ provider: "deepseek-official", model: "deploy-default" }) }
          : undefined,
    };
    return { selected, agent, ctx };
  };

  const baseConfig = {
    ...DEFAULT_CONFIG,
    sessionId: "model-test",
    // The pin that used to swallow every per-session switch (D56's villain).
    provider: "deepseek-official",
    model: "deepseek-flash",
    autoMemory: false,
    idleCompaction: false,
  };
  const makeBridge = (host, config = baseConfig) =>
    new WechatBridge(host.ctx, config, async () => {}, {
      getAccount: () => ({ configured: true, userId: "owner@wechat" }),
      getContextToken: () => "",
      pending: new PendingRegistry(),
    });

  // Before any pick: the settings pin is the authority.
  const host1 = makeHost();
  const bridge1 = makeBridge(host1);
  const before = bridge1.routeSummary();
  check("with no pick the pin routes", before?.model === "deepseek-flash" && before?.source === "插件配置", JSON.stringify(before));

  // The adopt: durable in the agent, durable on disk, top authority.
  const adopted = await bridge1.adoptModelSelection({ provider: "opencode-go", model: "glm-5.3", reasoningEffort: "high" });
  await tick();
  check("adopt reports success", adopted.ok === true, JSON.stringify(adopted));
  check("adopt writes the agent's own selection",
    host1.selected.at(-1)?.provider === "opencode-go" && host1.selected.at(-1)?.model === "glm-5.3",
    JSON.stringify(host1.selected));
  check("the pick reaches the state file", readModelChoice()?.model === "glm-5.3", JSON.stringify(readModelChoice()));
  const after = bridge1.routeSummary();
  check("the pick outranks the pin", after?.model === "glm-5.3" && after?.source === "微信指定", JSON.stringify(after));

  // A second bridge over the same state dir = what a restart re-reads.
  const host2 = makeHost();
  const bridge2 = makeBridge(host2);
  const resumed = bridge2.routeSummary();
  check("the pick survives a restart", resumed?.model === "glm-5.3" && resumed?.source === "微信指定", JSON.stringify(resumed));

  // The release: back to the pin, file gone, honest about a second try.
  const back = await bridge2.releaseModelSelection();
  await tick();
  check("release says it cleared the pick", back.cleared === true, JSON.stringify(back));
  check("release reports what routes now", back.selection?.model === "deepseek-flash" && back.from === "设置", JSON.stringify(back));
  check("release writes the pin back into the agent", host2.selected.at(-1)?.model === "deepseek-flash", JSON.stringify(host2.selected));
  check("release drops the state file", readModelChoice() === undefined, JSON.stringify(readModelChoice()));
  check("after release the pin routes again", bridge2.routeSummary()?.source === "插件配置", JSON.stringify(bridge2.routeSummary()));
  const again = await bridge2.releaseModelSelection();
  check("releasing with no pick is honest", again.cleared === false && again.selection?.model === "deepseek-flash", JSON.stringify(again));

  // A settings edit retakes control: the phone's pick is dropped, not layered.
  await bridge1.adoptModelSelection({ provider: "opencode-go", model: "glm-5.3" });
  await tick();
  await bridge1.refreshSelection();
  check("a settings edit clears the pick", readModelChoice() === undefined, JSON.stringify(readModelChoice()));
  check("a settings edit routes back to the pin", bridge1.routeSummary()?.source === "插件配置", JSON.stringify(bridge1.routeSummary()));
  check("a settings edit re-imposes the pin on the agent", host1.selected.at(-1)?.model === "deepseek-flash", JSON.stringify(host1.selected));

  // Validation: an unresolvable model is refused, and nothing is remembered.
  const host3 = makeHost();
  const bridge3 = makeBridge(host3);
  bridge3.useVisionServices({ llm: { resolveModelInfo: async () => { throw new Error("provider 说没有这个模型"); } } });
  const refused = await bridge3.adoptModelSelection({ provider: "opencode-go", model: "no-such-model" });
  await tick();
  check("an unresolvable model is refused", refused.ok === false && refused.message.includes("没有这个模型"), JSON.stringify(refused));
  check("a refused adopt remembers nothing", readModelChoice() === undefined, JSON.stringify(readModelChoice()));
  check("a refused adopt selects nothing", host3.selected.length === 0, JSON.stringify(host3.selected));
  check("a refused adopt keeps the pin", bridge3.routeSummary()?.source === "插件配置", JSON.stringify(bridge3.routeSummary()));

  // With the llm unreachable the value is taken on trust (refreshSelection's rule).
  const host4 = makeHost();
  const bridge4 = makeBridge(host4);
  bridge4.useVisionServices({});
  const trusted = await bridge4.adoptModelSelection({ provider: "siliconflow", model: "qwen3" });
  await tick();
  check("without an llm service the pick is taken on trust", trusted.ok === true, JSON.stringify(trusted));
  check("the trusted pick routes", bridge4.routeSummary()?.model === "qwen3", JSON.stringify(bridge4.routeSummary()));
  await bridge4.releaseModelSelection();

  // With no pin, release falls back to the deployment default.
  const unpinned = { ...baseConfig, provider: undefined, model: undefined };
  const host5 = makeHost();
  const bridge5 = makeBridge(host5, unpinned);
  await bridge5.adoptModelSelection({ provider: "opencode-go", model: "glm-5.3" });
  const toDefault = await bridge5.releaseModelSelection();
  check("without a pin release names the deployment default",
    toDefault.from === "部署默认" && toDefault.selection?.model === "deploy-default", JSON.stringify(toDefault));
  check("without a pin the deployment default routes", bridge5.routeSummary()?.source === "部署默认", JSON.stringify(bridge5.routeSummary()));

  await bridge1.dispose();
  await bridge2.dispose();
  await bridge3.dispose();
  await bridge4.dispose();
  await bridge5.dispose();
} finally {
  if (previousState === undefined) delete process.env.CLAWBOT_STATE_DIR;
  else process.env.CLAWBOT_STATE_DIR = previousState;
  rmSync(STATE, { recursive: true, force: true });
}

console.log(`model-choice: ${pass} passed, ${failures.length} failed`);
for (const failure of failures) console.log(`  ✗ ${failure}`);
process.exit(failures.length === 0 ? 0 : 1);
