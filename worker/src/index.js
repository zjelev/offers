// Cloudflare Worker – бекенд за генератора на оферти.
//
// Пази API ключа за Gemini и паролата за вход (като Worker secrets),
// проверява паролата, качва спецификацията в Gemini и връща отговора на AI.
//
// Endpoints:
//   POST /api/login   { password }                 -> { token, expiresAt }
//   POST /api/upload  (тяло = PDF файла)             -> { fileUri, mimeType }
//   POST /api/chat    { contents: [...] }          -> { status, message, questions?, offer? }
//   POST /api/extract { images: [...], notes? }    -> { panels, issues, drawing, usage }
//                     (еднолинейна схема, нарязана на плочки в браузъра)
//                     С part: { index, count, x0, x1 } заявката разчита само една вертикална
//                     ивица от листа; браузърът праща ивиците паралелно и слива резултата.

import { SYSTEM_PROMPT, RESPONSE_SCHEMA } from "./prompt.js";
import { DIAGRAM_PROMPT, DIAGRAM_SCHEMA, DIAGRAM_PART_SCHEMA, diagramPartText } from "./prompt-diagram.js";

const GEMINI_BASE = "https://generativelanguage.googleapis.com";
const TOKEN_TTL_SECONDS = 12 * 60 * 60; // 12 часа
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024; // 20 MB
const MAX_CHAT_BYTES = 3 * 1024 * 1024; // 3 MB (Word се изпраща като текст)
const MAX_TURNS = 40;
const MAX_EXTRACT_BYTES = 18 * 1024 * 1024; // Gemini приема до 20 MB вградени данни в една заявка
const MAX_IMAGES = 40;
const IMAGE_MIMES = ["image/png", "image/jpeg", "image/webp"];
const KEEPALIVE_MS = 10 * 1000;

export default {
  async fetch(request, env, ctx) {
    const cors = corsHeaders(request, env);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: cors ? 204 : 403, headers: cors || {} });
    }
    if (!cors) {
      return json({ error: "Този адрес няма достъп (CORS)." }, 403);
    }

    try {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/") {
        // features казва на браузъра какво поддържа тази версия (напр. разчитане на части).
        return json({ ok: true, service: "offers-worker", features: ["extract-parts"] }, 200, cors);
      }
      if (request.method !== "POST") {
        return json({ error: "Методът не е позволен." }, 405, cors);
      }

      if (!env.APP_PASSWORD || !env.GEMINI_API_KEY) {
        return json(
          { error: "Worker-ът не е конфигуриран: липсва APP_PASSWORD или GEMINI_API_KEY." },
          500,
          cors,
        );
      }

      switch (url.pathname) {
        case "/api/login":
          return await handleLogin(request, env, cors);
        case "/api/upload":
          await requireAuth(request, env);
          return await handleUpload(request, env, cors);
        case "/api/chat":
          await requireAuth(request, env);
          return await handleChat(request, env, cors);
        case "/api/extract":
          await requireAuth(request, env);
          return await handleExtract(request, env, cors, ctx);
        default:
          return json({ error: "Няма такъв адрес." }, 404, cors);
      }
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error(err);
      return json({ error: err.message || "Вътрешна грешка." }, status, cors);
    }
  },
};

// ---------------------------------------------------------------- CORS

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  const allowed = (env.ALLOWED_ORIGIN || "")
    .split(",")
    .map((s) => s.trim().replace(/\/$/, ""))
    .filter(Boolean);

  // Заявки без Origin (напр. curl) получават отговор без CORS заглавки.
  if (!origin) return {};
  if (!allowed.includes("*") && !allowed.includes(origin)) return null;

  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-File-Name",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

// ---------------------------------------------------------------- Вход

