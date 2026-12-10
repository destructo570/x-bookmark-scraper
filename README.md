# X Bookmarks Scraper

A Manifest V3 Chrome extension that opens your X (Twitter) bookmarks, scrolls the
timeline to the very end, and saves everything it finds — every tweet, link,
image and video — into your `Downloads` folder.

It reads the bookmarks data X already sends to your browser (the GraphQL
response), so text, original-size image URLs, the best mp4 video variant, quoted
tweets, link cards and expanded links are captured accurately. A DOM fallback
picks up anything the network tap misses.

## Features

- **Automatic scrolling** — walks the bookmarks timeline until X stops loading
  more, then stops on its own.
- **Complete capture** — author, handle, timestamp, full text (including
  long-form notes), external links, link-card previews, quoted tweets, stats.
- **Media at full quality** — images are requested at `name=large` and videos at
  the highest-bitrate mp4 variant.
- **Offline library** — downloads images and videos (all of them by default) and
  points the HTML gallery and Markdown notes at those local files, so you can
  browse everything without internet.
- **Three exports** — structured JSON, readable Markdown, and a self-contained
  HTML gallery you can open in a browser.
- **Live overlay** — shows progress on the page, with Stop & save and Save now.
- **Resumable and forgiving** — a reload resumes the current run; closing the tab
  saves what was already captured.
- **Local only** — no server, no analytics, no account tokens.

## Install

1. Put this folder somewhere permanent (Chrome keeps loading it from there).
2. Open `chrome://extensions`.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and select this folder (the one containing
   `manifest.json`).
5. Pin the extension to the toolbar.

Requires Chrome 116 or newer (uses `chrome.offscreen` and the MAIN-world content
script).

## Use

1. Log in to X in the same browser profile.
2. Open <https://x.com/i/bookmarks>. On accounts where X renamed Bookmarks to
   History, open <https://x.com/i/history> instead — the extension selects the
   **Bookmarks** tab automatically.
3. Click the extension icon and press **Start scraping**.
4. The bookmarks tab reloads once (so the very first page is captured from the
   top) and starts scrolling. Keep that tab in the foreground — Chrome throttles
   timers in hidden tabs.
5. When it reaches the end, the overlay shows **SAVED** and the files appear in
   `Downloads/x-bookmarks/`.

If a run stops early with "X stopped loading more" — X throttles the timeline
after heavy use — press **Continue capture** in the popup. If the tab is still
on the timeline, the run starts **in place** with no reload: your scroll
position is preserved and it simply keeps scrolling and capturing from where
the page is. Already-captured bookmarks are recognized and skipped at fast
speed if you scrolled back over them, the overlay counter starts from what is
already saved, and nothing is downloaded twice. Each leg rewrites the export
with the combined set. Repeat until you have everything.

Saving is automatic: the JSON, Markdown and HTML files are written as soon as
the capture finishes (including when you press **Stop & save**). **Save now** is
optional — it only takes an extra snapshot while the run is still going.

The popup shows live counts, lets you stop early, save a snapshot, open the
saved HTML gallery, open the downloads folder, or clear the captured data.
Settings are remembered for the next run.

### View everything offline

Media downloading is on by default and has **no file cap**, so every image and
video linked from a captured tweet is saved under
`Downloads/x-bookmarks/media/<date>/`. Quoted-tweet media is saved too.

Open `Downloads/x-bookmarks/<date>/bookmarks-*.html` directly from your file
manager. The gallery references the downloaded files with relative paths
(`../media/...`), so it renders images and plays videos with no internet
connection. Keep the `x-bookmarks` folder structure intact if you move it.

If a file failed to download or you deleted it, the gallery falls back to the
X-hosted URL, so it still works while you are online. The Markdown export uses
the same local paths, and the JSON `downloads` map lists every local file.

## What gets written

```
Downloads/
└── x-bookmarks/
    ├── 2026-12-10/
    │   ├── bookmarks-2026-12-10_11-54.json
    │   ├── bookmarks-2026-12-10_11-54.md
    │   └── bookmarks-2026-12-10_11-54.html
    └── media/
        └── 2026-12-10/
            ├── ada-1001-1.jpg
            ├── ada-1001-2.jpg
            └── alan-1002-v1.mp4
```

The JSON is the source of truth:

