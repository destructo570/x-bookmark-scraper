/*
 * End-to-end fallback test: an "unknown" History-page layout with no
 * recognizable article markup, no timeline cells and no tabs — only tweet
 * links inside plain divs and an inner scrollable panel. The capture must
 * still proceed, scroll and collect every tweet link.
 *
 * Run with: node test/e2e-fallback.mjs
 * Requires: Chromium at /snap/bin/chromium (or CHROME_BIN).
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import net from "node:net";
import { cp, mkdtemp, mkdir, rm } from "node:fs/promises";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
// Snap-confined Chromium cannot read /tmp or hidden dotfolders, so the copy of
// the extension lives in a visible home path.
const EXT = process.env.EXT_DIR || "/home/vishal-kashi/xbs-e2e-ext";
const BIN = process.env.CHROME_BIN || "/snap/bin/chromium";

function freePort(base) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(freePort(base + 1)));
    server.listen({ port: base, host: "::" }, () => {
      server.close(() => resolve(base));
    });
  });
}

const PORT = Number(process.env.CDP_PORT) || (await freePort(9530));
const DL = "/home/vishal-kashi/xbs-e2e-dl";

await rm(EXT, { recursive: true, force: true });
await mkdir(EXT, { recursive: true });
for (const entry of ["manifest.json", "src", "icons"]) {
  await cp(join(ROOT, entry), join(EXT, entry), { recursive: true });
}
await rm(DL, { recursive: true, force: true });
await mkdir(DL, { recursive: true });

const hash = createHash("sha256").update(EXT).digest("hex").slice(0, 32);
const extensionId = [...hash]
  .map((char) => String.fromCharCode("a".charCodeAt(0) + parseInt(char, 16)))
  .join("");

const item = (id, handle, text) => `
  <div style="height:280px;border-bottom:1px solid #333;padding:12px">
    <a href="/${handle}/status/${id}">${text}</a>
    <div>${text} — by @${handle}</div>
    <img height="80" src="https://pbs.twimg.com/media/F${id}.jpg">
  </div>`;

const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>History / X</title>
<style>
  html, body { margin:0; height:800px; overflow:hidden; background:#000; color:#fff; font-family:system-ui,sans-serif; }
  header { height:70px; padding:20px; box-sizing:border-box; border-bottom:1px solid #222; }
  #feed { height:500px; overflow-y:auto; }
  .end { height:200px; display:flex; align-items:center; justify-content:center; color:#888; }
</style></head>
<body>
<header>History</header>
<div id="feed"></div>
<script>
(function () {
  var feed = document.getElementById("feed");
  var batches = 0;

  function add(id, handle, text) {
    feed.insertAdjacentHTML("beforeend", ${JSON.stringify(item(5001, "ada", "fallback tweet one"))}
      .replace(/5001/g, String(id))
      .replace(/ada/g, handle)
      .replace(/fallback tweet one/g, text));
  }

  feed.addEventListener("scroll", function () {
    var nearBottom = feed.scrollTop + feed.clientHeight >= feed.scrollHeight - 40;
    if (!nearBottom) return;
    if (batches === 0) {
      batches = 1;
      add(5003, "grace", "fallback tweet three");
      add(5004, "linus", "fallback tweet four");
    } else if (batches === 1) {
      batches = 2;
      feed.insertAdjacentHTML("beforeend", '<div class="end">You\\'re all caught up</div>');
    }
  });

  add(5001, "ada", "fallback tweet one");
  add(5002, "alan", "fallback tweet two");
})();
</script>
</body></html>`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const chrome = spawn(
  BIN,
  [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--hide-scrollbars",
    "--window-size=1200,800",
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${mkdtempSync(join(tmpdir(), "xbs-chrome-"))}`,
    `--disable-extensions-except=${EXT}`,
    `--load-extension=${EXT}`,
    "about:blank",
  ],
  { stdio: ["ignore", "ignore", "pipe"], detached: true }
);

let stderr = "";
chrome.stderr.on("data", (chunk) => (stderr += chunk.toString()));

async function get(pathname) {
  return (await fetch(`http://127.0.0.1:${PORT}${pathname}`)).json();
}

function connect(wsUrl, onEvent) {
  const ws = new WebSocket(wsUrl);
  let id = 0;
  const pending = new Map();
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    } else if (message.method && onEvent) {
      onEvent(message);
    }
  });
  const ready = new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve);
    ws.addEventListener("error", reject);
  });
  return {
    ready,
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        id += 1;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    close: () => ws.close(),
  };
}

async function waitFor(fn, label, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (_) {}
    await sleep(300);
  }
  throw new Error("timeout waiting for " + label);
}

try {
  const version = await waitFor(() => get("/json/version"), "version");
  const browser = connect(version.webSocketDebuggerUrl);
  await browser.ready;
  await browser.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: DL });

  const targets = await waitFor(() => get("/json/list"), "targets");
  const pageTarget = targets.find((target) => target.type === "page");
  const popup = connect(pageTarget.webSocketDebuggerUrl);
  await popup.ready;
  await popup.send("Page.enable");
  await popup.send("Runtime.enable");
  await popup.send("Page.navigate", { url: `chrome-extension://${extensionId}/src/popup.html` });
  await sleep(1200);

  await browser.send("Target.createTarget", { url: "about:blank" });
  const xTarget = await waitFor(async () => {
    const list = await get("/json/list");
    return list.find((target) => target.type === "page" && target.url === "about:blank" && target.id !== pageTarget.id);
  }, "x target");

  const xPage = connect(xTarget.webSocketDebuggerUrl, (message) => {
    if (message.method !== "Fetch.requestPaused") return;
    const { requestId, resourceType } = message.params;
    Promise.resolve()
      .then(async () => {
        if (resourceType === "Document") {
          await xPage.send("Fetch.fulfillRequest", {
            requestId,
            responseCode: 200,
            responseHeaders: [{ name: "Content-Type", value: "text/html; charset=utf-8" }],
            body: Buffer.from(html).toString("base64"),
          });
          return;
        }
        await xPage.send("Fetch.fulfillRequest", {
          requestId,
          responseCode: 200,
          responseHeaders: [{ name: "Content-Type", value: "text/plain" }],
          body: Buffer.from("").toString("base64"),
        });
      })
      .catch(() => {});
  });

  await xPage.ready;
  await xPage.send("Page.enable");
  await xPage.send("Runtime.enable");
  await xPage.send("Emulation.setDeviceMetricsOverride", {
    width: 1200,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await xPage.send("Fetch.enable", {
    patterns: [{ urlPattern: "*x.com*", requestStage: "Request" }],
  });
  await xPage.send("Page.navigate", { url: "https://x.com/i/history" });

  await waitFor(async () => {
    const result = await xPage.send("Runtime.evaluate", {
      expression: "document.readyState === 'complete' && document.querySelectorAll('a[href*=\"/status/\"]').length === 2",
      returnByValue: true,
    });
    return result.result.value;
  }, "fallback fixture");

  const tabs = await popup.send("Runtime.evaluate", {
    awaitPromise: true,
    returnByValue: true,
    expression: `(async () => (await chrome.tabs.query({ url: "https://x.com/*" })).map((t) => t.id))()`,
  });
  const tabId = tabs.result.value[0];
  if (!tabId) throw new Error("no x tab");

  await popup.send("Runtime.evaluate", {
    awaitPromise: true,
    returnByValue: true,
    expression: `(async () => {
      await chrome.storage.local.clear();
      await chrome.storage.local.set({ "xbs:meta": {
        runId: "fallback-test", status: "starting", tabId: ${tabId},
        startedAt: new Date().toISOString(), endedAt: null,
        count: 0, images: 0, videos: 0, links: 0, batchCount: 0, mediaCount: 0,
        reason: null, exportFiles: [], lastExportAt: null,
        settings: { downloadMedia: false, maxMedia: 0, delayMs: 700, formats: { json: true, markdown: true, html: true } }
      }});
      await chrome.tabs.reload(${tabId});
      return "ok";
    })()`,
  });

  const final = await waitFor(
    async () => {
      const result = await popup.send("Runtime.evaluate", {
        awaitPromise: true,
        returnByValue: true,
        expression: `(async () => {
          const meta = (await chrome.storage.local.get("xbs:meta"))["xbs:meta"];
          return meta && meta.status === "done" ? meta : null;
        })()`,
      });
      return result.result.value;
    },
    "finish",
    120000
  );

  const items = await popup.send("Runtime.evaluate", {
    awaitPromise: true,
    returnByValue: true,
    expression: `(async () => {
      const all = await chrome.storage.local.get(null);
      const merged = new Map();
      for (const [key, value] of Object.entries(all)) {
        if (!key.startsWith("xbs:batch:")) continue;
        for (const it of value) merged.set(it.id, it);
      }
      const first = merged.get("5001");
      return {
        ids: [...merged.keys()].sort(),
        handle: first && first.author && first.author.handle,
        textHasHandle: first ? /fallback tweet one/.test(first.text || "") : false,
        image: first && first.images && first.images[0],
      };
    })()`,
  });

  const summary = {
    reason: final.reason,
    count: final.count,
    items: items.result.value,
  };
  console.log("RESULT:", JSON.stringify(summary, null, 2));

  if (summary.items.ids.join(",") !== "5001,5002,5003,5004") {
    throw new Error("fallback capture missed items: " + summary.items.ids.join(","));
  }
  if (summary.items.handle !== "ada") throw new Error("handle was not captured from the link");
  if (!summary.items.textHasHandle) throw new Error("tweet text was not captured");
  if (!/name=large/.test(summary.items.image || "")) throw new Error("image was not captured");

  // ---- Continue capture, in place, WITHOUT a reload -------------------------
  await xPage.send("Runtime.evaluate", { expression: "window.__noReloadMarker = 42" });
  await browser.send("Target.activateTarget", { targetId: xTarget.id });
  await sleep(600);

  const continueStart = await popup.send("Runtime.evaluate", {
    awaitPromise: true,
    returnByValue: true,
    expression: `(async () => {
      const res = await chrome.runtime.sendMessage({
        type: "start",
        append: true,
        settings: { downloadMedia: false, maxMedia: 0, delayMs: 700, formats: { json: true, markdown: true, html: true } }
      });
      const meta = (await chrome.storage.local.get("xbs:meta"))["xbs:meta"];
      return { res, runId: meta && meta.runId, status: meta && meta.status };
    })()`,
  });
  const continueInfo = continueStart.result.value;
  console.log("continue start:", JSON.stringify(continueInfo));
  if (!continueInfo.res || !continueInfo.res.ok) throw new Error("continue start failed");
  if (continueInfo.runId !== final.runId) throw new Error("continue did not reuse the run id");

  const second = await waitFor(
    async () => {
      const result = await popup.send("Runtime.evaluate", {
        awaitPromise: true,
        returnByValue: true,
        expression: `(async () => {
          const meta = (await chrome.storage.local.get("xbs:meta"))["xbs:meta"];
          return meta && meta.status === "done" ? meta : null;
        })()`,
      });
      return result.result.value;
    },
    "second leg finish",
    120000
  );

  const marker = await xPage.send("Runtime.evaluate", {
    expression: "window.__noReloadMarker",
    returnByValue: true,
  });
  console.log("second leg:", JSON.stringify({ reason: second.reason, count: second.count }));
  console.log("no-reload marker survived:", marker.result.value);

  if (marker.result.value !== 42) {
    throw new Error("the page reloaded during Continue (marker lost)");
  }
  if (second.count !== 4) throw new Error("continue duplicated items: " + second.count);

  await browser.send("Browser.close").catch(() => {});
  await sleep(400);
  process.exit(0);
} catch (err) {
  console.error("fallback e2e failed:", err);
  const relevant = stderr.split("\n").filter((line) => /extension|manifest|error/i.test(line)).slice(0, 20);
  if (relevant.length) console.error(relevant.join("\n"));
  try {
    const version = await get("/json/version");
    const browser = connect(version.webSocketDebuggerUrl);
    await browser.ready;
    await browser.send("Browser.close");
  } catch (_) {}
  await sleep(500);
  process.exit(1);
}