async function handleLogin(request, env, cors) {
  const body = await readJson(request, 10 * 1024);
  const password = typeof body.password === "string" ? body.password : "";

  const ok = await safeEqual(password, env.APP_PASSWORD);
  // Само време, резултат, IP и държава – никога паролата.
  logEvent({
    event: "login",
    success: ok,
    ip: request.headers.get("CF-Connecting-IP") || "",
    country: request.cf?.country || "",
  });
  if (!ok) {
    // Малко забавяне срещу масово налучкване на паролата.
    await new Promise((r) => setTimeout(r, 1000));
    return json({ error: "Грешна парола." }, 401, cors);
  }

  const expiresAt = Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS;
  const token = await signToken({ exp: expiresAt }, env);
  return json({ token, expiresAt }, 200, cors);
}

async function requireAuth(request, env) {
  const header = request.headers.get("Authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const payload = token ? await verifyToken(token, env) : null;
  if (!payload || payload.exp < Date.now() / 1000) {
    throw new HttpError(401, "Сесията е изтекла. Моля, влезте отново.");
  }
}

function tokenKey(env) {
  return env.TOKEN_SECRET || `offers:${env.APP_PASSWORD}`;
}

async function hmac(data, env) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(tokenKey(env)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return b64url(new Uint8Array(sig));
}

async function signToken(payload, env) {
  const data = b64url(new TextEncoder().encode(JSON.stringify(payload)));
  return `${data}.${await hmac(data, env)}`;
}

async function verifyToken(token, env) {
  const [data, sig] = token.split(".");
  if (!data || !sig) return null;
  if (!(await safeEqual(sig, await hmac(data, env)))) return null;
  try {
    return JSON.parse(new TextDecoder().decode(fromB64url(data)));
  } catch {
    return null;
  }
}

// Сравнение, което не издава чрез времето колко символа съвпадат.
async function safeEqual(a, b) {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(String(a))),
    crypto.subtle.digest("SHA-256", enc.encode(String(b))),
  ]);
  const x = new Uint8Array(ha);
  const y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// ---------------------------------------------------------------- Качване на PDF

async function handleUpload(request, env, cors) {
  const mimeType = (request.headers.get("Content-Type") || "").split(";")[0].trim();
  if (mimeType !== "application/pdf") {
    throw new HttpError(415, "Поддържа се само PDF за качване (Word се обработва в браузъра).");
  }
  const declared = Number(request.headers.get("Content-Length") || 0);
  if (declared > MAX_UPLOAD_BYTES) throw new HttpError(413, "Файлът е твърде голям (макс. 20 MB).");

  const bytes = await request.arrayBuffer();
  if (bytes.byteLength === 0) throw new HttpError(400, "Празен файл.");
  if (bytes.byteLength > MAX_UPLOAD_BYTES) throw new HttpError(413, "Файлът е твърде голям (макс. 20 MB).");

  let displayName = request.headers.get("X-File-Name") || "specification.pdf";
  try {
    displayName = decodeURIComponent(displayName);
  } catch {}
  displayName = displayName.slice(0, 200);

  // 1) Стартиране на resumable качване към Gemini Files API
  const start = await fetch(`${GEMINI_BASE}/upload/v1beta/files`, {
    method: "POST",
    headers: {
      "x-goog-api-key": env.GEMINI_API_KEY,
      "X-Goog-Upload-Protocol": "resumable",
      "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": String(bytes.byteLength),
      "X-Goog-Upload-Header-Content-Type": mimeType,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ file: { display_name: cleanName(displayName) } }),
  });
  const uploadUrl = start.headers.get("x-goog-upload-url");
  if (!start.ok || !uploadUrl) {
    throw new HttpError(502, `Gemini отказа качването (${start.status}): ${await errorText(start)}`);
  }

  // 2) Изпращане на съдържанието
  const up = await fetch(uploadUrl, {
    method: "POST",
    headers: {
      "Content-Length": String(bytes.byteLength),
      "X-Goog-Upload-Offset": "0",
      "X-Goog-Upload-Command": "upload, finalize",
    },
    body: bytes,
  });
  if (!up.ok) {
    throw new HttpError(502, `Gemini отказа качването (${up.status}): ${await errorText(up)}`);
  }
  let file = (await up.json()).file;

  // 3) Изчакване файлът да стане ACTIVE (обикновено е веднага)
  for (let i = 0; i < 10 && file.state === "PROCESSING"; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    const r = await fetch(`${GEMINI_BASE}/v1beta/${file.name}`, {
      headers: { "x-goog-api-key": env.GEMINI_API_KEY },
    });
    if (r.ok) file = await r.json();
  }
  if (file.state === "FAILED") throw new HttpError(502, "Gemini не успя да обработи файла.");

  // Качването във Files API не харчи токени; токените на файла се броят в /api/chat.
  logEvent({ event: "upload", endpoint: "/api/upload", bytes: bytes.byteLength });

  return json({ fileUri: file.uri, mimeType: file.mimeType || mimeType }, 200, cors);
}

