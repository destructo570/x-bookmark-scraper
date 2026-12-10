/*
 * Service worker: owns the run state, persists collected tweets in batches,
 * queues media downloads and writes the export files.
 */
import { buildHtml, buildJson, buildMarkdown, fileStamp, localDateFolder } from "./export.js";
import { mapSyndication, syndicationUrl } from "./syndication.js";

const META_KEY = "xbs:meta";
const SETTINGS_KEY = "xbs:settings";
const BATCH_PREFIX = "xbs:batch:";
const MEDIA_KEY = "xbs:media";

const DEFAULT_SETTINGS = {
  downloadMedia: true,
  maxMedia: 0,
  delayMs: 1400,
  formats: { json: true, markdown: true, html: true },
};

const mediaCache = { loaded: false, map: {}, dirty: false, timer: 0 };
const mediaQueue = [];
let mediaActive = 0;
let offscreenPromise = null;
let finalizing = false;

/* ------------------------------------------------- video resolution queue */

const videoQueue = [];
const videoDone = new Set();
let videoActive = 0;
let videoDrainResolve = null;

function needsVideoLookup(item) {
  if (!item || !item.id) return false;
  if (Array.isArray(item.videos) && item.videos.length) return false;
  if (item.needsVideo) return true;
  return (item.images || []).some((url) =>
    /(ext_tw_video_thumb|amplify_video_thumb)/i.test(String(url))
  );
}

function enqueueVideoLookups(items) {
  for (const item of items || []) {
    if (!needsVideoLookup(item)) continue;
    const id = String(item.id);
    if (videoDone.has(id)) continue;
    videoDone.add(id);
    videoQueue.push(item);
  }
  pumpVideoQueue();
}

function pumpVideoQueue() {
  while (videoActive < 2 && videoQueue.length) {
    const item = videoQueue.shift();
    videoActive += 1;
    resolveTweetMedia(item)
      .catch(() => {})
      .finally(() => {
        videoActive -= 1;
        pumpVideoQueue();
      });
  }

  if (!videoActive && !videoQueue.length && videoDrainResolve) {
    const resolve = videoDrainResolve;
    videoDrainResolve = null;
    resolve();
  }
}

/* Wait (bounded) for pending lookups so the export contains the videos. */
function drainVideoQueue(timeoutMs) {
  if (!videoActive && !videoQueue.length) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      videoDrainResolve = null;
      resolve();
    }, timeoutMs);
    videoDrainResolve = () => {
      clearTimeout(timer);
      resolve();
    };
    pumpVideoQueue();
  });
}

async function resolveTweetMedia(item) {
  await new Promise((resolve) => setTimeout(resolve, 120)); // gentle pacing

  const response = await fetch(syndicationUrl(item.id), { credentials: "omit" });
  if (!response.ok) return;

  const json = await response.json().catch(() => null);
  if (!json || !json.__typename) return; // empty {} = unavailable tweet

  const enriched = mapSyndication(json, item);
  if (!enriched.videos.length && enriched.images.length === (item.images || []).length) return;

  const meta = await getMeta();
  if (!meta) return;

  const key = `${BATCH_PREFIX}${meta.runId}:${String(meta.batchCount).padStart(6, "0")}`;
  meta.batchCount += 1;
  if (enriched.videos.length) {
    meta.videos = (meta.videos || 0) + enriched.videos.length;
    meta.resolvedVideos = (meta.resolvedVideos || 0) + 1;
  }
  await storageSet({ [key]: [enriched] });
  await setMeta(meta);
  scheduleMedia([enriched], meta).catch(() => {});
}

/* ------------------------------------------------------------------ storage */

function storageGet(keys) {
  return chrome.storage.local.get(keys);
}

function storageSet(obj) {
  return chrome.storage.local.set(obj);
}

function getMeta() {
  return storageGet(META_KEY).then((stored) => stored[META_KEY] || null);
}

function setMeta(meta) {
  return storageSet({ [META_KEY]: meta });
}

