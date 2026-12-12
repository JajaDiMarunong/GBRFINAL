// Authenticated uploads into the gbr-assets R2 bucket.
// GET/HEAD /<key path>   public, cached reads from R2
// PUT /<key path>   Authorization: Bearer <Firebase ID token>
// Only Firebase users with the `admin` claim (or a uid in ADMIN_UIDS) may write.

const JWKS_URL = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";
const MAX_BYTES = 95 * 1024 * 1024; // Workers request bodies are capped at 100 MB on most plans
const ALLOWED_PREFIXES = ["artworks/", "bundles/"];

let jwksCache = { keys: null, at: 0 };

function b64urlToBytes(s) {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "="));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}
const decodeJson = (s) => JSON.parse(new TextDecoder().decode(b64urlToBytes(s)));

async function getJwks() {
  if (jwksCache.keys && Date.now() - jwksCache.at < 3600_000) return jwksCache.keys;
  const res = await fetch(JWKS_URL);
  if (!res.ok) throw new Error("jwks fetch failed");
  jwksCache = { keys: (await res.json()).keys, at: Date.now() };
  return jwksCache.keys;
}

async function verifyFirebaseToken(token, projectId) {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("malformed token");
  const header = decodeJson(parts[0]);
  const claims = decodeJson(parts[1]);
  if (header.alg !== "RS256") throw new Error("bad alg");
  const jwk = (await getJwks()).find((k) => k.kid === header.kid);
  if (!jwk) throw new Error("unknown key");
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5", key, b64urlToBytes(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
  );
  if (!ok) throw new Error("bad signature");
  const now = Math.floor(Date.now() / 1000);
  if (claims.aud !== projectId || claims.iss !== `https://securetoken.google.com/${projectId}`) throw new Error("bad audience");
  if (!claims.exp || claims.exp < now || (claims.iat && claims.iat > now + 60)) throw new Error("expired");
  if (!claims.sub) throw new Error("no subject");
  return claims;
}

function cors(req, env) {
  const origin = req.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const local = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)
    || /^https:\/\/gbrfinal[a-z0-9-]*\.vercel\.app$/.test(origin); // Vercel preview deployments
  const h = {
    "Access-Control-Allow-Methods": "GET, HEAD, PUT, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  if (allowed.includes(origin) || local) h["Access-Control-Allow-Origin"] = origin;
  return h;
}

const json = (obj, status, headers) =>
  new Response(JSON.stringify(obj), { status, headers: { ...headers, "Content-Type": "application/json" } });

// Public, cached reads straight from R2 (works wherever the bucket's r2.dev address is blocked or rate-limited).
async function serveAsset(req, env, ctx) {
  const readHeaders = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Expose-Headers": "Content-Length, Content-Range, ETag",
    "Cross-Origin-Resource-Policy": "cross-origin",
  };
  let key;
  try { key = decodeURIComponent(new URL(req.url).pathname.slice(1)); } catch (_) { return new Response("Bad path", { status: 400, headers: readHeaders }); }
  if (!ALLOWED_PREFIXES.some((p) => key.startsWith(p)) || key.split("/").some((s) => !s || s === "." || s === "..")) {
    return new Response("Not found", { status: 404, headers: readHeaders });
  }
  const ranged = req.headers.has("Range");
  const cache = caches.default;
  const cacheKey = new Request(new URL(req.url).toString(), { method: "GET" });
  if (!ranged) {
    const hit = await cache.match(cacheKey);
    if (hit) return req.method === "HEAD" ? new Response(null, hit) : hit;
  }
  const obj = await env.ASSETS.get(key, ranged ? { range: req.headers } : undefined);
  if (!obj) return new Response("Not found", { status: 404, headers: readHeaders });
  const h = new Headers(readHeaders);
  obj.writeHttpMetadata(h);
  h.set("ETag", obj.httpEtag);
  h.set("Accept-Ranges", "bytes");
  // Bundles are written once under a new version folder; artwork files can be replaced, so cache those for less.
  h.set("Cache-Control", key.startsWith("bundles/") ? "public, max-age=31536000, immutable" : "public, max-age=86400");
  let status = 200;
  if (ranged && obj.range) {
    const r = obj.range;
    const start = r.offset ?? (r.suffix !== undefined ? obj.size - r.suffix : 0);
    const end = r.length !== undefined ? start + r.length - 1 : obj.size - 1;
    h.set("Content-Range", `bytes ${start}-${end}/${obj.size}`);
    h.set("Content-Length", String(end - start + 1));
    status = 206;
  } else {
    h.set("Content-Length", String(obj.size));
  }
  const res = new Response(req.method === "HEAD" ? null : obj.body, { status, headers: h });
  if (!ranged && req.method === "GET" && obj.size < 400 * 1024 * 1024) ctx.waitUntil(cache.put(cacheKey, res.clone()));
  return res;
}

export default {
  async fetch(req, env, ctx) {
    if (req.method === "GET" || req.method === "HEAD") return serveAsset(req, env, ctx);
    const headers = cors(req, env);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
    if (req.method !== "PUT") return json({ error: "Method not allowed" }, 405, headers);

    const bearer = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    let claims;
    try {
      claims = await verifyFirebaseToken(bearer, env.FIREBASE_PROJECT_ID);
    } catch (_) {
      return json({ error: "Not authorised" }, 401, headers);
    }
    const uids = (env.ADMIN_UIDS || "").split(",").map((s) => s.trim()).filter(Boolean);
    if (claims.admin !== true && !uids.includes(claims.sub)) return json({ error: "Not authorised" }, 403, headers);

    let key;
    try {
      key = decodeURIComponent(new URL(req.url).pathname.slice(1));
    } catch (_) {
      return json({ error: "Bad path" }, 400, headers);
    }
    if (!ALLOWED_PREFIXES.some((p) => key.startsWith(p)) || key.split("/").some((s) => !s || s === "." || s === "..")) {
      return json({ error: "Bad path" }, 400, headers);
    }
    const length = Number(req.headers.get("Content-Length") || 0);
    if (!length || length > MAX_BYTES) return json({ error: "Missing or oversized body" }, 413, headers);

    await env.ASSETS.put(key, req.body, {
      httpMetadata: {
        contentType: req.headers.get("Content-Type") || "application/octet-stream",
        cacheControl: "public, max-age=3600",
      },
    });
    return json({ ok: true, key }, 200, headers);
  },
};
