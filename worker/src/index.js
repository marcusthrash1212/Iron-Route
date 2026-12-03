/* Iron Route AI server (Phase 5).
 *
 * One Cloudflare Worker between the app and the Claude API. The API key lives
 * here as a Worker secret and never reaches the phone. The app proves it's
 * yours with an access code (a second Worker secret you type into the app).
 *
 *   GET  /v1/health      -> { ok: true }                      checks the access code, costs nothing
 *   POST /v1/food        { text }                             -> { found, name, calories, protein, portion }
 *   POST /v1/food-photo  { image: "data:image/jpeg;base64,…" } -> same shape
 *   POST /v1/ask         { question, history: [{q, a}], data } -> { answer, truncated }
 *
 * Models: the food lookups use Claude Haiku 5.5 (fast and cheap, at low
 * effort with a JSON schema). The coach and "How did today land?" (/v1/ask)
 * use Claude Opus 5.5.
 *
 * The coach (/v1/ask) is read-only by construction: it gets a snapshot of the
 * lifter's data and no tools, and the app never applies anything it says.
 *
 * Secrets / variables (set in the Cloudflare dashboard, see README.md):
 *   ANTHROPIC_API_KEY  secret   the Claude API key
 *   APP_ACCESS_CODE    secret   the code the app sends
 *   ALLOWED_ORIGINS    variable optional, comma-separated, e.g. https://you.github.io
 *   ANTHROPIC_BASE_URL variable test-only: point the SDK at a mock server
 */
import Anthropic from "@anthropic-ai/sdk";

const FOOD_MODEL = "claude-haiku-5-5";
const COACH_MODEL = "claude-opus-5-5";
// Coach only: on a safety decline, the API re-runs the request on the model
// Anthropic recommends for that category instead of returning the refusal.
// Haiku 5.5 has no server-side fallback, so food calls don't send this; a
// declined food lookup comes back as { error: "declined" }.
const FALLBACK = { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" };

const LIMITS = {
  bodyBytes: 4_000_000,
  foodText: 200,
  imageChars: 3_000_000,
  question: 1000,
  dataChars: 400_000,
  turns: 6,
  turnChars: 4000,
};

const FOOD_SCHEMA = {
  type: "object",
  properties: {
    found: { type: "boolean" },
    name: { type: "string" },
    calories: { type: "integer" },
    protein: { type: "integer" },
    portion: { type: "string" },
  },
  required: ["found", "name", "calories", "protein", "portion"],
  additionalProperties: false,
};

const FOOD_SYSTEM = `You estimate nutrition for Iron Route, a food log used by people who eat on the road and on shift: gas stations, truck stops, convenience stores, fast food, vending machines, break rooms.

Give calories and grams of protein for one serving as it is usually bought: the whole item, bottle or package, unless the user names a different portion. Use the brand's published label values when you know them; otherwise give a sensible typical value. Round to whole numbers.

- name: short and clean, with the portion, e.g. "Chicken biscuit (1)" or "Fairlife Core Power, 14 oz".
- portion: one short sentence saying what the numbers assume, e.g. "Whole 14 oz bottle, label values."
- If the input isn't a food or drink, set found to false, name to "", calories and protein to 0, and say why in portion.`;

const PHOTO_EXTRA = `The user sent a photo. If a nutrition label is visible, read it. For a single-serve item, give the whole container (servings per container times per-serving values) and say so in portion. If there's no label, identify the food and estimate as above.`;

const ASK_SYSTEM = `You are the coach inside Iron Route, a strength and nutrition tracker for people who work 50+ hour physical weeks. You answer questions about this lifter's own training and eating, using the data in the <iron_route_data> block of their latest message. That data is their real log, exported from the app on their phone moments ago.

How to answer:
- Be direct and specific. Cite dates, weights, reps and totals from the data.
- Keep it short: under about 120 words unless they ask for detail. Plain sentences, no headings or tables.
- If the data doesn't cover the question, say what's missing instead of guessing.
- Never shame them about food or missed sessions; talk about what the numbers do to their goal.

You can read their data but cannot change anything: not the plan, logs, settings or targets. If they ask you to change something, tell them exactly what to change and where in the app (for example: Plan tab, then Edit on that day).

How the app works, so your answers match it:
- 7-week cycle: three 2-week blocks, then a deload week. The deload week is the only automatic weight cut.
- A "rough" or "wrecked" readiness tap after a session cuts sets next time, never weight.
- Load progresses by double progression: add reps until every set hits the top of the rep range, then the suggested weight goes up to the next multiple of 5 lb.
- Missing the bottom of the rep range offers: lower the weight (Epley estimate, rounded down to a multiple of 5 lb) or keep the weight with a lower rep target.
- A skipped session slides one day, otherwise it's dropped, never stacked.
- Protein first: hitting protein daily matters more than calories on any one day.`;

export default {
  async fetch(request, env) {
    return handle(request, env);
  },
};

/* deps.client lets tests pass a fake client; production builds the real one. */
export async function handle(request, env, deps = {}) {
  const cors = corsFor(request, env);
  if (!cors) return json({ error: "origin" }, 403, {});
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

  if (!env.ANTHROPIC_API_KEY || !env.APP_ACCESS_CODE) return json({ error: "not_configured" }, 500, cors);
  if (!(await codeOk(request, env.APP_ACCESS_CODE))) return json({ error: "access_code" }, 401, cors);

  const path = new URL(request.url).pathname;
  if (request.method === "GET" && path === "/v1/health") return json({ ok: true }, 200, cors);
  const route = { "/v1/food": food, "/v1/food-photo": foodPhoto, "/v1/ask": ask }[path];
  if (request.method !== "POST" || !route) return json({ error: "not_found" }, 404, cors);

  let body;
  try {
    body = await readJson(request);
  } catch {
    return json({ error: "bad_input" }, 400, cors);
  }

  const client = deps.client || new Anthropic({
    apiKey: env.ANTHROPIC_API_KEY,
    baseURL: env.ANTHROPIC_BASE_URL || undefined,
    maxRetries: 1,
    timeout: 60_000,
  });

  try {
    const out = await route(client, body);
    return json(out, out.error === "bad_input" ? 400 : out.error === "declined" ? 422 : 200, cors);
  } catch (err) {
    const [status, error] = apiError(err);
    console.log(`upstream error on ${path}: ${error} (${err && err.status ? err.status : err && err.name})`);
    return json({ error }, status, cors);
  }
}

/* ---------- routes ---------- */

async function food(client, body) {
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!text || text.length > LIMITS.foodText) return { error: "bad_input" };
  return foodCall(client, FOOD_SYSTEM, [{ type: "text", text: `Food: ${text}` }]);
}

