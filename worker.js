/**
 * FileStreamBot — Cloudflare Worker + self-hosted Bot API server
 *
 * Storage: Cloudflare D1 (binding: DB)
 * Large files: every Telegram call goes through TELEGRAM_API_BASE. Point that
 * at your own telegram-bot-api server to lift the 20 MB download cap to
 * 2000 MB. Leave it unset and it falls back to api.telegram.org (20 MB cap).
 *
 * Secrets (wrangler secret put ...):
 *   BOT_TOKEN         Telegram bot token from @BotFather
 *   WEBHOOK_SECRET    Random string, also passed to setWebhook
 * Vars (wrangler.toml):
 *   OWNER_ID          Telegram user id of the owner
 *   WORKER_URL        Public base URL of this worker (https://...)
 *   TELEGRAM_API_BASE Base URL of your Bot API server
 *   PUBLIC_MODE       "true" to let anyone use the bot, otherwise owner only
 *   LINK_TTL_DAYS     Link lifetime in days, "0" for no expiry
 */

const DEFAULT_API_BASE = 'https://api.telegram.org';
const DEFAULT_TTL_DAYS = 0;

/** Telegram's hard cap on getFile downloads via the cloud Bot API. */
const CLOUD_API_MAX_BYTES = 20 * 1024 * 1024;
/** Cap enforced by a self-hosted telegram-bot-api server. */
const SELF_HOSTED_MAX_BYTES = 2000 * 1024 * 1024;

export default {
  async fetch(request, env, ctx) {
    let cfg;
    try {
      cfg = getConfig(env);
    } catch (err) {
      return json({ error: err.message }, 500);
    }

    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/' || path === '/health') {
      return json({
        status: 'running',
        service: 'FileStreamBot',
        apiBase: cfg.apiBase,
        maxFileSize: formatBytes(cfg.maxFileBytes),
        timestamp: new Date().toISOString(),
      });
    }

    if (path === '/webhook') {
      if (request.method !== 'POST') {
        return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } });
      }
      // Telegram echoes the secret_token registered with setWebhook. Without
      // this check anyone who guesses the URL can inject forged updates.
      const presented = request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '';
      if (!timingSafeEqual(presented, cfg.webhookSecret)) {
        return new Response('Forbidden', { status: 403 });
      }

      let update;
      try {
        update = await request.json();
      } catch {
        return new Response('Bad Request', { status: 400 });
      }
      // Answer Telegram immediately; a slow handler triggers webhook retries.
      ctx.waitUntil(handleUpdate(update, cfg).catch((err) => console.error('update failed:', err)));
      return new Response('OK');
    }

    const route = matchFileRoute(path);
    if (route) {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
      }
      return handleFileRequest(route.id, route.inline, request, cfg);
    }

    return new Response('Not Found', { status: 404 });
  },
};

/* ==================== CONFIG ==================== */

function getConfig(env) {
  const missing = ['BOT_TOKEN', 'WEBHOOK_SECRET', 'OWNER_ID', 'WORKER_URL'].filter((k) => !env[k]);
  if (missing.length) {
    throw new Error(`Missing required configuration: ${missing.join(', ')}`);
  }
  if (!env.DB || typeof env.DB.prepare !== 'function') {
    throw new Error('Missing D1 binding "DB". Add [[d1_databases]] to wrangler.toml.');
  }

  const apiBase = env.TELEGRAM_API_BASE
    ? normalizeBaseUrl(env.TELEGRAM_API_BASE, 'TELEGRAM_API_BASE')
    : DEFAULT_API_BASE;
  const selfHosted = apiBase !== DEFAULT_API_BASE;

  return {
    db: env.DB,
    token: env.BOT_TOKEN,
    webhookSecret: env.WEBHOOK_SECRET,
    ownerId: String(env.OWNER_ID),
    // Links and inline buttons must be absolute with a scheme or Telegram
    // rejects sendMessage with BUTTON_URL_INVALID.
    workerUrl: normalizeBaseUrl(env.WORKER_URL, 'WORKER_URL'),
    apiBase,
    selfHosted,
    maxFileBytes: selfHosted ? SELF_HOSTED_MAX_BYTES : CLOUD_API_MAX_BYTES,
    publicMode: String(env.PUBLIC_MODE || '').toLowerCase() === 'true',
    ttlDays: toNonNegativeInt(env.LINK_TTL_DAYS, DEFAULT_TTL_DAYS),
  };
}

