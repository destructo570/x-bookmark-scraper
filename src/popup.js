"use strict";

const DEFAULT_SETTINGS = {
  downloadMedia: true,
  maxMedia: 0,
  delayMs: 1400,
  formats: { json: true, markdown: true, html: true },
};

const REASON_TEXT = {
  end: "Reached the end of your bookmarks.",
  "no-more-content":
    "X stopped loading more (this is usually temporary throttling). Press Continue capture to pick up where this left off — already downloaded media is not repeated.",
  stopped: "Stopped by you.",
  "tab-closed": "The bookmarks tab was closed.",
  "left-page": "You left the bookmarks page.",
  "time-limit": "Stopped after 60 minutes.",
  "not-logged-in":
    "X asked for a sign-in. Check that you're logged in in this browser profile.",
  "not-bookmarks": "X didn't open the bookmarks page.",
  "nothing-loaded": "Nothing loaded. Check your connection and that you're logged in.",
  error: "Something went wrong.",
};

const $ = (selector) => document.querySelector(selector);

let currentMeta = null;
let confirmReplace = false;
let confirmTimer = 0;
let hintTimer = 0;
let pollTimer = 0;

function send(message) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (response) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
        } else {
          resolve(response || { ok: false, error: "No response" });
        }
      });
    } catch (err) {
      resolve({ ok: false, error: String((err && err.message) || err) });
    }
  });
}

function formatNumber(value) {
  return Number(value || 0).toLocaleString();
}

function setHint(text, isError) {
  const hint = $("#hint");
  hint.textContent = text || "";
  hint.classList.toggle("error", Boolean(isError));
  clearTimeout(hintTimer);
  if (text) {
    hintTimer = setTimeout(() => {
      hint.textContent = "";
      hint.classList.remove("error");
    }, 7000);
  }
}

/* --------------------------------------------------------------- settings */

function applySettings(settings) {
  const merged = {
    ...DEFAULT_SETTINGS,
    ...(settings || {}),
    formats: { ...DEFAULT_SETTINGS.formats, ...((settings && settings.formats) || {}) },
  };

  $("#optMedia").checked = merged.downloadMedia !== false;
  $("#optMax").value = String(merged.maxMedia);
  $("#optDelay").value = String(merged.delayMs);
  $("#optDelayLabel").textContent = (merged.delayMs / 1000).toFixed(1) + "s";

  document.querySelectorAll("[data-format]").forEach((input) => {
    input.checked = merged.formats[input.dataset.format] !== false;
  });
}

function readSettings() {
  const formats = { json: false, markdown: false, html: false };
  document.querySelectorAll("[data-format]").forEach((input) => {
    formats[input.dataset.format] = input.checked;
  });

  const maxMedia = Math.max(0, Math.min(5000, Number($("#optMax").value) || 0));
  const delayMs = Math.max(800, Math.min(3000, Number($("#optDelay").value) || 1400));

  if (!formats.json && !formats.markdown && !formats.html) formats.json = true;

  return {
    downloadMedia: $("#optMedia").checked,
    maxMedia,
    delayMs,
    formats,
  };
}

function persistSettings() {
  const settings = readSettings();
  chrome.storage.local.set({ "xbs:settings": settings }).catch(() => {});
}

/* ---------------------------------------------------------------- render */

