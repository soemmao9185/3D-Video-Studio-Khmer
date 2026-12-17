// 3D Video Studio Khmer — backend (no npm packages needed, Node.js 20+).
// Run:  node server.js     (or: npm start)
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/* ---------- .env (tiny parser, so no dotenv package is needed) ---------- */
try {
  for (const line of fs.readFileSync(path.join(__dirname, ".env"), "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
} catch { /* no .env file: use real environment variables */ }

const env = (k, d = "") => process.env[k] || d;
const realKey = (k) => (k && !/^put_your|your_real_key|^sk-\.\.\.$/i.test(k) ? k : "");
const PORT = Number(env("PORT", "3000"));
const OPENAI_KEY = realKey(env("OPENAI_API_KEY"));
const GEMINI_KEY = realKey(env("GEMINI_API_KEY"));
const OPENAI_BASE = env("OPENAI_BASE_URL", "https://api.openai.com/v1");
const GEMINI_BASE = env("GEMINI_BASE_URL", "https://generativelanguage.googleapis.com/v1beta");
const TEXT_MODEL = env("OPENAI_MODEL", "gpt-4o-mini");
const OPENAI_IMAGE_MODELS = [env("OPENAI_IMAGE_MODEL", "gpt-image-1"), "gpt-image-1"];
const GEMINI_TEXT_MODELS = [env("GEMINI_TEXT_MODEL", "gemini-3.5-flash-lite"), "gemini-3.8-flash", "gemini-2.5-flash"];
const GEMINI_IMAGE_MODELS = [env("GEMINI_IMAGE_MODEL", "gemini-3.1-flash-lite-image"), "gemini-3.1-flash-image", "gemini-2.5-flash-image"];
const IMAGE_PROVIDER = env("IMAGE_PROVIDER") || (OPENAI_KEY ? "openai" : GEMINI_KEY ? "gemini" : "none");
const PLAN_PROVIDER = OPENAI_KEY ? "openai" : GEMINI_KEY ? "gemini" : "none";
const allowedOrigins = env("ALLOWED_ORIGINS").split(",").map((x) => x.trim()).filter(Boolean);

if (PLAN_PROVIDER === "none") {
  // Do not exit: the site must still start (e.g. on Render) so the problem is visible in the page and /api/health.
  console.error("WARNING: no API key found. Set OPENAI_API_KEY (or GEMINI_API_KEY) in .env, or in Render > Environment.");
}
const NO_KEY = { error: "Server មិនទាន់មាន API key ទេ។ សូមដាក់ OPENAI_API_KEY ក្នុង Render > Environment (ឬ .env) រួច Deploy ម្ដងទៀត។" };

/* ---------- small helpers ---------- */
const uniq = (a) => [...new Set(a.filter(Boolean))];
const clamp = (n, a, b) => Math.min(b, Math.max(a, n));
const hex = (v, d) => (/^#[0-9a-fA-F]{6}$/.test(v) ? v : d);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

async function postJson(url, headers, body, timeout = 120000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  try {
    const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body), signal: ctl.signal });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    if (!r.ok) throw new HttpError(r.status, (json && (json.error?.message || json.error)) || text.slice(0, 300));
    return json;
  } finally { clearTimeout(timer); }
}

/* ---------- limits ---------- */
const hits = new Map();
function limited(ip, bucket, max) {
  const now = Date.now(), key = bucket + ip;
  const list = (hits.get(key) || []).filter((t) => now - t < 15 * 60 * 1000);
  list.push(now); hits.set(key, list);
  return list.length > max;
}
const PLAN_MAX = Number(env("RATE_LIMIT_PER_15_MIN", "20"));
const IMAGE_MAX = Number(env("IMAGE_LIMIT_PER_15_MIN", "120"));

/* ---------- text: story plan ---------- */
const types = ["temple", "person", "house", "tree", "box", "sphere", "torus", "cylinder", "cone", "pyramid", "gem", "star"];
const anims = ["none", "spin", "float", "bounce", "orbit", "pulse"];
const cams = ["still", "zoom", "pan", "circle"];
const motions = ["zin", "zout", "left", "right", "up"];
const allowedStyles = new Set(["pixar", "3d", "realistic", "cartoon"]);
const allowedAspects = new Set(["16:9", "9:16", "1:1"]);
const allowedQualities = new Set(["720", "1080"]);
const allowedDurations = new Set([30, 60, 90, 120]);

