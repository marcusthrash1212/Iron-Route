/* Runs the Worker's handler against the real Anthropic SDK with its network
   calls intercepted, so we can check exactly what goes to the Claude API and
   how each upstream outcome comes back to the app. No API key or network. */
import { test } from "node:test";
import assert from "node:assert/strict";
import Anthropic from "@anthropic-ai/sdk";
import { handle } from "../src/index.js";

const ENV = { ANTHROPIC_API_KEY: "sk-test", APP_ACCESS_CODE: "lift-heavy-77", ALLOWED_ORIGINS: "https://app.example" };
const ORIGIN = "https://app.example";

/* A real SDK client whose fetch answers with `reply(body)` and records requests. */
function fakeClient(reply) {
  const calls = [];
  const client = new Anthropic({
    apiKey: "sk-test",
    maxRetries: 0,
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      const headers = new Headers(init.headers);
      calls.push({ url: String(url), body, headers });
      const r = await reply(body);
      if (r instanceof Error) throw r;
      return new Response(JSON.stringify(r.json), { status: r.status || 200, headers: { "content-type": "application/json" } });
    },
  });
  return { client, calls };
}
const msg = (content, stop_reason = "end_turn") => ({
  json: { id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5", content, stop_reason, stop_details: null,
    usage: { input_tokens: 10, output_tokens: 10 } },
});
const text = (t) => [{ type: "text", text: t }];
const req = (path, { method = "POST", body, code = ENV.APP_ACCESS_CODE, origin = ORIGIN } = {}) =>
  new Request(`https://ai.example.workers.dev${path}`, {
    method,
    headers: { Origin: origin, ...(code ? { Authorization: `Bearer ${code}` } : {}), "Content-Type": "application/json" },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
const FOOD_OK = JSON.stringify({ found: true, name: "Chicken biscuit (1)", calories: 450, protein: 18, portion: "One biscuit." });

test("preflight and origin checks", async () => {
  const pre = await handle(req("/v1/food", { method: "OPTIONS", code: null }), ENV);
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("Access-Control-Allow-Origin"), ORIGIN);
  assert.match(pre.headers.get("Access-Control-Allow-Headers"), /Authorization/);
  const bad = await handle(req("/v1/health", { method: "GET", origin: "https://evil.example" }), ENV);
  assert.equal(bad.status, 403);
  const anyOrigin = await handle(req("/v1/health", { method: "GET", origin: "https://whatever.example" }), { ...ENV, ALLOWED_ORIGINS: "" });
  assert.equal(anyOrigin.status, 200);
  assert.equal(anyOrigin.headers.get("Access-Control-Allow-Origin"), "*");
});

test("access code and setup checks", async () => {
  assert.equal((await handle(req("/v1/health", { method: "GET", code: null }), ENV)).status, 401);
  assert.equal((await handle(req("/v1/health", { method: "GET", code: "wrong" }), ENV)).status, 401);
  const ok = await handle(req("/v1/health", { method: "GET" }), ENV);
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true });
  assert.equal((await handle(req("/v1/health", { method: "GET" }), { ...ENV, ANTHROPIC_API_KEY: "" })).status, 500);
  assert.equal((await handle(req("/v1/nope", { method: "POST", body: {} }), ENV)).status, 404);
  assert.equal((await handle(req("/v1/food", { body: "{not json" }), ENV)).status, 400);
});

test("food text lookup sends the right request and maps the result", async () => {
  const { client, calls } = fakeClient(() => msg(text(FOOD_OK)));
  const res = await handle(req("/v1/food", { body: { text: "  chicken biscuit " } }), ENV, { client });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { found: true, name: "Chicken biscuit (1)", calories: 450, protein: 18, portion: "One biscuit." });
  const c = calls[0];
  assert.match(c.url, /\/v1\/messages(\?|$)/);
  assert.equal(c.body.model, "claude-haiku-5-5");
  assert.equal(c.body.fallbacks, undefined, "Haiku 5.5 has no server-side fallback");
  assert.doesNotMatch(c.headers.get("anthropic-beta") || "", /server-side-fallback/);
  assert.equal(c.body.temperature, undefined, "no sampling params on Haiku 5.5");
  assert.equal(c.body.output_config.effort, "low");
  assert.equal(c.body.output_config.format.type, "json_schema");
  assert.deepEqual(c.body.output_config.format.schema.required, ["found", "name", "calories", "protein", "portion"]);
  assert.equal(c.body.messages[0].content[0].text, "Food: chicken biscuit");
  assert.equal(c.body.thinking, undefined, "thinking left at the model default");
});