function normalizeSettings(raw) {
  const input = raw || {};
  const formats = { ...DEFAULT_SETTINGS.formats, ...(input.formats || {}) };
  const normalizedFormats = {
    json: formats.json !== false,
    markdown: formats.markdown !== false,
    html: formats.html !== false,
  };
  // At least one export file should always be produced.
  if (!normalizedFormats.json && !normalizedFormats.markdown && !normalizedFormats.html) {
    normalizedFormats.json = true;
  }
  const delay = Number(input.delayMs);
  const maxMedia = Number(input.maxMedia);

  return {
    downloadMedia: input.downloadMedia !== false,
    maxMedia: Number.isFinite(maxMedia) ? Math.max(0, Math.min(5000, Math.round(maxMedia))) : DEFAULT_SETTINGS.maxMedia,
    delayMs: Number.isFinite(delay) ? Math.max(600, Math.min(5000, Math.round(delay))) : DEFAULT_SETTINGS.delayMs,
    formats: normalizedFormats,
  };
}

function getSettings() {
  return storageGet(SETTINGS_KEY).then((stored) => normalizeSettings(stored[SETTINGS_KEY]));
}

/* --------------------------------------------------------------- url helpers */

function parseUrl(raw) {
  try {
    return new URL(raw);
  } catch (_) {
    return null;
  }
}

function isXUrl(raw) {
  const url = parseUrl(raw);
  if (!url) return false;
  return /(^|\.)(x|twitter)\.com$/i.test(url.hostname);
}

function isBookmarksUrl(raw) {
  const url = parseUrl(raw);
  if (!url || !isXUrl(raw)) return false;
  return (
    url.pathname.indexOf("/i/bookmarks") === 0 ||
    url.pathname.indexOf("/i/history") === 0
  );
}

function isLoginUrl(raw) {
  const url = parseUrl(raw);
  if (!url || !isXUrl(raw)) return false;
  return /^\/(?:i\/flow\/login|login|i\/login)/i.test(url.pathname);
}

/* -------------------------------------------------------------------- badge */

function setBadge(text) {
  try {
    chrome.action.setBadgeText({ text });
  } catch (_) {
    /* no action in some contexts */
  }
}

function updateBadge(meta) {
  try {
    if (meta && (meta.status === "running" || meta.status === "starting")) {
      chrome.action.setBadgeBackgroundColor({ color: "#1d9bf0" });
      setBadge(meta.count ? compact(meta.count) : "");
    } else if (meta && meta.status === "done" && meta.count) {
      chrome.action.setBadgeBackgroundColor({ color: "#16a34a" });
      setBadge("✓");
    } else {
      setBadge("");
    }
  } catch (_) {}
}

function compact(n) {
  if (n >= 1000) return Math.min(999, Math.round(n / 1000)) + "k";
  return String(n);
}

function broadcast(meta) {
  updateBadge(meta);
  chrome.runtime.sendMessage({ type: "status", meta }).catch(() => {});
}

/* ---------------------------------------------------------------- media bits */

function hashUrl(url) {
  let hash = 5381;
  for (let i = 0; i < url.length; i += 1) {
    hash = ((hash << 5) + hash + url.charCodeAt(i)) | 0;
  }
  return (hash >>> 0).toString(36) + "-" + url.length.toString(36);
}

function sanitizeName(value) {
  return String(value || "x")
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .slice(0, 40) || "x";
}

function extensionFromUrl(raw, fallback) {
  try {
    const url = new URL(raw);
    const fromPath = url.pathname.match(/\.([a-z0-9]{2,5})$/i);
    const ext = (fromPath && fromPath[1]) || url.searchParams.get("format") || fallback;
    return /^(jpe?g|png|webp|gif|mp4)$/i.test(ext) ? ext.toLowerCase() : fallback;
  } catch (_) {
    return fallback;
  }
}

async function loadMediaCache() {
  if (mediaCache.loaded) return mediaCache.map;
  const stored = await storageGet(MEDIA_KEY);
  mediaCache.map = stored[MEDIA_KEY] || {};
  mediaCache.loaded = true;
  return mediaCache.map;
}

function flushMediaCacheSoon() {
  mediaCache.dirty = true;
  if (mediaCache.timer) return;
  mediaCache.timer = setTimeout(async () => {
    mediaCache.timer = 0;
    if (!mediaCache.dirty) return;
    mediaCache.dirty = false;

    const entries = Object.entries(mediaCache.map);
    if (entries.length > 6000) {
      entries.sort((a, b) => (b[1]?.t || 0) - (a[1]?.t || 0));
      mediaCache.map = Object.fromEntries(entries.slice(0, 6000));
    }
    try {
      await storageSet({ [MEDIA_KEY]: mediaCache.map });
    } catch (_) {}
  }, 1500);
}