const SYSTEM = [
  "You are a storyboard writer for a Khmer-language animated video studio.",
  "Reply with ONLY one JSON object, no markdown.",
  'Shape: {"characters":string,"scenes":[{"titleKm":string,"titleEn":string,"subKm":string,"subEn":string,"imagePrompt":string,"motion":"zin|zout|left|right|up","bg1":"#rrggbb","bg2":"#rrggbb","cam":"still|zoom|pan|circle","objects":[{"type":"person|temple|tree|house|box|sphere|torus|cylinder|cone|pyramid|gem|star","color":"#rrggbb","x":number,"y":number,"z":number,"s":number,"anim":"none|spin|float|bounce|orbit|pulse"}]}]}',
  '"characters": ONE English sentence (max 40 words) describing the recurring characters (age, clothes, hair) and the setting, so every picture looks consistent.',
  "titleKm/titleEn: 2 to 4 words. subKm: narration in natural spoken Khmer, 1 to 2 short sentences. subEn: the same in English.",
  '"imagePrompt": English, max 45 words, ONE single picture for the scene: who is doing what, where, mood, camera angle. No text in the picture.',
  "Respect the user's story. Beginning, middle and end. If the story fits, set it in Cambodia (Khmer villages, temples, rice fields).",
  "objects: 1 to 3 simple 3D placeholders (used only if the picture cannot be generated)."
].join(" ");

function normalizePlan(raw, duration) {
  if (!raw || !Array.isArray(raw.scenes) || raw.scenes.length < 3) throw new Error("Model did not return enough scenes");
  const source = raw.scenes.slice(0, 12);
  const each = duration / source.length;
  const characters = String(raw.characters || "").slice(0, 400);
  return {
    characters,
    scenes: source.map((s, i) => ({
      titleKm: String(s.titleKm || "").slice(0, 100),
      titleEn: String(s.titleEn || "").slice(0, 100),
      subKm: String(s.subKm || "").slice(0, 500),
      subEn: String(s.subEn || "").slice(0, 500),
      imagePrompt: String(s.imagePrompt || "").slice(0, 600),
      motion: motions.includes(s.motion) ? s.motion : "auto",
      dur: i === source.length - 1 ? duration - each * (source.length - 1) : each,
      bg1: hex(s.bg1, "#1d2b64"),
      bg2: hex(s.bg2, "#f0a36b"),
      cam: cams.includes(s.cam) ? s.cam : "zoom",
      objects: (Array.isArray(s.objects) ? s.objects : []).slice(0, 4).map((o) => ({
        type: types.includes(o.type) ? o.type : "person",
        color: hex(o.color, "#f2b544"),
        x: clamp(Number(o.x) || 0, -5, 5), y: clamp(Number(o.y) || 0, -1, 4), z: clamp(Number(o.z) || 0, -5, 4),
        s: clamp(Number(o.s) || 1, 0.2, 3),
        anim: anims.includes(o.anim) ? o.anim : "none"
      }))
    }))
  };
}