// ---------------------------------------------------------------- Чат с Gemini

async function handleChat(request, env, cors) {
  const body = await readJson(request, MAX_CHAT_BYTES);
  const contents = validateContents(body.contents);

  const { parsed, text } = await callGemini(env, "/api/chat", {
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents,
    generationConfig: {
      temperature: 0.3,
      responseMimeType: "application/json",
      responseJsonSchema: RESPONSE_SCHEMA,
    },
  });

  // raw се пази от браузъра и се изпраща обратно като история на разговора.
  return json({ ...parsed, raw: text }, 200, cors);
}

// ---------------------------------------------------------------- Еднолинейна схема

async function handleExtract(request, env, cors, ctx) {
  const body = await readJson(request, MAX_EXTRACT_BYTES);
  const images = Array.isArray(body.images) ? body.images : [];
  if (images.length === 0 || images.length > MAX_IMAGES) {
    throw new HttpError(400, `Очакват се от 1 до ${MAX_IMAGES} изображения.`);
  }

  const parts = [{ text: "Чертожен лист с еднолинейна схема, разрязан на плочки:" }];
  images.forEach((img, i) => {
    if (!img || !IMAGE_MIMES.includes(img.mimeType) || typeof img.data !== "string" || !img.data) {
      throw new HttpError(400, `Невалидно изображение №${i + 1}.`);
    }
    if (typeof img.label === "string" && img.label) parts.push({ text: img.label.slice(0, 300) });
    parts.push({
      inlineData: { mimeType: img.mimeType, data: img.data },
      // Прегледът стига със средна резолюция; плочките се пращат с най-високата,
      // за да се четат дребните надписи на апаратите.
      mediaResolution: { level: img.overview ? "MEDIA_RESOLUTION_MEDIUM" : "MEDIA_RESOLUTION_ULTRA_HIGH" },
    });
  });
  const notes = typeof body.notes === "string" ? body.notes.trim().slice(0, 2000) : "";
  const part = readPart(body.part);
  parts.push({
    text:
      (part ? diagramPartText(part) : "Извлечи всички табла и апарати от листа по зададената схема.") +
      (notes ? `\nДопълнителни указания от потребителя: ${notes}` : ""),
  });

  const generationConfig = {
    responseMimeType: "application/json",
    responseJsonSchema: part ? DIAGRAM_PART_SCHEMA : DIAGRAM_SCHEMA,
    // Разчитането е предимно преписване на надписи – дългото „мислене“ само удължава
    // заявката. Нивото може да се смени с променливата DIAGRAM_THINKING_LEVEL.
    // includeThoughts: Gemini може да праща кратки обобщения на „мисленето“ още докато
    // мисли, така че първите данни (и заглавките) да идват по-рано. Текстът им не се ползва.
    thinkingConfig: { thinkingLevel: env.DIAGRAM_THINKING_LEVEL || "low", includeThoughts: true },
  };
  const ask = () =>
    callGemini(
      env,
      "/api/extract",
      {
        systemInstruction: { parts: [{ text: DIAGRAM_PROMPT }] },
        contents: [{ role: "user", parts }],
        generationConfig,
      },
      { stream: true, log: part ? { part: `${part.index + 1}/${part.count}` } : {} },
    );
  const work = async () => {
    try {
      return await askFast();
    } catch (err) {
      // Ако моделът не приема някоя от настройките (ULTRA_HIGH за отделни части или
      // нивото на мислене), опитваме веднъж без нея.
      if (!(err instanceof HttpError) || err.status !== 502 || !/resolution|thinking/i.test(err.message)) throw err;
      if (/resolution/i.test(err.message)) {
        for (const p of parts) if (p.mediaResolution?.level === "MEDIA_RESOLUTION_ULTRA_HIGH") p.mediaResolution.level = "MEDIA_RESOLUTION_HIGH";
      }
      if (/thinking/i.test(err.message)) delete generationConfig.thinkingConfig;
      return await askFast();
    }
  };
  // Грешка 524 тук идва от самата заявка Worker → Gemini: Cloudflare чака заглавките на
  // отговора най-много ~100 s, а Gemini ги праща чак с първите данни, т.е. след като е
  // „помислил“. Тогава опитваме още веднъж с минимално мислене, което започва веднага.
  const askFast = async () => {
    try {
      return await ask();
    } catch (err) {
      const level = generationConfig.thinkingConfig?.thinkingLevel;
      if (!err.slow || !level || level === "minimal") throw err;
      console.warn(`Gemini не отговори за 100 s (thinkingLevel ${level}); нов опит с minimal.`);
      generationConfig.thinkingConfig.thinkingLevel = "minimal";
      return await ask();
    }
  };

  // Разчитането на голям лист може да отнеме над 100 секунди, а Cloudflare прекъсва
  // (грешка 524) заявка, по която дълго не идват данни. Затова отговорът към браузъра
  // започва веднага и докато Gemini работи, се пращат интервали (валиден JSON ги
  // пренебрегва). Накрая идва JSON с резултата или { error, status }.
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const enc = new TextEncoder();
  const write = (str) => writer.write(enc.encode(str)).catch(() => {});
  const task = (async () => {
    write(" ");
    const timer = setInterval(() => write(" "), KEEPALIVE_MS);
    let out;
    try {
      const { parsed, usage } = await work();
      out = { ...parsed, usage, ...(part ? { part: { index: part.index } } : {}) };
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error(err);
      out = { error: err.message || "Вътрешна грешка.", status };
    } finally {
      clearInterval(timer);
    }
    await write(JSON.stringify(out));
    await writer.close().catch(() => {});
  })();
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(task);

  return new Response(readable, {
    status: 200,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...cors },
  });
}