async function scheduleMedia(items, meta) {
  if (!meta.settings || !meta.settings.downloadMedia) return;
  if (!Array.isArray(items) || !items.length) return;

  const cache = await loadMediaCache();
  const cap = meta.settings.maxMedia || 0;
  const folder = "x-bookmarks/media/" + localDateFolder(meta.startedAt);
  const jobs = [];

  const schedule = (item, url, suffix, fallbackExt) => {
    if (!url) return;
    if (/\.m3u8($|\?)/i.test(url)) return; // HLS playlists cannot be downloaded as a file
    const hash = hashUrl(url);
    if (cache[hash]) return;
    if (cap && meta.mediaCount >= cap) return;

    const filename = `${folder}/${sanitizeName(item.author && item.author.handle)}-${item.id}-${suffix}.${extensionFromUrl(url, fallbackExt)}`;
    cache[hash] = { t: Date.now(), file: filename };
    meta.mediaCount += 1;
    jobs.push({ hash, url, filename });
  };

  for (const item of items) {
    if (!item || !item.id) continue;

    (item.images || []).forEach((url, index) => {
      schedule(item, url, String(index + 1), "jpg");
    });

    (item.videos || []).forEach((video, index) => {
      if (video) schedule(item, video.url, "v" + (index + 1), "mp4");
    });

    // Images/videos that belong to the quoted tweet.
    if (item.quoted) {
      (item.quoted.images || []).forEach((url, index) => {
        schedule(item, url, "q" + (index + 1), "jpg");
      });
      (item.quoted.videos || []).forEach((video, index) => {
        if (video) schedule(item, video.url, "qv" + (index + 1), "mp4");
      });
    }
  }

  flushMediaCacheSoon();

  if (!jobs.length) return;
  await setMeta(meta);
  enqueueMedia(jobs);
}

function enqueueMedia(jobs) {
  for (const job of jobs) mediaQueue.push(job);
  pumpMedia();
}

function pumpMedia() {
  while (mediaActive < 3 && mediaQueue.length) {
    const job = mediaQueue.shift();
    mediaActive += 1;

    try {
      chrome.downloads.download(
        {
          url: job.url,
          filename: job.filename,
          conflictAction: "uniquify",
          saveAs: false,
        },
        (downloadId) => {
          mediaActive -= 1;
          if (chrome.runtime.lastError || downloadId === undefined) {
            if (job.hash) {
              delete mediaCache.map[job.hash];
              flushMediaCacheSoon();
            }
            console.warn("[XBS] media download failed:", job.url, chrome.runtime.lastError?.message);
          }
          pumpMedia();
        }
      );
    } catch (err) {
      mediaActive -= 1;
      console.warn("[XBS] media download threw:", err);
      pumpMedia();
    }
  }
}

/* -------------------------------------------------------------------- export */

function uniqueStrings(list) {
  return [...new Set((list || []).filter(Boolean))];
}

function uniqueVideos(list) {
  const seen = new Set();
  const out = [];
  for (const video of list || []) {
    if (!video || !video.url || seen.has(video.url)) continue;
    seen.add(video.url);
    out.push(video);
  }
  return out;
}

/*
 * Batches are upserts, and a resumed run can send a thinner copy of a tweet
 * after a richer one. Merge field-by-field instead of overwriting so the export
 * keeps every link and media URL that was observed.
 */
function mergeItems(target, incoming) {
  const out = { ...target };

  if ((!out.text && incoming.text) || (incoming.text && incoming.text.length > (out.text || "").length)) {
    out.text = incoming.text;
  }
  if (!out.postedAt && incoming.postedAt) out.postedAt = incoming.postedAt;
  if (!out.lang && incoming.lang) out.lang = incoming.lang;
  if (!out.url && incoming.url) out.url = incoming.url;
  if ((!out.author || !out.author.handle) && incoming.author && incoming.author.handle) {
    out.author = incoming.author;
  }
  if (!out.card && incoming.card) out.card = incoming.card;
  if (!out.quoted && incoming.quoted) out.quoted = incoming.quoted;
  if (!out.stats && incoming.stats) out.stats = incoming.stats;

  out.links = uniqueStrings([...(target.links || []), ...(incoming.links || [])]);
  out.images = uniqueStrings([...(target.images || []), ...(incoming.images || [])]);
  out.videos = uniqueVideos([...(target.videos || []), ...(incoming.videos || [])]);

  return out;
}

