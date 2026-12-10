"use strict";

const assert = require("node:assert/strict");

(async () => {
  const { buildJson, buildMarkdown, buildHtml, fileStamp, localDateFolder } = await import(
    "../src/export.js"
  );

  const payload = {
    source: "X Bookmarks Scraper",
    formatVersion: 2,
    capturedAt: "2026-12-10T10:00:00.000Z",
    runStartedAt: "2026-12-10T09:58:00.000Z",
    runEndedAt: "2026-12-10T10:00:00.000Z",
    stopReason: "end",
    count: 1,
    stats: { images: 1, videos: 1, links: 1 },
    items: [
      {
        id: "1001",
        url: "https://x.com/ada/status/1001",
        author: { name: "Ada <Lovelace>", handle: "ada", verified: true },
        postedAt: "2018-10-10T20:19:24.000Z",
        text: 'Line one\nLine "two" & <three>',
        lang: "en",
        links: ["https://example.com/thread?a=1&b=2"],
        images: ["https://pbs.twimg.com/media/AAA.jpg?name=large"],
        videos: [
          {
            url: "https://video.twimg.com/high.mp4",
            type: "video",
            bitrate: 2176000,
            poster: "https://pbs.twimg.com/media/VID.jpg?name=large",
          },
        ],
        card: {
          url: "https://example.com/article",
          title: "An article",
          description: "A description",
          domain: "example.com",
          image: null,
        },
        quoted: {
          id: "9000",
          url: "https://x.com/grace/status/9000",
          author: { name: "Grace Hopper", handle: "grace" },
          text: "quoted tweet body",
          images: [],
          videos: [],
        },
        stats: { replies: 1, reposts: 2, likes: 3, bookmarks: null, views: 100 },
      },
    ],
  };

  const dateFolder = localDateFolder(payload.runStartedAt);
  const imageUrl = "https://pbs.twimg.com/media/AAA.jpg?name=large";
  const videoUrl = "https://video.twimg.com/high.mp4";
  payload.downloads = {
    [imageUrl]: `x-bookmarks/media/${dateFolder}/ada-1001-1.jpg`,
    [videoUrl]: `x-bookmarks/media/${dateFolder}/ada-1001-v1.mp4`,
  };
  payload.stats.mediaFiles = 2;

  const json = JSON.parse(buildJson(payload));
  assert.equal(json.items[0].id, "1001");
  assert.equal(json.downloads[imageUrl], `x-bookmarks/media/${dateFolder}/ada-1001-1.jpg`);

  const markdown = buildMarkdown(payload);
  assert.match(markdown, /^# X Bookmarks — 1 saved/);
  assert.match(markdown, /@ada/);
  assert.match(markdown, /> Line one/);
  assert.match(markdown, /\[Open on X\]\(https:\/\/x\.com\/ada\/status\/1001\)/);
  assert.ok(
    markdown.includes(`![image 1](../media/${dateFolder}/ada-1001-1.jpg)`),
    "markdown points at the downloaded file"
  );
  assert.ok(
    markdown.includes(`[Video 1](../media/${dateFolder}/ada-1001-v1.mp4)`),
    "markdown points at the downloaded video"
  );

  const html = buildHtml(payload);
  assert.match(html, /<!doctype html>/);
  assert.match(html, /@ada/);
  assert.ok(html.includes("Ada &lt;Lovelace&gt;"), "HTML escapes author name");
  assert.ok(html.includes("https://example.com/thread?a=1&amp;b=2"), "HTML escapes URLs");
  assert.ok(html.includes("<video"), "HTML embeds videos");
  assert.ok(
    html.includes(`src="../media/${dateFolder}/ada-1001-1.jpg"`),
    "HTML points at the downloaded image"
  );
  assert.ok(
    html.includes(`src="../media/${dateFolder}/ada-1001-v1.mp4"`),
    "HTML points at the downloaded video"
  );
  assert.ok(html.includes('data-remote="https://pbs.twimg.com/media/AAA.jpg?name=large"'));
  assert.ok(html.includes("media files saved locally"));
  assert.ok(html.includes("data-remote"), "offline fallback script is present");

  assert.match(fileStamp("2026-12-10T09:58:00.000Z"), /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}$/);
  assert.match(localDateFolder("2026-12-10T09:58:00.000Z"), /^\d{4}-\d{2}-\d{2}$/);

  console.log("export tests passed");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
