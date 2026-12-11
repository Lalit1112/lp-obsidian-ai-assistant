import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import esbuild from "esbuild";

const require = createRequire(import.meta.url);
const { outputFiles } = await esbuild.build({
  stdin: {
    contents: `
      export { ProviderClient } from "./src/openai_api";
      export { default as AiAssistantPlugin } from "./src/main";
    `,
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: "node",
  external: ["obsidian", "@google/genai"],
  write: false,
});

function createClient(apiKey, responses = []) {
  const requests = [];
  const notices = [];
  const module = { exports: {} };
  const obsidian = {
    Modal: class {},
    Plugin: class {},
    PluginSettingTab: class {},
    Notice: class {
      constructor(text) {
        notices.push(text);
      }
    },
    requestUrl: async (request) => {
      requests.push(request);
      return responses.shift();
    },
  };
  const load = new Function("require", "module", outputFiles[0].text);
  load((name) => (name === "obsidian" ? obsidian : require(name)), module);
  const client = new module.exports.ProviderClient(
    {},
    { gemini: "", groq: "", openrouter: "", cerebras: "", perplexity: apiKey },
    { debugLogging: false, showRequestNotices: false, lmStudioBaseUrl: "" },
  );
  return {
    client,
    requests,
    notices,
    AiAssistantPlugin: module.exports.AiAssistantPlugin,
  };
}

test("discovers new versions of only the supported Perplexity model families", async () => {
  const supportedIds = [
    "xai/grok-future",
    "perplexity/glm-future",
    "perplexity/deepseek-future",
    "perplexity/kimi-future",
  ];
  const ids = [
    ...supportedIds,
    "anthropic/claude-opus-5-5",
    "anthropic/claude-sonnet-5-5",
    "google/gemini-3.8-flash",
    "amazon/ergo-1.0",
    "perplexity/auto",
  ];
  const { client, requests } = createClient(" test-key ", [
    { status: 200, json: { data: ids.map((id) => ({ id })) } },
  ]);

  const models = await client.fetchModels("perplexity");

  assert.equal(requests[0]?.url, "https://api.perplexity.ai/orchestrator/v1/models");
  assert.equal(requests[0].method, "GET");
  assert.equal(requests[0].headers.Authorization, "Bearer test-key");
  assert.deepEqual(
    models.map(({ key, capabilities }) => ({ key, capabilities })),
    supportedIds.map((id) => ({ key: `perplexity:${id}`, capabilities: ["text"] })),
  );
});

test("routes Grok chat through Perplexity and returns the answer", async () => {
  const { client, requests } = createClient("test-key", [
    { status: 200, json: { choices: [{ message: { content: "Hello." } }] } },
  ]);
  const id = "xai/grok-4.7";
  const messages = [{ role: "user", content: "Say hello" }];
  const assistant = client.createTextAssistant(
    { key: `perplexity:${id}`, id, provider: "perplexity", capabilities: ["text"] },
    500,
    true,
  );

  assert.equal(await assistant.text_api_call(messages), "Hello.");
  assert.equal(requests[0].url, "https://api.perplexity.ai/orchestrator/v1/chat/completions");
  assert.equal(requests[0].method, "POST");
  assert.equal(requests[0].headers.Authorization, "Bearer test-key");
  assert.deepEqual(JSON.parse(requests[0].body), {
    model: id,
    messages,
    max_completion_tokens: 500,
  });
});

test("rejects discovery without a Perplexity key before making a request", async () => {
  const { client, requests } = createClient(" ");
  await assert.rejects(client.fetchModels("perplexity"), /Perplexity API key is not configured/);
  assert.equal(requests.length, 0);
});

test("removes previously saved Claude models and resets a removed default", async () => {
  const { AiAssistantPlugin } = createClient("test-key");
  const plugin = new AiAssistantPlugin();
  const removed = {
    key: "perplexity:anthropic/claude-opus-5-5",
    id: "anthropic/claude-opus-5-5",
    provider: "perplexity",
    label: "Claude Opus 5.5",
    capabilities: ["text"],
  };
  const otherProvider = {
    ...removed,
    key: `openrouter:${removed.id}`,
    provider: "openrouter",
  };
  plugin.loadData = async () => ({
    defaultTextModelKey: removed.key,
    enabledModelKeys: { [removed.key]: true, [otherProvider.key]: true },
    fetchedModels: [removed, otherProvider],
  });

  await plugin.loadSettings();

  const catalog = plugin.allModels();
  assert.equal(catalog.some(({ key }) => key === removed.key), false);
  assert.equal(catalog.some(({ key }) => key === "perplexity:anthropic/claude-sonnet-5-5"), false);
  assert.equal(catalog.some(({ key }) => key === otherProvider.key), true);
  assert.equal(plugin.settings.defaultTextModelKey, "cerebras:zai-glm-4.7");
  assert.equal(plugin.settings.enabledModelKeys[removed.key], undefined);
  assert.equal(plugin.settings.enabledModelKeys[otherProvider.key], true);
  const perplexityIds = catalog
    .filter(({ provider }) => provider === "perplexity")
    .map(({ id }) => id);
  for (const id of [
    "xai/grok-4.7",
    "perplexity/glm-5.3-flash",
    "perplexity/deepseek-v4.1-flash",
    "perplexity/kimi-k3",
  ]) {
    assert.ok(perplexityIds.includes(id), `${id} is available in the built-in catalog`);
  }
});