async function planText(userText) {
  if (PLAN_PROVIDER === "openai") {
    const j = await postJson(`${OPENAI_BASE}/chat/completions`, { Authorization: `Bearer ${OPENAI_KEY}` }, {
      model: TEXT_MODEL,
      response_format: { type: "json_object" },
      messages: [{ role: "system", content: SYSTEM }, { role: "user", content: userText }]
    });
    return j?.choices?.[0]?.message?.content || "";
  }
  let last;
  for (const model of uniq(GEMINI_TEXT_MODELS)) {
    try {
      const j = await postJson(`${GEMINI_BASE}/models/${model}:generateContent`, { "x-goog-api-key": GEMINI_KEY }, {
        systemInstruction: { parts: [{ text: SYSTEM }] },
        contents: [{ parts: [{ text: userText }] }],
        generationConfig: { responseMimeType: "application/json" }
      });
      return (j?.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("");
    } catch (e) { last = e; if (e.status !== 404) throw e; }
  }
  throw last;
}

/* ---------- images ---------- */
const STYLE_TEXT = {
  pixar: "Pixar-style 3D animated movie still, adorable expressive characters with big eyes, soft cinematic lighting, rich vibrant colors, shallow depth of field, ultra detailed.",
  "3d": "High quality 3D animation film still, stylized characters, cinematic lighting, detailed environment.",
  realistic: "Cinematic photorealistic film still, natural light, shallow depth of field, 35mm lens.",
  cartoon: "Colorful 3D cartoon illustration, friendly characters, bright cheerful palette, clean shapes."
};
const OPENAI_SIZE = { "16:9": "1536x1024", "9:16": "1024x1536", "1:1": "1024x1024" };

async function imageOpenAI(prompt, aspect) {
  let last;
  for (const model of uniq(OPENAI_IMAGE_MODELS)) {
    for (const withSize of [true, false]) {
      try {
        const body = { model, prompt, n: 1 };
        if (withSize) body.size = OPENAI_SIZE[aspect];
        const j = await postJson(`${OPENAI_BASE}/images/generations`, { Authorization: `Bearer ${OPENAI_KEY}` }, body, 180000);
        const d = j?.data?.[0];
        if (d?.b64_json) return { mime: "image/png", b64: d.b64_json };
        if (d?.url) { const r = await fetch(d.url); return { mime: "image/png", b64: Buffer.from(await r.arrayBuffer()).toString("base64") }; }
        throw new HttpError(502, "No image returned");
      } catch (e) {
        last = e;
        if (e.status === 400 && withSize) continue;          // try again without the size
        if (e.status === 404 || e.status === 400) break;     // try the next model
        throw e;
      }
    }
  }
  throw last;
}

async function imageGemini(prompt, aspect) {
  let last;
  for (const model of uniq(GEMINI_IMAGE_MODELS)) {
    for (const cfg of [{ responseFormat: { image: { aspectRatio: aspect } } }, { imageConfig: { aspectRatio: aspect } }, {}]) {
      try {
        const j = await postJson(`${GEMINI_BASE}/models/${model}:generateContent`, { "x-goog-api-key": GEMINI_KEY }, {
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseModalities: ["TEXT", "IMAGE"], ...cfg }
        }, 180000);
        const part = (j?.candidates?.[0]?.content?.parts || []).find((p) => p.inlineData || p.inline_data);
        const d = part && (part.inlineData || part.inline_data);
        if (!d?.data) throw new HttpError(502, "No image returned");
        return { mime: d.mimeType || d.mime_type || "image/png", b64: d.data };
      } catch (e) {
        last = e;
        if (e.status === 400) continue;
        if (e.status === 404) break;
        throw e;
      }
    }
  }
  throw last;
}

/* ---------- error messages (Khmer) ---------- */
function explain(e) {
  console.error("Request failed:", e?.status || "", e?.message || e);
  if (e?.status === 429) return [429, "ឥណទាន ឬកូតាមិនគ្រប់គ្រាន់ ឬសំណើច្រើនពេក។ សូមពិនិត្យ Usage និង Billing របស់ API។"];
  if (e?.status === 401 || e?.status === 403) return [502, "API Key មិនត្រឹមត្រូវ ឬមិនមានសិទ្ធិប្រើប្រាស់ម៉ូដែលនេះ។"];
  if (e?.status === 400 && /safety|policy|moderation/i.test(e.message || "")) return [422, "AI បដិសេធរូបភាពនេះ (សុវត្ថិភាព)។ សូមកែការពិពណ៌នា។"];
  if (e?.name === "AbortError") return [504, "AI ឆ្លើយតបយូរពេក។ សូមសាកម្ដងទៀត។"];
  return [502, "មានបញ្ហាក្នុងការភ្ជាប់ AI។ សូមមើល Server log។"];
}