function stripTrailingSlash(value) {
  return String(value).replace(/\/+$/, '');
}

function normalizeBaseUrl(value, label = 'URL') {
  const trimmed = String(value).trim();
  // Add the scheme before any trimming, otherwise "http://" collapses to
  // "http:" and would then be re-prefixed into a bogus but parseable URL.
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;

  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error(`${label} is not a valid URL: ${trimmed}`);
  }
  if (!parsed.hostname) {
    throw new Error(`${label} has no hostname: ${trimmed}`);
  }
  return stripTrailingSlash(parsed.toString());
}

function toNonNegativeInt(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function matchFileRoute(pathname) {
  const match = /^\/(dl|watch)\/([A-Za-z0-9_-]{1,64})$/.exec(pathname);
  if (!match) return null;
  return { inline: match[1] === 'watch', id: match[2] };
}

/* ==================== DATABASE (D1) ==================== */

/**
 * Fetch a user row, creating it on first contact.
 * Uses an upsert so two concurrent updates cannot race into a duplicate insert.
 */
async function ensureUser(userId, cfg) {
  await cfg.db
    .prepare(
      `INSERT INTO users (id, join_date, links, banned) VALUES (?, ?, 0, 0)
       ON CONFLICT(id) DO NOTHING`
    )
    .bind(userId, nowSeconds())
    .run();

  return cfg.db.prepare('SELECT id, join_date, links, banned FROM users WHERE id = ?')
    .bind(userId)
    .first();
}

/**
 * Insert file metadata and return its public id.
 * Re-sending the same file returns the existing id instead of creating a
 * duplicate link, but refreshes file_id because Telegram file_ids can rotate.
 */
async function saveFile(info, cfg) {
  const existing = await cfg.db
    .prepare('SELECT id FROM files WHERE user_id = ? AND file_unique_id = ?')
    .bind(info.user_id, info.file_unique_id)
    .first();

  if (existing) {
    await cfg.db
      .prepare('UPDATE files SET file_id = ?, message_id = ?, created_at = ? WHERE id = ?')
      .bind(info.file_id, info.message_id, nowSeconds(), existing.id)
      .run();
    return existing.id;
  }

  const id = generateFileId();
  await cfg.db
    .prepare(
      `INSERT INTO files
         (id, file_id, file_unique_id, file_name, file_size, mime_type,
          user_id, chat_id, message_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
      info.file_id,
      info.file_unique_id,
      info.file_name,
      info.file_size,
      info.mime_type,
      info.user_id,
      info.chat_id,
      info.message_id,
      nowSeconds()
    )
    .run();

  await cfg.db.prepare('UPDATE users SET links = links + 1 WHERE id = ?').bind(info.user_id).run();
  return id;
}

async function getFileRecord(id, cfg) {
  return cfg.db
    .prepare(
      `SELECT id, file_id, file_name, file_size, mime_type, created_at
         FROM files WHERE id = ?`
    )
    .bind(id)
    .first();
}

/** 16 URL-safe chars from 96 bits of CSPRNG output — unguessable link ids. */
function generateFileId() {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

/* ==================== BOT LOGIC ==================== */

async function handleUpdate(update, cfg) {
  const message = update.message || update.edited_message;
  if (!message || !message.from || message.from.is_bot) return;

  const userId = Number(message.from.id);
  const chatId = Number(message.chat.id);
  if (!Number.isFinite(userId) || !Number.isFinite(chatId)) return;

  if (!cfg.publicMode && String(userId) !== cfg.ownerId) {
    await sendMessage(chatId, '🔒 This bot is private.', cfg);
    return;
  }

  const user = await ensureUser(userId, cfg);
  if (user && user.banned) {
    await sendMessage(chatId, '❌ You are banned from using this bot.', cfg);
    return;
  }

  const media = extractMedia(message);
  if (media) {
    await handleUpload(message, media, userId, chatId, cfg);
    return;
  }

  const text = (message.text || '').trim();
  if (text === '/start' || text === '/help') {
    await sendMessage(chatId, buildStartText(cfg), cfg);
    return;
  }
  if (text === '/stats' && String(userId) === cfg.ownerId) {
    await sendMessage(chatId, await buildStatsText(cfg), cfg);
    return;
  }
  if (text) {
    await sendMessage(chatId, '📁 Send me a file and I will return direct links.', cfg);
  }
}

/**
 * Normalize any supported media type into a single shape.
 * Photos arrive as an array of sizes; the largest is chosen.
 */
function extractMedia(message) {
  if (message.document) return withDefaults(message.document, 'document');
  if (message.video) return withDefaults(message.video, 'video');
  if (message.audio) return withDefaults(message.audio, 'audio');
  if (message.voice) return withDefaults(message.voice, 'voice');
  if (message.animation) return withDefaults(message.animation, 'animation');
  if (message.video_note) return withDefaults(message.video_note, 'video_note');
  if (Array.isArray(message.photo) && message.photo.length) {
    const largest = message.photo.reduce((a, b) => ((b.file_size || 0) > (a.file_size || 0) ? b : a));
    return withDefaults(largest, 'photo');
  }
  return null;
}

function withDefaults(media, kind) {
  const extension = kind === 'photo' ? '.jpg' : kind === 'voice' ? '.ogg' : '';
  return {
    file_id: media.file_id,
    file_unique_id: media.file_unique_id,
    // Photos and voice notes never carry a file_name.
    file_name: sanitizeFileName(media.file_name || `${kind}_${media.file_unique_id}${extension}`),
    // file_size is optional in the Bot API, so never assume it is present.
    file_size: Number.isFinite(media.file_size) ? media.file_size : null,
    mime_type: media.mime_type || guessMimeType(kind),
  };
}

function guessMimeType(kind) {
  switch (kind) {
    case 'photo':
      return 'image/jpeg';
    case 'video':
    case 'animation':
    case 'video_note':
      return 'video/mp4';
    case 'audio':
      return 'audio/mpeg';
    case 'voice':
      return 'audio/ogg';
    default:
      return 'application/octet-stream';
  }
}

async function handleUpload(message, media, userId, chatId, cfg) {
  try {
    if (!media.file_id || !media.file_unique_id) {
      await sendMessage(chatId, '❌ That media type is not supported.', cfg);
      return;
    }

    // Reject early with a clear reason instead of failing later at download time.
    if (media.file_size !== null && media.file_size > cfg.maxFileBytes) {
      const hint = cfg.selfHosted
        ? ''
        : '\n\nRun a self-hosted telegram-bot-api server to allow up to 2000 MB.';
      await sendMessage(
        chatId,
        `❌ File is ${escapeHtml(formatBytes(media.file_size))}, over the ` +
          `${escapeHtml(formatBytes(cfg.maxFileBytes))} limit of the configured Bot API server.${hint}`,
        cfg
      );
      return;
    }

    const id = await saveFile(
      {
        file_id: media.file_id,
        file_unique_id: media.file_unique_id,
        file_name: media.file_name,
        file_size: media.file_size === null ? 0 : media.file_size,
        mime_type: media.mime_type,
        user_id: userId,
        chat_id: chatId,
        message_id: message.message_id,
      },
      cfg
    );

    const streamLink = `${cfg.workerUrl}/watch/${id}`;
    const downloadLink = `${cfg.workerUrl}/dl/${id}`;
    const sizeLabel = media.file_size === null ? 'unknown' : formatBytes(media.file_size);
    const expiry = cfg.ttlDays > 0 ? `\n⏳ <b>Expires in:</b> ${cfg.ttlDays} day(s)` : '';

    const text =
      `✅ <b>Links ready</b>\n\n` +
      `📄 <b>Name:</b> <code>${escapeHtml(media.file_name)}</code>\n` +
      `📊 <b>Size:</b> <code>${escapeHtml(sizeLabel)}</code>${expiry}\n\n` +
      `🎬 <a href="${escapeHtml(streamLink)}">Stream</a>\n` +
      `📥 <a href="${escapeHtml(downloadLink)}">Download</a>`;

    await sendMessage(chatId, text, cfg, {
      inline_keyboard: [
        [
          { text: '🎬 Stream', url: streamLink },
          { text: '📥 Download', url: downloadLink },
        ],
      ],
    });
  } catch (err) {
    console.error('upload failed:', err);
    await sendMessage(chatId, '❌ Could not process that file. Please try again.', cfg);
  }
}

function buildStartText(cfg) {
  return [
    '👋 <b>FileStreamBot</b>',
    '',
    'Send me any file and I will return direct streaming and download links.',
    '',
    `📦 <b>Max size:</b> ${escapeHtml(formatBytes(cfg.maxFileBytes))}`,
    '✅ Seeking and resumable downloads supported',
    cfg.ttlDays > 0 ? `⏳ Links expire after ${cfg.ttlDays} day(s)` : '♾️ Links do not expire',
  ].join('\n');
}

async function buildStatsText(cfg) {
  const users = await cfg.db.prepare('SELECT COUNT(*) AS n FROM users').first();
  const files = await cfg.db.prepare('SELECT COUNT(*) AS n FROM files').first();
  const bytes = await cfg.db.prepare('SELECT COALESCE(SUM(file_size), 0) AS n FROM files').first();
  return [
    '📊 <b>Stats</b>',
    `👥 Users: <code>${users?.n ?? 0}</code>`,
    `📁 Files: <code>${files?.n ?? 0}</code>`,
    `💾 Total size: <code>${escapeHtml(formatBytes(Number(bytes?.n ?? 0)))}</code>`,
  ].join('\n');
}

/* ==================== FILE STREAMING ==================== */

/**
 * Stream a stored file to the client.
 *
 * Range requests are resolved here rather than forwarded, because the Bot API
 * file endpoint does not reliably honour Range. We ask the upstream for the
 * whole file and slice it, so seeking works and Accept-Ranges is truthful.
 */
async function handleFileRequest(id, inline, request, cfg) {
  let record;
  try {
    record = await getFileRecord(id, cfg);
  } catch (err) {
    console.error('db lookup failed:', err);
    return new Response('Service Unavailable', { status: 503 });
  }

  if (!record) return new Response('File Not Found', { status: 404 });

  if (cfg.ttlDays > 0) {
    const ageSeconds = nowSeconds() - Number(record.created_at);
    if (ageSeconds > cfg.ttlDays * 86400) {
      return new Response('Link Expired', { status: 410 });
    }
  }

  // getFile returns a path valid for at least one hour; re-resolve per request.
  let filePath;
  try {
    filePath = await resolveFilePath(record.file_id, cfg);
  } catch (err) {
    console.error('getFile failed:', err);
    const status = err.status === 404 ? 404 : 502;
    return new Response(err.publicMessage || 'Upstream Error', { status });
  }

  const fileName = record.file_name || 'file';
  const mimeType = record.mime_type || 'application/octet-stream';
  const disposition = buildContentDisposition(fileName, inline);

  const rangeHeader = request.headers.get('Range');
  const totalSize = Number(record.file_size) > 0 ? Number(record.file_size) : null;

  // HEAD lets players discover size and range support without transferring bytes.
  if (request.method === 'HEAD') {
    const headers = baseHeaders(mimeType, disposition, cfg);
    if (totalSize !== null) headers.set('Content-Length', String(totalSize));
    return new Response(null, { status: 200, headers });
  }

  let range = null;
  if (rangeHeader) {
    if (totalSize === null) {
      // Cannot compute a valid Content-Range without a known length.
      return new Response('Range Not Satisfiable', {
        status: 416,
        headers: { 'Accept-Ranges': 'bytes' },
      });
    }
    range = parseRange(rangeHeader, totalSize);
    if (range === 'invalid') {
      return new Response('Range Not Satisfiable', {
        status: 416,
        headers: { 'Content-Range': `bytes */${totalSize}`, 'Accept-Ranges': 'bytes' },
      });
    }
  }

  const fileUrl = `${cfg.apiBase}/file/bot${cfg.token}/${encodeFilePath(filePath)}`;

  let upstream;
  try {
    upstream = await fetch(fileUrl, { headers: range ? { Range: rangeHeader } : {} });
  } catch (err) {
    console.error('upstream fetch failed:', err);
    return new Response('Bad Gateway', { status: 502 });
  }

  if (!upstream.ok && upstream.status !== 206) {
    console.error('upstream returned', upstream.status);
    return new Response('Bad Gateway', { status: 502 });
  }

  const headers = baseHeaders(mimeType, disposition, cfg);

  // If the upstream honoured Range itself, pass its framing through untouched.
  if (range && upstream.status === 206) {
    const contentRange = upstream.headers.get('Content-Range');
    const contentLength = upstream.headers.get('Content-Length');
    if (contentRange) headers.set('Content-Range', contentRange);
    if (contentLength) headers.set('Content-Length', contentLength);
    return new Response(upstream.body, { status: 206, headers });
  }

  // Upstream ignored Range and sent the whole file: slice it ourselves so the
  // client still gets correct 206 semantics and seeking works.
  if (range) {
    const length = range.end - range.start + 1;
    headers.set('Content-Range', `bytes ${range.start}-${range.end}/${totalSize}`);
    headers.set('Content-Length', String(length));
    return new Response(sliceStream(upstream.body, range.start, range.end), {
      status: 206,
      headers,
    });
  }

  const upstreamLength = upstream.headers.get('Content-Length');
  if (upstreamLength) headers.set('Content-Length', upstreamLength);
  else if (totalSize !== null) headers.set('Content-Length', String(totalSize));

  return new Response(upstream.body, { status: 200, headers });
}

function baseHeaders(mimeType, disposition, cfg) {
  const headers = new Headers();
  headers.set('Content-Type', mimeType);
  headers.set('Content-Disposition', disposition);
  headers.set('Accept-Ranges', 'bytes');
  headers.set('Cache-Control', 'public, max-age=3600');
  // Link ids are unguessable secrets; keep them out of third-party referers.
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('X-Content-Type-Options', 'nosniff');
  if (cfg.ttlDays > 0) headers.set('X-Link-TTL-Days', String(cfg.ttlDays));
  return headers;
}

/**
 * Parse a single-range `bytes=` header against a known total size.
 * Returns {start, end} inclusive, null when the header should be ignored,
 * or the string 'invalid' when the client must receive a 416.
 * Multi-range requests are intentionally not supported; returning the full
 * body is a legal response to an unsatisfiable multi-range request.
 */
function parseRange(header, totalSize) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!match) return null;

  const [, rawStart, rawEnd] = match;
  if (rawStart === '' && rawEnd === '') return 'invalid';

  let start;
  let end;

  if (rawStart === '') {
    // Suffix form: `bytes=-N` means the final N bytes.
    const suffixLength = Number.parseInt(rawEnd, 10);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) return 'invalid';
    start = Math.max(0, totalSize - suffixLength);
    end = totalSize - 1;
  } else {
    start = Number.parseInt(rawStart, 10);
    if (!Number.isFinite(start) || start >= totalSize) return 'invalid';
    end = rawEnd === '' ? totalSize - 1 : Number.parseInt(rawEnd, 10);
    if (!Number.isFinite(end)) return 'invalid';
    // A range beyond the end is clamped rather than rejected, per RFC 9110.
    end = Math.min(end, totalSize - 1);
    if (end < start) return 'invalid';
  }

  return { start, end };
}

/**
 * Return bytes [start, end] of a stream without buffering the whole body.
 * Chunks before the window are dropped, the tail is cut once `end` is passed,
 * and the source is cancelled so we stop paying for bytes nobody wants.
 */
function sliceStream(body, start, end) {
  if (!body) return null;

  const reader = body.getReader();
  let position = 0;
  const wanted = end + 1;

  return new ReadableStream({
    async pull(controller) {
      while (true) {
        if (position >= wanted) {
          controller.close();
          // Best-effort: the upstream may already be done.
          reader.cancel().catch(() => {});
          return;
        }

        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          return;
        }

        const chunkStart = position;
        const chunkEnd = position + value.byteLength; // exclusive
        position = chunkEnd;

        if (chunkEnd <= start) continue; // entirely before the window

        const from = Math.max(0, start - chunkStart);
        const to = Math.min(value.byteLength, wanted - chunkStart);
        if (to > from) {
          controller.enqueue(value.subarray(from, to));
          return;
        }
      }
    },
    cancel(reason) {
      reader.cancel(reason).catch(() => {});
    },
  });
}

/* ==================== TELEGRAM API ==================== */

/** Resolve a file_id to a server-side file path via getFile. */
async function resolveFilePath(fileId, cfg) {
  const response = await fetch(`${cfg.apiBase}/bot${cfg.token}/getFile`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file_id: fileId }),
  });

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw Object.assign(new Error('getFile returned a non-JSON response'), { status: 502 });
  }

  if (!payload.ok || !payload.result?.file_path) {
    const description = payload.description || 'unknown error';
    const err = new Error(`getFile failed: ${description}`);
    // A file_id that has aged out or a deleted file should read as 404, not 502.
    err.status = /not found|invalid|wrong file_id/i.test(description) ? 404 : 502;
    err.publicMessage = err.status === 404 ? 'File no longer available on Telegram' : 'Upstream Error';
    throw err;
  }

  return payload.result.file_path;
}

/**
 * Self-hosted Bot API servers return absolute local paths on some platforms.
 * Percent-encode each segment while leaving the separators intact.
 */
function encodeFilePath(filePath) {
  return String(filePath)
    .replace(/\\/g, '/')
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

async function sendMessage(chatId, text, cfg, replyMarkup) {
  const body = {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
  };
  if (replyMarkup) body.reply_markup = replyMarkup;

  try {
    const response = await fetch(`${cfg.apiBase}/bot${cfg.token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      // Log the reason but never the token or full URL.
      console.error('sendMessage failed:', response.status, await response.text());
    }
  } catch (err) {
    console.error('sendMessage threw:', err);
  }
}

/* ==================== UTILITIES ==================== */

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

/**
 * Strip path separators, control characters and leading dots from a filename.
 * Prevents traversal and header-injection via a hostile file_name.
 */
function sanitizeFileName(name) {
  const cleaned = String(name ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/]+/g, '_')
    .replace(/^\.+/, '')
    .trim();
  // Keep well under filesystem and header limits while leaving room for an extension.
  return (cleaned || 'file').slice(0, 200);
}

