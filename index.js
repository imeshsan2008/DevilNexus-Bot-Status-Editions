/**
 * ============================================================================
 * WAstatus-Style HD WhatsApp Status Bot (CommonJS, QR Scan, Zero-DB, VPS-Ready)
 * ============================================================================
 *
 * HOW IT WORKS (PUBLIC MODE):
 * 1. Start the bot on your VPS and scan the terminal QR code in WhatsApp
 *    (WhatsApp -> Linked Devices -> Link a Device).
 * 2. Anyone in a DM can send a video or photo as a FILE / DOCUMENT
 *    (📎 -> Document) to get WAstatus-profile Status clips (1080p/30fps <= 29s,
 *    or add "720p" for 720p <= 59s, strictly < 15.4 MB).
 * 3. Anyone (in DMs or groups) can reply/quote any image or video file with
 *    `.hd` (or `.hd your caption`) — or put `.hd` in the file caption — to get
 *    it sent back as a native WhatsApp video/photo in full original quality,
 *    original bitrate, and original FPS with its caption (if available).
 * 4. Owner-only commands: `.status` (post full-quality Status respecting your
 *    WhatsApp Status privacy), `.statusinfo`, and `.save` (copy regular media
 *    privately to your self-chat).
 * 5. Public utility commands: `.menu`, `.ping`, `.runtime`.
 *
 * VPS SETUP (Ubuntu / Debian):
 *   sudo apt update && sudo apt install -y ffmpeg
 *   npm init -y
 *   npm install @whiskeysockets/baileys pino qrcode-terminal
 *   node bot.js
 *
 * OPTIONAL ENVIRONMENT VARIABLES:
 *   ALLOWED_NUMBERS=                          # Leave empty for everyone, or comma-separated numbers to restrict
 *   STATUS_CONTACTS=14155551234,919876543210  # Extra contacts always included in .status viewers
 *   STATUS_EXCEPT=14155551234,919876543210    # Extra contacts always excluded ("My contacts except...")
 *   MIN_SEND_DELAY_MS=1200                    # Minimum pacing delay between outgoing messages
 *   FFMPEG_PRESET=veryfast                    # x264 speed preset (ultrafast|veryfast|fast|medium)
 *   PHOTO_DURATION_SEC=7                      # Default photo-to-video length in seconds (3..29)
 *   MAX_INPUT_MB=250                          # Max incoming document size accepted
 *   AUTH_DIR=./auth_info                      # Folder where WhatsApp session files are saved
 * ============================================================================
 */

'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const { createWriteStream } = require('node:fs');
const { pipeline } = require('node:stream/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const pino = require('pino');
const qrcode = require('qrcode-terminal');

// ----------------------------------------------------------------------------
// Configuration (Zero-DB: env-driven settings + local multi-file auth folder)
// ----------------------------------------------------------------------------
const CONFIG = {
  authDir: process.env.AUTH_DIR || path.resolve('./auth_info'),
  allowedNumbers: new Set(
    (process.env.ALLOWED_NUMBERS || '')
      .split(',')
      .map((n) => n.replace(/\D/g, ''))
      .filter(Boolean)
  ),
  statusContacts: (process.env.STATUS_CONTACTS || '')
    .split(',')
    .map((n) => n.replace(/\D/g, ''))
    .filter(Boolean)
    .map((n) => `${n}@s.whatsapp.net`),
  statusExcept: new Set(
    (process.env.STATUS_EXCEPT || '')
      .split(',')
      .map((n) => n.replace(/\D/g, ''))
      .filter(Boolean)
      .map((n) => `${n}@s.whatsapp.net`)
  ),
  autoSendStatus: process.env.AUTO_SEND_STATUS !== 'false',
  ffmpegPreset: process.env.FFMPEG_PRESET || 'veryfast',
  minSendDelayMs: Math.max(500, Number(process.env.MIN_SEND_DELAY_MS || 1200)),
  downloadTimeoutMs: Number(process.env.DOWNLOAD_TIMEOUT_MS || 120000),
  reuploadTimeoutMs: Number(process.env.REUPLOAD_TIMEOUT_MS || 20000),
  ffmpegTimeoutMs: Number(process.env.FFMPEG_TIMEOUT_MS || 300000),
  sendTimeoutMs: Number(process.env.SEND_TIMEOUT_MS || 120000),
  maxInputBytes: Number(process.env.MAX_INPUT_MB || 250) * 1024 * 1024,
  // WhatsApp Status re-compresses/rejects clips over ~16 MB; keep a safety margin.
  maxOutputBytes: 15.4 * 1024 * 1024,
  targetOutputMb: 14.8,
  defaultPhotoDurationSec: Math.min(29, Math.max(3, Number(process.env.PHOTO_DURATION_SEC || 7))),
  // WAstatus tested quality profiles
  profiles: {
    '1080p': {
      name: '1080p HD',
      maxShortEdge: 1080,
      maxLongEdge: 1920,
      partDurationSec: 29,
      fps: 30,
      crf: 20,
      maxVideoBitrateKbps: 5500,
    },
    '720p': {
      name: '720p Extended',
      maxShortEdge: 720,
      maxLongEdge: 1280,
      partDurationSec: 59,
      fps: 30,
      crf: 21,
      maxVideoBitrateKbps: 3000,
    },
  },
};

const VIDEO_EXTS = new Set([
  '.mp4',
  '.mov',
  '.mkv',
  '.webm',
  '.avi',
  '.m4v',
  '.3gp',
  '.ts',
  '.mts',
  '.m2ts',
  '.flv',
  '.wmv',
  '.mpg',
  '.mpeg',
]);
const IMAGE_EXTS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.bmp',
  '.heic',
  '.heif',
  '.tiff',
  '.tif',
  '.jfif',
  '.avif',
]);

// Track message IDs sent by this bot to prevent reply loops (including self-chat)
const botSentMessageIds = new Set();

// In-memory contact JIDs allowed to view bot's Status updates (zero-DB)
const knownStatusJids = new Set([
  ...CONFIG.statusContacts,
  ...Array.from(CONFIG.allowedNumbers, (n) => `${n}@s.whatsapp.net`),
]);
const CONTACTS_CACHE_FILE = path.join(CONFIG.authDir, 'status-contacts.json');
let contactsCacheSaveTimer = null;

// Sequential in-memory queue so a small VPS never runs competing FFmpeg processes
const jobQueue = [];
let isProcessingQueue = false;
let activeSocket = null;
let isShuttingDown = false;
let cachedBaileys = null;
let reconnectAttempts = 0;
let lastSendTimestamp = 0;
const botStartedAt = Date.now();

const logger = pino({ level: process.env.LOG_LEVEL || 'silent' });

// ----------------------------------------------------------------------------
// Baileys Loader (Supports both CommonJS v6 and ESM v7 seamlessly in CJS)
// ----------------------------------------------------------------------------

async function loadBaileys() {
  if (cachedBaileys) return cachedBaileys;

  let mod;
  try {
    mod = require('@whiskeysockets/baileys');
  } catch (err) {
    if (err && err.code === 'ERR_REQUIRE_ESM') {
      mod = await import('@whiskeysockets/baileys');
    } else {
      throw err;
    }
  }

  const makeWASocket =
    typeof mod.default === 'function'
      ? mod.default
      : typeof mod.makeWASocket === 'function'
        ? mod.makeWASocket
        : mod.default?.default;

  if (typeof makeWASocket !== 'function') {
    throw new Error('Could not resolve makeWASocket from @whiskeysockets/baileys.');
  }

  cachedBaileys = {
    makeWASocket,
    DisconnectReason: mod.DisconnectReason,
    downloadMediaMessage: mod.downloadMediaMessage,
    fetchLatestBaileysVersion: mod.fetchLatestBaileysVersion,
    useMultiFileAuthState: mod.useMultiFileAuthState,
    prepareWAMessageMedia: mod.prepareWAMessageMedia,
    generateWAMessageFromContent: mod.generateWAMessageFromContent,
  };

  return cachedBaileys;
}

// ----------------------------------------------------------------------------
// Utility Helpers
// ----------------------------------------------------------------------------

function logInfo(message) {
  console.log(`[${new Date().toISOString()}] [INFO] ${message}`);
}

function logError(message, err) {
  console.error(`[${new Date().toISOString()}] [ERROR] ${message}`, err?.message || err || '');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatRuntime(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;

  const parts = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0 || days > 0) parts.push(`${hours}h`);
  if (minutes > 0 || hours > 0 || days > 0) parts.push(`${minutes}m`);
  parts.push(`${seconds}s`);
  return parts.join(' ');
}

function buildMenuText() {
  const modeLabel =
    CONFIG.allowedNumbers.size > 0
      ? 'Restricted (ALLOWED_NUMBERS)'
      : 'Public (Works for everyone)';

  return [
    '*DevilNexus Bot Status Editions V 1.0 — User Manual*',
    `_Mode: ${modeLabel}_`,
    '',
    '*1. Full Original Quality Return (.hd / .send)*',
    '• `.hd` or `.send` — Reply to any image or video file (or put `.hd` in its caption) to get it sent back in full original quality, original bitrate & original FPS.',
    '• `.hd Your caption` — Override or add a caption; otherwise keeps the original caption (empty if none).',
    '',
    '*2. Auto-Send Status on Reply (Public)*',
    '• Reply to any Status from the owner with `send`, `one`, `ewanna`, `dpn`, `danna`, `mata one` (or `.send`) to automatically receive that Status media in full HD.',
    '',
    '*3. HD Status Video Converter (DM Files)*',
    '• Send any video or photo to this DM as a *Document / File* (📎 → Document).',
    '• Default: 1080p HD, 30 fps, auto-split ≤ 29s (< 16 MB).',
    '• Add `720p` in file caption for 720p clips up to 59s.',
    '• Add e.g. `12s` on a photo file to set video length (3–29s).',
    '• Any other caption text is kept; empty caption stays empty.',
    '',
    '*4. Public Utilities*',
    '• `.as` / `.audiosticker` — Reply to a video to create an audio-synced animated sticker.',
    '• `.ping` — Check bot & WhatsApp server latency.',
    '• `.runtime` — Check bot uptime, RAM usage & queue.',
    '• `.menu` — Show this user manual.',
    '',
    '*5. Owner-Only Commands*',
    '• `.status` / `.st` — Reply to media/file (or caption it) to post directly to bot Status in full original quality & FPS (videos >60s auto-split into 60s parts).',
    '• `.statusinfo` — Check active Status privacy & viewer count.',
    '• `.save` — Reply to any regular (non-View Once) photo, video, audio, or file to copy it privately to your inbox.',
    '',
    '👨‍💻 *Developer:* Vihanga (https://github.com/vihangafr)',
    '━━━━━━━━━━━━━━━━━━━━',
    '> DevilNexus Bot Status Editions V 1.0',
  ].join('\n');
}
/**
 * Measures real WhatsApp server round-trip latency via XMPP ping IQ,
 * falling back to local event-loop latency if unavailable.
 */
async function measureWhatsAppPing(sock) {
  const startHr = process.hrtime.bigint();
  if (typeof sock.query === 'function') {
    try {
      await withTimeout(
        sock.query({
          tag: 'iq',
          attrs: {
            to: 's.whatsapp.net',
            type: 'get',
            xmlns: 'w:p',
          },
          content: [{ tag: 'ping', attrs: {} }],
        }),
        5000,
        'WhatsApp ping'
      );
      const rttMs = Number(process.hrtime.bigint() - startHr) / 1e6;
      return { ms: Math.round(rttMs), type: 'WhatsApp Server RTT' };
    } catch {
      // Fall back to local response measurement
    }
  }
  const localMs = Number(process.hrtime.bigint() - startHr) / 1e6;
  return { ms: Math.max(1, Math.round(localMs)), type: 'Bot Response' };
}

/**
 * Prevents hanging Baileys calls (e.g. updateMediaMessage / upload) from locking the queue.
 */
