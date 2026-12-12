// GBR museum AI: the visitor chat (Kuya Davon) and the admin "AI fill" helper, on Cloudflare Workers.
// POST /  { messages, jsonMode?, systemPrompt?, maxTokens? }  ->  { content, model, finishReason }
//
// Chat answers are grounded in the live artwork records from Firebase and checked before they are sent.
// The client never supplies chat instructions; only admin JSON requests may bring their own prompt.

import {
  NO_DETAIL_REPLY, toRecords, buildContext, buildSystemPrompt, findUngrounded, keepIdentity,
} from "./grounding.js";

const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
// Groq limits tokens per minute separately for each model, so a rate-limited model is skipped, not waited on.
const CHAT_MODELS = [
  "openai/gpt-oss-20b",
  "llama-3.3-70b-versatile",
  "openai/gpt-oss-120b",
  "llama-3.1-8b-instant",
];
const JSON_MODELS = [
  "llama-3.3-70b-versatile",
  "llama-3.1-8b-instant",
  "openai/gpt-oss-20b",
  "openai/gpt-oss-120b",
];
const CHAT_RATE_LIMIT = 12;   // per minute per visitor
const JSON_RATE_LIMIT = 30;
const ARTWORK_TTL_MS = 60_000;

// ---- helpers --------------------------------------------------------------------------------

function corsHeaders(req, env) {
  const origin = req.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const ok = allowed.includes(origin)
    || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)
    || /^https:\/\/gbrfinal[a-z0-9-]*\.vercel\.app$/.test(origin);
  const h = {
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Expose-Headers": "Retry-After",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  if (ok) h["Access-Control-Allow-Origin"] = origin;
  return h;
}

const reply = (obj, status, headers, extra = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { ...headers, ...extra, "Content-Type": "application/json" } });

const buckets = new Map();
function rateLimit(key, limit) {
  const now = Date.now();
  if (buckets.size > 2000) for (const [k, v] of buckets) if (now > v.resetAt) buckets.delete(k);
  const e = buckets.get(key);
  if (!e || now > e.resetAt) {
    buckets.set(key, { count: 1, resetAt: now + 60_000 });
    return { ok: true };
  }
  if (e.count >= limit) return { ok: false, retryAfter: Math.ceil((e.resetAt - now) / 1000) };
  e.count += 1;
  return { ok: true };
}

const clip = (s, n) => String(s ?? "").slice(0, n).replace(/[<>]/g, "");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function retryAfterMs(res, text) {
  const h = Number(res.headers.get("retry-after"));
  if (Number.isFinite(h) && h > 0) return Math.round(h * 1000);
  const m = /try again in ([0-9.]+)\s*s/i.exec(text);
  return m ? Math.round(Number(m[1]) * 1000) : null;
}

// ---- artwork records (cached so most chats never wait on Firebase) ---------------------------

let artworkCache = { at: 0, records: [] };
async function loadRecords(env, ctx) {
  if (artworkCache.records.length && Date.now() - artworkCache.at < ARTWORK_TTL_MS) return artworkCache.records;
  try {
    const res = await fetch(`${env.FIREBASE_URL}/artworks.json`, { cf: { cacheTtl: 30 } });
    if (!res.ok) throw new Error(`firebase ${res.status}`);
    const records = toRecords(await res.json());
    artworkCache = { at: Date.now(), records };
    return records;
  } catch (err) {
    console.warn("[ai] artwork fetch failed:", err.message);
    return artworkCache.records; // stale is better than nothing
  }
}

// ---- Groq -----------------------------------------------------------------------------------

