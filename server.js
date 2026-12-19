// 3D Video Studio Khmer — backend (no npm packages needed, Node.js 20+).
// Run:  node server.js     (or: npm start)
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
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
// Several Gemini keys can be used together: GEMINI_API_KEYS="key1,key2,key3" (commas, spaces or new lines). GEMINI_API_KEY (single) still works.
const GEMINI_KEYS = [...new Set(`${env("GEMINI_API_KEYS")},${env("GEMINI_API_KEY")}`.split(/[\s,;]+/).map((k) => realKey(k.trim().replace(/^["']|["']$/g, ""))).filter(Boolean))];
const GEMINI_KEY = GEMINI_KEYS[0] || "";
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
const hasKey = { openai: !!OPENAI_KEY, gemini: GEMINI_KEYS.length > 0 };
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

/* ---------- several Gemini keys: round-robin + automatic switch when a key is bad or out of quota ---------- */
const keyState = GEMINI_KEYS.map(() => ({ until: 0, fails: 0 }));
let keyCursor = 0;
function pickKeys() { // healthy keys first (round-robin), then keys that are cooling down
  const now = Date.now(), n = GEMINI_KEYS.length, order = [];
  for (let i = 0; i < n; i++) order.push((keyCursor + i) % n);
  keyCursor = (keyCursor + 1) % Math.max(n, 1);
  return [...order.filter((i) => keyState[i].until <= now), ...order.filter((i) => keyState[i].until > now)];
}
async function withGeminiKey(fn) {
  let last;
  for (const i of pickKeys()) {
    try { const r = await fn(GEMINI_KEYS[i]); keyState[i].fails = 0; return r; }
    catch (e) {
      last = e;
      if (e?.status === 401 || e?.status === 403) { keyState[i].until = Date.now() + 60 * 60 * 1000; console.warn(`[gemini] key #${i + 1} rejected (${e.status}); paused 1h`); }
      else if (e?.status === 429) { keyState[i].until = Date.now() + 60 * 1000; console.warn(`[gemini] key #${i + 1} busy/out of quota (429); paused 1 min`); }
      else throw e;
    }
  }
  throw last || new HttpError(401, "no Gemini key");
}
const gpost = (url, body, timeout) => withGeminiKey((k) => postJson(url, { "x-goog-api-key": k }, body, timeout));
async function gget(url, timeout = 60000, raw = false) {
  return withGeminiKey(async (k) => {
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), timeout);
    try {
      const r = await fetch(url, { headers: { "x-goog-api-key": k }, signal: ctl.signal });
      if (!r.ok) throw new HttpError(r.status, (await r.text()).slice(0, 300));
      return raw ? Buffer.from(await r.arrayBuffer()) : await r.json();
    } finally { clearTimeout(timer); }
  });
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
const allowedDurations = new Set([30, 60, 90, 120, 180, 300, 420, 600]);

const SYSTEM = [
  "You are a storyboard writer for a Khmer-language animated video studio.",
  "Reply with ONLY one JSON object, no markdown.",
  'Shape: {"characters":string,"scenes":[{"titleKm":string,"titleEn":string,"subKm":string,"subEn":string,"imagePrompt":string,"motion":"zin|zout|left|right|up","bg1":"#rrggbb","bg2":"#rrggbb","cam":"still|zoom|pan|circle","action":boolean,"motionPrompt":string,"objects":[{"type":"person|temple|tree|house|box|sphere|torus|cylinder|cone|pyramid|gem|star","color":"#rrggbb","x":number,"y":number,"z":number,"s":number,"anim":"none|spin|float|bounce|orbit|pulse"}]}]}',
  '"characters": ONE English sentence (max 40 words) describing the recurring characters (age, clothes, hair) and the setting, so every picture looks consistent.',
  "titleKm/titleEn: 2 to 4 words. subKm: narration in natural spoken Khmer, 1 to 2 short sentences. subEn: the same in English.",
  '"imagePrompt": English, max 45 words, ONE single picture for the scene: who is doing what, where, mood, camera angle. No text in the picture.',
  "Respect the user's story. Beginning, middle and end. If the story fits, set it in Cambodia (Khmer villages, temples, rice fields).",
  "If the visual style is realistic, write characters and imagePrompt like a photographer's brief for REAL people (ethnicity, age, clothes, expression, natural light, lens, location) and never use the words cartoon, 3D, animated or Pixar.",
  '"action": true only when people clearly MOVE in the scene (walking, running, working, dancing, hugging, gesturing, talking to someone), otherwise false. "motionPrompt": English, max 45 words, how a real person moves for 8 seconds: walking pace and direction, hand gestures, head turns, facial expressions, mouth moving while talking, slow camera movement. Natural human movement only.',
  "objects: 1 to 3 simple 3D placeholders (used only if the picture cannot be generated)."
].join(" ");

function normalizePlan(raw, duration, max = 12) {
  if (!raw || !Array.isArray(raw.scenes) || raw.scenes.length < 2) throw new Error("Model did not return enough scenes");
  const source = raw.scenes.slice(0, max);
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
      action: s.action === true,
      motionPrompt: String(s.motionPrompt || "").slice(0, 500),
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
      const j = await gpost(`${GEMINI_BASE}/models/${model}:generateContent`, {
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
        const j = await gpost(`${GEMINI_BASE}/models/${model}:generateContent`, {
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
const SPEECH_PROVIDER = env("SPEECH_PROVIDER") === "openai" ? choose("openai") : hasKey.gemini ? "gemini" : "none";
// Voice = Gemini only (OpenAI voice is not used as a backup). To allow OpenAI voice again set SPEECH_ALLOW_OPENAI=1.
const SPEECH_FALLBACK = env("SPEECH_ALLOW_OPENAI") === "1" && SPEECH_PROVIDER !== "none" && hasKey[otherOf(SPEECH_PROVIDER)] ? otherOf(SPEECH_PROVIDER) : "";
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
        ? await gpost(`${GEMINI_BASE}/interactions`, {
            model,
            input: [{ type: "user_input", content: [{ type: "text", text }] }],
            response_format: { type: "audio" },
            generation_config: { speech_config: [{ voice: GEMINI_VOICE }] }
          }, 120000)
        : await gpost(`${GEMINI_BASE}/models/${model}:generateContent`, {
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


/* ---------- AI video clips (Gemini Omni, image -> moving video) ---------- */
const VIDEO_MODEL = env("GEMINI_VIDEO_MODEL", "gemini-omni-1.1-flash");
const VIDEO_RES = env("VIDEO_RESOLUTION", "720p");
const VIDEO_PRICE = Number(env("VIDEO_PRICE_PER_SEC", "0.10"));   // ASSUMPTION - check Google's price page and set the real value in Render
const VIDEO_SECONDS = Number(env("VIDEO_CLIP_SECONDS", "8"));     // ASSUMPTION - length of one clip
const VIDEO_DAILY_CAP = Number(env("VIDEO_DAILY_CAP", "12"));
const PASSWORD = env("STUDIO_PASSWORD");
const jobs = new Map();
let capDay = "", capCount = 0;
function takeDailySlot() {
  const day = new Date().toISOString().slice(0, 10);
  if (day !== capDay) { capDay = day; capCount = 0; }
  if (capCount >= VIDEO_DAILY_CAP) return false;
  capCount++; return true;
}
function giveBackSlot() { if (capCount > 0) capCount--; }
setInterval(() => { const now = Date.now(); for (const [id, j] of jobs) if (now - j.created > 30 * 60 * 1000) jobs.delete(id); }, 60000).unref();

function findVideo(node) {
  if (!node || typeof node !== "object") return null;
  const type = node.type, mime = node.mime_type || node.mimeType || "";
  if (typeof node.data === "string" && node.data.length > 1000 && (type === "video" || /video/.test(mime))) return { b64: node.data };
  for (const k of ["uri", "url", "file_uri", "fileUri"]) if (typeof node[k] === "string" && /^https?:/.test(node[k]) && (type === "video" || /video/.test(mime) || /files\//.test(node[k]))) return { uri: node[k] };
  for (const v of Object.values(node)) { const f = findVideo(v); if (f) return f; }
  return null;
}
async function downloadVideo(uri) {
  const m = uri.match(/files\/([A-Za-z0-9_-]+)/);
  if (m) {
    for (let i = 0; i < 60; i++) { // wait until the file is ACTIVE (max ~5 min)
      const f = await gget(`${GEMINI_BASE}/files/${m[1]}`);
      if (!f.state || f.state === "ACTIVE") break;
      if (f.state === "FAILED") throw new HttpError(502, "Video file failed");
      await sleep(5000);
    }
    try { return await gget(`${GEMINI_BASE}/files/${m[1]}:download?alt=media`, 180000, true); } catch (e) { if (e.status !== 404 && e.status !== 400) throw e; }
  }
  return await gget(uri + (uri.includes("?") ? "&" : "?") + "alt=media", 180000, true);
}
async function makeClip(job, imageB64, mime, prompt, aspect) {
  const body = {
    model: VIDEO_MODEL,
    input: [{ type: "image", data: imageB64, mime_type: mime }, { type: "text", text: prompt }],
    response_format: { type: "video", aspect_ratio: aspect === "9:16" ? "9:16" : "16:9", resolution: VIDEO_RES, delivery: "uri" },
    generation_config: { video_config: { task: "image_to_video" } }
  };
  let j = await withRetry(() => gpost(`${GEMINI_BASE}/interactions`, body, 300000), "clip", 2);
  let found = findVideo(j);
  for (let i = 0; !found && j?.id && i < 60 && !/fail|error|cancel/i.test(String(j.status || "")); i++) { // long-running reply: poll it
    await sleep(5000);
    j = await gget(`${GEMINI_BASE}/interactions/${j.id}`);
    found = findVideo(j);
  }
  if (!found) throw new HttpError(502, "No video returned");
  job.file = found.b64 ? Buffer.from(found.b64, "base64") : await downloadVideo(found.uri);
}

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

  if (PASSWORD && url.pathname !== "/api/health") { // optional password for the whole site (user name can be anything)
    const m = String(req.headers.authorization || "").match(/^Basic (.+)$/i);
    const given = m ? Buffer.from(m[1], "base64").toString("utf8").split(":").slice(1).join(":") : "";
    const a = Buffer.from(given), b2 = Buffer.from(PASSWORD);
    if (!(a.length === b2.length && crypto.timingSafeEqual(a, b2))) {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="3D Video Studio", charset="UTF-8"', "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Password required");
    }
  }

  if (url.pathname.startsWith("/api/")) {
    const origin = req.headers.origin;
    if (origin) {
      let ok = allowedOrigins.includes(origin);
      if (!allowedOrigins.length) { try { ok = new URL(origin).host === req.headers.host; } catch { ok = false; } }
      if (!ok) return send(res, 403, { error: "Origin is not allowed." });
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    }
    if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }

    if (req.method === "GET" && url.pathname === "/api/health") {
      return send(res, 200, { ok: true, service: "3d-video-studio-khmer", plan: PLAN_PROVIDER, planBackup: PLAN_FALLBACK || null, images: IMAGE_PROVIDER, imagesBackup: IMAGE_FALLBACK || null, speech: SPEECH_PROVIDER, speechBackup: SPEECH_FALLBACK || null, geminiKeys: GEMINI_KEYS.length, clips: { enabled: !!PASSWORD && GEMINI_KEYS.length > 0, needsPassword: !PASSWORD, pricePerSec: VIDEO_PRICE, clipSeconds: VIDEO_SECONDS, dailyCap: VIDEO_DAILY_CAP } });
    }

    if (req.method === "POST" && url.pathname === "/api/video/plan") {
      if (PLAN_PROVIDER === "none") return send(res, 503, NO_KEY);
      if (limited(ip, "plan", PLAN_MAX)) return send(res, 429, { error: "សំណើច្រើនពេក។ សូមរង់ចាំបន្តិច ហើយសាកម្ដងទៀត។" });
      try {
        const b = await readBody(req);
        const prompt = typeof b.prompt === "string" ? b.prompt.trim() : "";
        const duration = Number(b.duration);
        if (!prompt || prompt.length > 6000) return send(res, 400, { error: "សូមបញ្ចូលរឿងជាអក្សរ (មិនលើស ៦០០០ តួអក្សរ)។" });
        if (!allowedDurations.has(duration)) return send(res, 400, { error: "រយៈពេលមិនត្រឹមត្រូវទេ។" });
        if (!allowedStyles.has(b.style) || !allowedAspects.has(b.aspect) || !allowedQualities.has(String(b.quality))) return send(res, 400, { error: "ការកំណត់វីដេអូមិនត្រឹមត្រូវទេ។" });
        const readJson = (text) => JSON.parse(text.replace(/^\s*```(?:json)?/i, "").replace(/```\s*$/, "").trim());
        if (b.mode === "outline") { // long videos step 1: characters + one short summary per chapter (about 60 s each)
          const chapters = clamp(Math.round(duration / 60), 2, 10);
          const text = await planText(`Story (Khmer or any language):\n${prompt}\n\nVisual style: ${b.style}. Total duration: ${duration} seconds.\nIGNORE the scene format above. Reply with ONLY this JSON: {"characters":string,"chapters":[string]}. "characters" = ONE English sentence (max 40 words) describing the recurring characters and the setting. "chapters" = exactly ${chapters} strings, each 1 to 3 English sentences saying what happens in that part of the story (beginning, middle, end, a clear ending).`);
          let parsed; try { parsed = readJson(text); } catch { return send(res, 502, { error: "AI មិនបានផ្ញើទិន្នន័យផែនការត្រឹមត្រូវទេ។ សូមសាកម្ដងទៀត។" }); }
          const list = (Array.isArray(parsed.chapters) ? parsed.chapters : []).map((x) => String(x).slice(0, 600)).filter(Boolean).slice(0, 10);
          if (list.length < 2) return send(res, 502, { error: "AI មិនបានផ្ញើទិន្នន័យផែនការត្រឹមត្រូវទេ។ សូមសាកម្ដងទៀត។" });
          return send(res, 200, { characters: String(parsed.characters || "").slice(0, 400), chapters: list });
        }
        if (b.mode === "chapter") { // long videos step 2: the scenes of ONE chapter
          const list = (Array.isArray(b.chapters) ? b.chapters : []).map((x) => String(x).slice(0, 600)).slice(0, 10);
          const idx = Math.floor(Number(b.index));
          if (!(idx >= 0 && idx < list.length)) return send(res, 400, { error: "សំណើមិនត្រឹមត្រូវទេ។" });
          const per = clamp(Math.round(Number(b.perChapter) || 6), 3, 8);
          const chars = String(b.characters || "").slice(0, 400);
          const text = await planText(`Full story (Khmer or any language):\n${prompt}\n\nRecurring characters (keep them identical in every picture): ${chars}\nAll chapters:\n${list.map((c, i) => `${i + 1}. ${c}`).join("\n")}\n\nNow write ONLY chapter ${idx + 1} of ${list.length}: "${list[idx]}"\nVisual style: ${b.style}. Write exactly ${per} scenes for this chapter only. ${idx === 0 ? "This is the opening." : "Continue naturally from the previous chapter."} ${idx === list.length - 1 ? "This is the ending of the story." : "Do not end the story here."} In the JSON set "characters" to the same text as above.`);
          let parsed; try { parsed = readJson(text); } catch { return send(res, 502, { error: "AI មិនបានផ្ញើទិន្នន័យផែនការត្រឹមត្រូវទេ។ សូមសាកម្ដងទៀត។" }); }
          return send(res, 200, normalizePlan(parsed, per * 10, 8));
        }
        const count = clamp(Math.round(duration / 10), 3, 12);
        const text = await planText(`Story (Khmer or any language):\n${prompt}\n\nVisual style: ${b.style}. Duration: ${duration} seconds. Write exactly ${count} scenes.`);
        let parsed;
        try { parsed = readJson(text); }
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
    if (url.pathname.startsWith("/api/video/clip")) {
      if (!GEMINI_KEYS.length) return send(res, 503, NO_KEY);
      if (!PASSWORD) return send(res, 403, { error: "វីដេអូ AI ត្រូវការពាក្យសម្ងាត់ការពារគណនី។ សូមដាក់ STUDIO_PASSWORD ក្នុង Render > Environment រួច Deploy ម្ដងទៀត។" });
      if (req.method === "POST" && url.pathname === "/api/video/clip") {
        if (limited(ip, "clip", 30)) return send(res, 429, { error: "សំណើច្រើនពេក។ សូមរង់ចាំបន្តិច។" });
        try {
          const b = await readBody(req, 8 * 1024 * 1024);
          const m = typeof b.image === "string" && b.image.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
          const prompt = typeof b.prompt === "string" ? b.prompt.trim().slice(0, 900) : "";
          if (!m || !prompt) return send(res, 400, { error: "សូមមានរូបភាព និងការពិពណ៌នាចលនា។" });
          if (jobs.size >= 20) return send(res, 429, { error: "កំពុងធ្វើវីដេអូច្រើនពេក។ សូមរង់ចាំបន្តិច។" });
          if (!takeDailySlot()) return send(res, 429, { error: `ដល់ដែនកំណត់វីដេអូ AI ប្រចាំថ្ងៃហើយ (${VIDEO_DAILY_CAP} ឈុត)។ ដំឡើង VIDEO_DAILY_CAP ក្នុង Render ប្រសិនបើចង់បន្ថែម។` });
          const id = crypto.randomBytes(8).toString("hex");
          const job = { status: "working", created: Date.now(), file: null, error: "" };
          jobs.set(id, job);
          const full = `${prompt} Photorealistic, natural lifelike human movement and body language, real walking gait and hand gestures, natural facial expressions, mouths move naturally while talking. Keep the same people, clothes and place as the first frame. One continuous smooth shot at a steady 24 fps: fluid natural motion, no jump cuts, no flicker, no morphing, stable faces and hands. Silent video: no dialogue, no music, no text, no subtitles.`;
          makeClip(job, m[2], m[1], full, b.aspect).then(() => { job.status = "done"; }, (e) => { job.status = "error"; job.error = explain(e)[1]; giveBackSlot(); });
          return send(res, 200, { id });
        } catch (e) {
          if (e instanceof HttpError && (e.status === 400 || e.status === 413)) return send(res, e.status, { error: "សំណើមិនត្រឹមត្រូវទេ។" });
          const [status, error] = explain(e); return send(res, status, { error });
        }
      }
      const job = jobs.get(url.searchParams.get("id") || "");
      if (!job) return send(res, 404, { error: "រកមិនឃើញការងារនេះទេ (Server អាចបានចាប់ផ្ដើមឡើងវិញ)។ សូមបង្កើតម្ដងទៀត។" });
      if (req.method === "GET" && url.pathname === "/api/video/clip/status") return send(res, 200, { status: job.status, error: job.error || undefined });
      if (req.method === "GET" && url.pathname === "/api/video/clip/file") {
        if (job.status !== "done" || !job.file) return send(res, 409, { error: "មិនទាន់រួចទេ។" });
        res.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": job.file.length, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
        return res.end(job.file);
      }
      return send(res, 404, { error: "Not found" });
    }
    return send(res, 404, { error: "Not found" });
  }

  /* static files from /public */
  if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405); return res.end(); }
  let rel = decodeURIComponent(url.pathname);
  if (rel.endsWith("/")) rel += "index.html";
  const file = path.normalize(path.join(__dirname, "public", rel));
  if (!file.startsWith(path.join(__dirname, "public") + path.sep)) { res.writeHead(403); return res.end(); }
  const rootIndex = path.join(__dirname, "index.html"); // the page may sit next to server.js (no public/ folder)
  fs.readFile(file, (err, data) => {
    if (err && path.basename(file) === "index.html" && path.dirname(file) === path.join(__dirname, "public")) {
      return fs.readFile(rootIndex, (e2, d2) => {
        if (e2) { res.writeHead(404); return res.end("Not found"); }
        res.writeHead(200, { "Content-Type": MIME[".html"], "X-Content-Type-Options": "nosniff" });
        res.end(req.method === "HEAD" ? undefined : d2);
      });
    }
    if (err) { res.writeHead(404); return res.end("Not found"); }
    res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream", "X-Content-Type-Options": "nosniff" });
    res.end(req.method === "HEAD" ? undefined : data);
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`3D Video Studio Khmer running at http://localhost:${PORT}`);
  console.log(`Story plan: ${PLAN_PROVIDER}${PLAN_FALLBACK ? ` (backup: ${PLAN_FALLBACK})` : ""}   Pictures: ${IMAGE_PROVIDER}${IMAGE_FALLBACK ? ` (backup: ${IMAGE_FALLBACK})` : ""}`);
  console.log(`Gemini keys: ${GEMINI_KEYS.length}   Password: ${PASSWORD ? "on" : "off"}   AI video clips: ${PASSWORD && GEMINI_KEYS.length ? "on" : "off (set STUDIO_PASSWORD)"}`);
  console.log(`Voice: ${SPEECH_PROVIDER}${SPEECH_FALLBACK ? ` (backup: ${SPEECH_FALLBACK})` : ""}`);
  console.log(`Health check: http://localhost:${PORT}/api/health`);
});