function render(meta) {
  currentMeta = meta;

  const status = (meta && meta.status) || "idle";
  const running = status === "running" || status === "starting";
  const count = (meta && meta.count) || 0;
  const reason = meta && meta.reason;

  const dot = $("#statusDot");
  dot.className = "dot";

  const statusText = $("#statusText");
  const badge = $("#statusBadge");
  const detail = $("#statusDetail");

  if (status === "starting") {
    statusText.textContent = "Waiting for the bookmarks page";
    dot.classList.add("live");
    badge.hidden = false;
    badge.textContent = "starting";
  } else if (status === "running") {
    statusText.textContent = "Capturing your bookmarks";
    dot.classList.add("live");
    badge.hidden = false;
    badge.textContent = "live";
  } else if (status === "done") {
    const failed = reason === "not-logged-in" || reason === "nothing-loaded" || reason === "error";
    statusText.textContent = count ? "Capture saved" : "Nothing captured";
    dot.classList.add(failed ? "warn" : count ? "done" : "warn");
    badge.hidden = false;
    badge.textContent = count ? "saved" : "empty";
  } else {
    statusText.textContent = "Idle";
    badge.hidden = true;
  }

  if (status === "starting") {
    const age = meta && meta.startedAt ? Date.now() - Date.parse(meta.startedAt) : 0;
    detail.textContent =
      age > 30000
        ? "Still waiting for the bookmarks tab. Check that it is on x.com/i/bookmarks or x.com/i/history, press Stop, then Start again."
        : "The bookmarks tab is loading. Keep it in the foreground.";
  } else if (status === "running") {
    const media = meta.mediaCount ? ` · ${formatNumber(meta.mediaCount)} media files queued` : "";
    detail.textContent = `${formatNumber(count)} captured so far${media}. Keep the tab in the foreground while it scrolls.`;
  } else if (status === "done") {
    if (!count) {
      detail.textContent = `${REASON_TEXT[reason] || "No bookmarks were captured."} Press Start to try again.`;
    } else {
      const files = (meta.exportFiles || []).map((file) => file.split("/").pop());
      const saved = files.length
        ? `Saved ${files.join(", ")} to Downloads/x-bookmarks.`
        : "Saved to Downloads/x-bookmarks.";
      const media = meta.files ? ` ${formatNumber(meta.files)} media files are linked offline.` : "";
      detail.textContent = `${REASON_TEXT[reason] || "Capture finished."} ${saved}${media}`;
    }
  } else {
    detail.textContent =
      "Open your X bookmarks page (Sidebar → Bookmarks, or History → Bookmarks), then press Start. The tab reloads once so nothing at the top is missed.";
  }

  $("#statBookmarks").textContent = formatNumber(count);
  $("#statImages").textContent = formatNumber((meta && meta.images) || 0);
  $("#statVideos").textContent = formatNumber((meta && meta.videos) || 0);

  const startBtn = $("#startBtn");
  startBtn.disabled = running;
  if (!confirmReplace) {
    startBtn.textContent = status === "done" || count ? "Start new capture" : "Start scraping";
  }
  startBtn.hidden = false;

  const continueBtn = $("#continueBtn");
  continueBtn.hidden = !(status === "done" && count > 0);

  $("#stopBtn").hidden = !running;
  $("#stopBtn").disabled = false;

  $("#exportBtn").disabled = !count;
  $("#galleryBtn").disabled = !(meta && (meta.exportFiles || []).some((file) => file.endsWith(".html")));
  $("#clearBtn").disabled = !meta;
}

function resetConfirm() {
  confirmReplace = false;
  clearTimeout(confirmTimer);
  if (!currentMeta) return;
  const status = currentMeta.status;
  const count = currentMeta.count;
  $("#startBtn").textContent =
    status === "done" || count ? "Start new capture" : "Start scraping";
}

async function refresh() {
  const res = await send({ type: "get-status" });
  if (res && res.ok) render(res.meta);
}

/* ---------------------------------------------------------------- actions */

async function startNow(append) {
  const settings = readSettings();
  chrome.storage.local.set({ "xbs:settings": settings }).catch(() => {});

  const startBtn = $("#startBtn");
  startBtn.disabled = true;
  startBtn.textContent = append ? "Continuing…" : "Starting…";

  const res = await send({ type: "start", settings, append: Boolean(append) });
  if (!res || !res.ok) {
    startBtn.disabled = false;
    startBtn.textContent = "Start scraping";
    setHint((res && res.error) || "Could not start the capture.", true);
    return;
  }

  setHint(
    append
      ? "Continuing — the tab reloads once and keeps what was already captured."
      : "Starting — the bookmarks tab reloads once."
  );
  setTimeout(refresh, 400);
}

