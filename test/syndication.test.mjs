/*
 * Unit tests for the syndication fallback. The fixture mirrors a real
 * cdn.syndication.twimg.com/tweet-result response (video + photo post).
 */
import assert from "node:assert/strict";
import { syndicationToken, syndicationUrl, mapSyndication } from "../src/syndication.js";

// Verified against the live API for tweet id 2126682751055315267.
assert.equal(syndicationToken("2126682751055315267"), "LTk2Mjk2NDQ3NQ==");
assert.equal(syndicationToken("20"), "NTM5Mw==");
assert.equal(
  syndicationUrl("20"),
  "https://cdn.syndication.twimg.com/tweet-result?id=20&lang=en&token=NTM5Mw%3D%3D"
);

const fixture = {
  __typename: "Tweet",
  favorite_count: 196,
  lang: "zh",
  created_at: "2026-11-28T14:20:54.000Z",
  id_str: "2126682751055315267",
  text: "Sooty 1.7.0 released",
  user: {
    id_str: "833506717820284928",
    name: "Erian",
    screen_name: "oopserian",
    is_blue_verified: true,
  },
  mediaDetails: [
    {
      type: "photo",
      media_url_https: "https://pbs.twimg.com/media/HYN-U3_bMAAUWz3.jpg",
    },
    {
      type: "video",
      media_url_https: "https://pbs.twimg.com/amplify_video_thumb/2126682379997917184/img/JA8r0dBNqKeDufUi.jpg",
      video_info: {
        variants: [
          {
            content_type: "application/x-mpegURL",
            url: "https://video.twimg.com/amplify_video/1/pl/abc.m3u8",
          },
          { content_type: "video/mp4", bitrate: 256000, url: "https://video.twimg.com/low.mp4" },
          { content_type: "video/mp4", bitrate: 2176000, url: "https://video.twimg.com/high.mp4" },
          { content_type: "video/mp4", bitrate: 10368000, url: "https://video.twimg.com/best.mp4" },
        ],
      },
    },
  ],
};

const domItem = {
  id: "2126682751055315267",
  url: "https://x.com/oopserian/status/2126682751055315267",
  author: { name: "", handle: "oopserian" },
  postedAt: null,
  text: "dom text",
  links: [],
  images: [
    "https://pbs.twimg.com/amplify_video_thumb/2126682379997917184/img/JA8r0dBNqKeDufUi.jpg?name=large",
  ],
  videos: [],
  needsVideo: true,
};

const merged = mapSyndication(fixture, domItem);

assert.equal(merged.id, "2126682751055315267");
assert.equal(merged.author.name, "Erian");
assert.equal(merged.author.handle, "oopserian");
assert.equal(merged.author.verified, true);
assert.equal(merged.postedAt, "2026-11-28T14:20:54.000Z");
assert.equal(merged.text, "Sooty 1.7.0 released");
assert.equal(merged.videos.length, 1, "one video resolved");
assert.equal(merged.videos[0].url, "https://video.twimg.com/best.mp4", "highest bitrate mp4 wins");
assert.equal(merged.videos[0].bitrate, 10368000);
assert.match(merged.videos[0].poster, /amplify_video_thumb/);

// Existing images are kept and the syndication photo is added, normalized.
assert.equal(merged.images.length, 2);
assert.ok(
  merged.images.includes("https://pbs.twimg.com/media/HYN-U3_bMAAUWz3.jpg?name=large"),
  "photo upgraded to name=large"
);

// Deleted/unavailable tweets return {} — must not break anything.
assert.equal(mapSyndication({}, domItem).videos.length, 0);

// Old responses with only the top-level video object still work.
const legacy = {
  __typename: "Tweet",
  created_at: "2024-01-01T00:00:00.000Z",
  text: "legacy",
  user: { screen_name: "legacy_user", name: "Legacy" },
  video: {
    poster: "https://pbs.twimg.com/ext_tw_video_thumb/1/img/p.jpg",
    variants: [
      { type: "application/x-mpegURL", src: "https://video.twimg.com/legacy.m3u8" },
      { type: "video/mp4", src: "https://video.twimg.com/legacy.mp4" },
    ],
  },
};
const legacyMerged = mapSyndication(legacy, { id: "999", author: {}, images: [], videos: [] });
assert.equal(legacyMerged.videos[0].url, "https://video.twimg.com/legacy.mp4");
assert.equal(legacyMerged.author.handle, "legacy_user");

console.log("syndication tests passed");
