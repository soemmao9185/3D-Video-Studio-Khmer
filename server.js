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
const OPENAI_IMAGE_MODELS = [env("OPENAI_IMAGE_MODEL", "gpt-image-1"), "gpt-image-1", "dall-e-3"]; // dall-e-3 works on accounts without gpt-image-1 access
const GEMINI_TEXT_MODELS = [env("GEMINI_TEXT_MODEL", "gemini-3.5-flash-lite"), "gemini-3.8-flash", "gemini-2.5-flash"];
// Nano Banana 2 first (better quality); the cheaper Lite and the older model are backups. For the best quality set GEMINI_IMAGE_MODEL=gemini-3-pro-image in Render.
const GEMINI_IMAGE_MODELS = [env("GEMINI_IMAGE_MODEL", "gemini-3.1-flash-image"), "gemini-3.1-flash-lite-image", "gemini-2.5-flash-image"];
const OPENAI_IMAGE_QUALITY = env("OPENAI_IMAGE_QUALITY", "high"); // gpt-image-1: low | medium | high
// Main provider = Gemini (override with PLAN_PROVIDER / IMAGE_PROVIDER = "openai").
// If the other provider also has a key, it is used automatically as a backup when the main one is busy or fails.
const hasKey = { openai: !!OPENAI_KEY, gemini: !!GEMINI_KEY };
const otherOf = (p) => (p === "openai" ? "gemini" : "openai");
const choose = (want) => (hasKey[want] ? want : hasKey.gemini ? "gemini" : hasKey.openai ? "openai" : "none");
const PLAN_PROVIDER = choose(env("PLAN_PROVIDER", "gemini"));
const IMAGE_PROVIDER = choose(env("IMAGE_PROVIDER", "gemini"));
const PLAN_FALLBACK = PLAN_PROVIDER !== "none" && hasKey[otherOf(PLAN_PROVIDER)] ? otherOf(PLAN_PROVIDER) : "";
const IMAGE_FALLBACK = IMAGE_PROVIDER !== "none" && hasKey[otherOf(IMAGE_PROVIDER)] ? otherOf(IMAGE_PROVIDER) : "";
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

/* ---------- retry + backup provider ---------- */
const isOverloaded = (e) => e?.status === 429 || e?.status >= 500;                       // busy / server error
const isRetryable = (e) => isOverloaded(e) || e?.name === "AbortError" || e instanceof TypeError; // + timeout / network
const isSafety = (e) => e?.status === 400 && /safety|policy|moderation/i.test(e?.message || "");

// Run fn; if it fails with a temporary error wait 2s, 4s... and try again.
async function withRetry(fn, label, tries = 3) {
  for (let i = 0; ; i++) {
    try { return await fn(); }
    catch (e) {
      if (!isRetryable(e) || i >= tries - 1) throw e;
      const wait = 2000 * 2 ** i;
      console.warn(`[${label}] ${e.status || e.name}: ${String(e.message).slice(0, 120)} -> retry in ${wait / 1000}s`);
      await sleep(wait);
    }
  }
}