async function loadAllItems() {
  const stored = await storageGet(null);
  const merged = new Map();

  const keys = Object.keys(stored)
    .filter((key) => key.startsWith(BATCH_PREFIX) && Array.isArray(stored[key]))
    .sort();

  for (const key of keys) {
    for (const item of stored[key]) {
      if (!item || !item.id) continue;
      const id = String(item.id);
      const existing = merged.get(id);
      merged.set(id, existing ? mergeItems(existing, item) : item);
    }
  }

  const items = Array.from(merged.values());
  for (const item of items) {
    // Internal bookkeeping flags don't belong in the export.
    delete item.needsVideo;
    delete item.resolvedVia;
  }
  items.sort((a, b) => {
    const timeA = a.postedAt ? Date.parse(a.postedAt) : 0;
    const timeB = b.postedAt ? Date.parse(b.postedAt) : 0;
    if (timeA !== timeB) return timeB - timeA;
    return String(b.id).localeCompare(String(a.id));
  });
  return items;
}

function computeStats(items) {
  const images = new Set();
  const videos = new Set();
  const links = new Set();

  for (const item of items) {
    (item.images || []).forEach((url) => images.add(url));
    (item.videos || []).forEach((video) => video && video.url && videos.add(video.url));
    if (item.quoted) {
      (item.quoted.images || []).forEach((url) => images.add(url));
      (item.quoted.videos || []).forEach((video) => video && video.url && videos.add(video.url));
    }
    (item.links || []).forEach((url) => links.add(url));
  }

  return {
    bookmarks: items.length,
    images: images.size,
    videos: videos.size,
    links: links.size,
  };
}

/*
 * Map each media URL in this export to the file already saved in Downloads.
 * Values are relative to the Downloads folder (e.g. x-bookmarks/media/...);
 * export.js turns them into paths relative to the HTML/Markdown file.
 */
async function buildDownloadsMap(items) {
  const cache = await loadMediaCache();
  const map = {};

  const add = (url) => {
    if (!url || map[url]) return;
    const entry = cache[hashUrl(url)];
    if (entry && typeof entry === "object" && entry.file) map[url] = entry.file;
  };

  for (const item of items) {
    (item.images || []).forEach(add);
    (item.videos || []).forEach((video) => video && add(video.url));
    if (item.quoted) {
      (item.quoted.images || []).forEach(add);
      (item.quoted.videos || []).forEach((video) => video && add(video.url));
    }
  }

  return map;
}

async function exportAll(meta) {
  const items = await loadAllItems();
  const stats = computeStats(items);
  const downloads = await buildDownloadsMap(items);
  const formats = meta.settings.formats || {};

  meta.count = items.length;
  meta.images = stats.images;
  meta.videos = stats.videos;
  meta.links = stats.links;
  meta.files = Object.keys(downloads).length;

  if (!items.length) {
    meta.exportFiles = [];
    meta.lastExportAt = new Date().toISOString();
    await setMeta(meta);
    return { count: 0, stats, files: [] };
  }

  const payload = {
    source: "X Bookmarks Scraper",
    formatVersion: 2,
    capturedAt: new Date().toISOString(),
    runStartedAt: meta.startedAt,
    runEndedAt: meta.endedAt,
    stopReason: meta.reason || null,
    count: items.length,
    stats: {
      images: stats.images,
      videos: stats.videos,
      links: stats.links,
      mediaFiles: Object.keys(downloads).length,
    },
    downloads,
    items,
  };

  const folder = "x-bookmarks/" + localDateFolder(meta.startedAt);
  // Fresh runs and continued legs each get their own snapshot name; the folder
  // stays tied to when the capture started.
  const stamp = fileStamp(meta.endedAt || meta.startedAt);
  const files = [];

  if (formats.json !== false) {
    const saved = await saveText(
      buildJson(payload),
      `${folder}/bookmarks-${stamp}.json`,
      "application/json"
    );
    if (saved) files.push(saved.file);
  }

  if (formats.markdown !== false) {
    const saved = await saveText(
      buildMarkdown(payload),
      `${folder}/bookmarks-${stamp}.md`,
      "text/markdown"
    );
    if (saved) files.push(saved.file);
  }

  if (formats.html !== false) {
    const saved = await saveText(
      buildHtml(payload),
      `${folder}/bookmarks-${stamp}.html`,
      "text/html"
    );
    if (saved) {
      files.push(saved.file);
      // Remember the download id so the Gallery button can reopen it.
      meta.galleryId = saved.id === undefined || saved.id === null ? null : saved.id;
    }
  }

  meta.exportFiles = files;
  meta.lastExportAt = new Date().toISOString();
  await setMeta(meta);

  return { count: items.length, stats, files };
}