async function onStartClick() {
  if (confirmReplace) {
    resetConfirm();
    await startNow(false);
    return;
  }

  if (currentMeta && currentMeta.count > 0) {
    confirmReplace = true;
    $("#startBtn").textContent = "Click again to replace current capture";
    clearTimeout(confirmTimer);
    confirmTimer = setTimeout(resetConfirm, 4000);
    return;
  }

  await startNow(false);
}

function bind() {
  $("#startBtn").addEventListener("click", onStartClick);

  $("#continueBtn").addEventListener("click", async () => {
    resetConfirm();
    await startNow(true);
  });

  $("#stopBtn").addEventListener("click", async () => {
    $("#stopBtn").disabled = true;
    const res = await send({ type: "stop" });
    if (!res || !res.ok) {
      setHint((res && res.error) || "Could not stop the capture.", true);
    } else {
      setHint("Stopping — saving what has been captured.");
    }
    setTimeout(refresh, 400);
  });

  $("#exportBtn").addEventListener("click", async () => {
    const button = $("#exportBtn");
    button.disabled = true;
    button.textContent = "Saving…";

    const res = await send({ type: "export" });
    button.textContent = "Save now";
    button.disabled = false;

    if (res && res.ok) {
      setHint(`Saved ${formatNumber(res.count)} bookmarks to Downloads/x-bookmarks.`);
      refresh();
    } else {
      setHint((res && res.error) || "Export failed.", true);
    }
  });

  $("#folderBtn").addEventListener("click", () => {
    chrome.downloads.showDefaultFolder();
  });

  $("#galleryBtn").addEventListener("click", async () => {
    const res = await send({ type: "open-gallery" });
    if (!res || !res.ok) {
      setHint((res && res.error) || "Could not open the gallery.", true);
    }
  });

  $("#diagBtn").addEventListener("click", async () => {
    setHint("Collecting diagnostics…");
    const res = await send({ type: "diagnostics" });
    if (!res || !res.ok || !res.text) {
      setHint((res && res.error) || "Could not collect diagnostics.", true);
      return;
    }

    let copied = false;
    try {
      await navigator.clipboard.writeText(res.text);
      copied = true;
    } catch (_) {
      try {
        const area = document.createElement("textarea");
        area.value = res.text;
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        copied = document.execCommand("copy");
        area.remove();
      } catch (err) {
        copied = false;
      }
    }

    setHint(
      copied
        ? "Diagnostics copied — paste it into the chat."
        : "Clipboard blocked. Open the service worker console instead.",
      !copied
    );
  });

  $("#clearBtn").addEventListener("click", async () => {
    const ok = window.confirm(
      "Delete all captured bookmarks and media records? Files already saved in Downloads are not touched."
    );
    if (!ok) return;

    await send({ type: "clear" });
    resetConfirm();
    setHint("Cleared.");
    refresh();
  });

  $("#optMedia").addEventListener("change", persistSettings);

  $("#optMax").addEventListener("change", () => {
    const input = $("#optMax");
    input.value = String(Math.max(0, Math.min(5000, Number(input.value) || 0)));
    persistSettings();
  });

  $("#optDelay").addEventListener("input", () => {
    $("#optDelayLabel").textContent = (Number($("#optDelay").value) / 1000).toFixed(1) + "s";
  });
  $("#optDelay").addEventListener("change", persistSettings);

  document.querySelectorAll("[data-format]").forEach((input) => {
    input.addEventListener("change", persistSettings);
  });
}

async function init() {
  bind();

  const res = await send({ type: "get-status" });
  if (res && res.ok) {
    applySettings(res.settings);
    render(res.meta);
  } else {
    setHint("Reload the extension in chrome://extensions and try again.", true);
  }

  pollTimer = setInterval(refresh, 1000);
  window.addEventListener("unload", () => clearInterval(pollTimer));
}

document.addEventListener("DOMContentLoaded", init);