// Try the main provider (with retries). If it still fails, use the backup provider.
async function runWithFallback(label, primary, fallback, fns, ...args) {
  try {
    return await withRetry(() => fns[primary](...args), `${label}:${primary}`, fallback ? 2 : 3);
  } catch (e) {
    if (!fallback || isSafety(e)) throw e;
    console.warn(`[${label}] ${primary} failed (${e.status || e.name}). Switching to ${fallback}.`);
    return await withRetry(() => fns[fallback](...args), `${label}:${fallback}`, 2);
  }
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
  "If the visual style is realistic, write characters and imagePrompt like a photographer's brief for REAL people (ethnicity, age, clothes, expression, natural light, lens, location) and never use the words cartoon, 3D, animated or Pixar.",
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

async function planOpenAI(userText) {
  const j = await postJson(`${OPENAI_BASE}/chat/completions`, { Authorization: `Bearer ${OPENAI_KEY}` }, {
    model: TEXT_MODEL,
    response_format: { type: "json_object" },
    messages: [{ role: "system", content: SYSTEM }, { role: "user", content: userText }]
  });
  return j?.choices?.[0]?.message?.content || "";
}

async function planGemini(userText) {
  let last;
  for (const model of uniq(GEMINI_TEXT_MODELS)) {
    try {
      const j = await postJson(`${GEMINI_BASE}/models/${model}:generateContent`, { "x-goog-api-key": GEMINI_KEY }, {
        systemInstruction: { parts: [{ text: SYSTEM }] },
        contents: [{ parts: [{ text: userText }] }],
        generationConfig: { responseMimeType: "application/json" }
      });
      return (j?.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("");
    } catch (e) { last = e; if (e.status !== 404 && !isOverloaded(e)) throw e; } // 404 or busy: try the next Gemini model
  }
  throw last;
}

const planFns = { openai: planOpenAI, gemini: planGemini };
const planText = (userText) => runWithFallback("plan", PLAN_PROVIDER, PLAN_FALLBACK, planFns, userText);

/* ---------- images ---------- */
const STYLE_TEXT = {
  pixar: "Pixar-style 3D animated movie still, adorable expressive characters with big eyes, soft cinematic lighting, rich vibrant colors, shallow depth of field, ultra detailed.",
  "3d": "High quality 3D animation film still, stylized characters, cinematic lighting, detailed environment.",
  realistic: "Ultra-realistic professional photograph of real people and real places, shot on a full-frame camera with an 85mm f/1.8 lens, natural skin texture with pores and fine detail, lifelike expressive faces, correct anatomy and hands, soft natural golden light, cinematic color grading, sharp focus, 8k. Looks like a real photo, not an illustration, not CGI, not 3D render, not cartoon.",
  cartoon: "Colorful 3D cartoon illustration, friendly characters, bright cheerful palette, clean shapes."
};
const OPENAI_SIZE = { "16:9": "1536x1024", "9:16": "1024x1536", "1:1": "1024x1024" };
const DALLE_SIZE = { "16:9": "1792x1024", "9:16": "1024x1792", "1:1": "1024x1024" };

async function imageOpenAI(prompt, aspect) {
  let last;
  for (const model of uniq(OPENAI_IMAGE_MODELS)) {
    for (const withSize of [true, false]) {
      try {
        const dalle = model.startsWith("dall-e");
        const body = { model, prompt, n: 1 };
        if (dalle) { body.response_format = "b64_json"; body.quality = "hd"; body.style = "natural"; }
        else if (OPENAI_IMAGE_QUALITY) body.quality = OPENAI_IMAGE_QUALITY;
        if (withSize) body.size = (dalle ? DALLE_SIZE : OPENAI_SIZE)[aspect];
        const j = await postJson(`${OPENAI_BASE}/images/generations`, { Authorization: `Bearer ${OPENAI_KEY}` }, body, 180000);
        const d = j?.data?.[0];
        if (d?.b64_json) return { mime: "image/png", b64: d.b64_json };
        if (d?.url) { const r = await fetch(d.url); return { mime: "image/png", b64: Buffer.from(await r.arrayBuffer()).toString("base64") }; }
        throw new HttpError(502, "No image returned");
      } catch (e) {
        last = e;
        if (/does not exist|must be verified|do not have access|not have access/i.test(e.message || "")) break; // this key cannot use this model: next model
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
        if (e.status === 404 || isOverloaded(e)) break;   // next Gemini model
        throw e;
      }
    }
  }
  throw last;
}

const imageFns = { openai: imageOpenAI, gemini: imageGemini };
const makeImage = (prompt, aspect) => runWithFallback("image", IMAGE_PROVIDER, IMAGE_FALLBACK, imageFns, prompt, aspect);

/* ---------- speech: Khmer voice-over for each scene ---------- */
const GEMINI_VOICE = env("GEMINI_VOICE", "Kore");
const OPENAI_TTS_MODEL = env("OPENAI_TTS_MODEL", "gpt-4o-mini-tts");
const OPENAI_VOICE = env("OPENAI_VOICE", "alloy");
const SPEECH_PROVIDER = choose(env("SPEECH_PROVIDER", "gemini"));
const SPEECH_FALLBACK = SPEECH_PROVIDER !== "none" && hasKey[otherOf(SPEECH_PROVIDER)] ? otherOf(SPEECH_PROVIDER) : "";
const SPEECH_MAX = Number(env("SPEECH_LIMIT_PER_15_MIN", "120"));
// Tried in order; a model/API that is missing or rejects the request (400/404) or is busy -> next one.
const GEMINI_TTS_ATTEMPTS = [
  { api: "interactions", model: env("GEMINI_TTS_MODEL", "gemini-3.8-flash-tts") },
  { api: "interactions", model: "gemini-3.8-flash-lite-tts" },
  { api: "generate", model: "gemini-2.5-flash-preview-tts" }
].filter((a, i, all) => a.model && all.findIndex((b) => b.api === a.api && b.model === a.model) === i);

// Find the first base64 audio blob anywhere in a JSON reply (the reply shape differs between Gemini APIs).
function findAudio(node, mime) {
  if (!node || typeof node !== "object") return null;
  const m = node.mime_type || node.mimeType || mime;
  if (typeof node.data === "string" && node.data.length > 200) return { b64: node.data, mime: m };
  for (const v of Object.values(node)) { const f = findAudio(v, m); if (f) return f; }
  return null;
}
function pcmToWav(pcm, rate = 24000) {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVE", 8); h.write("fmt ", 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}
// Make sure the browser gets something it can decode: keep WAV/MP3 as is, add a WAV header to raw PCM.
function toPlayable(found) {
  const mime = String(found.mime || "").toLowerCase();
  const buf = Buffer.from(found.b64, "base64");
  if (buf.subarray(0, 4).toString("latin1") === "RIFF") return { mime: "audio/wav", b64: found.b64 };
  if (/mpeg|mp3|ogg|opus|aac|flac|webm|mp4/.test(mime)) return { mime: mime.split(";")[0], b64: found.b64 };
  const rate = Number((mime.match(/rate=(\d+)/) || [])[1]) || 24000;
  return { mime: "audio/wav", b64: pcmToWav(buf, rate).toString("base64") };
}

async function speechGemini(text) {
  let last;
  for (const { api, model } of GEMINI_TTS_ATTEMPTS) {
    try {
      const j = api === "interactions"
        ? await postJson(`${GEMINI_BASE}/interactions`, { "x-goog-api-key": GEMINI_KEY }, {
            model,
            input: [{ type: "user_input", content: [{ type: "text", text }] }],
            response_format: { type: "audio" },
            generation_config: { speech_config: [{ voice: GEMINI_VOICE }] }
          }, 120000)
        : await postJson(`${GEMINI_BASE}/models/${model}:generateContent`, { "x-goog-api-key": GEMINI_KEY }, {
            contents: [{ parts: [{ text }] }],
            generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: GEMINI_VOICE } } } }
          }, 120000);
      const found = findAudio(j);
      if (!found) throw new HttpError(502, "No audio returned");
      return toPlayable(found);
    } catch (e) {
      last = e;
      console.warn(`[speech:gemini] ${api}/${model}: ${e.status || e.name} ${String(e.message).slice(0, 160)}`);
      if (e.status !== 400 && e.status !== 404 && !isOverloaded(e) && e.status !== 502) throw e;
    }
  }
  throw last;
}

