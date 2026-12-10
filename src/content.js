/*
 * Content script (isolated world).
 *
 * Collects tweets forwarded by inject.js, enriches them from the DOM as a
 * fallback, auto-scrolls the bookmarks timeline, streams batches to the service
 * worker and renders a small progress overlay.
 */
(function () {
  "use strict";

  if (window.__xbsContentLoaded) return;
  window.__xbsContentLoaded = true;

  var MAX_RUNTIME_MS = 60 * 60 * 1000;
  var DEFAULT_DELAY = 1400;
  var STAGNANT_LIMIT = 5;
  var FLUSH_BATCH_SIZE = 100;

  /* X's timeline markup differs between the classic bookmarks page and the
   * newer History page, so every DOM probe uses a broad selector list and the
   * network capture alone is enough to consider the timeline "loaded". */
  var TIMELINE_READY_SELECTOR =
    '[data-testid="cellInnerDiv"], article[data-testid="tweet"], article[role="article"]';
  var ARTICLE_SELECTOR = 'article[data-testid="tweet"], article[role="article"]';
  var TWIMG_MEDIA =
    /twimg\.com\/(media|ext_tw_video_thumb|amplify_video_thumb)\//i;

  var state = {
    running: false,
    aborted: false,
    items: new Map(),
    dirty: new Set(),
    stats: { bookmarks: 0, images: 0, videos: 0 },
    settings: null,
    runId: null,
    flushTimer: 0,
    progressTimer: 0,
    scrapeTimer: 0,
    startedAt: 0,
    overlay: null,
    diag: null,
    captureAnyway: false,
    knownIds: null,
  };

  /* ------------------------------------------------------------------ utils */

  function sleep(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  }

  function unique(list) {
    return Array.from(new Set(list.filter(Boolean)));
  }

  function uniqueBy(list, keyFn) {
    var seen = new Set();
    var out = [];
    for (var i = 0; i < list.length; i += 1) {
      var key = keyFn(list[i]);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(list[i]);
    }
    return out;
  }

  function normalizeImage(raw) {
    if (!raw) return null;
    try {
      var url = new URL(raw);
      url.searchParams.set("name", "large");
      return url.toString();
    } catch (_) {
      return raw;
    }
  }

  function formatNumber(n) {
    return Number(n || 0).toLocaleString();
  }

  function sendMessage(message) {
    return new Promise(function (resolve, reject) {
      try {
        chrome.runtime.sendMessage(message, function (response) {
          var error = chrome.runtime.lastError;
          if (error) reject(new Error(error.message));
          else resolve(response);
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  function isBookmarksPage() {
    return (
      location.pathname.indexOf("/i/bookmarks") === 0 ||
      location.pathname.indexOf("/i/history") === 0
    );
  }

  function isHistoryPage() {
    return location.pathname.indexOf("/i/history") === 0;
  }

  function findHistoryBookmarksTab() {
    var tabs = document.querySelectorAll('[role="tab"]');
    for (var i = 0; i < tabs.length; i += 1) {
      var text = (tabs[i].innerText || "").trim();
      if (/^bookmarks\b/i.test(text)) return tabs[i];
    }

    var links = document.querySelectorAll('a[href*="/i/history"]');
    for (var j = 0; j < links.length; j += 1) {
      var linkText = (links[j].innerText || "").trim();
      if (/^bookmarks\b/i.test(linkText)) return links[j];
    }
    return null;
  }

  function bookmarksTabActive() {
    var tabs = document.querySelectorAll('[role="tab"]');
    if (!tabs.length) return true;

    var selected = null;
    for (var i = 0; i < tabs.length; i += 1) {
      if (tabs[i].getAttribute("aria-selected") === "true") {
        selected = tabs[i];
        break;
      }
    }
    if (!selected) return true;
    return /bookmarks/i.test(selected.innerText || "");
  }

  function selectBookmarksTab() {
    if (!isHistoryPage()) return false;

    var tab = findHistoryBookmarksTab();
    if (!tab) return false;
    if (tab.getAttribute("aria-selected") === "true") return false;

    var selected = document.querySelector('[role="tab"][aria-selected="true"]');
    if (selected && /bookmarks/i.test(selected.innerText || "")) return false;

    tab.click();
    return true;
  }

  function timelineReady() {
    // Capturing from the network is enough: the DOM markup differs between the
    // classic bookmarks page and the newer History page.
    if (state.items.size > 0) return true;

    // On the History page, never treat another tab's timeline as ready.
    if (isHistoryPage() && !bookmarksTabActive()) return false;

    if (document.querySelector(TIMELINE_READY_SELECTOR)) return true;

    // Unknown layouts still expose tweet links; that counts as loaded.
    return document.querySelectorAll('a[href*="/status/"]').length > 0;
  }

  /* Is the visible part of the timeline already captured? (Continue mode) */
  function inKnownTerritory() {
    if (!state.knownIds || !state.knownIds.size) return false;

    var anchors = document.querySelectorAll('a[href*="/status/"]');
    for (var i = anchors.length - 1; i >= 0; i -= 1) {
      var match = (anchors[i].getAttribute("href") || "").match(/\/status\/(\d+)/);
      if (match) return state.knownIds.has(match[1]);
    }
    return false;
  }

  /* ------------------------------------------------------------- collection */

  function normalizeItem(raw) {
    var author = raw.author || {};
    return {
      id: String(raw.id),
      url: raw.url || "",
      author: {
        name: author.name || "",
        handle: String(author.handle || "").replace(/^@/, ""),
        verified: Boolean(author.verified),
      },
      postedAt: raw.postedAt || null,
      text: raw.text || "",
      lang: raw.lang || null,
      links: unique(raw.links || []),
      images: unique((raw.images || []).map(normalizeImage)),
      videos: uniqueBy(raw.videos || [], function (video) {
        return video && video.url;
      }),
      needsVideo: Boolean(raw.needsVideo) && !(raw.videos || []).length,
      card: raw.card || null,
      quoted: raw.quoted || null,
      stats: raw.stats || null,
    };
  }

  function mergeItem(target, incoming) {
    var changed = false;

    if (!target.text && incoming.text) {
      target.text = incoming.text;
      changed = true;
    }
    if (!target.postedAt && incoming.postedAt) {
      target.postedAt = incoming.postedAt;
      changed = true;
    }
    if (!target.lang && incoming.lang) {
      target.lang = incoming.lang;
      changed = true;
    }
    if ((!target.author || !target.author.handle) && incoming.author.handle) {
      target.author = incoming.author;
      changed = true;
    }
    if (!target.card && incoming.card) {
      target.card = incoming.card;
      changed = true;
    }
    if (!target.quoted && incoming.quoted) {
      target.quoted = incoming.quoted;
      changed = true;
    }
    if (!target.stats && incoming.stats) {
      target.stats = incoming.stats;
      changed = true;
    }
    if (!target.url && incoming.url) {
      target.url = incoming.url;
      changed = true;
    }
    if (!target.needsVideo && incoming.needsVideo && !target.videos.length) {
      target.needsVideo = true;
      changed = true;
    }

    var newLinks = incoming.links.filter(function (url) {
      return target.links.indexOf(url) === -1;
    });
    if (newLinks.length) {
      target.links.push.apply(target.links, newLinks);
      changed = true;
    }

    var newImages = incoming.images.filter(function (url) {
      return target.images.indexOf(url) === -1;
    });
    if (newImages.length) {
      target.images.push.apply(target.images, newImages);
      state.stats.images += newImages.length;
      changed = true;
    }

    var newVideos = incoming.videos.filter(function (video) {
      return (
        video &&
        video.url &&
        !target.videos.some(function (existing) {
          return existing.url === video.url;
        })
      );
    });
    if (newVideos.length) {
      target.videos.push.apply(target.videos, newVideos);
      state.stats.videos += newVideos.length;
      changed = true;
    }

    return changed;
  }

  function ingest(list) {
    if (!Array.isArray(list) || !list.length) return;

    for (var i = 0; i < list.length; i += 1) {
      var raw = list[i];
      if (!raw || !raw.id) continue;

      var item = normalizeItem(raw);

      // A "Continue" run re-scrolls content captured earlier: known tweets
      // are already stored, so skip them instead of re-sending.
      if (state.knownIds && state.knownIds.has(item.id)) continue;

      var existing = state.items.get(item.id);

      if (existing) {
        if (mergeItem(existing, item)) state.dirty.add(item.id);
      } else {
        state.items.set(item.id, item);
        state.stats.bookmarks += 1;
        state.stats.images += item.images.length;
        state.stats.videos += item.videos.length;
        state.dirty.add(item.id);
      }
    }

    updateOverlay();
    scheduleFlush();
  }

  /* ------------------------------------------------------------- DOM scrape */

  function scrapeVisible() {
    if (!bookmarksTabActive() && !state.captureAnyway) return;

    var articles = document.querySelectorAll(ARTICLE_SELECTOR);
    if (articles.length) {
      scrapeArticles(articles);
      return;
    }

    // Unknown layout: at least capture every tweet link that is on the page.
    scrapeStatusLinks();
  }

  function scrapeStatusLinks() {
    var anchors = document.querySelectorAll('a[href*="/status/"]');
    if (!anchors.length) return;

    var list = [];
    for (var i = 0; i < anchors.length && list.length < 300; i += 1) {
      var href = anchors[i].getAttribute("href") || "";
      var match = href.match(/^\/([^/]+)\/status\/(\d+)/);
      if (!match) continue;
      if (match[1] === "i" || match[1] === "intent") continue;

      // Walk up a few levels to find the enclosing text of the tweet.
      var node = anchors[i];
      var text = "";
      for (var up = 0; up < 6 && node; up += 1) {
        text = node.innerText || "";
        if (text.length > 60) break;
        node = node.parentElement;
      }
      if (text.length > 2000) text = text.slice(0, 2000);

      var images = [];
      var scope = node || anchors[i];
      var imageEls = scope.querySelectorAll("img");
      for (var k = 0; k < imageEls.length && images.length < 4; k += 1) {
        var src = imageEls[k].getAttribute("src") || "";
        if (!src || src.indexOf("data:") === 0) continue;
        if (TWIMG_MEDIA.test(src)) images.push(normalizeImage(src));
      }

      // Video posters are the best offline representation of a video when the
      // API tap is unavailable (they are plain images on pbs.twimg.com).
      var videoEls = scope.querySelectorAll("video");
      for (var v = 0; v < videoEls.length && images.length < 6; v += 1) {
        var poster = videoEls[v].getAttribute("poster") || "";
        if (poster && TWIMG_MEDIA.test(poster)) images.push(normalizeImage(poster));
      }

      var hasVideoElement = scope.querySelectorAll("video").length > 0;

      list.push({
        id: match[2],
        url: "https://x.com/" + match[1] + "/status/" + match[2],
        author: { name: "", handle: match[1] },
        postedAt: null,
        text: text,
        links: [],
        images: images,
        videos: [],
        needsVideo: hasVideoElement,
      });
    }

    if (list.length) ingest(list);
  }

  function scrapeArticles(articles) {

    var list = [];
    for (var i = 0; i < articles.length; i += 1) {
      var article = articles[i];
      var link = article.querySelector('a[href*="/status/"]');
      if (!link) continue;

      var href = link.getAttribute("href") || "";
      var match = href.match(/\/status\/(\d+)/);
      if (!match) continue;
      var id = match[1];

      var handleMatch = href.match(/^\/([^/]+)\/status\//);
      var userName = article.querySelector('[data-testid="User-Name"]');
      var nameLines = userName
        ? userName.innerText
            .split("\n")
            .map(function (line) {
              return line.trim();
            })
            .filter(Boolean)
        : [];
      var name = nameLines[0] || "";
      var handle = "";
      for (var j = 0; j < nameLines.length; j += 1) {
        if (nameLines[j].charAt(0) === "@") {
          handle = nameLines[j].slice(1);
          break;
        }
      }
      if (!handle && handleMatch) handle = handleMatch[1];

      var textEl = article.querySelector('[data-testid="tweetText"]');
      var text = textEl ? textEl.innerText : "";

      var timeEl = article.querySelector("time");
      var postedAt = timeEl ? timeEl.getAttribute("datetime") : null;

      var images = [];
      var imageEls = article.querySelectorAll('[data-testid="tweetPhoto"] img');
      for (var k = 0; k < imageEls.length; k += 1) {
        var src = imageEls[k].getAttribute("src");
        if (!src || src.indexOf("data:") === 0) continue;
        images.push(normalizeImage(src));
      }

      var links = [];
      var anchors = article.querySelectorAll('a[href^="http"]');
      for (var a = 0; a < anchors.length; a += 1) {
        var url = anchors[a].href;
        if (!url) continue;
        if (/^https?:\/\/(?:www\.)?(?:x|twitter)\.com(?:\/|$)/i.test(url)) continue;
        if (/^https?:\/\/t\.co\//i.test(url)) continue;
        if (/^https?:\/\/(?:pbs|video)\.twimg\.com\//i.test(url)) continue;
        links.push(url);
      }

      var hasVideoElement = article.querySelectorAll("video").length > 0;

      list.push({
        id: id,
        url: "https://x.com/" + (handle || "i") + "/status/" + id,
        author: { name: name, handle: handle },
        postedAt: postedAt,
        text: text,
        links: unique(links),
        images: unique(images),
        videos: [],
        needsVideo: hasVideoElement,
      });
    }

    if (list.length) ingest(list);
  }

  /* ---------------------------------------------------------------- batches */

  function scheduleFlush() {
    if (!state.running || state.flushTimer) return;
    state.flushTimer = setTimeout(function () {
      state.flushTimer = 0;
      flush().catch(function () {
        if (state.running) scheduleFlush();
      });
    }, 1200);
  }

  function flush() {
    if (!state.runId || !state.dirty.size) {
      sendProgress();
      return Promise.resolve();
    }

    var items = Array.from(state.dirty)
      .map(function (id) {
        return state.items.get(id);
      })
      .filter(Boolean);
    state.dirty.clear();

    var chain = Promise.resolve();
    for (var i = 0; i < items.length; i += FLUSH_BATCH_SIZE) {
      (function (chunk) {
        chain = chain.then(function () {
          return sendMessage({
            type: "batch",
            runId: state.runId,
            items: chunk,
          }).catch(function (err) {
            chunk.forEach(function (item) {
              state.dirty.add(item.id);
            });
            throw err;
          });
        });
      })(items.slice(i, i + FLUSH_BATCH_SIZE));
    }

    return chain
      .then(function () {
        sendProgress();
      })
      .catch(function (err) {
        items.forEach(function (item) {
          state.dirty.add(item.id);
        });
        throw err;
      });
  }

  function flushAll() {
    var attempt = 0;
    function step() {
      return flush()
        .then(function () {
          if (!state.dirty.size) return;
          if (attempt >= 3) return;
          attempt += 1;
          return sleep(500).then(step);
        })
        .catch(function () {
          if (attempt >= 3) return;
          attempt += 1;
          return sleep(500).then(step);
        });
    }
    return step();
  }

  function sendProgress() {
    if (!state.runId) return Promise.resolve();
    return sendMessage({
      type: "progress",
      runId: state.runId,
      count: state.stats.bookmarks,
      images: state.stats.images,
      videos: state.stats.videos,
    }).catch(function () {});
  }

  /* ------------------------------------------------------------------- loop */

  function isLoginWall() {
    var path = location.pathname;
    if (path.indexOf("/login") !== -1 || path.indexOf("/i/flow/login") !== -1) {
      return true;
    }

    // X keeps hidden sign-in markup in the DOM even for logged-in users, so a
    // heading only counts when it is actually rendered.
    var headings = document.querySelectorAll('h1, h2, [role="heading"]');
    for (var i = 0; i < headings.length; i += 1) {
      var heading = headings[i];
      var text = (heading.innerText || "").trim();
      if (!/sign in to x|log in to x/i.test(text)) continue;

      var rect = heading.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      if (heading.closest('[aria-hidden="true"]')) continue;

      var style = window.getComputedStyle(heading);
      if (
        style.display === "none" ||
        style.visibility === "hidden" ||
        Number(style.opacity) === 0
      ) {
        continue;
      }

      return true;
    }

    return false;
  }

  function setCaptureAnyway(value) {
    state.captureAnyway = value;
    try {
      window.postMessage({ __xbs: true, kind: "allow", value: value }, "*");
    } catch (_) {}
  }

  function waitForBookmarks() {
    var start = Date.now();
    var openedTab = false;
    var retriedTab = false;

    if (isHistoryPage()) {
      openedTab = selectBookmarksTab();
      if (openedTab) setOverlayStatus("Opening the Bookmarks tab…");
    }

    function poll() {
      if (!state.running) return Promise.resolve(null);
      if (timelineReady()) return Promise.resolve(true);

      var elapsed = Date.now() - start;

      // The tabs may render after the page loads; try selecting once more.
      if (isHistoryPage() && !retriedTab && elapsed > 6000) {
        retriedTab = true;
        if (selectBookmarksTab()) {
          setOverlayStatus("Opening the Bookmarks tab…");
          return sleep(800).then(poll);
        }
      }

      // Unknown History layout: try the classic bookmarks URL once.
      if (isHistoryPage() && !bookmarksTabActive() && elapsed > 10000) {
        var triedDirect = false;
        try {
          triedDirect = sessionStorage.getItem("xbsTriedDirect") === "1";
        } catch (_) {}

        if (!triedDirect) {
          try {
            sessionStorage.setItem("xbsTriedDirect", "1");
          } catch (_) {}
          setOverlayStatus("Opening x.com/i/bookmarks…");
          location.href = "https://x.com/i/bookmarks";
          return new Promise(function () {}); // this page navigates away
        }
      }

      // Never hang: after the grace period, capture whatever is on the page.
      if (elapsed > 15000) {
        setCaptureAnyway(true);
        setOverlayStatus("Capturing the visible list…");
        return Promise.resolve(true);
      }

      if (isLoginWall()) return Promise.resolve(false);
      if (elapsed > 45000) return Promise.resolve(null);

      setOverlayStatus(
        "Loading your bookmarks… " +
          (state.items.size ? formatNumber(state.items.size) + " found" : "waiting") +
          (state.diag ? " · network " + state.diag.parsed + "/" + state.diag.seen : "")
      );

      return sleep(500).then(poll);
    }

    // Give the History tab switch a moment so we never scrape the tab that was
    // open before (Likes/Videos/Articles).
    return (openedTab ? sleep(800) : Promise.resolve()).then(poll);
  }

  function timelineEnded() {
    var cells = document.querySelectorAll('[data-testid="cellInnerDiv"]');
    if (!cells.length) return false;
    var start = Math.max(0, cells.length - 3);

    for (var i = start; i < cells.length; i += 1) {
      var text = (cells[i].innerText || "").trim().toLowerCase();
      if (!text || text.length > 120) continue;
      if (/all caught up|reached the end|end of your bookmarks/.test(text)) {
        return true;
      }
    }
    return false;
  }

  function retryTimeline() {
    var cells = document.querySelectorAll('[data-testid="cellInnerDiv"]');
    for (var i = 0; i < cells.length; i += 1) {
      var text = cells[i].innerText || "";
      if (!/something went wrong|try again/i.test(text)) continue;

      var buttons = cells[i].querySelectorAll('button, [role="button"]');
      for (var j = 0; j < buttons.length; j += 1) {
        if (/retry|try again/i.test(buttons[j].innerText || "")) {
          buttons[j].click();
          return true;
        }
      }
    }
    return false;
  }

  function findScrollContainer() {
    var scroller = document.scrollingElement || document.documentElement;
    if (scroller.scrollHeight > window.innerHeight + 60) return scroller;

    // Newer X layouts can scroll an inner container instead of the window.
    // Walk up from the timeline to the nearest scrollable ancestor.
    var anchor = document.querySelector(
      ARTICLE_SELECTOR + ", [data-testid='cellInnerDiv'], a[href*='/status/']"
    );
    var node = anchor;
    while (node && node !== document.body && node !== document.documentElement) {
      var style = window.getComputedStyle(node);
      if (
        (style.overflowY === "auto" || style.overflowY === "scroll") &&
        node.scrollHeight > node.clientHeight + 40
      ) {
        return node;
      }
      node = node.parentElement;
    }

    // Last resort: the largest scrollable div on the page.
    var candidates = document.querySelectorAll("div");
    var best = null;
    var bestSlack = 0;
    for (var i = 0; i < candidates.length; i += 1) {
      var el = candidates[i];
      var elStyle = window.getComputedStyle(el);
      if (elStyle.overflowY !== "auto" && elStyle.overflowY !== "scroll") continue;
      var slack = el.scrollHeight - el.clientHeight;
      if (slack > 100 && slack > bestSlack) {
        best = el;
        bestSlack = slack;
      }
    }
    if (best) return best;

    return scroller;
  }

  function scrollToBottom(target) {
    if (target === (document.scrollingElement || document.documentElement)) {
      window.scrollTo(0, target.scrollHeight);
    } else {
      target.scrollTop = target.scrollHeight;
    }
  }

  function scrollStep() {
    var scroller = findScrollContainer();
    var beforeHeight = scroller.scrollHeight;
    var beforeCount = state.items.size;
    var skipping = inKnownTerritory();

    scrollToBottom(scroller);

    var delay = skipping
      ? 300
      : Number(state.settings && state.settings.delayMs) || DEFAULT_DELAY;
    var wait = Math.max(skipping ? 200 : 600, delay) + Math.floor(Math.random() * (skipping ? 200 : 400));

    return sleep(wait).then(function () {
      var deadline = Date.now() + (skipping ? 4000 : 9000);

      return (function check() {
        if (!state.running) return Promise.resolve(false);
        scrapeVisible();

        if (state.items.size > beforeCount || scroller.scrollHeight > beforeHeight + 40) {
          return Promise.resolve(true);
        }
        if (Date.now() > deadline) return Promise.resolve(false);
        return sleep(400).then(check);
      })();
    });
  }

  function runCapture() {
    var startedAt = Date.now();
    setOverlayMode("running", "Loading your bookmarks…");

    waitForBookmarks().then(function (ready) {
      if (!state.running) return;

      if (ready === false) {
        return finish("not-logged-in");
      }
      if (ready === null) {
        return finish("nothing-loaded");
      }

      setOverlayMode("running", "Auto-scrolling your bookmarks…");
      state.scrapeTimer = setInterval(scrapeVisible, 900);
      scrapeVisible();

      var stagnant = 0;
      var retries = 0;
      var lastCount = state.items.size;

      function loop() {
        if (!state.running) return Promise.resolve();

        if (!isBookmarksPage()) {
          return finish("left-page");
        }
        if (Date.now() - startedAt > MAX_RUNTIME_MS) {
          return finish("time-limit");
        }
        if (document.visibilityState === "hidden") {
          setOverlayStatus("Paused — keep this tab in the foreground");
          return sleep(1500).then(loop);
        }

        setOverlayStatus(
          state.knownIds && state.knownIds.size && inKnownTerritory()
            ? "Skipping already-captured bookmarks…"
            : "Auto-scrolling your bookmarks…"
        );

        return scrollStep().then(function (grew) {
          if (!state.running) return;

          var count = state.items.size;
          if (grew || count > lastCount) {
            stagnant = 0;
          } else if (retries < 3 && retryTimeline()) {
            retries += 1;
            stagnant = 0;
          } else {
            stagnant += 1;
          }
          lastCount = count;

          updateOverlay();

          if (timelineEnded()) return finish("end");
          if (stagnant >= STAGNANT_LIMIT) return finish("no-more-content");

          return flush()
            .catch(function () {})
            .then(function () {
              return sleep(250);
            })
            .then(loop);
        });
      }

      return loop();
    }).catch(function () {
      finish("error");
    });
  }

  function finish(reason) {
    if (!state.running) return Promise.resolve();
    state.running = false;
    state.aborted = true;

    try {
      sessionStorage.removeItem("xbsTriedDirect");
    } catch (_) {}

    clearInterval(state.scrapeTimer);
    clearInterval(state.progressTimer);
    if (state.flushTimer) {
      clearTimeout(state.flushTimer);
      state.flushTimer = 0;
    }

    setOverlayMode("saving", "Saving to Downloads…");

    return flushAll()
      .then(function () {
        return sendMessage({
          type: "done",
          runId: state.runId,
          reason: reason,
          count: state.stats.bookmarks,
        });
      })
      .catch(function () {})
      .then(function () {
        setOverlayMode("done", doneMessage(reason));
      });
  }

  function doneMessage(reason) {
    switch (reason) {
      case "not-logged-in":
        return "Not logged in. Log in to X, then start again.";
      case "not-bookmarks":
        return "X opened a different page, so the capture stopped.";
      case "nothing-loaded":
        return "No bookmarks loaded. Check your connection and try again.";
      case "left-page":
        return "You left the bookmarks page, so the capture stopped.";
      case "time-limit":
        return "Stopped after 60 minutes. Everything captured so far was saved.";
      case "tab-closed":
        return "The bookmarks tab was closed.";
      case "error":
        return "Something went wrong. Everything captured so far was saved.";
      case "stopped":
        return "Stopped. Everything captured so far was saved.";
      default:
        return "Reached the end of your bookmarks.";
    }
  }

  /* ---------------------------------------------------------------- overlay */

  var OVERLAY_CSS = [
    ":host { all: initial; }",
    ".panel {",
    "  width: 300px;",
    "  box-sizing: border-box;",
    "  font-family: ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;",
    "  background: #0b0f14;",
    "  color: #e7e9ea;",
    "  border: 1px solid #22303c;",
    "  border-radius: 16px;",
    "  box-shadow: 0 18px 50px rgba(0,0,0,.55);",
    "  padding: 14px 16px 12px;",
    "  font-size: 13px;",
    "  line-height: 1.45;",
    "}",
    ".head { display:flex; align-items:center; justify-content:space-between; gap:8px; }",
    ".brand { display:flex; align-items:center; gap:8px; font-weight:700; font-size:13px; letter-spacing:.01em; }",
    ".logo { width:22px; height:22px; border-radius:6px; background:#1d9bf0; color:#fff; display:flex; align-items:center; justify-content:center; font-size:12px; font-weight:800; }",
    ".badge { font-size:10px; font-weight:700; letter-spacing:.08em; padding:3px 7px; border-radius:999px; background:rgba(29,155,240,.15); color:#7cc7ff; border:1px solid rgba(29,155,240,.35); }",
    ".badge.done { background:rgba(22,163,74,.15); color:#6ee7a8; border-color:rgba(22,163,74,.4); }",
    "button.close { flex:none; width:22px; height:22px; padding:0; border-radius:50%; background:transparent; border:none; color:#8a97a5; font-size:16px; line-height:1; cursor:pointer; }",
    "button.close:hover { background:#1b2530; color:#fff; }",
    ".status { margin-top:10px; color:#b7c2cc; min-height:19px; }",
    ".stats { display:grid; grid-template-columns:repeat(3, 1fr); gap:8px; margin-top:10px; }",
    ".stats div { background:#111820; border:1px solid #1c2733; border-radius:10px; padding:7px 9px; }",
    ".stats b { display:block; font-size:16px; color:#fff; font-variant-numeric:tabular-nums; }",
    ".stats span { font-size:10px; text-transform:uppercase; letter-spacing:.06em; color:#8a97a5; }",
    ".bar { height:3px; margin-top:12px; border-radius:999px; background:#1b2632; overflow:hidden; }",
    ".bar i { display:block; height:100%; width:40%; border-radius:999px; background:linear-gradient(90deg,#1d9bf0,#7cc7ff); animation:xbs-slide 1.4s ease-in-out infinite; }",
    ".bar.done { visibility:hidden; }",
    "@keyframes xbs-slide { 0% { transform:translateX(-110%); } 100% { transform:translateX(280%); } }",
    ".actions { display:flex; gap:8px; margin-top:12px; }",
    "button { flex:1; font:inherit; font-weight:600; padding:8px 10px; border-radius:9px; border:1px solid #2a3946; background:#151d25; color:#e7e9ea; cursor:pointer; transition:background .15s ease, border-color .15s ease; }",
    "button:hover { background:#1b2530; border-color:#3a4b5c; }",
    "button.stop { background:rgba(244,63,94,.12); border-color:rgba(244,63,94,.45); color:#ff9aa8; }",
    "button.stop:hover { background:rgba(244,63,94,.2); }",
    "button[hidden] { display:none; }",
    ".foot { margin-top:9px; color:#7d8b99; font-size:11px; }",
    ".foot b { color:#c3cdd8; font-weight:600; }",
  ].join("\n");

  var OVERLAY_HTML = [
    '<div class="panel" part="panel">',
    '  <div class="head">',
    '    <div class="brand"><span class="logo">X</span>Bookmark Scraper</div>',
    '    <span class="badge" data-ref="badge">LIVE</span>',
    '    <button class="close" data-ref="close" title="Close" hidden>×</button>',
    "  </div>",
    '  <div class="status" data-ref="status">Starting…</div>',
    '  <div class="stats">',
    '    <div><b data-ref="bookmarks">0</b><span>bookmarks</span></div>',
    '    <div><b data-ref="images">0</b><span>images</span></div>',
    '    <div><b data-ref="videos">0</b><span>videos</span></div>',
    "  </div>",
    '  <div class="bar" data-ref="bar"><i></i></div>',
    '  <div class="actions">',
    '    <button class="stop" data-ref="stop">Stop &amp; save</button>',
    '    <button data-ref="save">Save now</button>',
    "  </div>",
    '  <div class="foot" data-ref="foot">Files save automatically — no need to click Save.</div>',
    "</div>",
  ].join("\n");

  function mountOverlay() {
    if (state.overlay) {
      state.overlay.host.hidden = false;
      return;
    }

    var host = document.createElement("div");
    host.id = "xbs-overlay-host";
    host.style.cssText =
      "position:fixed;right:20px;bottom:20px;z-index:2147483647;";

    var root = host.attachShadow({ mode: "open" });
    root.innerHTML =
      "<style>" + OVERLAY_CSS + "</style>" + OVERLAY_HTML;

    var refs = {};
    root.querySelectorAll("[data-ref]").forEach(function (el) {
      refs[el.getAttribute("data-ref")] = el;
    });

    refs.stop.addEventListener("click", function () {
      refs.stop.disabled = true;
      setOverlayStatus("Stopping…");
      finish("stopped");
    });

    refs.save.addEventListener("click", function () {
      if (state.overlay && state.overlay.mode === "done") {
        sendMessage({ type: "open-downloads" }).catch(function () {});
        return;
      }

      refs.save.disabled = true;
      refs.save.textContent = "Saving…";

      flush()
        .catch(function () {})
        .then(function () {
          return sendMessage({ type: "export" });
        })
        .then(function (res) {
          if (res && res.ok) {
            refs.foot.textContent = "Saved to Downloads/x-bookmarks";
          } else {
            refs.foot.textContent = (res && res.error) || "Nothing to save yet.";
          }
        })
        .catch(function () {
          refs.foot.textContent = "Could not save. Is the extension still enabled?";
        })
        .then(function () {
          refs.save.disabled = false;
          refs.save.textContent = "Save now";
        });
    });

    refs.close.addEventListener("click", function () {
      if (!state.overlay) return;
      state.overlay.host.remove();
      state.overlay = null;
    });

    document.documentElement.appendChild(host);
    state.overlay = { host: host, root: root, refs: refs, mode: "running" };
    updateOverlay();
  }

  function setOverlayStatus(text) {
    if (!state.overlay) return;
    state.overlay.refs.status.textContent = text;
  }

  function updateOverlay() {
    if (!state.overlay) return;
    var refs = state.overlay.refs;
    refs.bookmarks.textContent = formatNumber(state.stats.bookmarks);
    refs.images.textContent = formatNumber(state.stats.images);
    refs.videos.textContent = formatNumber(state.stats.videos);
  }

  function setOverlayMode(mode, text) {
    if (!state.overlay) return;
    var refs = state.overlay.refs;
    state.overlay.mode = mode;

    // Normalize anything a previous mode changed.
    refs.badge.classList.remove("done");
    refs.bar.classList.remove("done");
    refs.save.disabled = false;
    refs.stop.disabled = false;

    if (mode === "done") {
      refs.badge.textContent = "SAVED";
      refs.badge.classList.add("done");
      refs.bar.classList.add("done");
      refs.stop.hidden = true;
      refs.save.hidden = false;
      refs.save.textContent = "Open Downloads";
      refs.close.hidden = false;
      refs.foot.textContent =
        "Saved " +
        formatNumber(state.stats.bookmarks) +
        " bookmarks to Downloads/x-bookmarks";
    } else if (mode === "saving") {
      refs.badge.textContent = "SAVING";
      refs.stop.hidden = true;
      refs.save.hidden = true;
      refs.close.hidden = true;
    } else {
      refs.badge.textContent = "LIVE";
      refs.stop.hidden = false;
      refs.save.hidden = false;
      refs.save.textContent = "Save now";
      refs.close.hidden = true;
      refs.foot.textContent = "Files save automatically — no need to click Save.";
    }

    refs.status.textContent = text || "";
    updateOverlay();
  }

  /* -------------------------------------------------------------- messaging */

  window.addEventListener("message", function (event) {
    if (event.source !== window) return;
    var data = event.data;
    if (!data || data.__xbs !== true) return;
    if (data.kind === "tweets") ingest(data.tweets);
    if (data.kind === "diag") {
      state.diag = { seen: data.seen, parsed: data.parsed, endpoints: data.endpoints };
    }
  });

  function collectDiagnostics() {
    var tabs = [];
    document.querySelectorAll('[role="tab"]').forEach(function (tab) {
      var label = (tab.innerText || "").trim();
      if (label) tabs.push(label + (tab.getAttribute("aria-selected") === "true" ? "*" : ""));
    });

    return {
      ok: true,
      url: location.href,
      visibility: document.visibilityState,
      running: state.running,
      items: state.items.size,
      // In-page counter for THIS tab load only — it resets on reload and does
      // not include videos resolved in the background. The authoritative
      // numbers are the run stats and the export files.
      sessionStats: state.stats,
      note: "sessionStats resets per tab load; resolved videos show up in the run/export counts",
      network: state.diag || { seen: 0, parsed: 0 },
      bookmarksTabActive: bookmarksTabActive(),
      articles: document.querySelectorAll(ARTICLE_SELECTOR).length,
      statusLinks: document.querySelectorAll('a[href*="/status/"]').length,
      cells: document.querySelectorAll('[data-testid="cellInnerDiv"]').length,
      tabs: tabs,
      windowScrollable:
        (document.scrollingElement || document.documentElement).scrollHeight >
        window.innerHeight + 60,
    };
  }

  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (!message || typeof message.type !== "string") return;

    if (message.type === "abort") {
      var started = state.running;
      if (started) finish("stopped");
      sendResponse({ ok: true, started: started });
      return;
    }

    if (message.type === "begin") {
      // The background asks an already-loaded page to start (or continue) a
      // run without reloading, preserving the current scroll position.
      sendResponse({ ok: true, accepted: !state.running });
      if (!state.running) startFromHello();
      return;
    }

    if (message.type === "diag") {
      sendResponse(collectDiagnostics());
      return;
    }
  });

  function begin(options) {
    if (state.running) return;

    state.settings = options.settings || {};
    state.runId = options.runId;
    state.running = true;
    state.aborted = false;
    state.startedAt = Date.now();
    state.captureAnyway = false;
    state.diag = null;
    setCaptureAnyway(false);

    // Continue mode: tweets captured in the previous leg are skipped quickly,
    // and the overlay counter starts from what is already saved. On a page that
    // never reloaded, the in-memory items already count, so don't seed twice.
    state.knownIds = new Set(options.knownIds || []);
    if (state.knownIds.size && state.items.size === 0) {
      state.stats.bookmarks = Number(options.count) || 0;
    }

    mountOverlay();
    setOverlayMode(
      "running",
      options.resume ? "Resuming capture…" : "Starting…"
    );
    state.progressTimer = setInterval(sendProgress, 2500);

    runCapture();
  }

  /* Ask the service worker whether this page load should start or resume a run. */
  /* Ask the service worker whether this page should start or resume a run. */
  function startFromHello() {
    sendMessage({ type: "hello" })
      .then(function (res) {
        if (!res || !res.ok) return;
        if (res.start || res.resume) {
          begin({
            settings: res.settings,
            runId: res.runId,
            resume: Boolean(res.resume),
            count: res.count,
            knownIds: res.knownIds || [],
          });
        }
      })
      .catch(function () {});
  }

  setTimeout(startFromHello, 150);
})();
