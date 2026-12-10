/*
 * Offscreen document. A service worker cannot create blob URLs, so the export
 * text is turned into a blob here and handed to the downloads API. This avoids
 * data-URL size limits for large bookmark exports.
 *
 * The file is only reported as saved once the download reaches the "complete"
 * state; the service worker can then fall back to a data URL on failure.
 */
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target !== "offscreen") return;
  if (message.type !== "save-text") return;

  saveText(message)
    .then(sendResponse)
    .catch((err) => {
      sendResponse({ ok: false, error: String((err && err.message) || err) });
    });

  return true;
});

async function saveText(message) {
  const blob = new Blob([message.text], {
    type: `${message.mime || "text/plain"};charset=utf-8`,
  });
  const objectUrl = URL.createObjectURL(blob);

  let downloadId;
  try {
    downloadId = await chrome.downloads.download({
      url: objectUrl,
      filename: message.filename,
      conflictAction: "uniquify",
      saveAs: false,
    });
  } catch (err) {
    URL.revokeObjectURL(objectUrl);
    return { ok: false, error: String((err && err.message) || err) };
  }

  const result = await waitForDownload(downloadId, 45000);
  URL.revokeObjectURL(objectUrl);
  return result;
}

function waitForDownload(downloadId, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let timer;

    const finish = (value) => {
      if (settled) return;
      settled = true;
      chrome.downloads.onChanged.removeListener(onChanged);
      clearTimeout(timer);
      resolve(value);
    };

    const onChanged = (delta) => {
      if (delta.id !== downloadId || !delta.state) return;
      if (delta.state.current === "complete") {
        finish({ ok: true, downloadId });
      } else if (delta.state.current === "interrupted") {
        finish({
          ok: false,
          error: (delta.error && delta.error.current) || "download interrupted",
        });
      }
    };

    timer = setTimeout(() => {
      finish({ ok: false, error: "download timed out" });
    }, timeoutMs);

    chrome.downloads.onChanged.addListener(onChanged);

    // The download may already have finished before the listener was attached.
    chrome.downloads.search({ id: downloadId }, (items) => {
      const item = items && items[0];
      if (!item) return;
      if (item.state === "complete") finish({ ok: true, downloadId });
      else if (item.state === "interrupted") {
        finish({ ok: false, error: item.error || "download interrupted" });
      }
    });
  });
}