// Описанието на ивицата, ако браузърът е разделил листа на части (x0/x1 в % от ширината).
function readPart(p) {
  if (p == null) return null;
  const index = Number(p.index);
  const count = Number(p.count);
  const x0 = Number(p.x0);
  const x1 = Number(p.x1);
  if (
    !Number.isInteger(index) || !Number.isInteger(count) || count < 1 || count > 12 || index < 0 || index >= count ||
    !Number.isFinite(x0) || !Number.isFinite(x1) || x0 < 0 || x1 > 100 || x0 >= x1
  ) {
    throw new HttpError(400, "Невалидно описание на частта от листа.");
  }
  return { index, count, x0: Math.round(x0), x1: Math.round(x1) };
}

// ---------------------------------------------------------------- Заявка към Gemini

// Временни грешки (претоварен модел) – повтаряме със същия модел след пауза.
const TRANSIENT_STATUSES = [500, 503, 504];
const RETRY_DELAYS_MS = [2000, 5000]; // паузи преди 2-ри и 3-ти опит с основния модел
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function modelList(env) {
  const primary = env.GEMINI_MODEL || "gemini-3.8-flash";
  const fallbacks = String(env.GEMINI_FALLBACK_MODELS ?? "gemini-3.6-flash,gemini-3.5-flash-lite")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return [...new Set([primary, ...fallbacks])];
}