/* ---------- http server ---------- */
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".ico": "image/x-icon" };
const send = (res, status, obj) => {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "X-Content-Type-Options": "nosniff" });
  res.end(body);
};
function readBody(req, max = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", (c) => { size += c.length; if (size > max) { reject(new HttpError(413, "too large")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); } catch { reject(new HttpError(400, "bad json")); } });
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const ip = req.socket.remoteAddress || "";

  if (url.pathname.startsWith("/api/")) {
    const origin = req.headers.origin;
    if (origin) {
      let ok = allowedOrigins.includes(origin);
      if (!allowedOrigins.length) { try { ok = new URL(origin).host === req.headers.host; } catch { ok = false; } }
      if (!ok) return send(res, 403, { error: "Origin is not allowed." });
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    }
    if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }

    if (req.method === "GET" && url.pathname === "/api/health") {
      return send(res, 200, { ok: true, service: "3d-video-studio-khmer", plan: PLAN_PROVIDER, images: IMAGE_PROVIDER });
    }

    if (req.method === "POST" && url.pathname === "/api/video/plan") {
      if (PLAN_PROVIDER === "none") return send(res, 503, NO_KEY);
      if (limited(ip, "plan", PLAN_MAX)) return send(res, 429, { error: "សំណើច្រើនពេក។ សូមរង់ចាំបន្តិច ហើយសាកម្ដងទៀត។" });
      try {
        const b = await readBody(req);
        const prompt = typeof b.prompt === "string" ? b.prompt.trim() : "";
        const duration = Number(b.duration);
        if (!prompt || prompt.length > 6000) return send(res, 400, { error: "សូមបញ្ចូលរឿងជាអក្សរ (មិនលើស ៦០០០ តួអក្សរ)។" });
        if (!allowedDurations.has(duration)) return send(res, 400, { error: "រយៈពេលត្រូវតែជា 30, 60, 90 ឬ 120 វិនាទី។" });
        if (!allowedStyles.has(b.style) || !allowedAspects.has(b.aspect) || !allowedQualities.has(String(b.quality))) return send(res, 400, { error: "ការកំណត់វីដេអូមិនត្រឹមត្រូវទេ។" });
        const count = clamp(Math.round(duration / 10), 3, 12);
        const text = await planText(`Story (Khmer or any language):\n${prompt}\n\nVisual style: ${b.style}. Duration: ${duration} seconds. Write exactly ${count} scenes.`);
        let parsed;
        try { parsed = JSON.parse(text.replace(/^\s*```(?:json)?/i, "").replace(/```\s*$/, "").trim()); }
        catch { return send(res, 502, { error: "AI មិនបានផ្ញើទិន្នន័យផែនការត្រឹមត្រូវទេ។ សូមសាកម្ដងទៀត។" }); }
        return send(res, 200, normalizePlan(parsed, duration));
      } catch (e) {
        if (e instanceof HttpError && (e.status === 400 || e.status === 413) && !e.message.includes("API")) return send(res, e.status, { error: "សំណើមិនត្រឹមត្រូវទេ។" });
        const [status, error] = explain(e); return send(res, status, { error });
      }
    }

    if (req.method === "POST" && url.pathname === "/api/video/image") {
      if (IMAGE_PROVIDER === "none") return send(res, 503, NO_KEY);
      if (limited(ip, "image", IMAGE_MAX)) return send(res, 429, { error: "សំណើរូបភាពច្រើនពេក។ សូមរង់ចាំបន្តិច។" });
      try {
        const b = await readBody(req);
        const prompt = typeof b.prompt === "string" ? b.prompt.trim() : "";
        if (!prompt || prompt.length > 1500) return send(res, 400, { error: "សូមសរសេរការពិពណ៌នារូបភាព (មិនលើស ១៥០០ តួអក្សរ)។" });
        const style = allowedStyles.has(b.style) ? b.style : "pixar";
        const aspect = allowedAspects.has(b.aspect) ? b.aspect : "16:9";
        const full = `${STYLE_TEXT[style]} ${prompt} No text, no letters, no watermark.`;
        const img = IMAGE_PROVIDER === "gemini" ? await imageGemini(full, aspect) : await imageOpenAI(full, aspect);
        return send(res, 200, { image: `data:${img.mime};base64,${img.b64}` });
      } catch (e) {
        if (e instanceof HttpError && e.status === 400 && e.message === "bad json") return send(res, 400, { error: "សំណើមិនត្រឹមត្រូវទេ។" });
        const [status, error] = explain(e); return send(res, status, { error });
      }
    }
    return send(res, 404, { error: "Not found" });
  }

  /* static files from /public */
  if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405); return res.end(); }
  let rel = decodeURIComponent(url.pathname);
  if (rel.endsWith("/")) rel += "index.html";
  const file = path.normalize(path.join(__dirname, "public", rel));
  if (!file.startsWith(path.join(__dirname, "public") + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end("Not found"); }
    res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream", "X-Content-Type-Options": "nosniff" });
    res.end(req.method === "HEAD" ? undefined : data);
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`3D Video Studio Khmer running at http://localhost:${PORT}`);
  console.log(`Story plan: ${PLAN_PROVIDER}   Pictures: ${IMAGE_PROVIDER}`);
  console.log(`Health check: http://localhost:${PORT}/api/health`);
});
