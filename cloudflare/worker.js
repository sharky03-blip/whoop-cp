// WHOOP MCP server for Cloudflare Workers (free tier).
// Paste this whole file into the Cloudflare Worker editor.
//
// Needs (set in the Worker's Settings):
//   Secrets:   WHOOP_CLIENT_ID, WHOOP_CLIENT_SECRET, URL_SECRET
//   KV binding: TOKENS
//
// URLs (replace <secret> with your URL_SECRET):
//   https://<worker>.workers.dev/<secret>/login   -> log in to WHOOP once
//   https://<worker>.workers.dev/<secret>/mcp     -> the connector URL for Claude

const API_BASE = "https://api.prod.whoop.com/developer";
const AUTH_URL = "https://api.prod.whoop.com/oauth/oauth2/auth";
const TOKEN_URL = "https://api.prod.whoop.com/oauth/oauth2/token";
const SCOPES = "read:recovery read:cycles read:workout read:sleep read:profile read:body_measurement offline";

// ------------------------------------------------------------ auth / tokens

async function tokenRequest(env, data) {
  const body = new URLSearchParams({
    ...data,
    client_id: env.WHOOP_CLIENT_ID,
    client_secret: env.WHOOP_CLIENT_SECRET,
  });
  const r = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!r.ok) throw new Error(`WHOOP token request failed (${r.status}): ${await r.text()}`);
  return r.json();
}

async function saveTokens(env, tok, oldRefresh) {
  tok.expires_at = Date.now() + (Number(tok.expires_in || 3600) - 60) * 1000;
  if (!tok.refresh_token && oldRefresh) tok.refresh_token = oldRefresh;
  await env.TOKENS.put("tokens", JSON.stringify(tok));
  return tok;
}

async function getAccessToken(env, forceRefresh = false) {
  const raw = await env.TOKENS.get("tokens");
  if (!raw) throw new Error("Not logged in to WHOOP yet. Open your /login link once.");
  const tok = JSON.parse(raw);
  if (!forceRefresh && Date.now() < (tok.expires_at || 0)) return tok.access_token;
  const fresh = await tokenRequest(env, {
    grant_type: "refresh_token",
    refresh_token: tok.refresh_token,
    scope: "offline",
  });
  const saved = await saveTokens(env, fresh, tok.refresh_token);
  return saved.access_token;
}

// ------------------------------------------------------------ WHOOP API

async function apiGet(env, path, params) {
  const url = new URL(API_BASE + path);
  if (params) for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  let token = await getAccessToken(env);
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (r.status === 429) { await new Promise((res) => setTimeout(res, 1500 * (attempt + 1))); continue; }
    if (r.status === 401 && attempt === 0) { token = await getAccessToken(env, true); continue; }
    if (!r.ok) throw new Error(`WHOOP API ${path} failed (${r.status}): ${await r.text()}`);
    return r.json();
  }
  throw new Error(`WHOOP API ${path} kept failing (rate limited?)`);
}

async function fetchRange(env, path, days, maxRecords = 500) {
  const end = new Date();
  const start = new Date(end.getTime() - days * 86400000);
  const params = { start: start.toISOString(), end: end.toISOString(), limit: "25" };
  const records = [];
  while (true) {
    const data = await apiGet(env, path, params);
    records.push(...(data.records || []));
    if (!data.next_token || records.length >= maxRecords) break;
    params.nextToken = data.next_token;
  }
  return records;
}

// ------------------------------------------------------------ cleaning

const num = (x) => typeof x === "number" && !Number.isNaN(x);
const round = (x, d = 1) => (num(x) ? Math.round(x * 10 ** d) / 10 ** d : null);
const msToH = (ms) => (num(ms) ? round(ms / 3600000, 2) : null);
const day = (ts) => (ts ? ts.slice(0, 10) : null);

function cleanRecovery(r) {
  const s = r.score || {};
  return {
    date: day(r.created_at),
    state: r.score_state ?? null,
    recovery_pct: s.recovery_score ?? null,
    hrv_ms: round(s.hrv_rmssd_milli),
    resting_hr: s.resting_heart_rate ?? null,
    spo2_pct: round(s.spo2_percentage),
    skin_temp_c: round(s.skin_temp_celsius),
    calibrating: s.user_calibrating ?? null,
  };
}

