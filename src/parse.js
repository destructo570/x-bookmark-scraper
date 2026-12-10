/*
 * Pure parsing helpers for X (Twitter) GraphQL responses.
 *
 * Loaded twice:
 *  - as a MAIN-world content script (exports window.XbsParse) so inject.js can
 *    turn network responses into plain tweet objects.
 *  - as a CommonJS module in Node for unit tests.
 */
(function (root, factory) {
  "use strict";
  var api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    try {
      Object.defineProperty(root, "XbsParse", { value: api, configurable: true });
    } catch (_) {
      root.XbsParse = api;
    }
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var STATUS_URL =
    /^https?:\/\/(?:www\.)?(?:x|twitter)\.com\/(?:[^/]+\/status\/\d+|i\/web\/status\/\d+)/i;
  var X_HOST = /^https?:\/\/(?:www\.)?(?:x|twitter)\.com(?:\/|$)/i;
  var TCO = /^https?:\/\/t\.co\//i;
  var TWIMG = /^https?:\/\/(?:pbs|video)\.twimg\.com\//i;

  function unwrap(result) {
    if (!result || typeof result !== "object") return null;
    if (result.__typename === "TweetWithVisibilityResults" && result.tweet) {
      return result.tweet;
    }
    if (result.tweet && result.tweet.rest_id) return result.tweet;
    return result;
  }

  function userInfo(result) {
    var u = result || {};
    var legacy = u.legacy || {};
    var core = u.core || {};
    return {
      name: core.name || legacy.name || "",
      handle: core.screen_name || legacy.screen_name || "",
      verified: Boolean(u.is_blue_verified || legacy.verified),
    };
  }

  function upgradeImageUrl(raw) {
    if (!raw) return null;
    try {
      var url = new URL(raw);
      url.searchParams.set("name", "large");
      return url.toString();
    } catch (_) {
      return raw;
    }
  }

  function numberOrNull(value) {
    if (value === null || value === undefined || value === "") return null;
    var n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  function toIso(value) {
    if (!value) return null;
    var d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }

  function mapMedia(mediaList) {
    var images = [];
    var videos = [];
    var media = Array.isArray(mediaList) ? mediaList : [];

    for (var i = 0; i < media.length; i += 1) {
      var m = media[i];
      if (!m || !m.media_url_https) continue;

      if (m.type === "photo") {
        var imageUrl = upgradeImageUrl(m.media_url_https);
        if (imageUrl && images.indexOf(imageUrl) === -1) images.push(imageUrl);
        continue;
      }

      if (m.type !== "video" && m.type !== "animated_gif") continue;

      var variants = Array.isArray(m.video_info && m.video_info.variants)
        ? m.video_info.variants
        : [];
      var mp4s = variants.filter(function (v) {
        return v && v.url && (v.content_type === "video/mp4" || /\.mp4($|\?)/i.test(v.url));
      });
      mp4s.sort(function (a, b) {
        return (b.bitrate || 0) - (a.bitrate || 0);
      });
      var best = mp4s[0] || variants.find(function (v) { return v && v.url; });
      if (!best) continue;

      if (
        !videos.some(function (v) {
          return v.url === best.url;
        })
      ) {
        videos.push({
          url: best.url,
          type: m.type,
          bitrate: best.bitrate || 0,
          poster: upgradeImageUrl(m.media_url_https),
        });
      }
    }

    return { images: images, videos: videos };
  }

  function collectLinks(legacy, note) {
    var urls = [].concat(
      Array.isArray(legacy && legacy.entities && legacy.entities.urls)
        ? legacy.entities.urls
        : [],
      Array.isArray(note && note.entity_set && note.entity_set.urls)
        ? note.entity_set.urls
        : []
    );
    var links = [];

    for (var i = 0; i < urls.length; i += 1) {
      var entry = urls[i];
      var url = entry && (entry.expanded_url || entry.url);
      if (!url || typeof url !== "string") continue;
      if (!/^https?:\/\//i.test(url)) continue;
      if (TCO.test(url) || TWIMG.test(url) || STATUS_URL.test(url)) continue;
      if (links.indexOf(url) === -1) links.push(url);
    }
    return links;
  }

  function mapCard(card) {
    if (!card || typeof card !== "object") return null;
    var bindings =
      (card.legacy && card.legacy.binding_values) || card.binding_values || null;
    if (!Array.isArray(bindings)) return null;

    var values = {};
    for (var i = 0; i < bindings.length; i += 1) {
      var binding = bindings[i];
      if (!binding || !binding.key) continue;
      var value = binding.value || {};
      var text =
        value.string_value !== undefined && value.string_value !== null
          ? value.string_value
          : value.image_value && value.image_value.url
          ? value.image_value.url
          : value.user_value && value.user_value.name
          ? value.user_value.name
          : null;
      if (text !== null) values[binding.key] = text;
    }

    var url = values.card_url || null;
    var title = values.title || null;
    if (!url && !title) return null;

    return {
      url: url,
      title: title,
      description: values.description || null,
      domain: values.domain || null,
      image:
        values.thumbnail_image_original ||
        values.thumbnail_image_large ||
        values.summary_photo_image_large ||
        values.photo_image_full_size_large ||
        null,
    };
  }

  function mapQuoted(result) {
    var tw = unwrap(result);
    if (!tw || !tw.rest_id) return null;

    var legacy = tw.legacy || {};
    var author = userInfo(tw.core && tw.core.user_results && tw.core.user_results.result);
    var note = tw.note_tweet && tw.note_tweet.note_tweet_results && tw.note_tweet.note_tweet_results.result;
    var media = mapMedia(
      (legacy.extended_entities && legacy.extended_entities.media) ||
        (legacy.entities && legacy.entities.media) ||
        []
    );

    return {
      id: String(tw.rest_id),
      url: author.handle
        ? "https://x.com/" + author.handle + "/status/" + tw.rest_id
        : "https://x.com/i/web/status/" + tw.rest_id,
      author: author,
      text: (note && note.text) || legacy.full_text || "",
      images: media.images,
      videos: media.videos,
    };
  }

  function mapTweet(raw) {
    var tw = unwrap(raw);
    if (!tw || !tw.rest_id) return null;

    var legacy = tw.legacy || {};
    var note =
      tw.note_tweet && tw.note_tweet.note_tweet_results && tw.note_tweet.note_tweet_results.result;
    var author = userInfo(tw.core && tw.core.user_results && tw.core.user_results.result);
    var media = mapMedia(
      (legacy.extended_entities && legacy.extended_entities.media) ||
        (legacy.entities && legacy.entities.media) ||
        (tw.extended_entities && tw.extended_entities.media) ||
        []
    );
    var links = collectLinks(legacy, note);
    var card = mapCard(tw.card);

    if (card && card.url && links.indexOf(card.url) === -1) {
      links.push(card.url);
    }

    var id = String(tw.rest_id);
    return {
      id: id,
      url: author.handle
        ? "https://x.com/" + author.handle + "/status/" + id
        : "https://x.com/i/web/status/" + id,
      author: author,
      postedAt: toIso(legacy.created_at),
      text: (note && note.text) || legacy.full_text || "",
      lang: legacy.lang || null,
      links: links,
      images: media.images,
      videos: media.videos,
      card: card,
      quoted: mapQuoted(legacy.quoted_status_result && legacy.quoted_status_result.result),
      stats: {
        replies: numberOrNull(legacy.reply_count),
        reposts: numberOrNull(legacy.retweet_count),
        likes: numberOrNull(legacy.favorite_count),
        bookmarks: numberOrNull(legacy.bookmark_count),
        views: numberOrNull(tw.views && tw.views.count),
      },
    };
  }

  /*
   * Walks a GraphQL payload and returns every tweet that appears as a timeline
   * entry (bookmarks, pinned entry, module item). Quotes nested inside a tweet
   * are intentionally not returned as separate entries.
   */
  function extractTweetResults(json) {
    var tweets = [];
    var seen = new Set();

    function addResult(result) {
      var tw = unwrap(result);
      if (!tw || !tw.rest_id) return;
      if (!tw.legacy && !tw.note_tweet) return;
      var id = String(tw.rest_id);
      if (seen.has(id)) return;
      seen.add(id);
      tweets.push(tw);
    }

    function scanContent(content) {
      if (!content || typeof content !== "object") return;
      if (content.itemContent) scanContent(content.itemContent);
      if (content.tweet_results) addResult(content.tweet_results.result);
      if (Array.isArray(content.items)) {
        for (var i = 0; i < content.items.length; i += 1) {
          var item = content.items[i];
          if (item && item.item && item.item.itemContent) {
            scanContent(item.item.itemContent);
          } else {
            scanContent(item);
          }
        }
      }
    }

    function walk(node) {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (var i = 0; i < node.length; i += 1) walk(node[i]);
        return;
      }
      if (typeof node.entryId === "string" && node.content) {
        scanContent(node.content);
      } else if (node.__typename === "TimelineTimelineItem" && node.itemContent) {
        scanContent(node.itemContent);
      }
      for (var key in node) {
        if (!Object.prototype.hasOwnProperty.call(node, key)) continue;
        var value = node[key];
        if (value && typeof value === "object") walk(value);
      }
    }

    walk(json);
    return tweets;
  }

  function isExternalUrl(url) {
    if (!url || !/^https?:\/\//i.test(url)) return false;
    return !(X_HOST.test(url) || TCO.test(url) || TWIMG.test(url));
  }

  return {
    extractTweetResults: extractTweetResults,
    mapTweet: mapTweet,
    upgradeImageUrl: upgradeImageUrl,
    isExternalUrl: isExternalUrl,
  };
});