function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`));
      }, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function rememberSentMessage(sentMsg) {
  const id = sentMsg?.key?.id;
  if (!id) return;
  botSentMessageIds.add(id);
  // Cap Set size to avoid unbounded memory growth on long-running VPS instances
  if (botSentMessageIds.size > 1000) {
    const oldest = botSentMessageIds.values().next().value;
    botSentMessageIds.delete(oldest);
  }
}

/**
 * React to a message with an emoji.
 * emoji: '✅' for success, '❌' for failure.
 */
async function reactToMessage(sock, msg, emoji) {
  try {
    await sock.sendMessage(msg.key.remoteJid, {
      react: { text: emoji, key: msg.key },
    });
  } catch {
    // Non-fatal: ignore if reaction fails (e.g. group permissions, old message)
  }
}

/**
 * Sends an emoji reaction to a specific message.
 * emoji: '✅' for success, '❌' for failure, '' to remove reaction.
 */
async function reactToMessage(sock, msgKey, emoji) {
  try {
    await sock.sendMessage(msgKey.remoteJid, {
      react: { text: emoji, key: msgKey },
    });
  } catch {
    // Reactions are non-critical — ignore errors silently
  }
}

/**
 * Encodes a video buffer into an animated WebP sticker using FFmpeg.
 * fps: frame rate for the sticker, maxDurationSec: clip length cap.
 */
async function encodeVideoToWebpSticker(inputPath, outputPath, fps = 20, maxDurationSec = 10) {
  const durationArgs = maxDurationSec ? ['-t', String(maxDurationSec)] : [];
  await runCommand('ffmpeg', [
    '-y',
    '-i', inputPath,
    ...durationArgs,
    '-vf', `fps=${fps},scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000`,
    '-vcodec', 'libwebp',
    '-lossless', '0',
    '-qscale', '75',
    '-preset', 'default',
    '-loop', '0',
    '-an',
    '-vsync', '0',
    outputPath,
  ]);
}

/**
 * Extracts the audio track from a video file and encodes to AAC (.m4a).
 */
async function extractAudioFromVideo(inputPath, outputPath) {
  await runCommand('ffmpeg', [
    '-y',
    '-i', inputPath,
    '-vn',
    '-c:a', 'aac',
    '-b:a', '128k',
    '-ar', '44100',
    '-ac', '2',
    outputPath,
  ]);
}

async function safeSendMessage(sock, jid, content, options = {}) {
  // Pace outgoing messages to avoid burst-send patterns that can trigger account flags
  const elapsed = Date.now() - lastSendTimestamp;
  if (elapsed < CONFIG.minSendDelayMs) {
    await sleep(CONFIG.minSendDelayMs - elapsed);
  }
  lastSendTimestamp = Date.now();

  const sent = await withTimeout(
    sock.sendMessage(jid, content, options),
    CONFIG.sendTimeoutMs,
    `sendMessage(${jid})`
  );
  rememberSentMessage(sent);
  return sent;
}

/**
 * Returns the bot owner's own chat JID ("Message yourself") for private notifications.
 */
function getSelfChatJid(sock) {
  return normalizeUserJid(sock.user?.id) || normalizeAnyJid(sock.user?.lid);
}

/**
 * Checks whether a message belongs to the owner's own "Message yourself" chat
 * (handles both @s.whatsapp.net and @lid addressing).
 */
function isSelfChat(sock, msgKey) {
  const selfIds = new Set(
    [normalizeAnyJid(sock.user?.id), normalizeAnyJid(sock.user?.lid)].filter(Boolean)
  );
  if (selfIds.size === 0) return false;

  const chatIds = [
    normalizeAnyJid(msgKey?.remoteJid),
    normalizeAnyJid(msgKey?.remoteJidAlt),
  ].filter(Boolean);

  return chatIds.some((id) => selfIds.has(id));
}

/**
 * Strips device suffixes (e.g. ":12") while keeping "@s.whatsapp.net" or "@lid" domain.
 */
function normalizeAnyJid(jid) {
  if (!jid || typeof jid !== 'string') return null;
  const [userPart, domain] = jid.split('@');
  if (!userPart || !domain) return null;
  const cleanUser = userPart.split(':')[0].trim();
  return cleanUser ? `${cleanUser}@${domain}` : null;
}

/**
 * Normalizes an individual WhatsApp JID by stripping device suffixes (e.g. ":12")
 * and keeping only standard "@s.whatsapp.net" user JIDs for Status broadcast delivery.
 */
function normalizeUserJid(jid) {
  if (!jid || typeof jid !== 'string') return null;
  if (
    jid.endsWith('@g.us') ||
    jid.endsWith('@newsletter') ||
    jid.endsWith('@broadcast') ||
    jid.endsWith('@lid')
  ) {
    return null;
  }
  const [userPart, domain] = jid.split('@');
  if (!userPart || domain !== 's.whatsapp.net') return null;
  const cleanUser = userPart.split(':')[0].replace(/\D/g, '');
  return cleanUser ? `${cleanUser}@s.whatsapp.net` : null;
}

async function loadContactsCache() {
  try {
    const raw = await fs.readFile(CONTACTS_CACHE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      for (const jid of parsed) {
        const normalized = normalizeUserJid(jid);
        if (normalized) knownStatusJids.add(normalized);
      }
      logInfo(`Loaded ${knownStatusJids.size} cached contact JID(s) from ${CONTACTS_CACHE_FILE}`);
    }
  } catch {
    // Cache file does not exist yet on first run
  }
}

function scheduleContactsCacheSave() {
  if (contactsCacheSaveTimer) return;
  contactsCacheSaveTimer = setTimeout(async () => {
    contactsCacheSaveTimer = null;
    try {
      await fs.mkdir(CONFIG.authDir, { recursive: true });
      await fs.writeFile(
        CONTACTS_CACHE_FILE,
        JSON.stringify(Array.from(knownStatusJids), null, 2),
        'utf8'
      );
    } catch (err) {
      logError('Failed saving contacts cache', err);
    }
  }, 2500);
}

function addStatusJid(jid) {
  const normalized = normalizeUserJid(jid);
  if (normalized && !knownStatusJids.has(normalized)) {
    knownStatusJids.add(normalized);
    scheduleContactsCacheSave();
  }
}

function collectStatusJidsFromItems(items) {
  if (!Array.isArray(items)) return;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    addStatusJid(item.id);
    addStatusJid(item.jid);
    if (typeof item.phoneNumber === 'string') {
      const digits = item.phoneNumber.replace(/\D/g, '');
      if (digits.length >= 7) {
        addStatusJid(`${digits}@s.whatsapp.net`);
      }
    }
  }
}

/**
 * Resolves a phone-number JID or LID to a canonical "@s.whatsapp.net" JID when possible.
 */
async function resolveToPhoneJid(sock, jid) {
  const pn = normalizeUserJid(jid);
  if (pn) return pn;

  const lid = normalizeAnyJid(jid);
  if (lid && lid.endsWith('@lid')) {
    try {
      const mapped = await sock.signalRepository?.lidMapping?.getPNForLID?.(lid);
      const normalizedMapped = normalizeUserJid(mapped);
      if (normalizedMapped) return normalizedMapped;
    } catch {
      // Ignore LID mapping lookup errors
    }
  }
  return null;
}

/**
 * Queries WhatsApp's native Status privacy list ("My contacts", "My contacts except...",
 * or "Only share with...") directly from WhatsApp servers via IQ stanza.
 */
async function fetchStatusPrivacy(sock) {
  const fallback = { type: 'contacts', list: [], source: 'fallback' };
  if (typeof sock.query !== 'function') {
    return fallback;
  }

  try {
    const resp = await withTimeout(
      sock.query({
        tag: 'iq',
        attrs: {
          to: 's.whatsapp.net',
          type: 'get',
          xmlns: 'status',
        },
        content: [{ tag: 'privacy', attrs: {} }],
      }),
      15000,
      'Fetch WhatsApp status privacy'
    );

    const topContent = Array.isArray(resp?.content) ? resp.content : [];
    const privacyNode = topContent.find((n) => n?.tag === 'privacy');
    const lists = Array.isArray(privacyNode?.content)
      ? privacyNode.content.filter((n) => n?.tag === 'list')
      : [];

    if (lists.length === 0) {
      return { type: 'contacts', list: [], source: 'whatsapp' };
    }

    // WhatsApp marks the currently active Status privacy setting with default="true"
    const activeList =
      lists.find((l) => l?.attrs?.default === 'true' || l?.attrs?.default === true) || lists[0];
    const privacyType = String(activeList?.attrs?.type || 'contacts').toLowerCase();
    const userNodes = Array.isArray(activeList?.content) ? activeList.content : [];
    const rawJids = userNodes
      .filter((n) => n?.tag === 'user' && n?.attrs?.jid)
      .map((n) => String(n.attrs.jid));

    return {
      type: privacyType,
      list: rawJids,
      source: 'whatsapp',
    };
  } catch (err) {
    logError('Could not fetch WhatsApp status privacy (using contacts + STATUS_EXCEPT)', err);
    return fallback;
  }
}

/**
 * Builds the exact statusJidList honoring WhatsApp's "My contacts except..." (blacklist),
 * "Only share with..." (whitelist), or "My contacts" setting + optional STATUS_EXCEPT env.
 */
async function resolveStatusAudience(sock, extraJids = []) {
  const privacy = await fetchStatusPrivacy(sock);
  const selfJid = normalizeUserJid(sock.user?.id);

  // Resolve privacy list entries (handles both @s.whatsapp.net and @lid entries)
  const resolvedPrivacyJids = new Set();
  for (const rawJid of privacy.list) {
    const pn = await resolveToPhoneJid(sock, rawJid);
    if (pn) resolvedPrivacyJids.add(pn);
  }

  const excludedSet = new Set(CONFIG.statusExcept);
  if (privacy.type === 'blacklist') {
    for (const jid of resolvedPrivacyJids) {
      excludedSet.add(jid);
    }
  }

  const audience = new Set();
  if (privacy.type === 'whitelist') {
    for (const jid of resolvedPrivacyJids) {
      if (!CONFIG.statusExcept.has(jid)) {
        audience.add(jid);
      }
    }
  } else {
    // "contacts" or "blacklist" ("My contacts except...")
    for (const jid of knownStatusJids) {
      if (!excludedSet.has(jid)) {
        audience.add(jid);
      }
    }
    for (const rawExtra of extraJids) {
      const pn = await resolveToPhoneJid(sock, rawExtra);
      if (pn && !excludedSet.has(pn)) {
        audience.add(pn);
      }
    }
  }

  // Always include self JID so you can see your own posted Status in WhatsApp
  if (selfJid) {
    audience.add(selfJid);
  }

  const labelMap = {
    blacklist: 'My contacts except...',
    whitelist: 'Only share with...',
    contacts: 'My contacts',
  };

  return {
    statusJidList: Array.from(audience),
    privacyType: privacy.type,
    privacyLabel: labelMap[privacy.type] || privacy.type,
    excludedCount: excludedSet.size,
  };
}

/**
 * Recursively unwraps ephemeral / documentWithCaption / edited envelopes.
 */
function unwrapMessage(rawMessage) {
  let msg = rawMessage;
  if (!msg) return null;

  for (let i = 0; i < 6 && msg; i++) {
    if (msg.ephemeralMessage?.message) {
      msg = msg.ephemeralMessage.message;
    } else if (msg.documentWithCaptionMessage?.message) {
      msg = msg.documentWithCaptionMessage.message;
    } else if (msg.editedMessage?.message?.protocolMessage?.editedMessage) {
      msg = msg.editedMessage.message.protocolMessage.editedMessage;
    } else {
      break;
    }
  }

  return msg;
}

/**
 * Checks whether a message is marked as View Once so ephemeral media is skipped.
 */
function isViewOnceMessage(rawMessage) {
  if (!rawMessage) return false;
  if (
    rawMessage.viewOnceMessage ||
    rawMessage.viewOnceMessageV2 ||
    rawMessage.viewOnceMessageV2Extension
  ) {
    return true;
  }

  const unwrapped = unwrapMessage(rawMessage);
  if (!unwrapped) return false;
  if (
    unwrapped.viewOnceMessage ||
    unwrapped.viewOnceMessageV2 ||
    unwrapped.viewOnceMessageV2Extension
  ) {
    return true;
  }

  return Boolean(
    unwrapped.imageMessage?.viewOnce ||
      unwrapped.videoMessage?.viewOnce ||
      unwrapped.audioMessage?.viewOnce
  );
}

function extractDocumentFromMessage(rawMessage) {
  const msg = unwrapMessage(rawMessage);
  return msg?.documentMessage || null;
}

/**
 * Extracts text and reply contextInfo from an incoming message (for commands like .status).
 */
function extractTextAndContext(rawMessage) {
  const msg = unwrapMessage(rawMessage);
  if (!msg) return { text: '', contextInfo: null };

  if (typeof msg.conversation === 'string') {
    return { text: msg.conversation, contextInfo: null };
  }
  if (msg.extendedTextMessage) {
    return {
      text: msg.extendedTextMessage.text || '',
      contextInfo: msg.extendedTextMessage.contextInfo || null,
    };
  }
  return { text: '', contextInfo: null };
}

/**
 * Extracts video, photo, or image/video document metadata from a message object.
 * Set allowProbeFallback=true for `.status` so extensionless/octet-stream media files
 * can still be downloaded and identified via FFprobe.
 */
function extractMediaDescriptor(rawMessage, allowProbeFallback = false) {
  const unwrapped = unwrapMessage(rawMessage);
  if (!unwrapped) return null;

  if (unwrapped.videoMessage) {
    return {
      kind: 'video',
      ext: '.mp4',
      mimetype: unwrapped.videoMessage.mimetype || 'video/mp4',
      caption: unwrapped.videoMessage.caption || '',
      fileLength: Number(unwrapped.videoMessage.fileLength || 0),
      message: { videoMessage: unwrapped.videoMessage },
    };
  }

  if (unwrapped.imageMessage) {
    const mime = (unwrapped.imageMessage.mimetype || 'image/jpeg').toLowerCase();
    const ext = mime.includes('png') ? '.png' : mime.includes('webp') ? '.webp' : '.jpg';
    return {
      kind: 'image',
      ext,
      mimetype: mime,
      caption: unwrapped.imageMessage.caption || '',
      fileLength: Number(unwrapped.imageMessage.fileLength || 0),
      message: { imageMessage: unwrapped.imageMessage },
    };
  }

  if (unwrapped.audioMessage) {
    return {
      kind: 'audio',
      ext: '.mp3',
      mimetype: unwrapped.audioMessage.mimetype || 'audio/ogg; codecs=opus',
      caption: '',
      fileLength: Number(unwrapped.audioMessage.fileLength || 0),
      ptt: Boolean(unwrapped.audioMessage.ptt),
      message: { audioMessage: unwrapped.audioMessage },
    };
  }

  if (unwrapped.documentMessage) {
    const docMsg = unwrapped.documentMessage;
    const classification = classifyDocument(docMsg);
    if (classification) {
      return {
        kind: classification.kind,
        ext: classification.ext,
        mimetype:
          docMsg.mimetype ||
          (classification.kind === 'video' ? 'video/mp4' : 'image/jpeg'),
        caption: docMsg.caption || '',
        fileLength: Number(docMsg.fileLength || 0),
        message: { documentMessage: docMsg },
      };
    }

    // Fallback for image/video files sent with generic MIME (e.g. application/octet-stream)
    const mime = (docMsg.mimetype || '').toLowerCase();
    if (allowProbeFallback && (!mime || mime === 'application/octet-stream')) {
      const fileName = docMsg.fileName || docMsg.title || '';
      const ext = path.extname(fileName).toLowerCase() || '.bin';
      return {
        kind: 'probe',
        ext,
        mimetype: mime || 'application/octet-stream',
        caption: docMsg.caption || '',
        fileLength: Number(docMsg.fileLength || 0),
        message: { documentMessage: docMsg },
      };
    }
  }

  return null;
}

/**
 * Extracts quoted video, photo, or image/video document metadata from a reply contextInfo.
 */
function extractQuotedMedia(contextInfo) {
  const rawQuoted = contextInfo?.quotedMessage;
  if (!rawQuoted || isViewOnceMessage(rawQuoted)) return null;
  return extractMediaDescriptor(rawQuoted, true);
}

/**
 * Extracts quoted regular (non-View Once) photo, video, audio, or document metadata for `.save`.
 */
function extractQuotedSavableMedia(contextInfo) {
  const rawQuoted = contextInfo?.quotedMessage;
  if (!rawQuoted) return null;

  if (isViewOnceMessage(rawQuoted)) {
    return { blockedViewOnce: true };
  }

  const unwrapped = unwrapMessage(rawQuoted);
  if (!unwrapped) return null;

  if (unwrapped.imageMessage) {
    const mime = (unwrapped.imageMessage.mimetype || 'image/jpeg').toLowerCase();
    const ext = mime.includes('png') ? '.png' : mime.includes('webp') ? '.webp' : '.jpg';
    return {
      kind: 'image',
      ext,
      mimetype: mime,
      caption: unwrapped.imageMessage.caption || '',
      fileLength: Number(unwrapped.imageMessage.fileLength || 0),
      message: { imageMessage: unwrapped.imageMessage },
    };
  }

  if (unwrapped.videoMessage) {
    return {
      kind: 'video',
      ext: '.mp4',
      mimetype: unwrapped.videoMessage.mimetype || 'video/mp4',
      caption: unwrapped.videoMessage.caption || '',
      fileLength: Number(unwrapped.videoMessage.fileLength || 0),
      message: { videoMessage: unwrapped.videoMessage },
    };
  }

  if (unwrapped.audioMessage) {
    const mime = (unwrapped.audioMessage.mimetype || 'audio/ogg; codecs=opus').toLowerCase();
    const ext =
      mime.includes('mpeg') || mime.includes('mp3')
        ? '.mp3'
        : mime.includes('mp4') || mime.includes('m4a') || mime.includes('aac')
          ? '.m4a'
          : '.ogg';
    return {
      kind: 'audio',
      ext,
      mimetype: unwrapped.audioMessage.mimetype || 'audio/ogg; codecs=opus',
      ptt: Boolean(unwrapped.audioMessage.ptt),
      caption: '',
      fileLength: Number(unwrapped.audioMessage.fileLength || 0),
      message: { audioMessage: unwrapped.audioMessage },
    };
  }

  if (unwrapped.documentMessage) {
    const docMsg = unwrapped.documentMessage;
    const fileName = docMsg.fileName || docMsg.title || 'saved_file';
    const ext = path.extname(fileName).toLowerCase() || '.bin';
    return {
      kind: 'document',
      ext,
      fileName,
      mimetype: docMsg.mimetype || 'application/octet-stream',
      caption: docMsg.caption || '',
      fileLength: Number(docMsg.fileLength || 0),
      message: { documentMessage: docMsg },
    };
  }

  return null;
}

/**
 * Detects whether an incoming text message is asking to send a quoted Status
 * (e.g. "send", "one", "ewanna", "danna", "dpn", "ewpn", "mata one", "send plz",
 *  Sinhala words "ඕනෙ", "එවන්න", "දාන්න", or dot commands ".send", ".one", etc.).
 */
function isStatusSendRequest(text) {
  if (!text || typeof text !== 'string') return false;
  const raw = text.trim();
  if (!raw) return false;

  // Dot commands: .send, .one, .ewanna, .dpn, .danna, .get, .status
  if (/^\.(send|one|ewanna|evanna|ewpn|dpn|danna|get|status)$/i.test(raw)) {
    return true;
  }

  // Clean punctuation and normalize spacing
  const clean = raw
    .toLowerCase()
    .replace(/[.!?,:;~_*\-+#@/\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!clean) return false;

  // Single word triggers (English / Singlish)
  const singleWords = new Set([
    'send',
    'snd',
    'sendme',
    'sent',
    'one',
    'onee',
    'onii',
    'oone',
    'owne',
    'ewanna',
    'evanna',
    'ewapan',
    'evapan',
    'ewpn',
    'evpn',
    'ewpanko',
    'ewapanko',
    'dpn',
    'dapan',
    'dpnko',
    'dapanko',
    'danna',
    'dannako',
    'diyn',
    'diyanko',
    'diyapan',
    'get',
    'give',
  ]);

  if (singleWords.has(clean)) {
    return true;
  }

  // Sinhala unicode single words
  const sinhalaWords = new Set([
    'ඕනෙ',
    'ඕනේ',
    'ඕන',
    'එවන්න',
    'එවන්නකො',
    'එවන්නකෝ',
    'දාන්න',
    'දාන්නකො',
    'දාන්නකෝ',
    'එවපන්',
    'එවපං',
    'එවපන්කො',
    'දාපන්',
    'දාපං',
    'දාපන්කො',
    'දීපන්',
    'දීපං',
    'දීපන්කො',
  ]);

  if (sinhalaWords.has(clean)) {
    return true;
  }

  // Multi-word phrase triggers (Singlish / English / Sinhala)
  const phrasePatterns = [
    /^(send|snd)\s+(me|this|it|plz|pls|please|bro|mcn|machan|kranna|karanna|krpn|karapan|kro)/i,
    /^(mata|mta)\s+(one|onee|onii|oone|ewanna|evanna|dpn|dapan|ewpn|danna)/i,
    /^(ewanna|evanna|danna)\s+(ko|plz|pls|please|puluwanda|mcn|machan|bro)/i,
    /^(ewpn|ewapan|dpn|dapan|diyn|diyanko|diyapan)\s+(ko|mcn|machan|bro)/i,
    /^(give|get)\s+(me|this|it|plz|pls|please)/i,
    /^(මට)\s+(ඕනෙ|ඕනේ|ඕන|එවන්න|දාන්න|දීපන්)/i,
    /^(එවන්න|දාන්න)\s+(කෝ|කො|පුලුවන්ද)/i,
  ];

  return phrasePatterns.some((regex) => regex.test(clean));
}

/**
 * Checks whether a quoted status@broadcast message belongs to the bot owner.
 * In a 1-on-1 DM, replying to status@broadcast is inherently replying to the owner's status.
 * In a group, matches participant against the bot owner's IDs.
 */
function isOwnerStatusReply(sock, msgKey, contextInfo) {
  if (!contextInfo) return false;
  if (contextInfo.remoteJid !== 'status@broadcast') return false;

  const remoteJid = msgKey?.remoteJid || '';
  const isGroup = remoteJid.endsWith('@g.us');

  // In 1-on-1 DM with the bot, status replies always target the bot owner's status
  if (!isGroup) return true;

  // In a group, verify that the participant matches the bot owner
  const botSelfIds = new Set(
    [
      normalizeAnyJid(sock.user?.id),
      normalizeAnyJid(sock.user?.lid),
      normalizeUserJid(sock.user?.id),
    ].filter(Boolean)
  );

  const participant =
    normalizeAnyJid(contextInfo.participant) ||
    normalizeUserJid(contextInfo.participant);

  if (!participant) return true;
  return botSelfIds.has(participant);
}

/**
 * Detects whether an incoming WhatsApp document is a video or an image.
 */
function classifyDocument(docMsg) {
  const mime = (docMsg.mimetype || '').toLowerCase();
  const fileName = docMsg.fileName || docMsg.title || '';
  const ext = path.extname(fileName).toLowerCase();

  if (mime.startsWith('video/') || VIDEO_EXTS.has(ext)) {
    return { kind: 'video', ext: ext || '.mp4' };
  }
  if (mime.startsWith('image/') || IMAGE_EXTS.has(ext)) {
    return { kind: 'image', ext: ext || '.jpg' };
  }
  return null;
}

/**
 * Parses optional document caption flags ("720p", "59s", or photo duration like "12s")
 * and returns any remaining user caption text (empty string if none was provided).
 */
function parseCaptionOptions(captionText = '', kind = 'video') {
  const lower = captionText.toLowerCase();
  const profileKey = /\b(720p|59s)\b/.test(lower) ? '720p' : '1080p';

  let photoDurationSec = CONFIG.defaultPhotoDurationSec;
  if (kind === 'image') {
    const durMatch = lower.match(/\b(\d{1,2})\s*s\b/);
    if (durMatch) {
      photoDurationSec = Math.min(29, Math.max(3, Number(durMatch[1])));
    }
  }

  let cleaned = captionText.replace(/\b(720p|59s)\b/gi, '');
  if (kind === 'image') {
    cleaned = cleaned.replace(/\b\d{1,2}\s*s\b/gi, '');
  }
  const userCaption = cleaned.replace(/\s+/g, ' ').trim();

  return {
    profile: CONFIG.profiles[profileKey],
    photoDurationSec,
    userCaption,
  };
}

/**
 * Parses an FFprobe fraction string like "60000/1001" or "60/1" into a number.
 */
function parseFrameRate(rateStr) {
  if (!rateStr || typeof rateStr !== 'string') return 0;
  const parts = rateStr.split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      return num / den;
    }
  }
  const single = Number(rateStr);
  return Number.isFinite(single) && single > 0 ? single : 0;
}

/**
 * Probes media metadata (duration, codecs, resolution, FPS, still-image detection, audio).
 */
async function probeMedia(filePath) {
  const { stdout } = await runCommand('ffprobe', [
    '-v',
    'error',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    filePath,
  ]);

  const info = JSON.parse(stdout);
  const streams = Array.isArray(info.streams) ? info.streams : [];
  const videoStream = streams.find((s) => s.codec_type === 'video');
  const audioStream = streams.find((s) => s.codec_type === 'audio');

  const duration = Number(info.format?.duration || videoStream?.duration || 0);
  const fps =
    parseFrameRate(videoStream?.avg_frame_rate) ||
    parseFrameRate(videoStream?.r_frame_rate) ||
    0;
  const formatName = (info.format?.format_name || '').toLowerCase();
  const videoCodec = (videoStream?.codec_name || '').toLowerCase();
  const nbFrames = Number(videoStream?.nb_frames || 0);

  const isStillImageFormat =
    /(?:image2|_pipe|webp|heif|heic|avif|bmp|tiff|png|jpeg|mjpeg)/.test(formatName) ||
    ['mjpeg', 'png', 'webp', 'bmp', 'tiff'].includes(videoCodec);
  const isStillImage =
    Boolean(videoStream) &&
    !audioStream &&
    (isStillImageFormat || (nbFrames === 1 && duration <= 0.1));

  return {
    duration: Number.isFinite(duration) && duration > 0 ? duration : 0,
    hasVideo: Boolean(videoStream),
    hasAudio: Boolean(audioStream),
    isStillImage,
    videoCodec,
    audioCodec: (audioStream?.codec_name || '').toLowerCase(),
    width: Number(videoStream?.width || 0),
    height: Number(videoStream?.height || 0),
    fps: Number.isFinite(fps) ? Number(fps.toFixed(2)) : 0,
    formatName,
  };
}

/**
 * Checks whether a sender is permitted to trigger the bot.
 * Supports everyone by default (DMs and groups) unless ALLOWED_NUMBERS is configured.
 */
function isAllowedSender(msgKey) {
  const remoteJid = msgKey?.remoteJid;
  if (!remoteJid) return false;

  // Ignore channels and status broadcasts
  if (remoteJid.endsWith('@newsletter') || remoteJid === 'status@broadcast') {
    return false;
  }

  // Bot owner is always allowed
  if (msgKey.fromMe) {
    return true;
  }

  // Empty ALLOWED_NUMBERS means public mode (everyone can use the bot)
  if (CONFIG.allowedNumbers.size === 0) {
    return true;
  }

  const candidateJids = [
    msgKey.participant,
    msgKey.participantAlt,
    remoteJid,
    msgKey.remoteJidAlt,
    msgKey.senderPn,
  ].filter(Boolean);

  return candidateJids.some((jid) => {
    const digits = String(jid).split('@')[0].split(':')[0].replace(/\D/g, '');
    return digits && CONFIG.allowedNumbers.has(digits);
  });
}

// ----------------------------------------------------------------------------
// FFmpeg / FFprobe Execution Helpers
// ----------------------------------------------------------------------------

function runCommand(binary, args, timeoutMs = CONFIG.ffmpegTimeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 3000).unref();
      } catch {
        // Ignore kill error
      }
      reject(new Error(`${binary} timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`Failed to start ${binary}: ${err.message}`));
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        const tail = stderr.trim().split('\n').slice(-6).join('\n');
        reject(new Error(`${binary} exited with code ${code}:\n${tail}`));
      }
    });
  });
}