```json
{
  "source": "X Bookmarks Scraper",
  "formatVersion": 2,
  "capturedAt": "2026-12-10T06:29:11.080Z",
  "runStartedAt": "2026-12-10T06:29:08.432Z",
  "runEndedAt": "2026-12-10T06:29:11.080Z",
  "stopReason": "end",
  "count": 8,
  "stats": { "images": 4, "videos": 1, "links": 9, "mediaFiles": 5 },
  "downloads": {
    "https://pbs.twimg.com/media/AAA.jpg?name=large": "x-bookmarks/media/2026-12-10/ada-1001-1.jpg",
    "https://video.twimg.com/high.mp4": "x-bookmarks/media/2026-12-10/alan-1002-v1.mp4"
  },
  "items": [
    {
      "id": "1001",
      "url": "https://x.com/ada/status/1001",
      "author": { "name": "Ada Lovelace", "handle": "ada", "verified": true },
      "postedAt": "2024-10-10T20:19:24.000Z",
      "text": "full tweet text",
      "lang": "en",
      "links": ["https://example.com/api"],
      "images": ["https://pbs.twimg.com/media/AAA.jpg?name=large"],
      "videos": [
        {
          "url": "https://video.twimg.com/high.mp4",
          "type": "video",
          "bitrate": 2176000,
          "poster": "https://pbs.twimg.com/media/VID.jpg?name=large"
        }
      ],
      "card": { "url": "...", "title": "...", "description": "...", "domain": "...", "image": "..." },
      "quoted": { "id": "...", "url": "...", "author": {}, "text": "...", "images": [], "videos": [] },
      "stats": { "replies": 1, "reposts": 2, "likes": 3, "bookmarks": null, "views": 100 }
    }
  ]
}
```

`downloads` maps each media URL to the file saved in `Downloads`. Paths are
relative to the Downloads folder; the HTML and Markdown exports convert them to
paths relative to the export file.

`stopReason` is one of `end`, `no-more-content`, `stopped`, `time-limit`,
`tab-closed`, `left-page`, `not-logged-in`, `nothing-loaded`, `error`.

## Settings

| Setting | Default | Notes |
| --- | --- | --- |
| Download media files | on | Saves images/videos under `Downloads/x-bookmarks/media/<date>/`. |
| Max media files | 0 (all) | Per run. Set a number if you want to limit disk usage; videos can be large. |
| Scroll wait | 1.4 s | Delay between scrolls. Longer is gentler on rate limits. |
| Save as | JSON + Markdown + HTML | At least one format is always kept. |

Media that is already downloaded is remembered across runs, so re-running does
not download the same file twice. Use **Clear data** to forget that history.

## How it works

```
X bookmarks / History page
  ├── src/inject.js   (MAIN world, document_start)
  │     patches fetch/XHR, reads the Bookmarks GraphQL responses,
  │     parses them with src/parse.js → window.postMessage
  ├── src/content.js  (isolated world, document_start)
  │     merges API + DOM data, auto-scrolls, shows the overlay,
  │     streams batches to the service worker
  └── src/background.js (service worker)
        persists batches in chrome.storage.local, queues media downloads,
        writes JSON/Markdown/HTML via src/offscreen.js and chrome.downloads
```

Stopping rules:

- X shows an end-of-timeline message ("You're all caught up").
- Three consecutive scrolls (≈25 s) produce no new tweets and no page growth.
- The run reaches the 60-minute safety cap.
- The tab is closed or navigated away from `/i/bookmarks` or `/i/history`.
- On the History page, the **Bookmarks** tab is selected automatically; the
  Likes, Videos and Articles tabs are never scraped.

The capture is deliberately sequential and fairly slow. X rate-limits aggressive
scraping, so the default 1.4 s pause (plus jitter and a wait for content to
settle) is intentional. Increase it for very large accounts.