function cleanSleep(r) {
  const s = r.score || {};
  const st = s.stage_summary || {};
  const need = s.sleep_needed || {};
  const inBed = st.total_in_bed_time_milli, awake = st.total_awake_time_milli;
  return {
    date: day(r.end),
    start: r.start ?? null,
    end: r.end ?? null,
    nap: r.nap ?? null,
    hours_asleep: num(inBed) && num(awake) ? msToH(inBed - awake) : null,
    hours_in_bed: msToH(inBed),
    light_h: msToH(st.total_light_sleep_time_milli),
    deep_h: msToH(st.total_slow_wave_sleep_time_milli),
    rem_h: msToH(st.total_rem_sleep_time_milli),
    disturbances: st.disturbance_count ?? null,
    performance_pct: s.sleep_performance_percentage ?? null,
    consistency_pct: s.sleep_consistency_percentage ?? null,
    efficiency_pct: round(s.sleep_efficiency_percentage),
    respiratory_rate: round(s.respiratory_rate),
    sleep_need_baseline_h: msToH(need.baseline_milli),
    sleep_debt_h: msToH(need.need_from_sleep_debt_milli),
  };
}

function cleanCycle(r) {
  const s = r.score || {};
  return {
    date: day(r.start),
    strain: round(s.strain),
    calories: num(s.kilojoule) ? Math.round(s.kilojoule / 4.184) : null,
    avg_hr: s.average_heart_rate ?? null,
    max_hr: s.max_heart_rate ?? null,
    steps: r.step_count ?? null,
    in_progress: r.end == null,
  };
}

function cleanWorkout(r) {
  const s = r.score || {};
  const zones = {};
  for (const [k, v] of Object.entries(s.zone_durations || {})) {
    if (num(v)) zones[k.replace("_milli", "")] = Math.round(v / 60000);
  }
  const mins = r.start && r.end ? Math.round((Date.parse(r.end) - Date.parse(r.start)) / 60000) : null;
  return {
    date: day(r.start),
    sport: r.sport_name ?? r.sport_id ?? null,
    minutes: num(mins) ? mins : null,
    strain: round(s.strain),
    avg_hr: s.average_heart_rate ?? null,
    max_hr: s.max_heart_rate ?? null,
    calories: num(s.kilojoule) ? Math.round(s.kilojoule / 4.184) : null,
    distance_km: num(s.distance_meter) ? round(s.distance_meter / 1000, 2) : null,
    zone_minutes: Object.keys(zones).length ? zones : null,
  };
}

function stats(values) {
  const v = values.filter(num);
  if (!v.length) return null;
  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  const out = { avg: round(mean(v)), min: round(Math.min(...v)), max: round(Math.max(...v)), n: v.length };
  if (v.length >= 4) {
    const half = Math.floor(v.length / 2); // newest first
    out.recent_vs_older = round(mean(v.slice(0, half)) - mean(v.slice(half)));
  }
  return out;
}

// ------------------------------------------------------------ tools

const daysProp = (def) => ({ type: "integer", description: "How many days back to look", default: def, minimum: 1, maximum: 365 });

