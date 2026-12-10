/*
 * Runs in the page's MAIN world so it can observe the requests X already makes
 * for the bookmarks timeline. Capturing the GraphQL payload is far more
 * accurate than scraping the DOM: it includes full text, original image sizes,
 * every mp4 variant and the quoted tweet.
 */
(function () {
  "use strict";

  if (window.__xbsInjected) return;
  window.__xbsInjected = true;

  var parse = window.XbsParse;
  if (!parse) return;

  var stats = { seen: 0, parsed: 0 };
  var allowAnyway = false;

  window.addEventListener("message", function (event) {
    if (event.source !== window) return;
    var data = event.data;
    if (!data || data.__xbs !== true) return;
    if (data.kind === "allow") allowAnyway = Boolean(data.value);
  });

  // Heartbeat so the overlay can show whether the network tap is alive.
  setInterval(function () {
    if (!onBookmarksPage()) return;
    try {
      window.postMessage(
        {
          __xbs: true,
          kind: "diag",
          seen: stats.seen,
          parsed: stats.parsed,
          endpoints: stats.endpoints,
        },
        "*"
      );
    } catch (_) {}
  }, 2500);

  var GRAPHQL = /\/i\/api\/graphql\//;
  var API_PATH = /\/i\/api\//;
  var BOOKMARK_API = /\/Bookmarks\b/i;

  function endpointLabel(url) {
    try {
      var path = new URL(url, location.origin).pathname;
      var idx = path.indexOf("/graphql/");
      if (idx !== -1) {
        var operation = path.slice(idx + 10).split("/").pop();
        return "graphql/" + operation;
      }
      return path.length > 60 ? path.slice(0, 60) : path;
    } catch (_) {
      return "?";
    }
  }

  function noteEndpoint(url) {
    var label = endpointLabel(url);
    if (stats.endpoints[label]) {
      stats.endpoints[label] += 1;
    } else if (Object.keys(stats.endpoints).length < 15) {
      stats.endpoints[label] = 1;
    }
  }

  function onBookmarksPage() {
    return (
      location.pathname.indexOf("/i/bookmarks") === 0 ||
      location.pathname.indexOf("/i/history") === 0
    );
  }

  function isHistoryPage() {
    return location.pathname.indexOf("/i/history") === 0;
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

  function handleBody(text, url) {
    if (!text || !onBookmarksPage()) return;
    if (!API_PATH.test(url)) return;

    stats.seen += 1;
    noteEndpoint(url);

    var bookmarkish = /bookmark_timeline/i.test(text) || BOOKMARK_API.test(url);
    var history = isHistoryPage();

    // On /i/history the bookmarks tab can use a new operation name, so accept
    // any tweet timeline there — but only while the Bookmarks tab is selected
    // (or after the run has explicitly fallen back to capturing anyway).
    if (!bookmarkish && !history) return;
    if (history && !bookmarksTabActive() && !allowAnyway) return;
    if (text.indexOf("tweet_results") === -1) return;

    var json;
    try {
      json = JSON.parse(text);
    } catch (_) {
      return;
    }

    var results = parse.extractTweetResults(json);
    if (!results.length) return;

    var tweets = [];
    for (var i = 0; i < results.length; i += 1) {
      var tweet = parse.mapTweet(results[i]);
      if (tweet) tweets.push(tweet);
    }
    if (!tweets.length) return;

    stats.parsed += tweets.length;

    try {
      window.postMessage({ __xbs: true, kind: "tweets", tweets: tweets }, "*");
    } catch (_) {
      /* page may have gone away */
    }
  }

  var nativeFetch = window.fetch;
  if (typeof nativeFetch === "function") {
    window.fetch = function () {
      var promise = nativeFetch.apply(this, arguments);
      try {
        var input = arguments[0];
        var url =
          typeof input === "string" ? input : input && input.url ? input.url : "";

        if (API_PATH.test(url)) {
          promise
            .then(function (response) {
              try {
                if (!onBookmarksPage()) return;
                var copy = response.clone();
                copy
                  .text()
                  .then(function (body) {
                    handleBody(body, url);
                  })
                  .catch(function () {});
              } catch (_) {
                /* response body unavailable */
              }
            })
            .catch(function () {});
        }
      } catch (_) {
        /* never break the page's fetch */
      }
      return promise;
    };
  }

  var XHR = window.XMLHttpRequest;
  if (XHR && XHR.prototype) {
    var nativeOpen = XHR.prototype.open;
    var nativeSend = XHR.prototype.send;

    XHR.prototype.open = function (method, url) {
      try {
        this.__xbsUrl = typeof url === "string" ? url : String(url);
      } catch (_) {}
      return nativeOpen.apply(this, arguments);
    };

    XHR.prototype.send = function () {
      var xhr = this;
      try {
        xhr.addEventListener("load", function () {
          try {
            if (!onBookmarksPage()) return;
            var url = xhr.__xbsUrl || "";
            if (!API_PATH.test(url)) return;
            if (xhr.responseType && xhr.responseType !== "text") return;
            var body = xhr.responseText;
            if (body) handleBody(body, url);
          } catch (_) {}
        });
      } catch (_) {}
      return nativeSend.apply(this, arguments);
    };
  }
})();