async function postGroq(env, payload) {
  return fetch(GROQ_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.GROQ_API_KEY}` },
    body: JSON.stringify(payload),
  });
}

async function callGroq(env, model, system, messages, { json = false, maxTokens, temperature }) {
  const payload = {
    model,
    messages: [{ role: "system", content: system }, ...messages],
    temperature: temperature ?? (json ? 0.1 : 0.2),
    max_tokens: maxTokens,
  };
  if (json) payload.response_format = { type: "json_object" };
  if (model.includes("gpt-oss")) payload.reasoning_effort = "low";
  let res = await postGroq(env, payload);
  if (res.status === 400) {
    await res.text();
    delete payload.response_format;
    delete payload.reasoning_effort;
    res = await postGroq(env, payload);
  }
  if (!res.ok) {
    const text = await res.text();
    console.error("[ai] groq error", res.status, model, text.slice(0, 200));
    return { model, content: "", finishReason: null, status: res.status, detail: text.slice(0, 160), retryAfterMs: retryAfterMs(res, text) };
  }
  const data = await res.json();
  const choice = data.choices?.[0];
  return {
    model,
    content: String(choice?.message?.content ?? "").trim(),
    finishReason: choice?.finish_reason ?? null,
    status: 200,
    retryAfterMs: null,
  };
}

// Try the preferred model first; fall through the list when a model is unavailable.
async function chatCompletion(env, models, system, messages, opts) {
  let last = null;
  let rateLimited = null;
  for (const model of [...new Set(models)].slice(0, 4)) {
    const attempt = await callGroq(env, model, system, messages, opts);
    if (attempt.content) return attempt;
    last = attempt;
    if (attempt.status === 401) break;
    if (attempt.status === 429) { rateLimited = attempt; continue; } // try the next model right away
    if (attempt.finishReason === "length") opts = { ...opts, maxTokens: Math.min((opts.maxTokens || 300) * 2, 8000) };
  }
  // Every model was busy: wait briefly once, then give the first one a last chance.
  if (rateLimited && last?.status === 429) {
    await sleep(Math.min(Math.max(rateLimited.retryAfterMs || 1500, 600), 2500));
    const again = await callGroq(env, models[0], system, messages, opts);
    if (again.content) return again;
  }
  return rateLimited ? { ...last, status: 429, retryAfterMs: rateLimited.retryAfterMs } : last;
}

// ---- request handlers -----------------------------------------------------------------------

async function hashText(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function handleChat(env, ctx, messages, headers) {
  const records = await loadRecords(env, ctx);
  const context = buildContext(records, messages);
  const system = buildSystemPrompt(env, context, records.length);

  // Visitors ask the same first questions all day ("hi", "tell me about X"), so single-turn answers are cached
  // for a few minutes. The key includes the records, so editing an artwork changes it immediately.
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const single = messages.length === 1;
  let cacheKey = null;
  if (cache && single) {
    cacheKey = new Request(`https://ai-cache.invalid/${await hashText(system + "\n" + messages[0].content.toLowerCase().trim())}`);
    const hit = await cache.match(cacheKey);
    if (hit) return reply(await hit.json(), 200, headers, { "X-Guide-Cache": "hit" });
  }
  const opts = { maxTokens: 300, temperature: 0.2 };

  let attempt = await chatCompletion(env, CHAT_MODELS, system, messages, opts);
  if (!attempt?.content) {
    const status = attempt?.status === 429 ? 429 : 502;
    return reply(
      {
        error: status === 429 ? "The guide is answering a lot of visitors right now. Please ask again in a few seconds." : "AI service unavailable",
        upstreamStatus: attempt?.status ?? null,
        detail: attempt?.detail ?? null,
      },
      status, headers, status === 429 ? { "Retry-After": "4" } : {},
    );
  }

  let text = attempt.content;
  let bad = findUngrounded(text, records, messages);
  if (bad.length) {
    console.warn("[ai] ungrounded reply, retrying:", bad.join(", "));
    const strict = `${system}\n\nSTRICT: your previous answer mentioned ${bad.join(", ")}, which is not written in the RECORDS. Answer again using ONLY facts written in the RECORDS. If the records do not say, tell the visitor you don't have that detail.`;
    const second = await chatCompletion(env, [attempt.model, ...CHAT_MODELS], strict, messages, { ...opts, temperature: 0.1 });
    if (second?.content) {
      text = second.content;
      attempt = second;
      bad = findUngrounded(text, records, messages);
    }
    if (bad.length) {
      console.warn("[ai] still ungrounded, using safe reply:", bad.join(", "));
      text = NO_DETAIL_REPLY;
    }
  }
  const out = { content: keepIdentity(text), model: attempt.model, finishReason: attempt.finishReason };
  if (cache && cacheKey) {
    ctx.waitUntil(cache.put(cacheKey, new Response(JSON.stringify(out), {
      headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=600" },
    })));
  }
  return reply(out, 200, headers);
}