const TOOLS = {
  get_today: {
    description: "Quick snapshot of today: latest recovery, last night's sleep, and today's strain and steps so far.",
    inputSchema: { type: "object", properties: {} },
    run: async (env) => {
      await getAccessToken(env); // refresh once before parallel calls
      const [rec, slp, cyc] = await Promise.all([
        fetchRange(env, "/v2/recovery", 2),
        fetchRange(env, "/v2/activity/sleep", 2),
        fetchRange(env, "/v2/cycle", 2),
      ]);
      const mainSleep = slp.filter((s) => !s.nap);
      return {
        recovery: rec[0] ? cleanRecovery(rec[0]) : null,
        last_sleep: mainSleep[0] ? cleanSleep(mainSleep[0]) : null,
        strain_today: cyc[0] ? cleanCycle(cyc[0]) : null,
      };
    },
  },
  get_recovery: {
    description: "Daily recovery for the last N days: recovery %, HRV (ms), resting heart rate, SpO2, skin temp. Newest first.",
    inputSchema: { type: "object", properties: { days: daysProp(7) } },
    run: async (env, a) => (await fetchRange(env, "/v2/recovery", a.days || 7)).map(cleanRecovery),
  },
  get_sleep: {
    description: "Sleep for the last N days: hours asleep, stages (light/deep/REM), performance, consistency, efficiency, sleep debt. Newest first.",
    inputSchema: { type: "object", properties: { days: daysProp(7), include_naps: { type: "boolean", default: false } } },
    run: async (env, a) => {
      const out = (await fetchRange(env, "/v2/activity/sleep", a.days || 7)).map(cleanSleep);
      return a.include_naps ? out : out.filter((s) => !s.nap);
    },
  },
  get_strain: {
    description: "Daily strain for the last N days: day strain, calories, steps, avg/max heart rate. Newest first.",
    inputSchema: { type: "object", properties: { days: daysProp(7) } },
    run: async (env, a) => (await fetchRange(env, "/v2/cycle", a.days || 7)).map(cleanCycle),
  },
  get_workouts: {
    description: "Workouts for the last N days: sport, duration, strain, heart rate, calories, distance, minutes in each HR zone. Newest first.",
    inputSchema: { type: "object", properties: { days: daysProp(14) } },
    run: async (env, a) => (await fetchRange(env, "/v2/activity/workout", a.days || 14)).map(cleanWorkout),
  },
  get_trends: {
    description: "Summary stats over the last N days (default 30) for recovery, HRV, resting HR, sleep, strain and steps: averages, ranges, recent-vs-older change, green/red day counts, workouts by sport. Use for 'how am I trending' questions.",
    inputSchema: { type: "object", properties: { days: daysProp(30) } },
    run: async (env, a) => {
      const days = a.days || 30;
      await getAccessToken(env); // refresh once before parallel calls
      const [r, s, c, w] = await Promise.all([
        fetchRange(env, "/v2/recovery", days),
        fetchRange(env, "/v2/activity/sleep", days),
        fetchRange(env, "/v2/cycle", days),
        fetchRange(env, "/v2/activity/workout", days),
      ]);
      const rec = r.map(cleanRecovery);
      const slp = s.map(cleanSleep).filter((x) => !x.nap);
      const cyc = c.map(cleanCycle).filter((x) => !x.in_progress);
      const wko = w.map(cleanWorkout);
      const bySport = {};
      for (const x of wko) bySport[String(x.sport)] = (bySport[String(x.sport)] || 0) + 1;
      return {
        period_days: days,
        recovery_pct: stats(rec.map((x) => x.recovery_pct)),
        green_days: rec.filter((x) => (x.recovery_pct ?? 0) >= 67).length,
        red_days: rec.filter((x) => x.recovery_pct != null && x.recovery_pct < 34).length,
        hrv_ms: stats(rec.map((x) => x.hrv_ms)),
        resting_hr: stats(rec.map((x) => x.resting_hr)),
        hours_asleep: stats(slp.map((x) => x.hours_asleep)),
        sleep_performance_pct: stats(slp.map((x) => x.performance_pct)),
        sleep_consistency_pct: stats(slp.map((x) => x.consistency_pct)),
        day_strain: stats(cyc.map((x) => x.strain)),
        steps: stats(cyc.map((x) => x.steps)),
        workouts_total: wko.length,
        workouts_by_sport: bySport,
        note: "recent_vs_older = average of the most recent half of the period minus the older half (positive = going up).",
      };
    },
  },
  get_profile: {
    description: "The WHOOP user's name plus body measurements (height, weight, max heart rate).",
    inputSchema: { type: "object", properties: {} },
    run: async (env) => {
      const prof = await apiGet(env, "/v2/user/profile/basic");
      let body = {};
      try { body = await apiGet(env, "/v2/user/measurement/body"); } catch (_) {}
      return {
        name: `${prof.first_name || ""} ${prof.last_name || ""}`.trim(),
        height_m: body.height_meter ?? null,
        weight_kg: body.weight_kilogram ?? null,
        max_heart_rate: body.max_heart_rate ?? null,
      };
    },
  },
};

// ------------------------------------------------------------ MCP (JSON-RPC over HTTP)

