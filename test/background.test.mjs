/*
 * Integration test for the service worker using an in-memory chrome.* mock.
 * Run with: node test/background.test.mjs
 */
import assert from "node:assert/strict";

const store = new Map();
const downloads = [];
const events = {
  message: null,
  tabRemoved: null,
  tabUpdated: null,
  installed: null,
};
let downloadId = 0;
let badge = "";

const chromeMock = {
  storage: {
    local: {
      async get(keys) {
        if (keys === null || keys === undefined) return Object.fromEntries(store);
        const list = Array.isArray(keys) ? keys : [keys];
        const out = {};
        for (const key of list) if (store.has(key)) out[key] = store.get(key);
        return out;
      },
      async set(obj) {
        for (const [key, value] of Object.entries(obj)) store.set(key, value);
      },
      async remove(keys) {
        for (const key of Array.isArray(keys) ? keys : [keys]) store.delete(key);
      },
    },
  },
  runtime: {
    onMessage: { addListener: (fn) => (events.message = fn) },
    onInstalled: { addListener: (fn) => (events.installed = fn) },
    async sendMessage() {
      return undefined;
    },
    lastError: undefined,
  },
  tabs: {
    async query() {
      return [{ id: 1, url: "https://x.com/i/bookmarks" }];
    },
    async reload() {},
    async update() {},
    async create() {
      return { id: 1 };
    },
    async sendMessage() {
      return { ok: true };
    },
    onRemoved: { addListener: (fn) => (events.tabRemoved = fn) },
    onUpdated: { addListener: (fn) => (events.tabUpdated = fn) },
  },
  downloads: {
    download(options, callback) {
      downloads.push(options);
      downloadId += 1;
      if (callback) callback(downloadId);
    },
    showDefaultFolder() {},
  },
  action: {
    setBadgeText({ text }) {
      badge = text;
    },
    setBadgeBackgroundColor() {},
  },
};

globalThis.chrome = chromeMock;

await import("../src/background.js");