/**
 * Downloads media safely with strict timeouts on both download and Baileys reuploadRequest
 * so an unresponsive phone/CDN can never freeze the job queue forever.
 */
async function downloadMediaToFile(sock, downloadMediaMessage, targetMsg, outputPath) {
  const safeReuploadRequest = (m) =>
    withTimeout(
      sock.updateMediaMessage(m),
      CONFIG.reuploadTimeoutMs,
      'Media re-upload request'
    );

  const mediaStream = await withTimeout(
    downloadMediaMessage(
      targetMsg,
      'stream',
      {},
      {
        logger,
        reuploadRequest: safeReuploadRequest,
      }
    ),
    CONFIG.downloadTimeoutMs,
    'Start media download'
  );

  const writeStream = createWriteStream(outputPath);
  try {
    await withTimeout(
      pipeline(mediaStream, writeStream),
      CONFIG.downloadTimeoutMs,
      'Media download stream'
    );
  } catch (err) {
    mediaStream.destroy();
    writeStream.destroy();
    throw err;
  }
}

async function verifyFfmpegInstalled() {
  try {
    await runCommand('ffmpeg', ['-version']);
    await runCommand('ffprobe', ['-version']);
  } catch (err) {
    throw new Error(
      `FFmpeg/FFprobe not found on PATH. Install it on your VPS first (e.g. "sudo apt install -y ffmpeg"). Details: ${err.message}`
    );
  }
}