async function handleRpc(env, msg) {
  const { id, method, params = {} } = msg;
  const reply = (result) => ({ jsonrpc: "2.0", id, result });
  const fail = (code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

  if (id === undefined || id === null) return null; // notification: no response

  switch (method) {
    case "initialize":
      return reply({
        protocolVersion: params.protocolVersion || "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "whoop", version: "1.0.0" },
        instructions: "Read-only access to the user's WHOOP recovery, sleep, strain, workouts and trends.",
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({
        tools: Object.entries(TOOLS).map(([name, t]) => ({
          name, description: t.description, inputSchema: t.inputSchema,
          annotations: { readOnlyHint: true },
        })),
      });
    case "tools/call": {
      const tool = TOOLS[params.name];
      if (!tool) return fail(-32602, `Unknown tool: ${params.name}`);
      try {
        const result = await tool.run(env, params.arguments || {});
        return reply({ content: [{ type: "text", text: JSON.stringify(result) }] });
      } catch (e) {
        return reply({ content: [{ type: "text", text: `Error: ${e.message}` }], isError: true });
      }
    }
    default:
      return fail(-32601, `Method not found: ${method}`);
  }
}

// ------------------------------------------------------------ HTTP routing

const html = (body, status = 200) =>
  new Response(`<!doctype html><meta name=viewport content="width=device-width"><body style="font-family:system-ui;padding:2em"><h2>${body}</h2>`,
    { status, headers: { "Content-Type": "text/html" } });

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean); // ["<secret>", "mcp"] or ["callback"]

    for (const k of ["WHOOP_CLIENT_ID", "WHOOP_CLIENT_SECRET", "URL_SECRET"]) {
      if (!env[k]) return html(`Setup not finished: missing secret ${k}.`, 500);
    }
    if (!env.TOKENS) return html("Setup not finished: missing KV binding TOKENS.", 500);

    // WHOOP sends you back here after login. Protected by the one-time state value.
    if (parts.length === 1 && parts[0] === "callback") {
      const state = url.searchParams.get("state");
      const code = url.searchParams.get("code");
      if (url.searchParams.get("error")) return html(`WHOOP login error: ${url.searchParams.get("error_description") || url.searchParams.get("error")}`, 400);
      if (!state || !code || !(await env.TOKENS.get(`state:${state}`))) return html("Login link expired or invalid. Open your /login link again.", 400);
      await env.TOKENS.delete(`state:${state}`);
      const tok = await tokenRequest(env, {
        grant_type: "authorization_code",
        code,
        redirect_uri: `${url.origin}/callback`,
      });
      await saveTokens(env, tok);
      let who = "";
      try { const p = await apiGet(env, "/v2/user/profile/basic"); who = ` as ${p.first_name || ""} ${p.last_name || ""}`.trimEnd(); } catch (_) {}
      return html(`Connected${who}. You can close this tab.`);
    }

    // Everything else must start with the secret.
    const want = String(env.URL_SECRET).trim().replace(/^["']|["']$/g, "");
    const got = decodeURIComponent(parts[0] || "").trim();
    if (parts.length !== 2 || !safeEqual(got, want)) {
      // Temporary setup helper: explains the mismatch without revealing the secret.
      if (parts.length === 2 && (parts[1] === "login" || parts[1] === "mcp")) {
        return html(`Not found. Setup check: the link had ${got.length} characters before /${parts[1]}, ` +
          `your saved URL_SECRET has ${want.length} (raw ${String(env.URL_SECRET).length}). ` +
          `First 4 match: ${got.slice(0, 4) === want.slice(0, 4) ? "yes" : "no"}.`, 404);
      }
      return new Response(`Not found (path has ${parts.length} part${parts.length === 1 ? "" : "s"})`, { status: 404 });
    }

    if (parts[1] === "login" && request.method === "GET") {
      const state = crypto.randomUUID();
      await env.TOKENS.put(`state:${state}`, "1", { expirationTtl: 600 });
      const auth = new URL(AUTH_URL);
      auth.search = new URLSearchParams({
        client_id: env.WHOOP_CLIENT_ID,
        redirect_uri: `${url.origin}/callback`,
        response_type: "code",
        scope: SCOPES,
        state,
      }).toString();
      return Response.redirect(auth.toString(), 302);
    }

    if (parts[1] === "mcp") {
      if (request.method === "GET") return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
      if (request.method === "DELETE") return new Response(null, { status: 204 });
      if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
      let body;
      try { body = await request.json(); } catch { return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400); }
      if (Array.isArray(body)) {
        const out = (await Promise.all(body.map((m) => handleRpc(env, m)))).filter(Boolean);
        return out.length ? json(out) : new Response(null, { status: 202 });
      }
      const out = await handleRpc(env, body);
      return out ? json(out) : new Response(null, { status: 202 });
    }

    return new Response("Not found", { status: 404 });
  },
};
