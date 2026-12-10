"use strict";

const assert = require("node:assert/strict");
const { extractTweetResults, mapTweet, upgradeImageUrl, isExternalUrl } = require("../src/parse.js");

function user(name, handle, verified) {
  return {
    __typename: "User",
    rest_id: "u-" + handle,
    is_blue_verified: Boolean(verified),
    core: { name: name, screen_name: handle },
    legacy: { name: name, screen_name: handle },
  };
}

function tweet(id, author, legacy, extra) {
  return Object.assign(
    {
      __typename: "Tweet",
      rest_id: id,
      core: { user_results: { result: user(author.name, author.handle, author.verified) } },
      legacy: Object.assign(
        {
          created_at: "Wed Oct 10 20:19:24 +0000 2018",
          full_text: "text " + id,
          lang: "en",
          reply_count: 1,
          retweet_count: 2,
          favorite_count: 3,
        },
        legacy
      ),
    },
    extra || {}
  );
}

function entry(tw) {
  return {
    entryId: "tweet-" + tw.rest_id,
    content: {
      entryType: "TimelineTimelineItem",
      itemType: "TimelineTweet",
      itemContent: {
        itemType: "TimelineTweet",
        tweet_results: { result: tw },
      },
    },
  };
}

const quoted = tweet("9000", { name: "Grace Hopper", handle: "grace" }, {
  full_text: "quoted tweet body",
  extended_entities: {
    media: [{ type: "photo", media_url_https: "https://pbs.twimg.com/media/QUOTED.jpg" }],
  },
});

const first = tweet(
  "1001",
  { name: "Ada Lovelace", handle: "ada", verified: true },
  {
    full_text: "A great thread https://t.co/abc",
    entities: {
      urls: [
        { url: "https://t.co/abc", expanded_url: "https://example.com/thread" },
        { url: "https://t.co/self", expanded_url: "https://x.com/ada/status/1001" },
      ],
    },
    extended_entities: {
      media: [{ type: "photo", media_url_https: "https://pbs.twimg.com/media/AAA.jpg" }],
    },
  }
);

const second = tweet(
  "1002",
  { name: "Alan Turing", handle: "alan" },
  {
    full_text: "Watch this",
    extended_entities: {
      media: [
        {
          type: "video",
          media_url_https: "https://pbs.twimg.com/media/VID.jpg",
          video_info: {
            variants: [
              { content_type: "application/x-mpegURL", url: "https://video.twimg.com/x.m3u8" },
              { content_type: "video/mp4", bitrate: 256000, url: "https://video.twimg.com/low.mp4" },
              { content_type: "video/mp4", bitrate: 2176000, url: "https://video.twimg.com/high.mp4" },
            ],
          },
        },
        {
          type: "animated_gif",
          media_url_https: "https://pbs.twimg.com/media/GIF.jpg",
          video_info: {
            variants: [{ content_type: "video/mp4", url: "https://video.twimg.com/gif.mp4" }],
          },
        },
      ],
    },
    quoted_status_result: {
      result: { __typename: "TweetWithVisibilityResults", tweet: quoted },
    },
  },
  {
    card: {
      legacy: {
        binding_values: [
          { key: "card_url", value: { string_value: "https://example.com/article" } },
          { key: "title", value: { string_value: "An article" } },
          { key: "domain", value: { string_value: "example.com" } },
        ],
      },
    },
  }
);

const payload = {
  data: {
    bookmark_timeline_v2: {
      timeline: {
        instructions: [
          {
            type: "TimelineAddEntries",
            entries: [
              entry(first),
              entry(second),
              // same tweet again, e.g. pinned entry + AddEntries
              entry(first),
              {
                entryId: "cursor-bottom-1",
                content: { entryType: "TimelineTimelineCursor", value: "abc" },
              },
            ],
          },
        ],
      },
    },
  },
};

const results = extractTweetResults(payload);
assert.equal(results.length, 2, "quoted tweets and cursors are not treated as bookmarks");

const t1 = mapTweet(results[0]);
assert.equal(t1.id, "1001");
assert.equal(t1.author.name, "Ada Lovelace");
assert.equal(t1.author.handle, "ada");
assert.equal(t1.author.verified, true);
assert.equal(t1.postedAt, "2018-10-10T20:19:24.000Z");
assert.deepEqual(t1.links, ["https://example.com/thread"], "self status links are dropped");
assert.equal(t1.images.length, 1);
assert.match(t1.images[0], /name=large/, "image URL is upgraded to large");
assert.equal(t1.quoted, null);
assert.equal(t1.url, "https://x.com/ada/status/1001");

const t2 = mapTweet(results[1]);
assert.equal(t2.id, "1002");
assert.equal(t2.videos.length, 2);
assert.equal(t2.videos[0].url, "https://video.twimg.com/high.mp4", "highest bitrate mp4 wins");
assert.equal(t2.videos[1].type, "animated_gif");
assert.ok(t2.links.includes("https://example.com/article"), "card URL is added to links");
assert.equal(t2.card.title, "An article");
assert.equal(t2.card.domain, "example.com");
assert.ok(t2.quoted, "quoted tweet is attached");
assert.equal(t2.quoted.id, "9000");
assert.equal(t2.quoted.author.handle, "grace");
assert.equal(t2.quoted.text, "quoted tweet body");
assert.equal(t2.quoted.images.length, 1);

// Wrapper type for age-restricted / visibility-limited tweets.
const wrapped = mapTweet({
  __typename: "TweetWithVisibilityResults",
  tweet: first,
});
assert.equal(wrapped.id, "1001");

// Long-form note tweets win over the truncated legacy text.
const long = mapTweet(
  tweet("1003", { name: "Long", handle: "long" }, { full_text: "truncated…" }, {
    note_tweet: {
      note_tweet_results: {
        result: {
          text: "the full long form text",
          entity_set: {
            urls: [{ url: "https://t.co/long", expanded_url: "https://example.com/long" }],
          },
        },
      },
    },
  })
);
assert.equal(long.text, "the full long form text");
assert.deepEqual(long.links, ["https://example.com/long"]);
assert.equal(long.stats.likes, 3);

assert.equal(upgradeImageUrl("https://pbs.twimg.com/media/X.png?name=small"), "https://pbs.twimg.com/media/X.png?name=large");
assert.equal(isExternalUrl("https://example.com/x"), true);
assert.equal(isExternalUrl("https://x.com/a/status/1"), false);
assert.equal(isExternalUrl("https://t.co/abc"), false);

console.log("parse tests passed");