/**
 * Builds an orientation-aware scale filter that fits portrait media into
 * maxShort x maxLong (e.g. 1080x1920) and landscape into maxLong x maxShort
 * without upscaling and with even dimensions required by yuv420p/x264.
 */
function buildScaleFilter(profile) {
  const s = profile.maxShortEdge;
  const l = profile.maxLongEdge;
  return (
    `scale='if(gte(ih,iw),min(${s},iw),min(${l},iw))':'if(gte(ih,iw),min(${l},ih),min(${s},ih))'` +
    `:force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1`
  );
}

/**
 * Encodes a single video segment using the WAstatus Status-safe H.264/30fps profile
 * and strictly enforces the < 15.4 MB file size cap with an automatic fallback pass.
 */
async function encodeVideoSegment({
  inputPath,
  outputPath,
  startSec,
  durationSec,
  hasAudio,
  profile,
}) {
  const scaleFilter = buildScaleFilter(profile);
  const audioBitrateKbps = 128;

  // Dynamic VBV cap so each clip stays safely below WhatsApp's ~16 MB Status limit
  const maxTotalBitrateKbps = Math.floor(
    (CONFIG.targetOutputMb * 1024 * 8) / Math.max(durationSec, 1)
  );
  const targetMaxVideoKbps = Math.min(
    profile.maxVideoBitrateKbps,
    Math.max(800, maxTotalBitrateKbps - audioBitrateKbps - 150)
  );

  const buildArgs = (videoRateArgs) => {
    const args = ['-y', '-ss', startSec.toFixed(3), '-t', durationSec.toFixed(3), '-i', inputPath];

    // Attach silent AAC if source has no audio track for consistent Status playback
    if (!hasAudio) {
      args.push(
        '-f',
        'lavfi',
        '-t',
        durationSec.toFixed(3),
        '-i',
        'anullsrc=channel_layout=stereo:sample_rate=44100'
      );
    }

    args.push(
      '-map',
      '0:v:0',
      '-map',
      hasAudio ? '0:a:0' : '1:a:0',
      '-vf',
      scaleFilter,
      '-r',
      String(profile.fps),
      '-c:v',
      'libx264',
      '-preset',
      CONFIG.ffmpegPreset,
      '-profile:v',
      'high',
      '-level',
      '4.1',
      '-pix_fmt',
      'yuv420p',
      ...videoRateArgs,
      '-c:a',
      'aac',
      '-b:a',
      `${audioBitrateKbps}k`,
      '-ar',
      '44100',
      '-ac',
      '2',
      '-movflags',
      '+faststart'
    );

    if (!hasAudio) {
      args.push('-shortest');
    }

    args.push(outputPath);
    return args;
  };

  // Pass 1: CRF quality mode constrained by VBV maxrate
  await runCommand(
    'ffmpeg',
    buildArgs([
      '-crf',
      String(profile.crf),
      '-maxrate',
      `${targetMaxVideoKbps}k`,
      '-bufsize',
      `${targetMaxVideoKbps * 2}k`,
    ])
  );

  // Verify final size is strictly under WhatsApp's threshold; tighten bitrate if needed
  const stat = await fs.stat(outputPath);
  if (stat.size > CONFIG.maxOutputBytes) {
    const strictVideoKbps = Math.max(
      600,
      Math.floor(targetMaxVideoKbps * (CONFIG.maxOutputBytes / stat.size) * 0.9)
    );
    logInfo(
      `Clip exceeded ${(CONFIG.maxOutputBytes / 1024 / 1024).toFixed(1)} MB; re-encoding at ${strictVideoKbps} kbps`
    );
    await runCommand(
      'ffmpeg',
      buildArgs([
        '-b:v',
        `${strictVideoKbps}k`,
        '-maxrate',
        `${strictVideoKbps}k`,
        '-bufsize',
        `${strictVideoKbps * 2}k`,
      ])
    );
  }
}

/**
 * Encodes a video segment capped at 60s for WhatsApp Status, preserving native resolution
 * and high visual quality while ensuring the file strictly stays under 15.4 MB.
 */
async function encodeStatus60sSegment({
  inputPath,
  outputPath,
  startSec,
  durationSec,
  hasAudio,
}) {
  const audioBitrateKbps = 128;
  const maxTotalBitrateKbps = Math.floor(
    (CONFIG.targetOutputMb * 1024 * 8) / Math.max(durationSec, 1)
  );
  const targetMaxVideoKbps = Math.max(800, maxTotalBitrateKbps - audioBitrateKbps - 150);

  const buildArgs = (videoRateArgs) => {
    const args = [
      '-y',
      '-ss',
      startSec.toFixed(3),
      '-i',
      inputPath,
      '-t',
      durationSec.toFixed(3),
    ];

    if (!hasAudio) {
      args.push(
        '-f',
        'lavfi',
        '-t',
        durationSec.toFixed(3),
        '-i',
        'anullsrc=channel_layout=stereo:sample_rate=44100'
      );
    }

    args.push(
      '-map',
      '0:v:0',
      '-map',
      hasAudio ? '0:a:0' : '1:a:0',
      '-c:v',
      'libx264',
      '-preset',
      CONFIG.ffmpegPreset,
      '-crf',
      '18',
      '-profile:v',
      'high',
      '-level',
      '4.1',
      '-pix_fmt',
      'yuv420p',
      ...videoRateArgs,
      '-c:a',
      'aac',
      '-b:a',
      `${audioBitrateKbps}k`,
      '-ar',
      '44100',
      '-ac',
      '2',
      '-movflags',
      '+faststart',
      outputPath
    );
    return args;
  };

  await runCommand(
    'ffmpeg',
    buildArgs([
      '-maxrate',
      `${targetMaxVideoKbps}k`,
      '-bufsize',
      `${targetMaxVideoKbps * 2}k`,
    ])
  );

  const stat = await fs.stat(outputPath);
  if (stat.size > CONFIG.maxOutputBytes) {
    const strictVideoKbps = Math.max(
      600,
      Math.floor(targetMaxVideoKbps * (CONFIG.maxOutputBytes / stat.size) * 0.9)
    );
    logInfo(
      `60s status clip exceeded ${(CONFIG.maxOutputBytes / 1024 / 1024).toFixed(1)} MB; re-encoding at ${strictVideoKbps} kbps`
    );
    await runCommand(
      'ffmpeg',
      buildArgs([
        '-b:v',
        `${strictVideoKbps}k`,
        '-maxrate',
        `${strictVideoKbps}k`,
        '-bufsize',
        `${strictVideoKbps * 2}k`,
      ])
    );
  }
}