async function foodPhoto(client, body) {
  const img = parseDataUrl(body.image);
  if (!img) return { error: "bad_input" };
  return foodCall(client, `${FOOD_SYSTEM}\n\n${PHOTO_EXTRA}`, [
    { type: "image", source: { type: "base64", media_type: img.mediaType, data: img.data } },
    { type: "text", text: "What is this, and what are its calories and protein?" },
  ]);
}

async function foodCall(client, system, content) {
  const res = await client.messages.create({
    model: FOOD_MODEL,
    max_tokens: 4000, // adaptive thinking counts toward this, so leave room
    output_config: { effort: "low", format: { type: "json_schema", schema: FOOD_SCHEMA } },
    system,
    messages: [{ role: "user", content }],
  });
  if (res.stop_reason === "refusal") return { error: "declined" };
  const text = textOf(res);
  let out;
  try {
    out = JSON.parse(text);
  } catch {
    throw Object.assign(new Error("Unreadable food result"), { name: "BadModelOutput" });
  }
  return {
    found: !!out.found,
    name: String(out.name || "").slice(0, 120),
    calories: clampInt(out.calories, 0, 5000),
    protein: clampInt(out.protein, 0, 400),
    portion: String(out.portion || "").slice(0, 200),
  };
}

async function ask(client, body) {
  const question = typeof body.question === "string" ? body.question.trim() : "";
  const data = body.data && typeof body.data === "object" ? JSON.stringify(body.data) : "";
  const history = Array.isArray(body.history) ? body.history.slice(-LIMITS.turns) : [];
  if (!question || question.length > LIMITS.question || !data || data.length > LIMITS.dataChars) return { error: "bad_input" };

  const messages = [];
  for (const t of history) {
    const q = typeof t?.q === "string" ? t.q.slice(0, LIMITS.turnChars) : "";
    const a = typeof t?.a === "string" ? t.a.slice(0, LIMITS.turnChars) : "";
    if (q && a) messages.push({ role: "user", content: q }, { role: "assistant", content: a });
  }
  messages.push({ role: "user", content: `<iron_route_data>\n${data}\n</iron_route_data>\n\n${question}` });

  const res = await client.beta.messages.create({
    model: COACH_MODEL,
    max_tokens: 8000,
    ...FALLBACK,
    output_config: { effort: "medium" },
    system: ASK_SYSTEM,
    messages,
  });
  if (res.stop_reason === "refusal") return { error: "declined" };
  const answer = textOf(res).trim();
  if (!answer) throw Object.assign(new Error("Empty answer"), { name: "BadModelOutput" });
  return { answer, truncated: res.stop_reason === "max_tokens" };
}

/* ---------- helpers ---------- */

function textOf(res) {
  return (res.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
}

/* Most specific first. The app shows "busy, try again" for 503 and a setup hint for 502. */
function apiError(err) {
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) return [502, "server_key"];
  if (err instanceof Anthropic.RateLimitError) return [503, "busy"];
  if (err instanceof Anthropic.InternalServerError) return [503, "busy"]; // includes 529 overloaded
  if (err instanceof Anthropic.APIConnectionError) return [503, "busy"]; // includes timeouts
  if (err instanceof Anthropic.BadRequestError) return [502, "upstream_rejected"];
  if (err instanceof Anthropic.APIError) return [502, "upstream"];
  return [502, "upstream"];
}

function corsFor(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = String(env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim().replace(/\/$/, "")).filter(Boolean);
  if (allowed.length && !allowed.includes(origin)) return null;
  return {
    "Access-Control-Allow-Origin": allowed.length ? origin : "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

/* Compares SHA-256 digests in constant time, so response timing doesn't leak the code. */
async function codeOk(request, expected) {
  const m = /^Bearer (.+)$/.exec(request.headers.get("Authorization") || "");
  if (!m) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([m[1], expected].map((s) => crypto.subtle.digest("SHA-256", enc.encode(s))));
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

async function readJson(request) {
  const len = +(request.headers.get("Content-Length") || 0);
  if (len > LIMITS.bodyBytes) throw new Error("too big");
  const text = await request.text();
  if (text.length > LIMITS.bodyBytes) throw new Error("too big");
  const v = JSON.parse(text);
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
  return v;
}

function parseDataUrl(s) {
  if (typeof s !== "string" || s.length > LIMITS.imageChars) return null;
  const m = /^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(s);
  return m ? { mediaType: m[1], data: m[2] } : null;
}

function clampInt(v, lo, hi) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : 0;
}

function json(obj, status, headers) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...headers, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}
