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
const GEMINI_KEY = realKey(env("GEMINI_API_KEY"));
const OPENAI_KEY = realKey(env("OPENAI_API_KEY"));
const GEMINI_BASE = env("GEMINI_BASE_URL", "https://generativelanguage.googleapis.com/v1beta");
const OPENAI_BASE = env("OPENAI_BASE_URL", "https://api.openai.com/v1");

const TEXT_MODEL = env("OPENAI_MODEL", "gpt-4o-mini");
const OPENAI_IMAGE_MODELS = [env("OPENAI_IMAGE_MODEL", "gpt-image-1"), "dall-e-3"];
const GEMINI_TEXT_MODELS = [env("GEMINI_TEXT_MODEL", "gemini-2.5-flash"), "gemini-2.5-flash-lite", "gemini-2.0-flash"];
const GEMINI_IMAGE_MODELS = [env("GEMINI_IMAGE_MODEL", "gemini-2.5-flash-image"), "imagen-3.0-generate-002", "gemini-2.0-flash-exp"];
const OPENAI_IMAGE_QUALITY = env("OPENAI_IMAGE_QUALITY", "high");

// កំណត់ឲ្យប្រើ Gemini ជាចម្បងសម្រាប់ទាំងអស់ (Plan, Image, និង Speech)
const hasKey = { gemini: !!GEMINI_KEY, openai: !!OPENAI_KEY };
const otherOf = (p) => (p === "gemini" ? "openai" : "gemini");
const choose = (want) => (hasKey[want] ? want : hasKey.gemini ? "gemini" : hasKey.openai ? "openai" : "none");

const PLAN_PROVIDER = choose(env("PLAN_PROVIDER", "gemini"));
const IMAGE_PROVIDER = choose(env("IMAGE_PROVIDER", "gemini"));
const SPEECH_PROVIDER = choose(env("SPEECH_PROVIDER", "gemini"));

const PLAN_FALLBACK = PLAN_PROVIDER !== "none" && hasKey[otherOf(PLAN_PROVIDER)] ? otherOf(PLAN_PROVIDER) : "";
const IMAGE_FALLBACK = IMAGE_PROVIDER !== "none" && hasKey[otherOf(IMAGE_PROVIDER)] ? otherOf(IMAGE_PROVIDER) : "";
const SPEECH_FALLBACK = SPEECH_PROVIDER !== "none" && hasKey[otherOf(SPEECH_PROVIDER)] ? otherOf(SPEECH_PROVIDER) : "";

const allowedOrigins = env("ALLOWED_ORIGINS").split(",").map((x) => x.trim()).filter(Boolean);

if (!GEMINI_KEY) {
  console.error("WARNING: GEMINI_API_KEY is missing! Please set GEMINI_API_KEY in .env or Render > Environment.");
}
const NO_KEY = { error: "Server មិនទាន់មាន GEMINI_API_KEY ទេ។ សូមដាក់ GEMINI_API_KEY ក្នុង Render > Environment (ឬ .env) រួច Deploy ម្ដងទៀត។" };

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
const isOverloaded = (e) => e?.status === 429 || e?.status >= 500;
const isRetryable = (e) => isOverloaded(e) || e?.name === "AbortError" || e instanceof TypeError;
const isSafety = (e) => e?.status === 400 && /safety|policy|moderation/i.test(e?.message || "");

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
const PLAN_MAX = Number(env("RATE_LIMIT_PER_15_MIN", "25"));
const IMAGE_MAX = Number(env("IMAGE_LIMIT_PER_15_MIN", "120"));
const SPEECH_MAX = Number(env("SPEECH_LIMIT_PER_15_MIN", "120"));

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
  "You are a master storyboard writer and 3D art director for a Khmer-language animated video studio.",
  "Reply with ONLY one JSON object, no markdown.",
  'Shape: {"characters":string,"scenes":[{"titleKm":string,"titleEn":string,"subKm":string,"subEn":string,"imagePrompt":string,"motion":"zin|zout|left|right|up","bg1":"#rrggbb","bg2":"#rrggbb","cam":"still|zoom|pan|circle","objects":[{"type":"person|temple|tree|house|box|sphere|torus|cylinder|cone|pyramid|gem|star","color":"#rrggbb","x":number,"y":number,"z":number,"s":number,"anim":"none|spin|float|bounce|orbit|pulse"}]}]}',
  '"characters": ONE English sentence (max 45 words) describing the recurring characters (age, facial features, clothes, hair) and environment so every frame stays 100% consistent.',
  "titleKm/titleEn: 2 to 4 words. subKm: expressive, natural spoken Khmer narration (1 to 2 short sentences, easy for TTS to pronounce clearly with proper punctuation). subEn: English translation.",
  '"imagePrompt": Detailed English prompt (max 55 words) for ONE cinematic scene: dynamic action, rich facial expression, lighting (golden hour, volumetric rays, vibrant depth), camera angle (wide shot, close-up, low angle). No text or letters in the image.',
  "Respect the user's story with a clear beginning, middle, and end. Set it in vibrant Cambodia when appropriate.",
  "If visual style is realistic, describe real photography (natural skin texture, 85mm lens, real lighting) and avoid cartoon/3D terms. If visual style is pixar or 3d, describe rich 3D animated film characters and environments.",
  "objects: 1 to 3 3D scene elements positioned naturally."
].join(" ");