/* ------------------------------------------------------------------- saving */

function sendRuntime(message) {
  return new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(message, (response) => {
        const error = chrome.runtime.lastError;
        if (error) reject(new Error(error.message));
        else resolve(response);
      });
    } catch (err) {
      reject(err);
    }
  });
}

async function ensureOffscreen() {
  if (!chrome.offscreen) return false;
  if (offscreenPromise) return offscreenPromise;

  offscreenPromise = (async () => {
    try {
      if (chrome.offscreen.hasDocument && (await chrome.offscreen.hasDocument())) {
        return true;
      }
      await chrome.offscreen.createDocument({
        url: "src/offscreen.html",
        reasons: ["BLOBS"],
        justification:
          "Create blob URLs so captured bookmarks can be written to the Downloads folder.",
      });
      return true;
    } catch (err) {
      const message = String((err && err.message) || err);
      if (message.includes("Only a single offscreen")) return true;
      console.warn("[XBS] offscreen unavailable:", message);
      offscreenPromise = null;
      return false;
    }
  })();

  return offscreenPromise;
}

async function saveText(text, filename, mime) {
  try {
    if (await ensureOffscreen()) {
      const response = await sendRuntime({
        target: "offscreen",
        type: "save-text",
        text,
        filename,
        mime,
      });
      if (response && response.ok) {
        return { file: filename, id: response.downloadId };
      }
    }
  } catch (_) {
    offscreenPromise = null;
  }

  return saveTextAsDataUrl(text, filename, mime);
}

function saveTextAsDataUrl(text, filename, mime) {
  try {
    const bytes = new TextEncoder().encode(text);
    let binary = "";
    const chunkSize = 0x8000;

    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
    }

    const url = `data:${mime};base64,${btoa(binary)}`;

    return new Promise((resolve) => {
      chrome.downloads.download(
        { url, filename, conflictAction: "uniquify", saveAs: false },
        (downloadId) => {
          if (chrome.runtime.lastError || downloadId === undefined) {
            console.warn("[XBS] export download failed:", chrome.runtime.lastError?.message);
            resolve(null);
          } else {
            resolve({ file: filename, id: downloadId });
          }
        }
      );
    });
  } catch (err) {
    console.warn("[XBS] export fallback failed:", err);
    return Promise.resolve(null);
  }
}

/* --------------------------------------------------------------- run control */

async function clearBatches() {
  const stored = await storageGet(null);
  const keys = Object.keys(stored).filter((key) => key.startsWith(BATCH_PREFIX));
  if (keys.length) await chrome.storage.local.remove(keys);
}