It is also layout-agnostic: the page counts as loaded as soon as the timeline
markup **or** the first bookmarks API response appears, and the scraper scrolls
whichever container actually scrolls — the window or an inner panel.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| The tab reloads and nothing happens | Make sure you are logged in and the URL is `x.com/i/bookmarks` (or `x.com/i/history` with the Bookmarks tab); press Start again. |
| Popup says "X asked for a sign-in" but you are logged in | Reload the extension in `chrome://extensions` (needed after updating these files), confirm the x.com tab is in the same Chrome profile, open `x.com/i/bookmarks` or `x.com/i/history`, then press Start. |
| Pressing Start seems to do nothing | Keep the x.com tab focused: it should reload once and show the progress overlay in the bottom-right. If it does not, reload the extension and check for errors on `chrome://extensions`. |
| Stops immediately with "Nothing loaded" | X may have shown a login wall or a network error. Reload X and retry. |
| Stuck on "Loading your bookmarks…" | Reload the extension in `chrome://extensions` (layout detection was updated for the History page). The run now starts anyway after ~15 s and captures whatever is visible. |
| Still not working | In the popup, click **Copy diagnostics** and paste the text into the chat — it includes the run state, the page URL, how many bookmarks and network responses were seen, and the tab layout, which pinpoints the problem. |
| Still not working | In the popup, click **Copy diagnostics** and paste the text into the chat — it includes the run state, the page URL, how many bookmarks and network responses were seen, and the tab layout, which pinpoints the problem. |
| It stops before the end | X paused loading. Raise the scroll wait, or press Start again (previous data is replaced, files already in Downloads are kept). |
| No media files | Check **Download media files**; the JSON still contains every URL even if the files were not downloaded. |
| Large export running low on disk | Set **Max media files** to a smaller number before starting. |
| Videos are missing | Some posts only expose HLS (`.m3u8`), which cannot be downloaded as a file; the JSON records the stream URL. Tweets captured from the History page are resolved through X's public embed API so their mp4s are still found — deleted or protected posts are skipped. |
| Offline gallery shows broken images | Keep the `x-bookmarks` folder layout intact. If media was deleted, the gallery falls back to the remote URL when online. |
| Overlay covers part of the page | Stop or close it with the × after saving. |
| "This extension may have been corrupted" | Reload it from `chrome://extensions` after updating files. |

## Notes and limitations

- Media downloads start as soon as each batch of bookmarks arrives. On a large
  account they can still be finishing when the run ends; they continue in the
  background and the offline gallery picks them up when you reload it.
- With **Max media files** set to `0` (the default), every linked image and video
  is downloaded. Video collections can add up to many gigabytes; set a cap if
  disk space matters.
- In 2026 X renamed the Bookmarks item to **History** on some accounts. History
  holds Bookmarks, Likes, Videos and Articles tabs. The extension understands
  both `x.com/i/bookmarks` and `x.com/i/history`, and always selects the
  **Bookmarks** tab before capturing.
- X changes its API and DOM regularly. The parser is built around the current
  `Bookmarks` GraphQL response with a DOM fallback, but a major X change may
  require updating `src/parse.js` or `src/content.js`.
- The extension captures the **bookmarks** timeline only, not likes or lists.
- Files are saved through Chrome's downloads system, so the usual Downloads
  settings apply. The extension has no access to pages other than `x.com` and
  `twitter.com`.
- Media filenames are derived from the author handle and tweet id, which keeps
  them stable and readable; files are de-duplicated by URL, not by name.
- This is a personal-use tool. Respect X's terms and rate limits; do not use it
  to mass-harvest other people's content.

## Development

The pure parsing and export logic is unit-tested, and the service worker has an
integration test with a mocked `chrome.*` API:

```bash
node test/parse.test.js
node test/export.test.js
node test/syndication.test.mjs
node test/background.test.mjs
```

The pipeline was also verified end-to-end in headless Chromium against a
synthetic bookmarks page: the injected network tap, DOM fallback, auto-scroll,
storage batches, overlay and file exports all run through the real extension
APIs.

### Layout

```
manifest.json
icons/                  16/32/48/128 px icons
src/
  inject.js             MAIN-world fetch/XHR tap
  parse.js              GraphQL → tweet objects (UMD, unit-testable)
  content.js            scroll loop, DOM fallback, overlay, batches
  background.js         run state, storage, media downloads, exports
  export.js             JSON / Markdown / HTML builders
  offscreen.html/js     blob-URL file writer for large exports
  popup.html/css/js     toolbar UI
test/
  parse.test.js
  export.test.js
  background.test.mjs
```

## Privacy

Everything happens in your browser. Captured data is stored in
`chrome.storage.local` until you export or clear it, and exported files go only
to your Downloads folder. The extension contacts no server of its own.
