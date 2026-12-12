const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "https://bjbvqvzbzczjbatgmccb.supabase.co";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const RAILWAY_URL = "https://claude-code-railway-production.up.railway.app/v1/messages";

const ALLOWED_ORIGINS = new Set<string>([
  "https://resources.inboundonsteroids.com",
  "https://resources.risedtc.com",
  "https://ivanmanfredi.com",
  "https://www.ivanmanfredi.com",
]);

function allowedAdminEmails(): Set<string> {
  const raw = Deno.env.get("ADMIN_EMAILS") || "im@ivanmanfredi.com";
  return new Set(
    raw
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

function cors(origin: string | null): HeadersInit {
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, apikey, x-edit-token, x-internal-secret",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
    "Content-Type": "application/json",
  };
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

function timingSafeEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function authorize(req: Request): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const internalSecret = Deno.env.get("INTERNAL_FN_SECRET") || "";
  const reqInternal = req.headers.get("x-internal-secret") || "";
  if (internalSecret && reqInternal && timingSafeEqual(reqInternal, internalSecret)) {
    return { ok: true };
  }

  const editToken = req.headers.get("x-edit-token")?.trim() || "";
  if (editToken) {
    try {
      const chk = await fetch(SUPABASE_URL.replace(/\/$/, "") + "/functions/v1/lm-edit-token-check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: editToken }),
      });
      const cj = await chk.json().catch(() => ({}));
      if (cj && cj.ok === true) return { ok: true };
    } catch (_e) {
      return { ok: false, status: 503, error: "auth_unavailable" };
    }
    return { ok: false, status: 401, error: "unauthorized" };
  }

  const authHeader = req.headers.get("authorization") || "";
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim() || "";
  if (!token) {
    return { ok: false, status: 401, error: "unauthorized" };
  }

  if (SERVICE_KEY && timingSafeEqual(token, SERVICE_KEY)) {
    return { ok: true };
  }

  if (!SERVICE_KEY) {
    return { ok: false, status: 503, error: "server_misconfigured" };
  }

  try {
    const uRes = await fetch(SUPABASE_URL.replace(/\/$/, "") + "/auth/v1/user", {
      method: "GET",
      headers: {
        apikey: SERVICE_KEY,
        Authorization: "Bearer " + token,
      },
    });
    if (!uRes.ok) {
      return { ok: false, status: 401, error: "unauthorized" };
    }
    const user = await uRes.json().catch(() => null);
    const email = typeof user?.email === "string" ? user.email.trim().toLowerCase() : "";
    if (!email || !allowedAdminEmails().has(email)) {
      return { ok: false, status: 403, error: "forbidden" };
    }
    return { ok: true };
  } catch (_e) {
    return { ok: false, status: 503, error: "auth_unavailable" };
  }
}

async function pg(path: string, init: RequestInit): Promise<Response> {
  return await fetch(SUPABASE_URL + "/rest/v1/" + path, {
    ...init,
    headers: {
      ...(init.headers || {}),
      apikey: SERVICE_KEY,
      Authorization: "Bearer " + SERVICE_KEY,
      "Content-Type": "application/json",
      Prefer: "return=representation",
    },
  });
}