async function startRun(rawSettings, append) {
  const settings = normalizeSettings(rawSettings);
  const current = await getMeta();

  if (current && (current.status === "running" || current.status === "starting")) {
    return { ok: false, error: "A capture is already running. Stop it first." };
  }

  // "Continue" keeps the previous capture and appends to it, so a run that
  // stopped early (X paused the feed) can be extended without losing data.
  const canAppend =
    Boolean(append) &&
    current &&
    current.status === "done" &&
    current.count > 0 &&
    Boolean(current.runId);

  await storageSet({ [SETTINGS_KEY]: settings });
  if (!canAppend) await clearBatches();

  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const existing = activeTab && isXUrl(activeTab.url) ? activeTab : null;

  let tabId;
  if (existing) {
    tabId = existing.id;
  } else {
    const created = await chrome.tabs.create({ url: "about:blank", active: true });
    tabId = created.id;
  }

  const meta = {
    runId: canAppend ? current.runId : String(Date.now()),
    status: "starting",
    tabId,
    appendMode: canAppend,
    startedAt: canAppend ? current.startedAt : new Date().toISOString(),
    endedAt: null,
    count: canAppend ? current.count : 0,
    images: canAppend ? current.images : 0,
    videos: canAppend ? current.videos : 0,
    links: canAppend ? current.links : 0,
    batchCount: canAppend ? current.batchCount : 0,
    mediaCount: canAppend ? current.mediaCount : 0,
    reason: null,
    exportFiles: canAppend ? current.exportFiles || [] : [],
    lastExportAt: canAppend ? current.lastExportAt : null,
    galleryId: canAppend ? current.galleryId : null,
    settings,
  };

  await setMeta(meta);
  broadcast(meta);

  try {
    if (!existing) {
      await chrome.tabs.update(tabId, { url: "https://x.com/i/bookmarks" });
    } else if (isBookmarksUrl(existing.url)) {
      // The tab is already on the timeline: start the run in place so the
      // user's scroll position survives (no reload). Fall back to a reload
      // only if the content script is unreachable.
      let woke = false;
      try {
        const response = await chrome.tabs.sendMessage(tabId, { type: "begin" });
        woke = Boolean(response && response.accepted);
      } catch (_) {}

      if (!woke) await chrome.tabs.reload(tabId);
    } else {
      await chrome.tabs.update(tabId, { url: "https://x.com/i/bookmarks" });
    }
  } catch (err) {
    meta.status = "done";
    meta.reason = "error";
    meta.endedAt = new Date().toISOString();
    await setMeta(meta);
    broadcast(meta);
    return { ok: false, error: "Could not open the bookmarks tab: " + (err?.message || err) };
  }

  return { ok: true };
}

async function handleHello(sender) {
  const meta = await getMeta();
  const tab = sender.tab;
  if (!meta || !tab || !tab.id) return { ok: false };
  if (meta.tabId !== tab.id) return { ok: false };

  // The tab was sent to the bookmarks page but X redirected it. Only report a
  // login problem when the redirect really is the login flow; any other page
  // (e.g. /home) gets a separate, actionable reason.
  if (
    meta.status === "starting" &&
    isXUrl(tab.url) &&
    !isBookmarksUrl(tab.url)
  ) {
    await finalize(meta, isLoginUrl(tab.url) ? "not-logged-in" : "not-bookmarks");
    return { ok: false };
  }

  if (!isBookmarksUrl(tab.url)) return { ok: false };

  if (meta.status === "starting") {
    meta.status = "running";
    await setMeta(meta);
    broadcast(meta);
    return {
      ok: true,
      start: true,
      runId: meta.runId,
      settings: meta.settings,
      count: meta.count,
      knownIds: meta.appendMode ? await loadKnownIds() : [],
    };
  }

  if (meta.status === "running") {
    return {
      ok: true,
      resume: true,
      runId: meta.runId,
      settings: meta.settings,
      count: meta.count,
      knownIds: meta.appendMode ? await loadKnownIds() : [],
    };
  }

  return { ok: false };
}

/* Ids already stored for this run — lets a "Continue" run skip them quickly. */
async function loadKnownIds() {
  try {
    const items = await loadAllItems();
    return items.map((item) => String(item.id));
  } catch (_) {
    return [];
  }
}

async function handleBatch(items, runId) {
  const meta = await getMeta();
  if (!meta || meta.runId !== runId) return { ok: false };
  if (meta.status !== "running" && meta.status !== "stopping") return { ok: false };

  const valid = Array.isArray(items)
    ? items.filter((item) => item && item.id).slice(0, 500)
    : [];
  if (!valid.length) return { ok: true, saved: 0 };

  const key = `${BATCH_PREFIX}${meta.runId}:${String(meta.batchCount).padStart(6, "0")}`;
  meta.batchCount += 1;
  await storageSet({ [key]: valid });
  await setMeta(meta);
  scheduleMedia(valid, meta).catch(() => {});
  enqueueVideoLookups(valid);

  return { ok: true, saved: valid.length };
}

async function handleProgress(message) {
  const meta = await getMeta();
  if (!meta || meta.runId !== message.runId) return { ok: false };

  const count = Number(message.count);
  const images = Number(message.images);
  const videos = Number(message.videos);

  if (Number.isFinite(count)) meta.count = Math.max(meta.count, count);
  if (Number.isFinite(images)) meta.images = Math.max(meta.images, images);
  if (Number.isFinite(videos)) meta.videos = Math.max(meta.videos, videos);

  await setMeta(meta);
  broadcast(meta);
  return { ok: true };
}