// Изпраща заявката с повторни опити и резервни модели:
// - 500/503/504: до 3 опита с основния модел (паузи 2 и 5 с), до 2 опита с всеки резервен;
// - 429 (лимит на модела) или 404 (моделът го няма): веднага към следващия модел;
// - друга грешка (напр. 400): спира веднага.
async function fetchGemini(env, payload, { stream = false } = {}) {
  const models = modelList(env);
  const body = JSON.stringify(payload);
  let last = null;
  const tried = [];
  for (const [mi, model] of models.entries()) {
    const attempts = mi === 0 ? RETRY_DELAYS_MS.length + 1 : 2;
    for (let a = 0; a < attempts; a++) {
      if (a > 0) await sleep((RETRY_DELAYS_MS[a - 1] || 2000) + Math.floor(Math.random() * 500));
      // При stream Gemini изпраща заглавките веднага и текста на части (SSE), така че
      // Cloudflare не прекъсва чакането след 100 s без отговор (грешка 524).
      const method = stream ? "streamGenerateContent?alt=sse" : "generateContent";
      const res = await fetch(`${GEMINI_BASE}/v1beta/models/${encodeURIComponent(model)}:${method}`, {
        method: "POST",
        headers: { "x-goog-api-key": env.GEMINI_API_KEY, "Content-Type": "application/json" },
        body,
      });
      if (res.ok) return { res, model };
      last = { status: res.status, text: await errorText(res), model };
      if (!tried.includes(model)) tried.push(model);
      console.warn(`Gemini ${model} опит ${a + 1}: ${res.status} ${last.text}`);
      if (res.status === 524) {
        // Cloudflare е спрял чакането на Gemini след ~100 s без отговор. Повторение със
        // същите настройки би чакало още толкова, затова решава извикващият.
        const err = new HttpError(
          504,
          "Gemini не започна да отговаря за 100 секунди (грешка 524 – Cloudflare прекъсва толкова дълго чакане). Опитайте отново; ако се повтаря, задайте DIAGRAM_THINKING_LEVEL = \"minimal\" или разчетете по-малък лист.",
        );
        err.slow = true;
        throw err;
      }
      if (TRANSIENT_STATUSES.includes(res.status)) continue;
      if (res.status === 429 || res.status === 404) break;
      throw new HttpError(502, `Грешка от Gemini (${res.status}): ${last.text}`);
    }
  }
  const names = tried.join(", ");
  if (last && TRANSIENT_STATUSES.includes(last.status)) {
    throw new HttpError(
      503,
      `Gemini е претоварен в момента (опитахме няколко пъти с ${names}). Това обикновено е временно – опитайте отново след 1–2 минути.`,
    );
  }
  if (last && last.status === 429) {
    throw new HttpError(
      429,
      `Достигнат е лимитът на заявки към Gemini (${names}). Изчакайте минута; ако е изчерпан дневният лимит на безплатния план – опитайте утре или включете billing.`,
    );
  }
  throw new HttpError(502, `Грешка от Gemini (${last?.status}): ${last?.text || "няма отговор"}`);
}

// Записва в Workers Logs един ред на всяка заявка към Gemini: адрес, реално използван
// модел (вкл. резервен) и броя токени. Съдържанието на документите не се записва.
async function callGemini(env, endpoint, payload, opts = {}) {
  const started = Date.now();
  let model = "";
  try {
    const result = await callGeminiOnce(env, payload, opts, (m) => (model = m));
    logEvent({ event: "gemini", endpoint, ...opts.log, ok: true, durationMs: Date.now() - started, ...result.tokens });
    return result;
  } catch (err) {
    logEvent({
      event: "gemini",
      endpoint,
      ...opts.log,
      ok: false,
      model,
      status: err instanceof HttpError ? err.status : 500,
      durationMs: Date.now() - started,
    });
    throw err;
  }
}