export default async function handler(req: Request): Promise<Response> {
  const origin = req.headers.get("origin");
  if (req.method === "OPTIONS") {
    if (origin && !ALLOWED_ORIGINS.has(origin)) {
      return new Response(null, { status: 403, headers: cors(null) });
    }
    return new Response(null, { status: 204, headers: cors(origin) });
  }
  if (origin && !ALLOWED_ORIGINS.has(origin)) {
    return new Response(JSON.stringify({ error: "origin_not_allowed" }), { status: 403, headers: cors(null) });
  }
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "method_not_allowed" }), { status: 405, headers: cors(origin) });
  }

  const auth = await authorize(req);
  if (!auth.ok) {
    return new Response(JSON.stringify({ error: auth.error }), { status: auth.status, headers: cors(origin) });
  }

  if (!SERVICE_KEY) {
    return new Response(JSON.stringify({ error: "service_key_not_configured" }), { status: 503, headers: cors(origin) });
  }

  let body: { candidate_id?: string; custom?: string } = {};
  try {
    body = await req.json();
  } catch (_) {
    return new Response(JSON.stringify({ error: "bad_json" }), { status: 400, headers: cors(origin) });
  }

  if (!body.candidate_id || typeof body.candidate_id !== "string") {
    return new Response(JSON.stringify({ error: "missing_candidate_id" }), { status: 400, headers: cors(origin) });
  }

  const encodedId = encodeURIComponent(body.candidate_id.trim());

  try {
    // Branch 1: custom angle provided — just patch it
    if (typeof body.custom === "string" && body.custom.trim().length > 0) {
      const patchRes = await pg("lm_idea_candidates?id=eq." + encodedId, {
        method: "PATCH",
        body: JSON.stringify({ post_angle: body.custom.trim() }),
      });
      if (!patchRes.ok) throw new Error("patch_custom:" + patchRes.status);
      return new Response(JSON.stringify({ ok: true, custom: true }), { status: 200, headers: cors(origin) });
    }

    const railwayApiKey = (Deno.env.get("RAILWAY_API_KEY") || Deno.env.get("RAILWAY_PROXY_KEY") || Deno.env.get("RAILWAY_CLAUDE_API_KEY")) || "";
    if (!railwayApiKey) {
      return new Response(
        JSON.stringify({ ok: false, error: "railway_api_key_not_configured" }),
        { status: 503, headers: cors(origin) },
      );
    }

    // Branch 2: generate 3 angles via Claude
    // a. Fetch candidate
    const cRes = await pg(
      "lm_idea_candidates?id=eq." + encodedId + "&select=raw_topic,normalized_topic,evidence",
      { method: "GET" },
    );
    if (!cRes.ok) throw new Error("fetch_candidate:" + cRes.status);
    const arr = await cRes.json();
    if (!Array.isArray(arr) || arr.length === 0) {
      return new Response(JSON.stringify({ error: "not_found" }), { status: 404, headers: cors(origin) });
    }
    const cand = arr[0];

    // b. Fetch prompt
    const pRes = await pg("content_prompts?slug=eq.idea-angle-options&select=body", { method: "GET" });
    if (!pRes.ok) throw new Error("fetch_prompt:" + pRes.status);
    const pArr = await pRes.json();
    if (!Array.isArray(pArr) || pArr.length === 0) {
      return new Response(
        JSON.stringify({ error: "prompt_not_found", slug: "idea-angle-options" }),
        { status: 404, headers: cors(origin) },
      );
    }
    const promptBody: string = pArr[0].body || "";

    // c. Build prompt
    const topic = (cand.normalized_topic || cand.raw_topic || "").toString();
    const evidence = Array.isArray(cand.evidence) ? cand.evidence.slice(0, 3) : (cand.evidence || "");
    const prompt = promptBody
      .replace("{TOPIC}", topic)
      .replace("{EVIDENCE}", JSON.stringify(evidence));

    // d. Call Railway Claude proxy
    const claudeRes = await fetch(RAILWAY_URL, {
      method: "POST",
      headers: {
        "X-API-Key": railwayApiKey,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        max_tokens: 1200,
        messages: [{ role: "user", content: prompt }],
      }),
    });
    if (!claudeRes.ok) {
      const errText = await claudeRes.text().catch(() => "");
      throw new Error("claude_proxy:" + claudeRes.status + " " + errText.slice(0, 200));
    }
    const claudeJson = await claudeRes.json();
    const text: string = claudeJson?.content?.[0]?.text || "";

    // e. Parse strict JSON
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start === -1 || end === -1) {
      return new Response(
        JSON.stringify({ ok: false, error: "no_json_in_response", raw: text.slice(0, 300) }),
        { status: 502, headers: cors(origin) },
      );
    }
    let parsed: { angles?: Array<{ key: string; label: string; angle: string }> };
    try {
      parsed = JSON.parse(text.slice(start, end + 1));
    } catch (_e) {
      return new Response(
        JSON.stringify({ ok: false, error: "json_parse_failed", raw: text.slice(0, 300) }),
        { status: 502, headers: cors(origin) },
      );
    }

    const angles = parsed.angles;
    if (!Array.isArray(angles) || angles.length !== 3) {
      return new Response(
        JSON.stringify({ ok: false, error: "need 3", got: Array.isArray(angles) ? angles.length : -1, raw: text.slice(0, 300) }),
        { status: 502, headers: cors(origin) },
      );
    }

    // f. PATCH angle_options onto the candidate
    const patchRes = await pg("lm_idea_candidates?id=eq." + encodedId, {
      method: "PATCH",
      body: JSON.stringify({ angle_options: angles }),
    });
    if (!patchRes.ok) throw new Error("patch_angles:" + patchRes.status);

    // g. Return
    return new Response(JSON.stringify({ ok: true, angle_options: angles }), { status: 200, headers: cors(origin) });
  } catch (e) {
    return new Response(
      JSON.stringify({ ok: false, error: String(e && (e as Error).message || e) }),
      { status: 502, headers: cors(origin) },
    );
  }
}

if (import.meta.main) Deno.serve(handler);