async function finalize(meta, reason) {
  if (finalizing) return;

  const latest = await getMeta();
  if (!latest || latest.status === "done") return;

  finalizing = true;

  try {
    meta = latest;
    meta.status = "done";
    meta.endedAt = new Date().toISOString();
    meta.reason = reason;
    await setMeta(meta);

    const summary = await exportAll(meta);
    broadcast({ ...meta, ...summary });
  } catch (err) {
    console.error("[XBS] finalize failed:", err);
  } finally {
    finalizing = false;
  }
}

async function handleDone(message) {
  if (finalizing) return { ok: true, already: true };

  const meta = await getMeta();
  if (!meta || meta.runId !== message.runId) return { ok: false };
  if (meta.status === "done") return { ok: true, already: true };

  finalizing = true;
  try {
    meta.status = "done";
    meta.endedAt = new Date().toISOString();
    meta.reason = message.reason || "end";
    await setMeta(meta);

    // Let pending per-tweet media lookups finish so the export has the videos.
    await drainVideoQueue(120000);

    const summary = await exportAll(meta);
    broadcast({ ...meta, ...summary });
    return { ok: true, ...summary };
  } finally {
    finalizing = false;
  }
}

async function stopRun() {
  const meta = await getMeta();
  if (!meta || (meta.status !== "running" && meta.status !== "starting")) {
    return { ok: false, error: "Nothing is running." };
  }

  if (meta.tabId) {
    try {
      const response = await chrome.tabs.sendMessage(meta.tabId, { type: "abort" });
      if (response && response.started) return { ok: true };
    } catch (_) {
      /* tab is gone or the content script is not ready */
    }
  }

  await finalize(meta, "stopped");
  return { ok: true };
}

async function manualExport() {
  const meta = await getMeta();
  if (!meta) return { ok: false, error: "Nothing captured yet." };
  if (meta.status === "starting") return { ok: false, error: "The capture hasn't started yet." };

  const summary = await exportAll(meta);
  if (!summary.count) return { ok: false, error: "No bookmarks captured yet." };
  return { ok: true, ...summary };
}

async function clearAll() {
  const meta = await getMeta();
  if (meta && (meta.status === "running" || meta.status === "starting") && meta.tabId) {
    try {
      await chrome.tabs.sendMessage(meta.tabId, { type: "abort" });
    } catch (_) {
      /* tab may be gone */
    }
  }

  const stored = await storageGet(null);
  const keys = Object.keys(stored).filter(
    (key) => key.startsWith("xbs:") && key !== SETTINGS_KEY
  );
  if (keys.length) await chrome.storage.local.remove(keys);

  mediaCache.loaded = false;
  mediaCache.map = {};
  mediaCache.dirty = false;
  setBadge("");

  return { ok: true };
}

async function openGallery() {
  const meta = await getMeta();
  const html = meta && (meta.exportFiles || []).find((file) => file.endsWith(".html"));
  if (!html) {
    return { ok: false, error: "No HTML gallery has been saved yet. Run a capture first." };
  }
  const wanted = String(html).replace(/\\/g, "/");

  // 1) The download id recorded when the gallery was written.
  if (meta.galleryId) {
    try {
      const items = await chrome.downloads.search({ id: meta.galleryId });
      const item = items && items[0];
      if (item && item.state === "complete") {
        await chrome.downloads.open(item.id);
        return { ok: true };
      }
    } catch (_) {}
  }

  // 2) Look through the download history (tolerates Chrome's " (1)" rename).
  let items = [];
  try {
    items = await chrome.downloads.search({ orderBy: ["-startTime"], limit: 500 });
  } catch (_) {
    try {
      items = await chrome.downloads.search({});
    } catch (_) {}
  }

  const byPath = items.find((item) => {
    const name = String(item.filename || "").replace(/\\/g, "/");
    return name === "/" + wanted || name.endsWith("/" + wanted) || name.endsWith(wanted);
  });
  if (byPath) {
    try {
      await chrome.downloads.open(byPath.id);
      return { ok: true };
    } catch (_) {}
  }

  // Any HTML gallery from this extension will do (newest first).
  const anyGallery = items.find((item) => {
    const name = String(item.filename || "").replace(/\\/g, "/");
    return name.indexOf("x-bookmarks") !== -1 && /\.html$/i.test(name);
  });
  if (anyGallery) {
    try {
      await chrome.downloads.open(anyGallery.id);
      return { ok: true };
    } catch (_) {}
  }

  // 3) The download list may have been cleared — reveal the folder instead.
  const folderItem = items.find(
    (item) => String(item.filename || "").indexOf("x-bookmarks") !== -1
  );
  if (folderItem) {
    try {
      chrome.downloads.show(folderItem.id);
    } catch (_) {}
    return { ok: false, error: "Opened the folder — double-click the .html file to browse." };
  }

  chrome.downloads.showDefaultFolder();
  return {
    ok: false,
    error: "Opened Downloads — browse to: " + wanted,
  };
}