function normalizePlan(raw, duration) {
  if (!raw || !Array.isArray(raw.scenes) || raw.scenes.length < 3) throw new Error("Model did not return enough scenes");
  const source = raw.scenes.slice(0, 12);
  const each = duration / source.length;
  const characters = String(raw.characters || "").slice(0, 450);
  return {
    characters,
    scenes: source.map((s, i) => ({
      titleKm: String(s.titleKm || "").slice(0, 100),
      titleEn: String(s.titleEn || "").slice(0, 100),
      subKm: String(s.subKm || "").slice(0, 500),
      subEn: String(s.subEn || "").slice(0, 500),
      imagePrompt: String(s.imagePrompt || "").slice(0, 650),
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

async function planGemini(userText) {
  let last;
  for (const model of uniq(GEMINI_TEXT_MODELS)) {
    try {
      const j = await postJson(`${GEMINI_BASE}/models/${model}:generateContent`, { "x-goog-api-key": GEMINI_KEY }, {
        systemInstruction: { parts: [{ text: SYSTEM }] },
        contents: [{ parts: [{ text: userText }] }],
        generationConfig: { responseMimeType: "application/json", temperature: 0.7 }
      });
      return (j?.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("");
    } catch (e) { last = e; if (e.status !== 404 && !isOverloaded(e)) throw e; }
  }
  throw last;
}

async function planOpenAI(userText) {
  const j = await postJson(`${OPENAI_BASE}/chat/completions`, { Authorization: `Bearer ${OPENAI_KEY}` }, {
    model: TEXT_MODEL,
    response_format: { type: "json_object" },
    messages: [{ role: "system", content: SYSTEM }, { role: "user", content: userText }]
  });
  return j?.choices?.[0]?.message?.content || "";
}

const planFns = { gemini: planGemini, openai: planOpenAI };
const planText = (userText) => runWithFallback("plan", PLAN_PROVIDER, PLAN_FALLBACK, planFns, userText);

/* ---------- images: 3D & Cinematic Enhancement ---------- */
const STYLE_TEXT = {
  pixar: "Masterpiece 3D animated movie still in the style of Pixar and Disney Animation, adorable expressive characters with lifelike sparkling eyes, subsurface skin scattering, lush vibrant colors, volumetric god rays, golden hour rim lighting, Unreal Engine 5 and Octane Render quality, shallow depth of field, 8k ultra detailed.",
  "3d": "High-budget 3D animated feature film still, stylized expressive characters, rich textures, global illumination, soft cinematic shadows, vibrant atmospheric lighting, sharp focus, 8k render.",
  realistic: "Ultra-realistic professional photograph of real people and real places, shot on a full-frame camera with an 85mm f/1.8 lens, natural skin texture with pores and fine detail, lifelike expressive faces, correct anatomy and hands, soft natural golden light, cinematic color grading, sharp focus, 8k. Looks like a real photo, not an illustration, not CGI, not 3D render, not cartoon.",
  cartoon: "Vibrant 3D stylized cartoon illustration, charming expressive characters, cheerful saturated color palette, smooth sculpted shapes, soft studio rim lighting, clean cinematic composition."
};
const OPENAI_SIZE = { "16:9": "1536x1024", "9:16": "1024x1536", "1:1": "1024x1024" };
const DALLE_SIZE = { "16:9": "1792x1024", "9:16": "1024x1792", "1:1": "1024x1024" };

async function imageGemini(prompt, aspect) {
  let last;
  for (const model of uniq(GEMINI_IMAGE_MODELS)) {
    // សម្រាប់ Imagen 3 ប្រើ predict endpoint
    if (model.startsWith("imagen-")) {
      try {
        const j = await postJson(`${GEMINI_BASE}/models/${model}:predict`, { "x-goog-api-key": GEMINI_KEY }, {
          instances: [{ prompt }],
          parameters: { sampleCount: 1, aspectRatio: aspect }
        }, 180000);
        const b64 = j?.predictions?.[0]?.bytesBase64Encoded;
        if (!b64) throw new HttpError(502, "No image returned from Imagen");
        return { mime: j?.predictions?.[0]?.mimeType || "image/png", b64 };
      } catch (e) {
        last = e;
        if (e.status === 404 || e.status === 400 || isOverloaded(e)) continue;
        throw e;
      }
    }
    // សម្រាប់ Gemini Native Image Generation
    for (const cfg of [{ imageConfig: { aspectRatio: aspect } }, {}]) {
      try {
        const j = await postJson(`${GEMINI_BASE}/models/${model}:generateContent`, { "x-goog-api-key": GEMINI_KEY }, {
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseModalities: ["IMAGE"], ...cfg }
        }, 180000);
        const part = (j?.candidates?.[0]?.content?.parts || []).find((p) => p.inlineData || p.inline_data);
        const d = part && (part.inlineData || part.inline_data);
        if (!d?.data) throw new HttpError(502, "No image returned");
        return { mime: d.mimeType || d.mime_type || "image/png", b64: d.data };
      } catch (e) {
        last = e;
        if (e.status === 400) continue;
        if (e.status === 404 || isOverloaded(e)) break;
        throw e;
      }
    }
  }
  throw last;
}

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
        if (/does not exist|must be verified|do not have access|not have access/i.test(e.message || "")) break;
        if (e.status === 400 && withSize) continue;
        if (e.status === 404 || e.status === 400) break;
        throw e;
      }
    }
  }
  throw last;
}

const imageFns = { gemini: imageGemini, openai: imageOpenAI };
const makeImage = (prompt, aspect) => runWithFallback("image", IMAGE_PROVIDER, IMAGE_FALLBACK, imageFns, prompt, aspect);

/* ---------- speech: Gemini Native TTS (Khmer voice-over) ---------- */
const ALLOWED_GEMINI_VOICES = new Set(["Kore", "Puck", "Charon", "Fenrir", "Aoede", "Leda", "Orus", "Zephyr"]);
const DEFAULT_GEMINI_VOICE = env("GEMINI_VOICE", "Kore");
const OPENAI_TTS_MODEL = env("OPENAI_TTS_MODEL", "gpt-4o-mini-tts");
const OPENAI_VOICE = env("OPENAI_VOICE", "alloy");

// ម៉ូដែល Gemini TTS ដែលគាំទ្រការបង្កើតសំឡេងនិយាយ (Audio Output)
const GEMINI_TTS_MODELS = uniq([
  env("GEMINI_TTS_MODEL", "gemini-2.5-flash-preview-tts"),
  "gemini-2.5-pro-preview-tts",
  "gemini-2.5-flash"
]);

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

function toPlayable(found) {
  const mime = String(found.mime || "").toLowerCase();
  const buf = Buffer.from(found.b64, "base64");
  if (buf.subarray(0, 4).toString("latin1") === "RIFF") return { mime: "audio/wav", b64: found.b64 };
  if (/mpeg|mp3|ogg|opus|aac|flac|webm|mp4/.test(mime)) return { mime: mime.split(";")[0], b64: found.b64 };
  const rate = Number((mime.match(/rate=(\d+)/) || [])[1]) || 24000;
  return { mime: "audio/wav", b64: pcmToWav(buf, rate).toString("base64") };
}

async function speechGemini(text, voiceName) {
  const voice = ALLOWED_GEMINI_VOICES.has(voiceName) ? voiceName : DEFAULT_GEMINI_VOICE;
  // ណែនាំ Gemini ឲ្យអានអត្ថបទខ្មែរឲ្យបានច្បាស់ ធម្មជាតិ និងមានមនោសញ្ចេតនា
  const ttsPrompt = `Read the following text aloud naturally, expressively, and clearly in its exact language (Khmer/English) as a professional storyteller without adding extra words:\n\n"${text}"`;
  let last;
  for (const model of GEMINI_TTS_MODELS) {
    try {
      const j = await postJson(`${GEMINI_BASE}/models/${model}:generateContent`, { "x-goog-api-key": GEMINI_KEY }, {
        contents: [{ parts: [{ text: ttsPrompt }] }],
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: voice }
            }
          }
        }
      }, 120000);
      const found = findAudio(j);
      if (!found) throw new HttpError(502, "Gemini did not return audio data");
      return toPlayable(found);
    } catch (e) {
      last = e;
      console.warn(`[speech:gemini] ${model}: ${e.status || e.name} ${String(e.message).slice(0, 160)}`);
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

const speechFns = { gemini: speechGemini, openai: speechOpenAI };

/* ---------- error messages (Khmer) ---------- */
function explain(e) {
  console.error("Request failed:", e?.status || "", e?.message || e);
  if (e?.status === 429) return [429, "កូតា Gemini API ពេញ ឬសំណើច្រើនពេក។ សូមរង់ចាំបន្តិច ឬពិនិត្យ Google AI Studio Quota។"];
  if (e?.status === 401 || e?.status === 403) return [502, "Gemini API Key មិនត្រឹមត្រូវ ឬមិនមានសិទ្ធិប្រើប្រាស់ម៉ូដែលនេះ។"];
  if (e?.status === 400 && /safety|policy|moderation/i.test(e.message || "")) return [422, "AI បដិសេធខ្លឹមសារនេះ (សុវត្ថិភាព)។ សូមកែការពិពណ៌នា។"];
  if (e?.status >= 500) return [503, "ម៉ាស៊ីនមេ Gemini កំពុងជាប់រវល់។ សូមរង់ចាំបន្តិច ហើយសាកម្ដងទៀត។"];
  if (e?.name === "AbortError") return [504, "Gemini ឆ្លើយតបយូរពេក។ សូមសាកម្ដងទៀត។"];
  return [502, "មានបញ្ហាក្នុងការភ្ជាប់ Gemini API។ សូមមើល Server log។"];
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
        catch { return send(res, 502, { error: "Gemini មិនបានផ្ញើទិន្នន័យផែនការត្រឹមត្រូវទេ។ សូមសាកម្ដងទៀត។" }); }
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
          : `${STYLE_TEXT[style]} Scene: ${prompt} Vivid lighting, rich depth, expressive characters. No text, no letters, no watermark.`;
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
        const voice = typeof b.voice === "string" ? b.voice.trim() : DEFAULT_GEMINI_VOICE;
        if (!text || text.length > 800) return send(res, 400, { error: "សូមសរសេរអត្ថបទសម្រាប់អាន (មិនលើស ៨០០ តួអក្សរ)។" });
        const a = await runWithFallback("speech", SPEECH_PROVIDER, SPEECH_FALLBACK, speechFns, text, voice);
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
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end("Not found"); }
    res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream", "X-Content-Type-Options": "nosniff" });
    res.end(req.method === "HEAD" ? undefined : data);
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`3D Video Studio Khmer running at http://localhost:${PORT}`);
  console.log(`Story plan: ${PLAN_PROVIDER}${PLAN_FALLBACK ? ` (backup: ${PLAN_FALLBACK})` : ""}   Pictures: ${IMAGE_PROVIDER}${IMAGE_FALLBACK ? ` (backup: ${IMAGE_FALLBACK})` : ""}`);
  console.log(`Voice (Gemini TTS): ${SPEECH_PROVIDER}${SPEECH_FALLBACK ? ` (backup: ${SPEECH_FALLBACK})` : ""}`);
  console.log(`Health check: http://localhost:${PORT}/api/health`);
});