function send(message, sender = {}) {
  return new Promise((resolve, reject) => {
    if (!events.message) return reject(new Error("no listener"));
    const timeout = setTimeout(() => reject(new Error("no response for " + message.type)), 3000);
    const done = (response) => {
      clearTimeout(timeout);
      resolve(response);
    };
    events.message(message, sender, done);
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tab = { id: 1, url: "https://x.com/i/bookmarks" };

// --- start ---------------------------------------------------------------
let response = await send({ type: "start", settings: { downloadMedia: true, maxMedia: 10, delayMs: 1200 } });
assert.equal(response.ok, true);
let meta = store.get("xbs:meta");
assert.equal(meta.status, "starting");
assert.equal(meta.tabId, 1);
assert.equal(badge, ""); // count is 0 while starting

// --- hello ---------------------------------------------------------------
response = await send({ type: "hello" }, { tab });
assert.equal(response.ok, true);
assert.equal(response.start, true);
assert.equal(store.get("xbs:meta").status, "running");

// --- batches -------------------------------------------------------------
const item = {
  id: "1001",
  url: "https://x.com/ada/status/1001",
  author: { name: "Ada", handle: "ada" },
  postedAt: "2024-01-01T00:00:00.000Z",
  text: "hello world",
  links: ["https://example.com/a"],
  images: ["https://pbs.twimg.com/media/AAA.jpg?name=large"],
  videos: [{ url: "https://video.twimg.com/high.mp4", type: "video", bitrate: 1 }],
};

const runId = store.get("xbs:meta").runId;
response = await send({ type: "batch", runId, items: [item] });
assert.equal(response.ok, true);
assert.equal(response.saved, 1);

// A thinner DOM-only copy arrives later; it must not erase the richer data.
await send({
  type: "batch",
  runId,
  items: [
    {
      id: "1001",
      author: { name: "Ada", handle: "ada" },
      text: "short",
      links: ["https://example.com/b"],
      images: [],
      videos: [],
    },
  ],
});
await sleep(150);

const mediaDownloads = downloads.filter((d) => d.filename.startsWith("x-bookmarks/media/"));
assert.equal(mediaDownloads.length, 2, "one image + one video, deduped");
assert.match(mediaDownloads[0].filename, /^x-bookmarks\/media\/\d{4}-\d{2}-\d{2}\/ada-1001-1\.jpg$/);
assert.match(mediaDownloads[1].filename, /ada-1001-v1\.mp4$/);

// --- progress ------------------------------------------------------------
response = await send({ type: "progress", runId, count: 1, images: 1, videos: 1 });
assert.equal(response.ok, true);
meta = store.get("xbs:meta");
assert.equal(meta.count, 1);
assert.equal(meta.mediaCount, 2);
assert.equal(badge, "1");

// --- export snapshot while running --------------------------------------
response = await send({ type: "export" });
assert.equal(response.ok, true);
assert.equal(response.count, 1);
assert.equal(response.files.length, 3);
assert.equal(store.get("xbs:meta").status, "running");

// --- done ----------------------------------------------------------------
response = await send({ type: "done", runId, reason: "end", count: 1 });
assert.equal(response.ok, true);
assert.equal(response.count, 1);
meta = store.get("xbs:meta");
assert.equal(meta.status, "done");
assert.equal(meta.reason, "end");
assert.equal(meta.count, 1);
assert.equal(meta.images, 1);
assert.equal(meta.videos, 1);
assert.equal(badge, "✓");

const jsonDownload = downloads
  .filter((d) => d.filename.endsWith(".json"))
  .pop();
assert.ok(jsonDownload.url.startsWith("data:application/json;base64,"));

const json = JSON.parse(
  Buffer.from(jsonDownload.url.split(",")[1], "base64").toString("utf8")
);
assert.equal(json.count, 1);
assert.equal(json.items[0].id, "1001");
assert.equal(json.items[0].text, "hello world", "longer text survives a thinner batch");
assert.deepEqual(json.items[0].links, ["https://example.com/a", "https://example.com/b"]);
assert.equal(json.items[0].images.length, 1, "image survives a thinner batch");
assert.equal(json.items[0].videos.length, 1, "video survives a thinner batch");
assert.equal(json.items[0].videos[0].url, "https://video.twimg.com/high.mp4");
assert.equal(json.stats.images, 1);
assert.equal(json.stats.links, 2);
assert.equal(json.stats.mediaFiles, 2);

const savedFiles = Object.values(json.downloads);
assert.equal(savedFiles.length, 2, "downloaded media is mapped into the export");
assert.ok(savedFiles.some((file) => /ada-1001-1\.jpg$/.test(file)));
assert.ok(savedFiles.some((file) => /ada-1001-v1\.mp4$/.test(file)));
assert.match(jsonDownload.filename, /^x-bookmarks\/\d{4}-\d{2}-\d{2}\/bookmarks-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}\.json$/);

// Markdown and HTML were written too.
const names = downloads.map((d) => d.filename);
assert.ok(names.some((name) => name.endsWith(".md")));
assert.ok(names.some((name) => name.endsWith(".html")));

// --- second done is idempotent ------------------------------------------
response = await send({ type: "done", runId, reason: "end", count: 1 });
assert.equal(response.ok, true);
assert.equal(response.already, true);

// --- continue (append) keeps the previous capture -------------------------
response = await send({ type: "start", settings: { downloadMedia: false, maxMedia: 0, delayMs: 1200 }, append: true });
assert.equal(response.ok, true);
let appendMeta = store.get("xbs:meta");
assert.equal(appendMeta.status, "starting");
assert.equal(appendMeta.count, 1, "append keeps the captured count");
assert.equal(appendMeta.batchCount, 2, "append keeps the stored batches");
assert.ok(appendMeta.startedAt, "append reuses the original run window");

// End the appended run so the next fresh start is allowed.
response = await send({ type: "stop" });
assert.equal(response.ok, true);
await sleep(100);

// --- stop while still starting ------------------------------------------
response = await send({
  type: "start",
  settings: { downloadMedia: false, maxMedia: 0, delayMs: 1200 },
});
assert.equal(response.ok, true);
assert.equal(store.get("xbs:meta").status, "starting");

// The content script is not ready yet, so the abort handshake reports no run.
response = await send({ type: "stop" });
assert.equal(response.ok, true);
await sleep(100);
meta = store.get("xbs:meta");
assert.equal(meta.status, "done");
assert.equal(meta.reason, "stopped");
assert.equal(meta.count, 0);

// --- clear ---------------------------------------------------------------
response = await send({ type: "clear" });
assert.equal(response.ok, true);
assert.equal(store.has("xbs:meta"), false);
assert.equal(
  [...store.keys()].filter((key) => key.startsWith("xbs:batch:")).length,
  0
);
assert.equal(store.has("xbs:settings"), true, "settings survive a clear");

console.log("background integration tests passed");