/**
 * Converts a full-resolution photo file into a crisp HD Status-ready MP4 video
 * with silent AAC audio so WhatsApp preserves sharpness.
 */
async function encodePhotoToStatusVideo({ inputPath, outputPath, durationSec, profile }) {
  const scaleFilter = buildScaleFilter(profile);

  const args = [
    '-y',
    '-loop',
    '1',
    '-framerate',
    String(profile.fps),
    '-t',
    String(durationSec),
    '-i',
    inputPath,
    '-f',
    'lavfi',
    '-t',
    String(durationSec),
    '-i',
    'anullsrc=channel_layout=stereo:sample_rate=44100',
    '-map',
    '0:v:0',
    '-map',
    '1:a:0',
    '-vf',
    scaleFilter,
    '-r',
    String(profile.fps),
    '-c:v',
    'libx264',
    '-preset',
    CONFIG.ffmpegPreset,
    '-tune',
    'stillimage',
    '-crf',
    '18',
    '-maxrate',
    `${profile.maxVideoBitrateKbps}k`,
    '-bufsize',
    `${profile.maxVideoBitrateKbps * 2}k`,
    '-profile:v',
    'high',
    '-level',
    '4.1',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-ar',
    '44100',
    '-ac',
    '2',
    '-shortest',
    '-movflags',
    '+faststart',
    outputPath,
  ];

  await runCommand('ffmpeg', args);
}

/**
 * Prepares quoted/direct media (including image/video files) for status@broadcast
 * at FULL original quality and native FPS (e.g., 60 fps untouched, zero quality drop).
 */
async function prepareFullQualityStatusMedia({ inputPath, workDir, kind, ext, mimetype }) {
  const normalizedExt = (ext || '').toLowerCase();
  const meta = await probeMedia(inputPath);

  if (!meta.hasVideo) {
    throw new Error('The file is not a valid photo or video.');
  }

  const resolvedKind = kind === 'probe' ? (meta.isStillImage ? 'image' : 'video') : kind;
  const resLabel = meta.width && meta.height ? `${meta.width}x${meta.height}` : 'native';

  if (resolvedKind === 'image') {
    const isJpeg =
      meta.videoCodec === 'mjpeg' ||
      normalizedExt === '.jpg' ||
      normalizedExt === '.jpeg' ||
      mimetype === 'image/jpeg';
    const isPng =
      meta.videoCodec === 'png' ||
      normalizedExt === '.png' ||
      mimetype === 'image/png';

    if (isJpeg || isPng) {
      return {
        kind: 'image',
        finalPath: inputPath,
        mimetype: isPng ? 'image/png' : 'image/jpeg',
        summary: `${resLabel} original image (untouched)`,
      };
    }

    // Convert non-native image files (HEIC/WebP/BMP/TIFF/AVIF) at full native resolution
    const outPath = path.join(workDir, 'status_full_quality.jpg');
    await runCommand('ffmpeg', ['-y', '-i', inputPath, '-q:v', '1', outPath]);
    return {
      kind: 'image',
      finalPath: outPath,
      mimetype: 'image/jpeg',
      summary: `${resLabel} full-resolution JPEG`,
    };
  }

  // Video handling: preserve exact original quality, resolution, and native FPS (e.g. 60 fps)
  const fpsLabel = meta.fps ? `${meta.fps} fps` : 'original fps';
  const isMp4Container = normalizedExt === '.mp4' || meta.formatName.includes('mp4');
  const audioOk = !meta.hasAudio || meta.audioCodec === 'aac';

  // Case 1: Already H.264 + AAC inside MP4 -> upload original bytes untouched (zero loss)
  if (meta.videoCodec === 'h264' && audioOk && isMp4Container) {
    return {
      kind: 'video',
      finalPath: inputPath,
      mimetype: 'video/mp4',
      summary: `${resLabel} @ ${fpsLabel} (100% original untouched)`,
    };
  }

  const outPath = path.join(workDir, 'status_full_quality.mp4');

  // Case 2: Already H.264 in MOV/MKV or non-AAC audio -> lossless video stream copy
  if (meta.videoCodec === 'h264') {
    const args = ['-y', '-i', inputPath, '-map', '0:v:0'];
    if (meta.hasAudio) {
      args.push('-map', '0:a:0');
    }
    args.push('-c:v', 'copy');
    if (meta.hasAudio) {
      if (meta.audioCodec === 'aac') {
        args.push('-c:a', 'copy');
      } else {
        args.push('-c:a', 'aac', '-b:a', '192k');
      }
    }
    args.push('-movflags', '+faststart', outPath);

    await runCommand('ffmpeg', args);
    return {
      kind: 'video',
      finalPath: outPath,
      mimetype: 'video/mp4',
      summary: `${resLabel} @ ${fpsLabel} (lossless remux)`,
    };
  }

  // Case 3: Non-H.264 codec (HEVC/VP9/AV1) -> re-encode at native resolution & native FPS (no 30fps cap)
  const args = ['-y', '-i', inputPath, '-map', '0:v:0'];
  if (meta.hasAudio) {
    args.push('-map', '0:a:0');
  }
  args.push(
    '-c:v',
    'libx264',
    '-preset',
    CONFIG.ffmpegPreset,
    '-crf',
    '15',
    '-profile:v',
    'high',
    '-pix_fmt',
    'yuv420p'
  );
  if (meta.hasAudio) {
    if (meta.audioCodec === 'aac') {
      args.push('-c:a', 'copy');
    } else {
      args.push('-c:a', 'aac', '-b:a', '256k');
    }
  }
  args.push('-movflags', '+faststart', outPath);

  await runCommand('ffmpeg', args);
  return {
    kind: 'video',
    finalPath: outPath,
    mimetype: 'video/mp4',
    summary: `${resLabel} @ ${fpsLabel} (full-quality H.264)`,
  };
}

// ----------------------------------------------------------------------------
// Core Media Job Processor
// ----------------------------------------------------------------------------

/**
 * Automatically delivers the owner's quoted Status update in full HD quality
 * when a contact replies with keywords like "send", "one", "ewanna", "dpn", "danna" (or .send).
 */