async function getStatus() {
  const [meta, settings] = await Promise.all([getMeta(), getSettings()]);
  return { ok: true, meta, settings };
}

async function getDiagnostics() {
  const meta = await getMeta();
  const tabId = meta && meta.tabId;

  let tabUrl = null;
  let tabTitle = null;
  let content = null;

  if (tabId) {
    try {
      const tab = await chrome.tabs.get(tabId);
      tabUrl = tab.url;
      tabTitle = tab.title;
    } catch (_) {}

    try {
      content = await chrome.tabs.sendMessage(tabId, { type: "diag" });
    } catch (err) {
      content = { ok: false, error: String((err && err.message) || err) };
    }
  }

  const lines = [
    "=== X Bookmarks Scraper diagnostics ===",
    "version: " + chrome.runtime.getManifest().version,
    "time: " + new Date().toISOString(),
    "run: " +
      JSON.stringify(
        meta
          ? {
              status: meta.status,
              reason: meta.reason,
              count: meta.count,
              images: meta.images,
              videos: meta.videos,
              mediaCount: meta.mediaCount,
              batchCount: meta.batchCount,
              startedAt: meta.startedAt,
              endedAt: meta.endedAt,
              exportFiles: meta.exportFiles,
            }
          : null
      ),
    "settings: " + JSON.stringify(meta && meta.settings),
    "tab: " + JSON.stringify({ id: tabId, url: tabUrl, title: tabTitle }),
    "page: " + JSON.stringify(content),
    "=== end ===",
  ];

  return { ok: true, text: lines.join("\n") };
}

/* ----------------------------------------------------------------- plumbing */

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== "string") return;
  if (message.target === "offscreen") return; // handled by the offscreen document
  if (message.type === "status") return; // our own broadcast

  const handle = async () => {
    switch (message.type) {
      case "hello":
        return handleHello(sender);
      case "batch":
        return handleBatch(message.items, message.runId);
      case "progress":
        return handleProgress(message);
      case "done":
        return handleDone(message);
      case "start":
        return startRun(message.settings, message.append);
      case "stop":
        return stopRun();
      case "export":
        return manualExport();
      case "open-gallery":
        return openGallery();
      case "clear":
        return clearAll();
      case "get-status":
        return getStatus();
      case "diagnostics":
        return getDiagnostics();
      case "open-downloads":
        chrome.downloads.showDefaultFolder();
        return { ok: true };
      default:
        return { ok: false, error: "Unknown message: " + message.type };
    }
  };

  handle()
    .then((response) => sendResponse(response))
    .catch((err) => {
      console.error("[XBS]", err);
      sendResponse({ ok: false, error: String((err && err.message) || err) });
    });

  return true;
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const meta = await getMeta();
  if (
    meta &&
    meta.tabId === tabId &&
    (meta.status === "running" || meta.status === "starting")
  ) {
    await finalize(meta, "tab-closed");
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (!changeInfo || !changeInfo.url) return;
  const meta = await getMeta();
  if (!meta || meta.tabId !== tabId || meta.status !== "running") return;

  if (!isBookmarksUrl(changeInfo.url)) {
    await finalize(meta, "left-page");
  }
});

chrome.runtime.onInstalled.addListener(async () => {
  const settings = await getSettings();
  await storageSet({ [SETTINGS_KEY]: settings });
});

getMeta()
  .then((meta) => updateBadge(meta))
  .catch(() => {});