/**
 * Build a Content-Disposition header value.
 * ASCII-only names use the plain form; anything else adds RFC 5987 filename*
 * so non-ASCII names survive. HTML escaping would be wrong here.
 */
function buildContentDisposition(fileName, inline) {
  const type = inline ? 'inline' : 'attachment';
  const asciiFallback = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeRFC5987(fileName);
  return `${type}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

function encodeRFC5987(value) {
  return encodeURIComponent(value)
    .replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%(7C|60|5E)/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

/** Escape the five characters that matter for Telegram's HTML parse mode. */
function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function formatBytes(bytes, decimals = 2) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '0 Bytes';
  const units = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
  const exponent = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
  const scaled = value / 1024 ** exponent;
  return `${Number.parseFloat(scaled.toFixed(decimals))} ${units[exponent]}`;
}

/**
 * Constant-time string comparison for the webhook secret.
 * A plain `===` leaks length and prefix information through timing.
 */
function timingSafeEqual(a, b) {
  const left = String(a);
  const right = String(b);
  // Length is compared separately; the loop below still runs a fixed number of
  // iterations relative to the expected secret so byte content is not leaked.
  let mismatch = left.length === right.length ? 0 : 1;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    mismatch |= (left.charCodeAt(i) || 0) ^ (right.charCodeAt(i) || 0);
  }
  return mismatch === 0;
}

// Exported for unit tests only; the Worker entrypoint is the default export.
export {
  buildContentDisposition,
  encodeFilePath,
  extractMedia,
  formatBytes,
  escapeHtml,
  matchFileRoute,
  normalizeBaseUrl,
  parseRange,
  sanitizeFileName,
  sliceStream,
  timingSafeEqual,
  toNonNegativeInt,
};