test("food lookup clamps silly numbers and rejects bad input", async () => {
  const { client } = fakeClient(() => msg(text(JSON.stringify({ found: true, name: "x", calories: 99999, protein: -4, portion: "" }))));
  const out = await (await handle(req("/v1/food", { body: { text: "x" } }), ENV, { client })).json();
  assert.equal(out.calories, 5000);
  assert.equal(out.protein, 0);
  assert.equal((await handle(req("/v1/food", { body: { text: "" } }), ENV, { client })).status, 400);
  assert.equal((await handle(req("/v1/food", { body: { text: "x".repeat(201) } }), ENV, { client })).status, 400);
});

test("photo lookup sends a base64 image block", async () => {
  const { client, calls } = fakeClient(() => msg(text(FOOD_OK)));
  const res = await handle(req("/v1/food-photo", { body: { image: "data:image/jpeg;base64,AAAA" } }), ENV, { client });
  assert.equal(res.status, 200);
  assert.equal(calls[0].body.model, "claude-haiku-5-5");
  assert.equal(calls[0].body.fallbacks, undefined);
  const img = calls[0].body.messages[0].content[0];
  assert.deepEqual(img, { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AAAA" } });
  assert.match(calls[0].body.system, /nutrition label/);
  assert.equal((await handle(req("/v1/food-photo", { body: { image: "data:text/html;base64,AAAA" } }), ENV, { client })).status, 400);
  assert.equal((await handle(req("/v1/food-photo", { body: { image: "https://x/y.jpg" } }), ENV, { client })).status, 400);
});

test("coach builds history plus a data block and returns plain text", async () => {
  const { client, calls } = fakeClient(() => msg(text("Your bench stalled at 185 x 6 since 11-02.")));
  const body = {
    question: "Why did my bench stall?",
    history: [{ q: "How was last week?", a: "Four sessions, protein hit 5 of 7 days." }, { q: "", a: "dropped" }],
    data: { today: "2026-12-01", logs: { "2026-11-30": { "Bench": ["185x6"] } } },
  };
  const res = await handle(req("/v1/ask", { body }), ENV, { client });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { answer: "Your bench stalled at 185 x 6 since 11-02.", truncated: false });
  const m = calls[0].body.messages;
  assert.equal(m.length, 3, "empty history turns are skipped");
  assert.deepEqual(m.slice(0, 2).map((x) => x.role), ["user", "assistant"]);
  assert.match(m[2].content, /^<iron_route_data>\n\{"today":"2026-12-01"/);
  assert.match(m[2].content, /Why did my bench stall\?$/);
  assert.equal(calls[0].body.model, "claude-opus-5-5");
  assert.equal(calls[0].body.fallbacks, "default");
  assert.match(calls[0].headers.get("anthropic-beta"), /server-side-fallback-2026-07-01/);
  assert.equal(calls[0].body.output_config.effort, "medium");
  assert.equal(calls[0].body.tools, undefined, "the coach has no tools");
  assert.match(calls[0].body.system, /cannot change anything/);
});

test("coach rejects missing data or an oversized question", async () => {
  const { client } = fakeClient(() => msg(text("x")));
  assert.equal((await handle(req("/v1/ask", { body: { question: "hi" } }), ENV, { client })).status, 400);
  assert.equal((await handle(req("/v1/ask", { body: { question: "q".repeat(1001), data: { a: 1 } } }), ENV, { client })).status, 400);
});

test("truncated and refused answers", async () => {
  const cut = fakeClient(() => msg(text("Partial"), "max_tokens"));
  assert.deepEqual(await (await handle(req("/v1/ask", { body: { question: "q", data: { a: 1 } } }), ENV, { client: cut.client })).json(),
    { answer: "Partial", truncated: true });
  const no = fakeClient(() => msg([], "refusal"));
  const r = await handle(req("/v1/food", { body: { text: "x" } }), ENV, { client: no.client });
  assert.equal(r.status, 422);
  assert.deepEqual(await r.json(), { error: "declined" });
});

test("upstream errors map to statuses the app understands", async () => {
  const cases = [
    [401, 502, "server_key"],
    [403, 502, "server_key"],
    [429, 503, "busy"],
    [500, 503, "busy"],
    [529, 503, "busy"],
    [400, 502, "upstream_rejected"],
  ];
  for (const [up, status, error] of cases) {
    const { client } = fakeClient(() => ({ status: up, json: { type: "error", error: { type: "x", message: "x" } } }));
    const r = await handle(req("/v1/food", { body: { text: "x" } }), ENV, { client });
    assert.equal(r.status, status, `upstream ${up}`);
    assert.deepEqual(await r.json(), { error }, `upstream ${up}`);
  }
  const net = fakeClient(() => new TypeError("fetch failed"));
  const r = await handle(req("/v1/food", { body: { text: "x" } }), ENV, { client: net.client });
  assert.equal(r.status, 503);
  const junk = fakeClient(() => msg(text("not json")));
  assert.equal((await handle(req("/v1/food", { body: { text: "x" } }), ENV, { client: junk.client })).status, 502);
});