async function callGeminiOnce(env, payload, opts, onModel) {
  const { res, model } = await fetchGemini(env, payload, opts);
  onModel(model);

  const data = opts.stream ? await readSse(res) : await res.json();
  const candidate = data.candidates?.[0];
  const text = (candidate?.content?.parts || [])
    .filter((p) => typeof p.text === "string" && !p.thought)
    .map((p) => p.text)
    .join("");

  if (!text) {
    const reason = candidate?.finishReason || data.promptFeedback?.blockReason || "няма отговор";
    throw new HttpError(502, `Gemini не върна отговор (${reason}).`);
  }
  if (candidate?.finishReason === "MAX_TOKENS") {
    throw new HttpError(502, "Отговорът на Gemini е твърде дълъг и е прекъснат. Опитайте с по-малко табла на лист.");
  }

  let parsed;
  try {
    parsed = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ""));
  } catch {
    throw new HttpError(502, "Gemini върна неочакван формат. Опитайте отново.");
  }

  // При поточен отговор usageMetadata е от последната част, т.е. общото за заявката.
  const u = data.usageMetadata || {};
  const tokens = {
    model,
    promptTokenCount: u.promptTokenCount || 0,
    candidatesTokenCount: u.candidatesTokenCount || 0,
    thoughtsTokenCount: u.thoughtsTokenCount || 0,
    totalTokenCount: u.totalTokenCount || 0,
  };
  const usage = {
    model,
    promptTokens: u.promptTokenCount || 0,
    outputTokens: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0),
  };
  return { parsed, text, usage, tokens };
}

// Сглобява поточния (SSE) отговор на Gemini в същата форма като generateContent.
async function readSse(res) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  const textParts = [];
  let buf = "";
  let finishReason;
  let usageMetadata;
  let promptFeedback;
  const handle = (line) => {
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    let chunk;
    try {
      chunk = JSON.parse(payload);
    } catch {
      return;
    }
    if (chunk.error) {
      const st = chunk.error.code || 502;
      throw new HttpError(st === 429 || st === 503 ? st : 502, `Грешка от Gemini (${st}): ${chunk.error.message || "прекъснат отговор"}`);
    }
    const c = chunk.candidates?.[0];
    for (const p of c?.content?.parts || []) {
      if (typeof p.text === "string" && !p.thought) textParts.push(p.text);
    }
    if (c?.finishReason) finishReason = c.finishReason;
    if (chunk.usageMetadata) usageMetadata = chunk.usageMetadata;
    if (chunk.promptFeedback) promptFeedback = chunk.promptFeedback;
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (value) buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      handle(buf.slice(0, nl).replace(/\r$/, ""));
      buf = buf.slice(nl + 1);
    }
    if (done) break;
  }
  handle(buf.trim());
  return {
    candidates: [{ content: { parts: [{ text: textParts.join("") }] }, finishReason }],
    usageMetadata,
    promptFeedback,
  };
}

function validateContents(contents) {
  if (!Array.isArray(contents) || contents.length === 0 || contents.length > MAX_TURNS) {
    throw new HttpError(400, "Невалидна история на разговора.");
  }
  return contents.map((c) => {
    if (!c || (c.role !== "user" && c.role !== "model") || !Array.isArray(c.parts) || c.parts.length === 0) {
      throw new HttpError(400, "Невалидно съобщение в разговора.");
    }
    return {
      role: c.role,
      parts: c.parts.map((p) => {
        if (typeof p?.text === "string") return { text: p.text };
        const fd = p?.fileData;
        if (
          fd &&
          typeof fd.fileUri === "string" &&
          fd.fileUri.startsWith(`${GEMINI_BASE}/`) &&
          fd.mimeType === "application/pdf"
        ) {
          return { fileData: { mimeType: fd.mimeType, fileUri: fd.fileUri } };
        }
        throw new HttpError(400, "Неподдържано съдържание в разговора.");
      }),
    };
  });
}

// ---------------------------------------------------------------- Помощни

// Един JSON ред в лога; Workers Logs разпознава полетата и по тях може да се филтрира.
function logEvent(fields) {
  console.log(JSON.stringify({ time: new Date().toISOString(), ...fields }));
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readJson(request, maxBytes) {
  const text = await request.text();
  if (text.length > maxBytes) throw new HttpError(413, "Заявката е твърде голяма.");
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "Невалиден JSON.");
  }
}

async function errorText(res) {
  try {
    const t = await res.text();
    try {
      return JSON.parse(t).error?.message || t.slice(0, 300);
    } catch {
      return t.slice(0, 300);
    }
  } catch {
    return "";
  }
}

function json(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...extra },
  });
}

function cleanName(s) {
  return s.replace(/[^\p{L}\p{N} ._()-]/gu, "_");
}

function b64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(str) {
  const s = atob(str.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}