async function speechOpenAI(text) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 120000);
  try {
    const r = await fetch(`${OPENAI_BASE}/audio/speech`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${OPENAI_KEY}` },
      body: JSON.stringify({ model: OPENAI_TTS_MODEL, voice: OPENAI_VOICE, input: text, response_format: "wav" }),
      signal: ctl.signal
    });
    if (!r.ok) throw new HttpError(r.status, (await r.text()).slice(0, 300));
    return { mime: "audio/wav", b64: Buffer.from(await r.arrayBuffer()).toString("base64") };
  } finally { clearTimeout(timer); }
}

const speechFns = { openai: speechOpenAI, gemini: speechGemini };

/* ---------- error messages (Khmer) ---------- */
function explain(e) {
  console.error("Request failed:", e?.status || "", e?.message || e);
  if (e?.status === 429) return [429, "ឥណទាន ឬកូតាមិនគ្រប់គ្រាន់ ឬសំណើច្រើនពេក។ សូមពិនិត្យ Usage និង Billing របស់ API។"];
  if (e?.status === 401 || e?.status === 403) return [502, "API Key មិនត្រឹមត្រូវ ឬមិនមានសិទ្ធិប្រើប្រាស់ម៉ូដែលនេះ។"];
  if (e?.status === 400 && /safety|policy|moderation/i.test(e.message || "")) return [422, "AI បដិសេធរូបភាពនេះ (សុវត្ថិភាព)។ សូមកែការពិពណ៌នា។"];
  if (e?.status >= 500) return [503, "AI កំពុងជាប់រវល់ខ្លាំង។ សូមរង់ចាំបន្តិច ហើយសាកម្ដងទៀត។"];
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
      return send(res, 200, { ok: true, service: "3d-video-studio-khmer", plan: PLAN_PROVIDER, planBackup: PLAN_FALLBACK || null, images: IMAGE_PROVIDER, imagesBackup: IMAGE_FALLBACK || null, speech: SPEECH_PROVIDER, speechBackup: SPEECH_FALLBACK || null });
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
        const full = style === "realistic"
          ? `${STYLE_TEXT[style]} Scene: ${prompt} Real human faces and natural proportions. No text, no letters, no watermark, no illustration, no cartoon.`
          : `${STYLE_TEXT[style]} ${prompt} No text, no letters, no watermark.`;
        const img = await makeImage(full, aspect);
        return send(res, 200, { image: `data:${img.mime};base64,${img.b64}` });
      } catch (e) {
        if (e instanceof HttpError && e.status === 400 && e.message === "bad json") return send(res, 400, { error: "សំណើមិនត្រឹមត្រូវទេ។" });
        const [status, error] = explain(e); return send(res, status, { error });
      }
    }
    if (req.method === "POST" && url.pathname === "/api/video/speech") {
      if (SPEECH_PROVIDER === "none") return send(res, 503, NO_KEY);
      if (limited(ip, "speech", SPEECH_MAX)) return send(res, 429, { error: "សំណើសំឡេងច្រើនពេក។ សូមរង់ចាំបន្តិច។" });
      try {
        const b = await readBody(req);
        const text = typeof b.text === "string" ? b.text.trim() : "";
        if (!text || text.length > 800) return send(res, 400, { error: "សូមសរសេរអត្ថបទសម្រាប់អាន (មិនលើស ៨០០ តួអក្សរ)។" });
        const a = await runWithFallback("speech", SPEECH_PROVIDER, SPEECH_FALLBACK, speechFns, text);
        return send(res, 200, { audio: `data:${a.mime};base64,${a.b64}` });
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
  const serve = (f, err, data) => {
    if (err) return false;
    res.writeHead(200, { "Content-Type": MIME[path.extname(f)] || "application/octet-stream", "X-Content-Type-Options": "nosniff" });
    res.end(req.method === "HEAD" ? undefined : data);
    return true;
  };
  fs.readFile(file, (err, data) => {
    if (serve(file, err, data)) return;
    // If index.html was uploaded to the repo root instead of /public, serve it from there (only that one file, never server.js or .env).
    if (rel === "/index.html") {
      const rootIndex = path.join(__dirname, "index.html");
      return fs.readFile(rootIndex, (err2, data2) => { if (!serve(rootIndex, err2, data2)) { res.writeHead(404); res.end("Not found"); } });
    }
    res.writeHead(404); res.end("Not found");
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`3D Video Studio Khmer running at http://localhost:${PORT}`);
  console.log(`Story plan: ${PLAN_PROVIDER}${PLAN_FALLBACK ? ` (backup: ${PLAN_FALLBACK})` : ""}   Pictures: ${IMAGE_PROVIDER}${IMAGE_FALLBACK ? ` (backup: ${IMAGE_FALLBACK})` : ""}`);
  console.log(`Voice: ${SPEECH_PROVIDER}${SPEECH_FALLBACK ? ` (backup: ${SPEECH_FALLBACK})` : ""}`);
  console.log(`Health check: http://localhost:${PORT}/api/health`);
});