// Admin "AI fill": the admin page supplies its own prompt and expects JSON back.
async function handleJson(env, messages, systemPrompt, requestedMax, headers) {
  const perMessageCap = 24000;
  let msgs = messages.slice(-20).map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", content: clip(m.content, perMessageCap) }));
  const totalCap = 48000;
  let total = msgs.reduce((s, m) => s + m.content.length, 0);
  while (total > totalCap && msgs.length > 1) { total -= msgs[0].content.length; msgs = msgs.slice(1); }
  if (total > totalCap) msgs[0] = { ...msgs[0], content: msgs[0].content.slice(0, totalCap) };
  const r = Number(requestedMax);
  let maxTokens = Number.isFinite(r) && r > 0 ? Math.min(Math.max(Math.trunc(r), 256), 8000) : 2600;
  const system = systemPrompt || "Reply with a single JSON object.";

  let last = null;
  for (const model of JSON_MODELS.slice(0, 3)) {
    const attempt = await callGroq(env, model, system, msgs, { json: true, maxTokens });
    if (attempt.content) {
      return reply({ content: attempt.content, model: attempt.model, finishReason: attempt.finishReason }, 200, headers);
    }
    last = attempt;
    if ([401, 403, 429].includes(attempt.status)) break;
    if (attempt.finishReason === "length") maxTokens = Math.min(maxTokens * 2, 8000);
  }
  if (last?.status === 429) {
    return reply(
      { error: "The AI is rate limited right now. Please wait a few seconds and try again.", model: last.model, upstreamStatus: 429 },
      429, headers, { "Retry-After": String(Math.max(1, Math.ceil((last.retryAfterMs ?? 9500) / 1000))) },
    );
  }
  return reply(
    {
      error: last?.finishReason === "length"
        ? "The answer was cut off before it finished. Please try again."
        : "The AI returned an empty answer. Please try again in a moment.",
      model: last?.model ?? null, finishReason: last?.finishReason ?? null, upstreamStatus: last?.status ?? null,
    },
    502, headers,
  );
}

export default {
  async fetch(req, env, ctx) {
    const headers = corsHeaders(req, env);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
    if (req.method !== "POST") return reply({ error: "Method not allowed" }, 405, headers);
    if (!env.GROQ_API_KEY) return reply({ error: "The museum guide is not configured right now." }, 500, headers);

    let body;
    try { body = await req.json(); } catch (_) { return reply({ error: "Invalid JSON" }, 400, headers); }
    const { messages, systemPrompt, jsonMode, maxTokens } = body || {};
    if (!Array.isArray(messages) || !messages.length) return reply({ error: "Invalid messages array" }, 400, headers);

    const ip = req.headers.get("CF-Connecting-IP") || "unknown";
    const json = !!jsonMode;
    const rl = rateLimit(`${ip}:${json ? "json" : "chat"}`, json ? JSON_RATE_LIMIT : CHAT_RATE_LIMIT);
    if (!rl.ok) return reply({ error: "Rate limited. Try again later." }, 429, headers, { "Retry-After": String(rl.retryAfter) });

    try {
      if (json) return await handleJson(env, messages, systemPrompt, maxTokens, headers);

      // Chat: keep only the recent turns and cap their size; the instructions are always built here.
      let msgs = messages.slice(-8).map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", content: clip(m.content, 1200) }));
      let chars = msgs.reduce((s, m) => s + m.content.length, 0);
      while (chars > 4000 && msgs.length > 1) { chars -= msgs[0].content.length; msgs = msgs.slice(1); }
      while (msgs.length && msgs[0].role !== "user") msgs = msgs.slice(1);
      if (!msgs.length) return reply({ error: "Invalid messages array" }, 400, headers);
      return await handleChat(env, ctx, msgs, headers);
    } catch (err) {
      console.error("[ai] error:", err && err.message);
      return reply({ error: "Internal server error" }, 500, headers);
    }
  },
};
