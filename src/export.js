/*
 * Export builders. Kept in a separate module so the rendering logic can be
 * unit-tested with plain Node.
 */

export function buildJson(payload) {
  return JSON.stringify(payload, null, 2);
}

function escapeHtml(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function displayDate(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function exportFolder(payload) {
  return "x-bookmarks/" + localDateFolder(payload.runStartedAt);
}

/*
 * `file` is relative to the Downloads folder (e.g. x-bookmarks/media/...).
 * Return a path relative to the exported HTML/Markdown file so the gallery
 * works offline when the whole x-bookmarks folder is kept together.
 */
function relativeToExport(file, payload) {
  if (!file) return null;

  const from = exportFolder(payload).split("/").filter(Boolean);
  const to = String(file).split("/").filter(Boolean);
  if (!to.length) return null;

  let shared = 0;
  while (shared < from.length && shared < to.length && from[shared] === to[shared]) {
    shared += 1;
  }

  const ups = from.length - shared;
  return [...Array(ups).fill(".."), ...to.slice(shared)].join("/");
}

function localMedia(payload, url) {
  const file = payload.downloads && payload.downloads[url];
  return file ? relativeToExport(file, payload) : null;
}

function markdownText(text) {
  return String(text || "")
    .trim()
    .split("\n")
    .map((line) => "> " + line)
    .join("\n");
}

export function buildMarkdown(payload) {
  const lines = [];

  lines.push(`# X Bookmarks — ${payload.count} saved`);
  lines.push("");
  lines.push(
    `Captured ${displayDate(payload.capturedAt)} · ${payload.stats.images} images · ${payload.stats.videos} videos · ${payload.stats.links} links`
  );
  if (payload.runStartedAt) {
    lines.push(
      `Run started ${displayDate(payload.runStartedAt)}${
        payload.stopReason ? ` · stopped: ${payload.stopReason}` : ""
      }`
    );
  }
  lines.push("");

  payload.items.forEach((item, index) => {
    const handle = item.author && item.author.handle ? `@${item.author.handle}` : "unknown";
    const name = item.author && item.author.name ? ` (${item.author.name})` : "";

    lines.push(`## ${index + 1}. ${handle}${name}`);
    lines.push("");
    lines.push(
      `[Open on X](${item.url})${item.postedAt ? ` · ${displayDate(item.postedAt)}` : ""}`
    );
    lines.push("");

    if (item.text && item.text.trim()) {
      lines.push(markdownText(item.text));
      lines.push("");
    }

    if (Array.isArray(item.links) && item.links.length) {
      lines.push("**Links**");
      item.links.forEach((link) => lines.push(`- ${link}`));
      lines.push("");
    }

    if (Array.isArray(item.images) && item.images.length) {
      lines.push("**Images**");
      item.images.forEach((image, imageIndex) => {
        const src = localMedia(payload, image) || image;
        lines.push(`![image ${imageIndex + 1}](${src})`);
      });
      lines.push("");
    }

    if (Array.isArray(item.videos) && item.videos.length) {
      lines.push("**Videos**");
      item.videos.forEach((video, videoIndex) => {
        const src = (video && localMedia(payload, video.url)) || (video && video.url);
        lines.push(`- [Video ${videoIndex + 1}](${src})`);
      });
      lines.push("");
    }

    if (item.quoted && Array.isArray(item.quoted.images) && item.quoted.images.length) {
      lines.push("**Quoted images**");
      item.quoted.images.forEach((image, imageIndex) => {
        const src = localMedia(payload, image) || image;
        lines.push(`![quoted image ${imageIndex + 1}](${src})`);
      });
      lines.push("");
    }

    if (item.card && item.card.url) {
      const title = item.card.title ? `${item.card.title} — ` : "";
      lines.push(`**Card:** ${title}${item.card.url}`);
      lines.push("");
    }

    if (item.quoted && item.quoted.text) {
      lines.push("**Quoted tweet**");
      lines.push(markdownText(item.quoted.text));
      lines.push("");
    }

    lines.push("---");
    lines.push("");
  });

  return lines.join("\n");
}

function renderMedia(item, payload) {
  const parts = [];

  const images = Array.isArray(item.images) ? item.images : [];
  if (images.length) {
    parts.push('<div class="media-grid">');
    images.forEach((image) => {
      const local = localMedia(payload, image);
      const src = local || image;
      const remote = local ? ` data-remote="${escapeHtml(image)}"` : "";
      parts.push(
        `<a class="media" href="${escapeHtml(src)}" target="_blank" rel="noreferrer"><img loading="lazy" src="${escapeHtml(
          src
        )}"${remote} alt=""></a>`
      );
    });
    parts.push("</div>");
  }

  const videos = Array.isArray(item.videos) ? item.videos : [];
  for (const video of videos) {
    if (!video || !video.url) continue;
    const local = localMedia(payload, video.url);
    const src = local || video.url;
    const remote = local ? ` data-remote="${escapeHtml(video.url)}"` : "";
    const posterUrl = video.poster ? localMedia(payload, video.poster) || video.poster : null;
    const poster = posterUrl ? ` poster="${escapeHtml(posterUrl)}"` : "";
    parts.push(
      `<video class="video" controls preload="metadata" src="${escapeHtml(
        src
      )}"${poster}${remote}></video>`
    );
  }

  return parts.join("\n");
}

function renderLinks(item) {
  const links = Array.isArray(item.links) ? item.links : [];
  if (!links.length) return "";

  const anchors = links
    .map((link) => {
      const safe = escapeHtml(link);
      return `<a class="link" href="${safe}" target="_blank" rel="noreferrer">${safe}</a>`;
    })
    .join("\n");

  return `<div class="links">${anchors}</div>`;
}

function renderCard(item) {
  if (!item.card || !item.card.url) return "";
  const url = escapeHtml(item.card.url);
  const title = item.card.title ? escapeHtml(item.card.title) : "";
  const description = item.card.description ? escapeHtml(item.card.description) : "";
  const domain = item.card.domain ? escapeHtml(item.card.domain) : "";
  const image = item.card.image
    ? `<img loading="lazy" src="${escapeHtml(item.card.image)}" alt="">`
    : "";

  return [
    `<a class="preview" href="${url}" target="_blank" rel="noreferrer">`,
    image,
    '<div class="preview-text">',
    domain ? `<span class="domain">${domain}</span>` : "",
    title ? `<strong>${title}</strong>` : "",
    description ? `<span class="desc">${description}</span>` : "",
    "</div></a>",
  ].join("");
}

function renderQuoted(item, payload) {
  if (!item.quoted || (!item.quoted.text && !(item.quoted.images || []).length)) return "";
  const author = item.quoted.author || {};

  return [
    '<div class="quoted">',
    `<div class="quoted-head">@${escapeHtml(author.handle || "unknown")} ${
      author.name ? `<span>${escapeHtml(author.name)}</span>` : ""
    }</div>`,
    item.quoted.text
      ? `<p>${escapeHtml(item.quoted.text).replace(/\n/g, "<br>")}</p>`
      : "",
    (item.quoted.images || [])
      .map((image) => {
        const local = localMedia(payload, image);
        const src = local || image;
        const remote = local ? ` data-remote="${escapeHtml(image)}"` : "";
        return `<img loading="lazy" src="${escapeHtml(
          src
        )}"${remote} alt="" class="quoted-image">`;
      })
      .join(""),
    "</div>",
  ].join("");
}

function renderItem(item, index, payload) {
  const author = item.author || {};
  const handle = author.handle ? `@${escapeHtml(author.handle)}` : "unknown";
  const name = author.name ? escapeHtml(author.name) : "";
  const verified = author.verified ? '<span class="verified" title="Verified">✓</span>' : "";
  const when = item.postedAt ? displayDate(item.postedAt) : "";
  const text = item.text
    ? `<p class="text">${escapeHtml(item.text).replace(/\n/g, "<br>")}</p>`
    : "";

  return [
    `<article class="card" id="item-${index + 1}">`,
    '<header class="card-head">',
    `<a class="author" href="https://x.com/${escapeHtml(author.handle || "")}" target="_blank" rel="noreferrer">`,
    `<span class="handle">${handle}</span>${verified}`,
    name ? `<span class="name">${name}</span>` : "",
    "</a>",
    when
      ? `<a class="when" href="${escapeHtml(item.url)}" target="_blank" rel="noreferrer">${escapeHtml(when)}</a>`
      : "",
    "</header>",
    text,
    renderMedia(item, payload),
    renderLinks(item),
    renderCard(item),
    renderQuoted(item, payload),
    `<footer><a href="${escapeHtml(item.url)}" target="_blank" rel="noreferrer">Open on X</a></footer>`,
    "</article>",
  ].join("\n");
}

const STYLES = `
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 40px 20px 80px;
    background: #0b0f14;
    color: #e7e9ea;
    font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    line-height: 1.55;
  }
  header.page { max-width: 860px; margin: 0 auto 28px; }
  h1 { margin: 0 0 6px; font-size: 26px; letter-spacing: -0.01em; }
  .meta { color: #8a97a5; font-size: 13px; }
  .meta strong { color: #c9d3dd; font-weight: 600; }
  main { max-width: 860px; margin: 0 auto; display: grid; gap: 18px; }
  .card {
    background: #0f151c;
    border: 1px solid #1f2a35;
    border-radius: 16px;
    padding: 18px 20px;
    overflow-wrap: anywhere;
  }
  .card-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px; margin-bottom: 10px; }
  .author { display: inline-flex; align-items: baseline; gap: 5px; text-decoration: none; }
  .handle { color: #fff; font-weight: 700; }
  .verified { color: #1d9bf0; font-size: 12px; }
  .name { color: #8a97a5; font-size: 13px; }
  .when { margin-left: auto; color: #8a97a5; font-size: 12px; text-decoration: none; }
  .text { margin: 0 0 12px; white-space: normal; font-size: 15px; }
  .media-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 8px; margin: 10px 0; }
  .media { display: block; border-radius: 12px; overflow: hidden; border: 1px solid #1f2a35; background: #0b0f14; }
  .media img { display: block; width: 100%; height: auto; }
  .video { width: 100%; border-radius: 12px; margin: 10px 0; background: #000; }
  .links { display: flex; flex-direction: column; gap: 4px; margin: 10px 0; }
  .link { color: #7cc7ff; font-size: 13px; text-decoration: none; }
  .link:hover { text-decoration: underline; }
  .preview {
    display: flex; gap: 12px; align-items: center; margin-top: 12px;
    padding: 10px; border: 1px solid #22303c; border-radius: 12px;
    text-decoration: none; color: inherit; background: #0b1117;
  }
  .preview img { width: 88px; height: 66px; object-fit: cover; border-radius: 8px; flex: none; }
  .preview-text { display: flex; flex-direction: column; gap: 2px; font-size: 13px; min-width: 0; }
  .preview .domain { color: #8a97a5; font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; }
  .preview .desc { color: #8a97a5; font-size: 12px; }
  .quoted { margin-top: 12px; padding: 12px 14px; border: 1px solid #22303c; border-radius: 12px; background: #0b1117; }
  .quoted-head { font-size: 12px; color: #7cc7ff; margin-bottom: 4px; }
  .quoted-head span { color: #8a97a5; }
  .quoted p { margin: 0; font-size: 13px; }
  .quoted-image { max-width: 200px; border-radius: 8px; margin-top: 8px; display: block; }
  footer { margin-top: 12px; }
  footer a { color: #8a97a5; font-size: 12px; text-decoration: none; }
  footer a:hover { color: #7cc7ff; }
  .empty { text-align: center; color: #8a97a5; padding: 60px 0; }
`;

export function buildHtml(payload) {
  const cards = payload.items.map((item, index) => renderItem(item, index, payload)).join("\n");
  const localFiles = payload.downloads ? Object.keys(payload.downloads).length : 0;
  const offlineNote = localFiles
    ? ` · <strong>${localFiles}</strong> media files saved locally`
    : " · media files are linked from X (online)";

  return [
    "<!doctype html>",
    '<html lang="en"><head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>X Bookmarks — ${payload.count} saved</title>`,
    `<style>${STYLES}</style>`,
    "</head><body>",
    '<header class="page">',
    `<h1>X Bookmarks</h1>`,
    `<p class="meta"><strong>${payload.count}</strong> bookmarks · ${payload.stats.images} images · ${payload.stats.videos} videos · ${payload.stats.links} links${offlineNote}<br>Captured ${escapeHtml(
      displayDate(payload.capturedAt)
    )}${payload.stopReason ? ` · ${escapeHtml(payload.stopReason)}` : ""}</p>`,
    "</header>",
    `<main>${cards || '<p class="empty">Nothing captured.</p>'}</main>`,
    "<script>",
    "(function () {",
    "  document.querySelectorAll('[data-remote]').forEach(function (el) {",
    "    el.addEventListener('error', function () {",
    "      if (el.getAttribute('data-fallback') === '1') return;",
    "      el.setAttribute('data-fallback', '1');",
    "      var remote = el.getAttribute('data-remote');",
    "      if (!remote) return;",
    "      el.src = remote;",
    "      if (el.tagName === 'VIDEO') el.load();",
    "    });",
    "  });",
    "})();",
    "</script>",
    "</body></html>",
  ].join("\n");
}

function pad(value) {
  return String(value).padStart(2, "0");
}

export function fileStamp(iso) {
  const date = iso ? new Date(iso) : new Date();
  if (Number.isNaN(date.getTime())) return fileStamp();
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(
    date.getHours()
  )}-${pad(date.getMinutes())}`;
}

export function localDateFolder(iso) {
  const date = iso ? new Date(iso) : new Date();
  if (Number.isNaN(date.getTime())) return localDateFolder();
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
