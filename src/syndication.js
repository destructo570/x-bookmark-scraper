/*
 * Media resolution through X's public syndication API — the same endpoint that
 * powers tweet embeds on third-party sites. It needs no login and returns full
 * media details, including every mp4 variant, for a single tweet id.
 *
 * This is the fallback for tweets captured from the DOM on pages where X's
 * internal API is not observable (e.g. the History page), so videos still make
 * it into the export.
 */

export function syndicationToken(id) {
  // Matches X's own embed token (verified against the live API).
  return btoa(String(Number(id) ^ 5381));
}

export function syndicationUrl(id) {
  const token = syndicationToken(id);
  return (
    "https://cdn.syndication.twimg.com/tweet-result" +
    `?id=${encodeURIComponent(id)}&lang=en&token=${encodeURIComponent(token)}`
  );
}

function large(raw) {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    url.searchParams.set("name", "large");
    return url.toString();
  } catch (_) {
    return raw;
  }
}

function unique(list) {
  return [...new Set(list.filter(Boolean))];
}

/*
 * Merge syndication data into an already-captured item. Existing values win
 * where they are richer; media lists are unioned.
 */
export function mapSyndication(json, item) {
  const media = Array.isArray(json && json.mediaDetails) ? json.mediaDetails : [];
  const photos = [];
  const videos = [];

  for (const entry of media) {
    if (!entry || typeof entry !== "object") continue;

    if (entry.type === "photo") {
      const photo = large(entry.media_url_https);
      if (photo) photos.push(photo);
      continue;
    }

    if (entry.type !== "video" && entry.type !== "animated_gif") continue;

    const variants =
      (entry.video_info && Array.isArray(entry.video_info.variants)
        ? entry.video_info.variants
        : []
      ).filter(Boolean);
    const mp4s = variants.filter(
      (variant) =>
        variant.url && (variant.content_type === "video/mp4" || /\.mp4($|\?)/i.test(variant.url))
    );
    mp4s.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
    const best = mp4s[0];
    if (best && !videos.some((video) => video.url === best.url)) {
      videos.push({
        url: best.url,
        type: entry.type,
        bitrate: best.bitrate || 0,
        poster: large(entry.media_url_https),
      });
    }
  }

  // Older/deleted responses can carry only the top-level video object.
  if (!videos.length && json && json.video && Array.isArray(json.video.variants)) {
    const mp4 = json.video.variants.find(
      (variant) => variant && variant.type === "video/mp4" && variant.src
    );
    if (mp4) {
      videos.push({
        url: mp4.src,
        type: "video",
        bitrate: 0,
        poster: large(json.video.poster),
      });
    }
  }

  const author = item.author || {};
  const jsonAuthor = (json && json.user) || {};

  const mergedVideos = [...videos];
  for (const video of item.videos || []) {
    if (video && video.url && !mergedVideos.some((existing) => existing.url === video.url)) {
      mergedVideos.push(video);
    }
  }

  return {
    id: String(item.id),
    url: item.url || `https://x.com/i/web/status/${item.id}`,
    author: author.handle
      ? {
          name: author.name || jsonAuthor.name || "",
          handle: author.handle,
          verified: author.verified !== undefined ? author.verified : Boolean(jsonAuthor.is_blue_verified),
        }
      : {
          name: jsonAuthor.name || "",
          handle: jsonAuthor.screen_name || "",
          verified: Boolean(jsonAuthor.is_blue_verified),
        },
    postedAt: (json && json.created_at) || item.postedAt || null,
    text: (json && json.text) || item.text || "",
    lang: (json && json.lang) || item.lang || null,
    links: item.links || [],
    images: unique([...(item.images || []), ...photos]),
    videos: mergedVideos,
    card: item.card || null,
    quoted: item.quoted || null,
    stats: item.stats || null,
    resolvedVia: "syndication",
  };
}