async function processStatusAutoSendJob(
  sock,
  downloadMediaMessage,
  msg,
  contextInfo,
  targetMedia
) {
  const sourceChatJid = msg.key.remoteJid;

  if (targetMedia.fileLength > CONFIG.maxInputBytes) {
    logError(`Auto-send status skipped for ${sourceChatJid}: file too large.`);
    return;
  }

  const workDir = path.join(os.tmpdir(), `wa-auto-status-${crypto.randomUUID()}`);
  await fs.mkdir(workDir, { recursive: true });
  const inputPath = path.join(workDir, `status_source${targetMedia.ext}`);

  try {
    const botSelfIds = new Set(
      [
        normalizeAnyJid(sock.user?.id),
        normalizeAnyJid(sock.user?.lid),
        normalizeUserJid(sock.user?.id),
      ].filter(Boolean)
    );
    const quotedSender = normalizeAnyJid(contextInfo?.participant);
    const normalizedChatJid = normalizeAnyJid(sourceChatJid);
    const quotedFromMe = quotedSender
      ? botSelfIds.has(quotedSender)
      : botSelfIds.has(normalizedChatJid);

    const downloadTargetMsg = {
      key: {
        remoteJid: contextInfo?.remoteJid || 'status@broadcast',
        id: contextInfo.stanzaId,
        fromMe: quotedFromMe,
        participant: contextInfo.participant,
      },
      message: targetMedia.message,
    };

    logInfo(`[auto-status] Downloading ${targetMedia.kind} status for ${sourceChatJid}...`);
    await downloadMediaToFile(sock, downloadMediaMessage, downloadTargetMsg, inputPath);

    const BOT_FOOTER = '> DevilNexus Bot Status Editions V 1.0';
    const rawCaption = (targetMedia.caption || '').trim();
    const finalCaption = rawCaption
      ? `${rawCaption}\n\n${BOT_FOOTER}`
      : BOT_FOOTER;

    let mediaPayload;

    if (targetMedia.kind === 'audio') {
      mediaPayload = {
        audio: { url: inputPath },
        mimetype: targetMedia.mimetype,
        ptt: Boolean(targetMedia.ptt),
      };
      await safeSendMessage(sock, sourceChatJid, mediaPayload, { quoted: msg });
      await safeSendMessage(sock, sourceChatJid, { text: BOT_FOOTER }, { quoted: msg });
    } else {
      logInfo(`[auto-status] Preparing full-quality ${targetMedia.kind} for ${sourceChatJid}...`);
      const prepared = await prepareFullQualityStatusMedia({
        inputPath,
        workDir,
        kind: targetMedia.kind,
        ext: targetMedia.ext,
        mimetype: targetMedia.mimetype,
      });

      mediaPayload =
        prepared.kind === 'video'
          ? { video: { url: prepared.finalPath }, mimetype: prepared.mimetype, caption: finalCaption }
          : { image: { url: prepared.finalPath }, mimetype: prepared.mimetype, caption: finalCaption };

      await safeSendMessage(sock, sourceChatJid, mediaPayload, { quoted: msg });
    }

    logInfo(`[auto-status] Successfully delivered ${targetMedia.kind} status to ${sourceChatJid}`);
    await reactToMessage(sock, msg.key, '✅');
  } catch (err) {
    logError(`Failed auto-sending status to ${sourceChatJid}`, err);
    await reactToMessage(sock, msg.key, '❌');
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Handles `.hd`: downloads a quoted (or direct) image/video file and sends it back
 * to the chat as native media at full original quality, bitrate, and FPS.
 */
async function processHdCommandJob(
  sock,
  downloadMediaMessage,
  msg,
  contextInfo,
  targetMedia,
  cmdCaption,
  isDirectMedia = false
) {
  const sourceChatJid = msg.key.remoteJid;

  if (targetMedia.fileLength > CONFIG.maxInputBytes) {
    await safeSendMessage(
      sock,
      sourceChatJid,
      {
        text: `File is too large (${(targetMedia.fileLength / 1024 / 1024).toFixed(1)} MB). Max allowed is ${(
          CONFIG.maxInputBytes /
          1024 /
          1024
        ).toFixed(0)} MB.`,
      },
      { quoted: msg }
    );
    return;
  }

  const workDir = path.join(os.tmpdir(), `wa-hd-cmd-${crypto.randomUUID()}`);
  await fs.mkdir(workDir, { recursive: true });
  const inputPath = path.join(workDir, `hd_source${targetMedia.ext}`);

  try {
    const botSelfIds = new Set(
      [normalizeAnyJid(sock.user?.id), normalizeAnyJid(sock.user?.lid)].filter(Boolean)
    );
    const quotedSender = normalizeAnyJid(contextInfo?.participant);
    const normalizedChatJid = normalizeAnyJid(sourceChatJid);
    const quotedFromMe = quotedSender
      ? botSelfIds.has(quotedSender)
      : botSelfIds.has(normalizedChatJid);

    const downloadTargetMsg = isDirectMedia
      ? {
          key: msg.key,
          message: targetMedia.message,
        }
      : {
          key: {
            remoteJid: contextInfo?.remoteJid || sourceChatJid,
            id: contextInfo.stanzaId,
            fromMe: quotedFromMe,
            participant: contextInfo.participant,
          },
          message: targetMedia.message,
        };

    logInfo(`[.hd] Downloading ${targetMedia.kind} media for ${sourceChatJid}...`);
    await downloadMediaToFile(sock, downloadMediaMessage, downloadTargetMsg, inputPath);

    logInfo(`[.hd] Preparing full original quality ${targetMedia.kind}...`);
    const prepared = await prepareFullQualityStatusMedia({
      inputPath,
      workDir,
      kind: targetMedia.kind,
      ext: targetMedia.ext,
      mimetype: targetMedia.mimetype,
    });

    // Attach caption only if provided via `.hd <caption>` or present on the quoted file
    const inheritedCaption = isDirectMedia ? '' : targetMedia.caption || '';
    const finalCaption = (cmdCaption || inheritedCaption).trim();

    const mediaPayload =
      prepared.kind === 'video'
        ? { video: { url: prepared.finalPath }, mimetype: prepared.mimetype }
        : { image: { url: prepared.finalPath }, mimetype: prepared.mimetype };

    if (finalCaption) {
      mediaPayload.caption = finalCaption;
    }

    await safeSendMessage(sock, sourceChatJid, mediaPayload, { quoted: msg });

    const stat = await fs.stat(prepared.finalPath);
    const sizeMb = (stat.size / 1024 / 1024).toFixed(2);
    logInfo(
      `[.hd] Sent ${prepared.kind} back to ${sourceChatJid} (${prepared.summary}, ${sizeMb} MB)`
    );
  } catch (err) {
    logError(`Failed .hd command from ${sourceChatJid}`, err);
    try {
      await safeSendMessage(
        sock,
        sourceChatJid,
        { text: `Failed to process .hd media: ${err.message}` },
        { quoted: msg }
      );
    } catch {
      // Ignore secondary send error if socket disconnected mid-job
    }
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function processStatusCommandJob(
  sock,
  downloadMediaMessage,
  msg,
  contextInfo,
  targetMedia,
  cmdCaption,
  isDirectMedia = false
) {
  const sourceChatJid = msg.key.remoteJid;
  // Always send bot confirmations to your own self-chat so the bot never messages other chats
  const notifyJid = isSelfChat(sock, msg.key)
    ? sourceChatJid
    : getSelfChatJid(sock) || sourceChatJid;
  const replyOpts = notifyJid === sourceChatJid ? { quoted: msg } : {};

  if (targetMedia.fileLength > CONFIG.maxInputBytes) {
    await safeSendMessage(
      sock,
      notifyJid,
      {
        text: `File is too large (${(targetMedia.fileLength / 1024 / 1024).toFixed(1)} MB). Max allowed is ${(
          CONFIG.maxInputBytes /
          1024 /
          1024
        ).toFixed(0)} MB.`,
      },
      replyOpts
    );
    return;
  }

  const workDir = path.join(os.tmpdir(), `wa-status-cmd-${crypto.randomUUID()}`);
  await fs.mkdir(workDir, { recursive: true });
  const inputPath = path.join(workDir, `status_source${targetMedia.ext}`);

  try {
    logInfo(`[.status] Step 1/4: Resolving WhatsApp Status privacy & audience for ${sourceChatJid}...`);
    const audience = await resolveStatusAudience(sock, [
      msg.key.remoteJid,
      msg.key.remoteJidAlt,
      msg.key.participant,
      msg.key.participantAlt,
    ]);

    if (audience.statusJidList.length === 0) {
      await safeSendMessage(
        sock,
        notifyJid,
        {
          text: 'Cannot publish Status yet: no contact JIDs are available. Set STATUS_CONTACTS or wait for WhatsApp contacts to sync.',
        },
        replyOpts
      );
      return;
    }

    // Build the exact WAMessage structure Baileys needs to stream-download the media/file
    const botSelfIds = new Set(
      [normalizeAnyJid(sock.user?.id), normalizeAnyJid(sock.user?.lid)].filter(Boolean)
    );
    const quotedSender = normalizeAnyJid(contextInfo?.participant);
    const normalizedChatJid = normalizeAnyJid(sourceChatJid);
    const quotedFromMe = quotedSender
      ? botSelfIds.has(quotedSender)
      : botSelfIds.has(normalizedChatJid);

    const downloadTargetMsg = isDirectMedia
      ? {
          key: msg.key,
          message: targetMedia.message,
        }
      : {
          key: {
            remoteJid: sourceChatJid,
            id: contextInfo.stanzaId,
            fromMe: quotedFromMe,
            participant: contextInfo.participant,
          },
          message: targetMedia.message,
        };

    logInfo(`[.status] Step 2/4: Downloading ${targetMedia.kind} media...`);
    await downloadMediaToFile(sock, downloadMediaMessage, downloadTargetMsg, inputPath);

    const BOT_FOOTER = '> DevilNexus Bot Status Editions V 1.0';
    const inheritedCaption = isDirectMedia ? '' : targetMedia.caption || '';
    const userCaption = (cmdCaption || inheritedCaption).trim();

    logInfo(`[.status] Step 3/4: Probing & preparing ${targetMedia.kind}...`);
    const meta = await probeMedia(inputPath);

    const isVideo =
      targetMedia.kind === 'video' ||
      (targetMedia.kind === 'probe' && !meta.isStillImage && meta.hasVideo);

    // If video is longer than 60s, automatically split into <= 60s parts for WhatsApp Status
    if (isVideo && meta.duration > 60) {
      logInfo(
        `[.status] Video duration is ${meta.duration.toFixed(1)}s (> 60s). Auto-splitting into 60s Status parts...`
      );

      const segments = [];
      let start = 0;
      while (start < meta.duration) {
        const remaining = meta.duration - start;
        if (segments.length > 0 && remaining < 1.0) break;
        const segDur = Math.min(60, remaining);
        segments.push({ start, duration: segDur });
        start += segDur;
      }

      logInfo(`[.status] Auto-split into ${segments.length} part(s). Publishing to Status...`);

      for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        const outPath = path.join(workDir, `status_part_${i + 1}.mp4`);

        logInfo(
          `[.status] Encoding part ${i + 1}/${segments.length} (${seg.duration.toFixed(1)}s, 60s cap)...`
        );

        await encodeStatus60sSegment({
          inputPath,
          outputPath: outPath,
          startSec: seg.start,
          durationSec: seg.duration,
          hasAudio: meta.hasAudio,
        });

        const partLabel = `(Part ${i + 1}/${segments.length})`;
        const partCaption = userCaption
          ? `${userCaption} ${partLabel}\n\n${BOT_FOOTER}`
          : `${partLabel}\n\n${BOT_FOOTER}`;

        const statusPayload = {
          video: { url: outPath },
          mimetype: 'video/mp4',
          caption: partCaption,
        };

        logInfo(
          `[.status] Step 4/4: Uploading part ${i + 1}/${segments.length} to status@broadcast...`
        );
        await safeSendMessage(sock, 'status@broadcast', statusPayload, {
          broadcast: true,
          statusJidList: audience.statusJidList,
        });

        if (i < segments.length - 1) {
          await delay(CONFIG.minSendDelayMs);
        }
      }

      const exceptNote =
        audience.excludedCount > 0 ? `, ${audience.excludedCount} excluded` : '';
      await safeSendMessage(
        sock,
        notifyJid,
        {
          text: `Posted ${segments.length} parts (${meta.duration.toFixed(0)}s total, auto-split to ≤60s) to Status • Privacy: ${audience.privacyLabel} (${audience.statusJidList.length} viewer(s)${exceptNote}).`,
        },
        replyOpts
      );
      await reactToMessage(sock, msg.key, '✅');
      return;
    }

    const prepared = await prepareFullQualityStatusMedia({
      inputPath,
      workDir,
      kind: targetMedia.kind,
      ext: targetMedia.ext,
      mimetype: targetMedia.mimetype,
    });

    const finalCaption = userCaption
      ? `${userCaption}\n\n${BOT_FOOTER}`
      : BOT_FOOTER;

    const statusPayload =
      prepared.kind === 'video'
        ? { video: { url: prepared.finalPath }, mimetype: prepared.mimetype, caption: finalCaption }
        : { image: { url: prepared.finalPath }, mimetype: prepared.mimetype, caption: finalCaption };

    logInfo(
      `[.status] Step 4/4: Uploading to status@broadcast (${audience.privacyLabel}, ${audience.statusJidList.length} viewer(s), ${audience.excludedCount} excluded)...`
    );
    await safeSendMessage(sock, 'status@broadcast', statusPayload, {
      broadcast: true,
      statusJidList: audience.statusJidList,
    });

    const stat = await fs.stat(prepared.finalPath);
    const sizeMb = (stat.size / 1024 / 1024).toFixed(2);
    logInfo(
      `Published ${prepared.kind} to status@broadcast (${prepared.summary}, ${sizeMb} MB, ${audience.privacyLabel}, ${audience.statusJidList.length} viewer(s), ${audience.excludedCount} excluded)`
    );

    const exceptNote =
      audience.excludedCount > 0 ? `, ${audience.excludedCount} excluded` : '';
    await safeSendMessage(
      sock,
      notifyJid,
      {
        text: `Posted to bot Status in full quality (${prepared.summary}, ${sizeMb} MB) • Privacy: ${audience.privacyLabel} (${audience.statusJidList.length} viewer(s)${exceptNote}).`,
      },
      replyOpts
    );
    await reactToMessage(sock, msg.key, '✅');
  } catch (err) {
    logError(`Failed .status command from ${sourceChatJid}`, err);
    await reactToMessage(sock, msg.key, '❌');
    try {
      await safeSendMessage(
        sock,
        notifyJid,
        { text: `Failed to post Status: ${err.message}` },
        replyOpts
      );
    } catch {
      // Ignore secondary send error if socket disconnected mid-job
    }
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Copies a quoted regular (non-View Once) photo, video, audio, or document privately
 * to your own "Message yourself" inbox without posting anything in the original chat.
 */
async function processSaveMediaJob(
  sock,
  downloadMediaMessage,
  msg,
  contextInfo,
  targetMedia,
  cmdCaption
) {
  const sourceChatJid = msg.key.remoteJid;
  const selfChatJid = getSelfChatJid(sock);
  if (!selfChatJid) {
    logError('Cannot run .save: unable to resolve self-chat JID.');
    return;
  }

  if (targetMedia.fileLength > CONFIG.maxInputBytes) {
    await safeSendMessage(sock, selfChatJid, {
      text: `Cannot save file: too large (${(targetMedia.fileLength / 1024 / 1024).toFixed(1)} MB). Max allowed is ${(
        CONFIG.maxInputBytes /
        1024 /
        1024
      ).toFixed(0)} MB.`,
    });
    return;
  }

  const workDir = path.join(os.tmpdir(), `wa-save-${crypto.randomUUID()}`);
  await fs.mkdir(workDir, { recursive: true });
  const inputPath = path.join(workDir, `saved${targetMedia.ext}`);

  try {
    const botSelfIds = new Set(
      [normalizeAnyJid(sock.user?.id), normalizeAnyJid(sock.user?.lid)].filter(Boolean)
    );
    const quotedSender = normalizeAnyJid(contextInfo?.participant);
    const normalizedChatJid = normalizeAnyJid(sourceChatJid);
    const quotedFromMe = quotedSender
      ? botSelfIds.has(quotedSender)
      : botSelfIds.has(normalizedChatJid);

    const downloadTargetMsg = {
      key: {
        remoteJid: sourceChatJid,
        id: contextInfo.stanzaId,
        fromMe: quotedFromMe,
        participant: contextInfo.participant,
      },
      message: targetMedia.message,
    };

    logInfo(`[.save] Downloading ${targetMedia.kind} from ${sourceChatJid} to self inbox...`);
    await downloadMediaToFile(sock, downloadMediaMessage, downloadTargetMsg, inputPath);

    const finalCaption = (cmdCaption || targetMedia.caption || '').trim();
    let payload;

    if (targetMedia.kind === 'image') {
      payload = { image: { url: inputPath }, mimetype: targetMedia.mimetype };
      if (finalCaption) payload.caption = finalCaption;
    } else if (targetMedia.kind === 'video') {
      payload = { video: { url: inputPath }, mimetype: targetMedia.mimetype };
      if (finalCaption) payload.caption = finalCaption;
    } else if (targetMedia.kind === 'audio') {
      payload = {
        audio: { url: inputPath },
        mimetype: targetMedia.mimetype,
        ptt: Boolean(targetMedia.ptt),
      };
    } else {
      payload = {
        document: { url: inputPath },
        mimetype: targetMedia.mimetype,
        fileName: targetMedia.fileName,
      };
      if (finalCaption) payload.caption = finalCaption;
    }

    await safeSendMessage(sock, selfChatJid, payload);
    logInfo(`[.save] Saved ${targetMedia.kind} to self inbox (${selfChatJid}).`);
  } catch (err) {
    logError(`Failed .save command from ${sourceChatJid}`, err);
    try {
      await safeSendMessage(sock, selfChatJid, {
        text: `Failed to save media: ${err.message}`,
      });
    } catch {
      // Ignore secondary send error if socket disconnected mid-job
    }
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Handles `.audiosticker` (or `.as`): takes a quoted video, creates an animated
 * WebP sticker synced with its audio track, and sends an audioStickerMessage.
 * - Animated WebP sticker: 512×512, 20fps, capped at 10s
 * - Audio track: extracted as AAC
 * On success reacts ✅, on failure reacts ❌.
 */
async function processAudioStickerJob(
  sock,
  downloadMediaMessage,
  msg,
  contextInfo,
  targetMedia
) {
  const sourceChatJid = msg.key.remoteJid;

  // React with ⏳ while processing
  await reactToMessage(sock, msg.key, '⏳');

  if (targetMedia.fileLength > CONFIG.maxInputBytes) {
    await reactToMessage(sock, msg.key, '❌');
    await safeSendMessage(
      sock,
      sourceChatJid,
      { text: `Video too large (${(targetMedia.fileLength / 1024 / 1024).toFixed(1)} MB). Max ${(CONFIG.maxInputBytes / 1024 / 1024).toFixed(0)} MB.` },
      { quoted: msg }
    );
    return;
  }

  const workDir = path.join(os.tmpdir(), `wa-audiosticker-${crypto.randomUUID()}`);
  await fs.mkdir(workDir, { recursive: true });
  const inputPath = path.join(workDir, `source${targetMedia.ext || '.mp4'}`);
  const webpPath = path.join(workDir, 'sticker.webp');
  const audioPath = path.join(workDir, 'audio.m4a');

  try {
    // Build download message
    const botSelfIds = new Set(
      [normalizeAnyJid(sock.user?.id), normalizeAnyJid(sock.user?.lid)].filter(Boolean)
    );
    const quotedSender = normalizeAnyJid(contextInfo?.participant);
    const normalizedChatJid = normalizeAnyJid(sourceChatJid);
    const quotedFromMe = quotedSender
      ? botSelfIds.has(quotedSender)
      : botSelfIds.has(normalizedChatJid);

    const downloadTargetMsg = {
      key: {
        remoteJid: sourceChatJid,
        id: contextInfo.stanzaId,
        fromMe: quotedFromMe,
        participant: contextInfo.participant,
      },
      message: targetMedia.message,
    };

    logInfo(`[.audiosticker] Downloading video from ${sourceChatJid}...`);
    await downloadMediaToFile(sock, downloadMediaMessage, downloadTargetMsg, inputPath);

    const meta = await probeMedia(inputPath);
    if (!meta.hasVideo) {
      throw new Error('The quoted message is not a valid video.');
    }

    logInfo(`[.audiosticker] Encoding animated WebP sticker (20fps, ≤10s)...`);
    await encodeVideoToWebpSticker(inputPath, webpPath, 20, 10);

    const webpBuffer = await fs.readFile(webpPath);
    const stickerMsg = {
      url: webpPath,
      stickerMessage: {
        url: webpPath,
        isAnimated: true,
        isAvatar: false,
      },
    };

    const { prepareWAMessageMedia, generateWAMessageFromContent } = await loadBaileys();

    if (!meta.hasAudio) {
      // No audio track — send plain animated sticker
      logInfo(`[.audiosticker] No audio track found — sending plain animated sticker.`);
      await safeSendMessage(sock, sourceChatJid, {
        sticker: { url: webpPath },
        isAnimated: true,
      }, { quoted: msg });
      await reactToMessage(sock, msg.key, '✅');
      return;
    }

    logInfo(`[.audiosticker] Extracting audio track (AAC)...`);
    await extractAudioFromVideo(inputPath, audioPath);

    const audioBuffer = await fs.readFile(audioPath);

    logInfo(`[.audiosticker] Uploading audio and sticker to WhatsApp...`);
    const [audioMedia, stickerMedia] = await Promise.all([
      prepareWAMessageMedia(
        { audio: audioBuffer, mimetype: 'audio/mp4' },
        { upload: sock.waUploadToServer }
      ),
      prepareWAMessageMedia(
        { sticker: webpBuffer },
        { upload: sock.waUploadToServer }
      ),
    ]);

    logInfo(`[.audiosticker] Building and relaying audioStickerMessage...`);
    const waMessage = generateWAMessageFromContent(
      sourceChatJid,
      {
        audioStickerMessage: {
          message: {
            stickerMessage: {
              ...stickerMedia.stickerMessage,
              audioMessage: audioMedia.audioMessage,
              audio: 'audioMessage',
            },
          },
        },
      },
      { userJid: sock.user?.id, quoted: msg }
    );

    await sock.relayMessage(sourceChatJid, waMessage.message, { messageId: waMessage.key.id });
    rememberSentMessage(waMessage);

    await reactToMessage(sock, msg.key, '✅');
    logInfo(`[.audiosticker] Successfully sent audio sticker to ${sourceChatJid}`);
  } catch (err) {
    logError(`Failed .audiosticker from ${sourceChatJid}`, err);
    await reactToMessage(sock, msg.key, '❌');
    try {
      await safeSendMessage(
        sock,
        sourceChatJid,
        { text: `Failed to create audio sticker: ${err.message}` },
        { quoted: msg }
      );
    } catch {
      // ignore
    }
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function processDocumentJob(sock, downloadMediaMessage, msg, docMsg, classification) {
  const jid = msg.key.remoteJid;
  const caption = docMsg.caption || '';
  const { profile, photoDurationSec, userCaption } = parseCaptionOptions(
    caption,
    classification.kind
  );

  const fileSize = Number(docMsg.fileLength || 0);
  if (fileSize > CONFIG.maxInputBytes) {
    await safeSendMessage(
      sock,
      jid,
      {
        text: `File is too large (${(fileSize / 1024 / 1024).toFixed(1)} MB). Max allowed is ${(
          CONFIG.maxInputBytes /
          1024 /
          1024
        ).toFixed(0)} MB.`,
      },
      { quoted: msg }
    );
    return;
  }

  // Create an isolated temporary working folder for this job
  const workDir = path.join(os.tmpdir(), `wa-hd-${crypto.randomUUID()}`);
  await fs.mkdir(workDir, { recursive: true });

  const inputPath = path.join(workDir, `input${classification.ext}`);
  const outputClips = [];

  try {
    await safeSendMessage(
      sock,
      jid,
      {
        text:
          classification.kind === 'image'
            ? `Received photo file. Creating a ${photoDurationSec}s ${profile.name} Status video...`
            : `Received video file. Preparing ${profile.name} Status clip(s) (30 fps, <16 MB)...`,
      },
      { quoted: msg }
    );

    // Stream incoming document directly to disk (keeps VPS RAM usage low)
    logInfo(`[document] Downloading "${docMsg.fileName || 'unnamed'}" from ${jid}...`);
    await downloadMediaToFile(sock, downloadMediaMessage, msg, inputPath);

    if (classification.kind === 'image') {
      const outPath = path.join(workDir, 'status_photo_hd.mp4');
      await encodePhotoToStatusVideo({
        inputPath,
        outputPath: outPath,
        durationSec: photoDurationSec,
        profile,
      });
      outputClips.push({ path: outPath, part: 1, total: 1 });
    } else {
      const meta = await probeMedia(inputPath);
      if (!meta.hasVideo || meta.duration <= 0) {
        throw new Error('Could not read a valid video stream from this file.');
      }

      // Auto-split into Status-ready parts (29s for 1080p, 59s for 720p)
      const segments = [];
      let start = 0;
      while (start < meta.duration) {
        const remaining = meta.duration - start;
        if (segments.length > 0 && remaining < 0.8) {
          break;
        }
        const segDur = Math.min(profile.partDurationSec, remaining);
        segments.push({ start, duration: segDur });
        start += segDur;
      }

      for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        const outPath = path.join(workDir, `status_part_${i + 1}.mp4`);
        logInfo(
          `Encoding part ${i + 1}/${segments.length} (${seg.duration.toFixed(1)}s, ${profile.name}) for ${jid}`
        );

        await encodeVideoSegment({
          inputPath,
          outputPath: outPath,
          startSec: seg.start,
          durationSec: seg.duration,
          hasAudio: meta.hasAudio,
          profile,
        });

        outputClips.push({ path: outPath, part: i + 1, total: segments.length });
      }
    }

    // Deliver finished clip(s) directly back to chat via Baileys
    for (const clip of outputClips) {
      const videoPayload = {
        video: { url: clip.path },
        mimetype: 'video/mp4',
      };

      // Only add a caption if the incoming file actually had one
      if (userCaption) {
        videoPayload.caption = userCaption;
      }

      await safeSendMessage(sock, jid, videoPayload);
    }

    // Send concise WAstatus full-HD posting steps
    await safeSendMessage(sock, jid, {
      text: [
        'Done! To post on Status with ZERO quality drop (WAstatus method):',
        '1. Open the video above and tap Save / Download.',
        '2. Open "Message yourself" -> tap 📎 Gallery -> select the saved clip -> tap HD (do NOT trim or edit).',
        '3. Forward that newly sent copy to My Status.',
      ].join('\n'),
    });
  } catch (err) {
    logError(`Failed processing job for ${jid}`, err);
    try {
      await safeSendMessage(
        sock,
        jid,
        { text: `Failed to process your file: ${err.message}` },
        { quoted: msg }
      );
    } catch {
      // Ignore secondary send error if socket disconnected mid-job
    }
  } finally {
    // Always remove temporary files from VPS disk
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

function enqueueJob(jobFn) {
  jobQueue.push(jobFn);
  if (!isProcessingQueue) {
    drainQueue();
  }
}

async function drainQueue() {
  if (isProcessingQueue) return;
  isProcessingQueue = true;

  while (jobQueue.length > 0) {
    const nextJob = jobQueue.shift();
    try {
      await nextJob();
    } catch (err) {
      logError('Unhandled error inside job queue', err);
    }
  }

  isProcessingQueue = false;
}

// ----------------------------------------------------------------------------
// WhatsApp Socket Initialization (QR Code Scan)
// ----------------------------------------------------------------------------

async function startBot() {
  await verifyFfmpegInstalled();
  await fs.mkdir(CONFIG.authDir, { recursive: true });
  await loadContactsCache();

  const {
    makeWASocket,
    DisconnectReason,
    downloadMediaMessage,
    fetchLatestBaileysVersion,
    useMultiFileAuthState,
  } = await loadBaileys();

  const { state, saveCreds } = await useMultiFileAuthState(CONFIG.authDir);
  const { version } = await fetchLatestBaileysVersion();

  logInfo(`Starting WhatsApp bot (WA Web v${version.join('.')})...`);

  const sock = makeWASocket({
    version,
    auth: state,
    logger,
    browser: ['Ubuntu', 'Chrome', '128.0.0'],
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });

  activeSocket = sock;

  // Save updated session credentials automatically
  sock.ev.on('creds.update', saveCreds);

  // Collect contact JIDs in memory (no DB) so status@broadcast reaches your contacts
  sock.ev.on('messaging-history.set', ({ contacts = [], chats = [] }) => {
    collectStatusJidsFromItems(contacts);
    collectStatusJidsFromItems(chats);
  });
  sock.ev.on('contacts.upsert', (contacts) => collectStatusJidsFromItems(contacts));
  sock.ev.on('contacts.update', (contacts) => collectStatusJidsFromItems(contacts));
  sock.ev.on('chats.upsert', (chats) => collectStatusJidsFromItems(chats));

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log('\n==============================================================');
      console.log('Scan this QR code in WhatsApp -> Linked Devices -> Link a Device');
      console.log('==============================================================\n');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'open') {
      reconnectAttempts = 0;
      addStatusJid(sock.user?.id);
      logInfo(
        'Connected to WhatsApp (PUBLIC mode)! Anyone can use .hd, .menu, .ping, .runtime, or send DM files.'
      );
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut && !isShuttingDown;

      logInfo(`Connection closed (code: ${statusCode ?? 'unknown'}). Reconnect: ${shouldReconnect}`);

      if (shouldReconnect) {
        // Exponential backoff (4s -> 8s -> 16s -> ... max 60s) prevents rapid reconnect loops
        const delayMs = Math.min(60000, 4000 * Math.pow(2, reconnectAttempts));
        reconnectAttempts += 1;
        logInfo(`Reconnecting in ${(delayMs / 1000).toFixed(0)}s (attempt ${reconnectAttempts})...`);
        setTimeout(() => {
          startBot().catch((err) => logError('Reconnect failed', err));
        }, delayMs);
      } else if (statusCode === DisconnectReason.loggedOut) {
        logInfo(
          `Logged out. Delete "${CONFIG.authDir}" and restart to scan a new QR code.`
        );
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      if (!msg?.message) continue;
      if (botSentMessageIds.has(msg.key.id)) continue;

      // Passively remember DM contacts in memory for status@broadcast delivery
      addStatusJid(msg.key.remoteJid);
      addStatusJid(msg.key.remoteJidAlt);

      if (!isAllowedSender(msg.key)) continue;

      const remoteJid = msg.key.remoteJid;
      const isGroup = remoteJid.endsWith('@g.us');
      const isOwner = Boolean(msg.key.fromMe);
      const inSelfChat = isSelfChat(sock, msg.key);

      // Public commands reply directly in the active chat; owner-only notifications go to self-chat if outside self-chat
      const ownerReplyJid = inSelfChat ? remoteJid : getSelfChatJid(sock) || remoteJid;
      const ownerReplyOpts = ownerReplyJid === remoteJid ? { quoted: msg } : {};

      // 1) Handle `.hd` or owner-only `.status` placed directly in a photo/video/file caption
      const directMedia = extractMediaDescriptor(msg.message, true);
      if (directMedia?.caption) {
        const directTrimmed = directMedia.caption.trim();

        const directHdMatch = directTrimmed.match(/^\.hd(?:\s+([\s\S]*))?$/i);
        if (directHdMatch) {
          const cmdCaption = (directHdMatch[1] || '').trim();
          logInfo(`Queued direct .hd (${directMedia.kind}) from ${remoteJid}`);
          enqueueJob(() =>
            processHdCommandJob(
              sock,
              downloadMediaMessage,
              msg,
              null,
              directMedia,
              cmdCaption,
              true
            )
          );
          continue;
        }

        const directStatusMatch = directTrimmed.match(/^\.(?:status|st)(?:\s+([\s\S]*))?$/i);
        if (directStatusMatch && isOwner) {
          const cmdCaption = (directStatusMatch[1] || '').trim();
          logInfo(`Queued direct .status (${directMedia.kind}) from ${remoteJid}`);
          enqueueJob(() =>
            processStatusCommandJob(
              sock,
              downloadMediaMessage,
              msg,
              null,
              directMedia,
              cmdCaption,
              true
            )
          );
          continue;
        }
      }

      // 2) Handle text commands (Public: .hd, .menu, .ping, .runtime | Owner-only: .status, .statusinfo, .save)
      const { text, contextInfo } = extractTextAndContext(msg.message);
      const trimmedText = text.trim();
      const cmdLower = trimmedText.toLowerCase();

      if (cmdLower === '.menu' || cmdLower === '.help') {
        await safeSendMessage(sock, remoteJid, { text: buildMenuText() }, { quoted: msg });
        continue;
      }

      if (cmdLower === '.ping') {
        const pingResult = await measureWhatsAppPing(sock);
        await safeSendMessage(
          sock,
          remoteJid,
          { text: `Pong!\n${pingResult.type}: ${pingResult.ms} ms` },
          { quoted: msg }
        );
        continue;
      }

      if (cmdLower === '.runtime') {
        const uptimeStr = formatRuntime(Date.now() - botStartedAt);
        const memMb = (process.memoryUsage().rss / 1024 / 1024).toFixed(1);
        const modeLabel =
          CONFIG.allowedNumbers.size > 0 ? 'Restricted (ALLOWED_NUMBERS)' : 'Public';
        await safeSendMessage(
          sock,
          remoteJid,
          {
            text: [
              '*Bot Runtime*',
              `Uptime: ${uptimeStr}`,
              `RAM Usage: ${memMb} MB`,
              `Queued Jobs: ${jobQueue.length}`,
              `Mode: ${modeLabel}`,
            ].join('\n'),
          },
          { quoted: msg }
        );
        continue;
      }

      const hdCmdMatch = trimmedText.match(/^\.hd(?:\s+([\s\S]*))?$/i);
      if (hdCmdMatch) {
        const quotedMedia = extractQuotedMedia(contextInfo);
        if (!quotedMedia) {
          await safeSendMessage(
            sock,
            remoteJid,
            {
              text: 'Reply to (quote) an image or video file with `.hd` to receive it back in full original quality, bitrate, and FPS.',
            },
            { quoted: msg }
          );
          continue;
        }

        const cmdCaption = (hdCmdMatch[1] || '').trim();
        logInfo(`Queued quoted .hd (${quotedMedia.kind}) from ${remoteJid}`);
        enqueueJob(() =>
          processHdCommandJob(
            sock,
            downloadMediaMessage,
            msg,
            contextInfo,
            quotedMedia,
            cmdCaption,
            false
          )
        );
        continue;
      }

      // Check for Status replies (replies to status@broadcast)
      const isStatusReply = contextInfo?.remoteJid === 'status@broadcast';
      const sendCmdMatch = trimmedText.match(/^\.send(?:\s+([\s\S]*))?$/i);
      const isSendWord = isStatusSendRequest(trimmedText);

      // Auto-send status when someone replies to owner's Status with "send", "one", "ewanna", etc. (or .send)
      if (CONFIG.autoSendStatus && isStatusReply && (isSendWord || sendCmdMatch)) {
        if (isOwnerStatusReply(sock, msg.key, contextInfo)) {
          const quotedMedia = extractQuotedMedia(contextInfo);
          if (quotedMedia) {
            logInfo(
              `Auto-sending owner status (${quotedMedia.kind}) to ${remoteJid} (triggered by "${trimmedText}")`
            );
            enqueueJob(() =>
              processStatusAutoSendJob(
                sock,
                downloadMediaMessage,
                msg,
                contextInfo,
                quotedMedia
              )
            );
            continue;
          }
        }
      }

      // Handle .send command on non-status quoted media (alias for .hd)
      if (sendCmdMatch && !isStatusReply) {
        const quotedMedia = extractQuotedMedia(contextInfo);
        if (!quotedMedia) {
          await safeSendMessage(
            sock,
            remoteJid,
            {
              text: 'Reply to (quote) an image or video file with `.send` or `.hd` to receive it back in full original quality, bitrate, and FPS.',
            },
            { quoted: msg }
          );
          continue;
        }

        const cmdCaption = (sendCmdMatch[1] || '').trim();
        logInfo(`Queued quoted .send (${quotedMedia.kind}) from ${remoteJid}`);
        enqueueJob(() =>
          processHdCommandJob(
            sock,
            downloadMediaMessage,
            msg,
            contextInfo,
            quotedMedia,
            cmdCaption,
            false
          )
        );
        continue;
      }

      if (cmdLower === '.statusinfo' && isOwner) {
        const audience = await resolveStatusAudience(sock);
        await safeSendMessage(
          sock,
          ownerReplyJid,
          {
            text: [
              `Status Privacy: ${audience.privacyLabel}`,
              `Synced contacts cached: ${knownStatusJids.size}`,
              `Excluded contacts: ${audience.excludedCount}`,
              `Viewers who will receive .status: ${audience.statusJidList.length}`,
            ].join('\n'),
          },
          ownerReplyOpts
        );
        continue;
      }

      const saveCmdMatch = trimmedText.match(/^\.save(?:\s+([\s\S]*))?$/i);
      if (saveCmdMatch && isOwner) {
        const quotedSavable = extractQuotedSavableMedia(contextInfo);
        if (quotedSavable?.blockedViewOnce) {
          await safeSendMessage(
            sock,
            ownerReplyJid,
            {
              text: 'View Once media is skipped and cannot be saved. `.save` works on regular photos, videos, audio, and files.',
            },
            ownerReplyOpts
          );
          continue;
        }

        if (!quotedSavable) {
          await safeSendMessage(
            sock,
            ownerReplyJid,
            {
              text: 'Reply to (quote) a regular photo, video, audio, or file with `.save` to copy it privately to your inbox.',
            },
            ownerReplyOpts
          );
          continue;
        }

        const cmdCaption = (saveCmdMatch[1] || '').trim();
        logInfo(`Queued .save (${quotedSavable.kind}) from ${remoteJid}`);
        enqueueJob(() =>
          processSaveMediaJob(
            sock,
            downloadMediaMessage,
            msg,
            contextInfo,
            quotedSavable,
            cmdCaption
          )
        );
        continue;
      }

      // 4) .audiosticker / .asticker / .as command
      const audioStickerMatch = trimmedText.match(/^\.(audiosticker|asticker|as)$/i);
      if (audioStickerMatch) {
        const quotedMedia = extractQuotedMedia(contextInfo);
        if (!quotedMedia || quotedMedia.kind !== 'video') {
          await reactToMessage(sock, msg.key, '❌');
          await safeSendMessage(
            sock,
            remoteJid,
            {
              text: 'Reply to (quote) a video with `.audiosticker` (or `.as`) to convert it into an audio-synced animated sticker.',
            },
            { quoted: msg }
          );
          continue;
        }

        logInfo(`Queued .audiosticker from ${remoteJid}`);
        enqueueJob(() =>
          processAudioStickerJob(
            sock,
            downloadMediaMessage,
            msg,
            contextInfo,
            quotedMedia
          )
        );
        continue;
      }

      const statusCmdMatch = trimmedText.match(/^\.(?:status|st)(?:\s+([\s\S]*))?$/i);
      if (statusCmdMatch && isOwner) {
        const quotedMedia = extractQuotedMedia(contextInfo);
        if (!quotedMedia) {
          await safeSendMessage(
            sock,
            ownerReplyJid,
            {
              text: 'Reply to (quote) a video, photo, or image/video file with `.status` (or `.st`) to post it to Status in full original quality.',
            },
            ownerReplyOpts
          );
          continue;
        }

        const cmdCaption = (statusCmdMatch[1] || '').trim();
        logInfo(`Queued quoted .status/.st (${quotedMedia.kind}) from ${remoteJid}`);
        enqueueJob(() =>
          processStatusCommandJob(
            sock,
            downloadMediaMessage,
            msg,
            contextInfo,
            quotedMedia,
            cmdCaption,
            false
          )
        );
        continue;
      }

      // 3) Auto-convert incoming Document/File uploads for everyone in 1-on-1 DMs
      if (isGroup) continue;

      const docMsg = extractDocumentFromMessage(msg.message);
      if (!docMsg) continue;

      const classification = classifyDocument(docMsg);
      if (!classification) continue;

      logInfo(
        `Queued ${classification.kind} document "${docMsg.fileName || 'unnamed'}" from ${remoteJid}`
      );

      enqueueJob(() =>
        processDocumentJob(sock, downloadMediaMessage, msg, docMsg, classification)
      );
    }
  });
}

// Graceful shutdown for PM2 / systemd on VPS
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    isShuttingDown = true;
    logInfo(`Received ${signal}, shutting down...`);
    try {
      activeSocket?.end(undefined);
    } catch {
      // Ignore close errors during shutdown
    }
    process.exit(0);
  });
}

startBot().catch((err) => {
  logError('Fatal startup error', err);
  process.exit(1);
});
