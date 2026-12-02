// Universal Vercel Serverless Extractor (/api/extract)
// Supports YouTube, Dailymotion, TikTok, X/Twitter, Instagram, Facebook, Snapchat,
// Vimeo, Reddit, Pinterest, and all past, present & future video platforms via Deep Media Scan.

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") return res.status(200).end();

  try {
    const rawUrl = (req.method === "GET" ? req.query?.url : req.body?.url)?.trim();
    if (!rawUrl) return res.status(400).json({ error: "Missing video URL" });

    let parsed;
    try {
      parsed = new URL(rawUrl);
      if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("Protocol");
    } catch {
      return res.status(400).json({ error: "Invalid URL" });
    }

    // 1. Direct media file URL check (works for any platform / CDN)
    if (/\.(mp4|webm|mov|m4v|mp3|m4a)(\?|$)/i.test(parsed.pathname)) {
      return res.status(200).json({
        platform: parsed.hostname,
        title: parsed.pathname.split("/").pop() || "Direct Media",
        author: parsed.hostname,
        thumbnail: "",
        duration: 0,
        qualities: [{ label: "Original HD", badge: "Direct", format: "MP4", url: rawUrl }]
      });
    }

    const host = parsed.hostname.toLowerCase();

    if (host.includes("youtube.com") || host.includes("youtu.be")) {
      return res.status(200).json(await extractYouTube(rawUrl));
    }
    if (host.includes("dailymotion.com") || host.includes("dai.ly")) {
      return res.status(200).json(await extractDailymotion(rawUrl));
    }
    if (host.includes("tiktok.com")) {
      return res.status(200).json(await extractTikTok(rawUrl));
    }
    if (host.includes("twitter.com") || host.includes("x.com") || host.includes("t.co")) {
      return res.status(200).json(await extractTwitter(rawUrl));
    }

    // Universal Deep Media Scanner for Instagram, Facebook, Snapchat, Vimeo, Reddit & ANY 2027+ platform
    return res.status(200).json(await extractUniversalDeep(rawUrl));
  } catch (err) {
    return res.status(500).json({ error: err?.message || "Extraction failed" });
  }
}

function extractYouTubeId(urlStr) {
  const u = new URL(urlStr);
  if (u.hostname.includes("youtu.be")) return u.pathname.split("/").filter(Boolean)[0] || null;
  if (u.pathname.includes("/shorts/")) return u.pathname.split("/shorts/")[1]?.split("/")[0] || null;
  if (u.pathname.includes("/embed/")) return u.pathname.split("/embed/")[1]?.split("/")[0] || null;
  return u.searchParams.get("v");
}

async function extractYouTube(urlStr) {
  const videoId = extractYouTubeId(urlStr);
  if (!videoId) throw new Error("Invalid YouTube link");

  let title = "YouTube Video";
  let author = "YouTube";
  let thumbnail = `https://img.youtube.com/vi/${videoId}/hqdefault.jpg`;
  let duration = 0;
  let qualities = [];

  try {
    const oRes = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(urlStr)}&format=json`);
    if (oRes.ok) {
      const o = await oRes.json();
      title = o.title || title;
      author = o.author_name || author;
      thumbnail = o.thumbnail_url || thumbnail;
    }
  } catch {}

  // 1. Try Piped public API instances (returns direct proxied MP4 + Audio streams)
  const pipedHosts = [
    "https://pipedapi.kavin.rocks",
    "https://pipedapi.adminforge.de",
    "https://api.piped.private.coffee",
    "https://api.piped.yt"
  ];
  for (const host of pipedHosts) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4500);
      const r = await fetch(`${host}/streams/${videoId}`, { signal: controller.signal });
      clearTimeout(timer);
      if (!r.ok) continue;
      const data = await r.json();
      title = data.title || title;
      author = data.uploader || author;
      thumbnail = data.thumbnailUrl || thumbnail;
      duration = Number(data.duration || duration);

      const seen = new Set();
      const list = [];
      for (const f of data.videoStreams || []) {
        const resLabel = f.quality || (f.height ? `${f.height}p` : "");
        if (f.url && resLabel && String(f.mimeType || "").includes("mp4") && !seen.has(resLabel)) {
          seen.add(resLabel);
          const h = f.height || parseInt(resLabel, 10) || 360;
          list.push({
            height: h,
            label: resLabel,
            badge: f.videoOnly ? (h >= 1080 ? "Full HD" : h >= 720 ? "HD" : "MP4") : "HD • Video+Audio",
            format: f.videoOnly ? "MP4 Video" : "MP4 (Video + Audio)",
            url: f.url
          });
        }
      }
      const audio = (data.audioStreams || []).find((f) => f.url && String(f.mimeType || "").includes("mp4"))
        || (data.audioStreams || []).find((f) => f.url);
      if (audio) {
        list.push({ height: -1, label: "Audio", badge: "M4A / MP3", format: "Audio Track", url: audio.url });
      }
      if (list.length) {
        list.sort((a, b) => b.height - a.height);
        qualities = list;
        break;
      }
    } catch {}
  }

  // 2. Try Invidious public API instances (dynamic healthy discovery + fallbacks)
  let invidiousHosts = [
    "https://inv.nadeko.net",
    "https://invidious.nerdvpn.de",
    "https://yewtu.be",
    "https://invidious.privacyredirect.com"
  ];
  try {
    const ic = new AbortController();
    const it = setTimeout(() => ic.abort(), 3500);
    const ir = await fetch("https://api.invidious.io/instances.json?sort_by=health", { signal: ic.signal });
    clearTimeout(it);
    if (ir.ok) {
      const iArr = await ir.json();
      if (Array.isArray(iArr)) {
        const discovered = iArr
          .filter((x) => Array.isArray(x) && x[1]?.type === "https" && x[1]?.api)
          .map((x) => String(x[1].uri || "").replace(/\/$/, ""))
          .filter((u) => u.startsWith("https://"))
          .slice(0, 6);
        if (discovered.length) invidiousHosts = Array.from(new Set([...discovered, ...invidiousHosts]));
      }
    }
  } catch {}
  if (!qualities.length) for (const host of invidiousHosts) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4500);
      const r = await fetch(`${host}/api/v1/videos/${videoId}`, { signal: controller.signal });
      clearTimeout(timer);
      if (!r.ok) continue;
      const data = await r.json();
      title = data.title || title;
      author = data.author || author;
      duration = Number(data.lengthSeconds || duration);

      const seen = new Set();
      const list = [];
      for (const f of data.formatStreams || []) {
        const resLabel = f.resolution || f.qualityLabel || "";
        if (f.url && resLabel && !seen.has(resLabel)) {
          seen.add(resLabel);
          const h = parseInt(resLabel, 10) || 360;
          list.push({
            height: h,
            label: resLabel,
            badge: h >= 720 ? "HD • Video+Audio" : "MP4 • Video+Audio",
            format: "MP4 (Ready to Play)",
            url: f.url
          });
        }
      }
      for (const f of data.adaptiveFormats || []) {
        const resLabel = f.resolution || f.qualityLabel || "";
        if (f.url && resLabel && String(f.type || "").includes("video/mp4") && !seen.has(resLabel)) {
          seen.add(resLabel);
          const h = parseInt(resLabel, 10) || 0;
          list.push({
            height: h,
            label: resLabel,
            badge: h >= 1080 ? "Full HD" : h >= 720 ? "HD" : "MP4",
            format: "MP4 Video",
            url: f.url
          });
        }
      }
      const audio = (data.adaptiveFormats || []).find((f) => f.url && String(f.type || "").includes("audio/mp4"));
      if (audio) {
        list.push({ height: -1, label: "Audio", badge: "M4A / MP3", format: "Audio Track", url: audio.url });
      }
      if (list.length) {
        list.sort((a, b) => b.height - a.height);
        qualities = list;
        break;
      }
    } catch {}
  }

  // Fallback to InnerTube clients if Invidious did not return streams
  if (!qualities.length) {
    const clients = [
      {
        clientName: "ANDROID",
        clientVersion: "19.09.37",
        androidSdkVersion: 33,
        ua: "com.google.android.youtube/19.09.37 (Linux; U; Android 13) gzip"
      },
      {
        clientName: "TVHTML5_SIMPLY_EMBEDDED_PLAYER",
        clientVersion: "2.0",
        ua: "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)"
      }
    ];
    for (const c of clients) {
      try {
        const pRes = await fetch("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
          method: "POST",
          headers: { "Content-Type": "application/json", "User-Agent": c.ua },
          body: JSON.stringify({
            context: { client: { ...c, hl: "en", gl: "US" } },
            videoId
          })
        });
        if (!pRes.ok) continue;
        const data = await pRes.json();
        const streaming = data?.streamingData;
        if (!streaming) continue;

        const seen = new Set();
        const list = [];
        for (const f of streaming.formats || []) {
          if (f.url && f.qualityLabel && !seen.has(f.qualityLabel)) {
            seen.add(f.qualityLabel);
            list.push({
              height: f.height || 360,
              label: f.qualityLabel,
              badge: (f.height || 0) >= 720 ? "HD • Video+Audio" : "MP4",
              format: "MP4 (Video + Audio)",
              url: f.url
            });
          }
        }
        for (const f of streaming.adaptiveFormats || []) {
          if (f.url && f.qualityLabel && f.mimeType?.includes("video/mp4") && !seen.has(f.qualityLabel)) {
            seen.add(f.qualityLabel);
            list.push({
              height: f.height || 0,
              label: f.qualityLabel,
              badge: (f.height || 0) >= 1080 ? "Full HD" : (f.height || 0) >= 720 ? "HD" : "MP4",
              format: "MP4 Video",
              url: f.url
            });
          }
        }
        const audio = (streaming.adaptiveFormats || []).find((f) => f.url && f.mimeType?.startsWith("audio/mp4"));
        if (audio) {
          list.push({ height: -1, label: "Audio", badge: "M4A", format: "Audio Track", url: audio.url });
        }
        if (list.length) {
          list.sort((a, b) => b.height - a.height);
          qualities = list;
          break;
        }
      } catch {}
    }
  }

  return { platform: "youtube", title, author, thumbnail, duration, qualities };
}

async function extractDailymotion(urlStr) {
  const u = new URL(urlStr);
  let dmId = u.hostname.includes("dai.ly")
    ? u.pathname.split("/").filter(Boolean)[0]
    : (u.pathname.match(/\/video\/([a-zA-Z0-9]+)/)?.[1] || null);
  if (!dmId) throw new Error("Invalid Dailymotion link");

  const metaRes = await fetch(`https://www.dailymotion.com/player/metadata/video/${encodeURIComponent(dmId)}`);
  if (!metaRes.ok) throw new Error("Dailymotion metadata unavailable");
  const meta = await metaRes.json();

  const qualities = [];
  const qObj = meta.qualities || {};
  const seen = new Set();

  for (const qKey of ["1080", "720", "480", "380", "360", "240"]) {
    const list = qObj[qKey];
    if (!Array.isArray(list) || !list.length) continue;
    const picked = list.find((item) => item.type === "video/mp4" && item.url) || list.find((item) => item.url);
    const label = qKey === "380" ? "360p" : `${qKey}p`;
    if (picked && !seen.has(label)) {
      seen.add(label);
      qualities.push({
        height: Number(qKey) || 360,
        label,
        badge: Number(qKey) >= 1080 ? "Full HD" : Number(qKey) >= 720 ? "HD" : "SD",
        format: picked.type === "video/mp4" ? "MP4 • H.264" : "HLS Video",
        url: picked.url
      });
    }
  }

  // Modern Dailymotion metadata returns HLS master playlist under qualities.auto
  if (!qualities.length && Array.isArray(qObj.auto) && qObj.auto[0]?.url) {
    try {
      const m3u8Url = qObj.auto[0].url;
      const m3Res = await fetch(m3u8Url);
      if (m3Res.ok) {
        const m3Text = await m3Res.text();
        const lines = m3Text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i].trim();
          if (!line.startsWith("#EXT-X-STREAM-INF")) continue;
          const nextLine = (lines[i + 1] || "").trim();
          if (!nextLine || nextLine.startsWith("#")) continue;
          const nameMatch = line.match(/NAME="([^"]+)"/i);
          const resMatch = line.match(/RESOLUTION=\d+x(\d+)/i);
          const rawQ = nameMatch ? nameMatch[1] : (resMatch ? resMatch[1] : "");
          const normQ = rawQ === "380" ? "360" : rawQ;
          const h = parseInt(normQ, 10) || parseInt(resMatch?.[1] || "360", 10) || 360;
          const label = normQ ? `${normQ}p` : `${h}p`;
          if (!seen.has(label)) {
            seen.add(label);
            qualities.push({
              height: h,
              label,
              badge: h >= 1080 ? "Full HD" : h >= 720 ? "HD" : "SD",
              format: "HLS Video",
              url: new URL(nextLine, m3Res.url || m3u8Url).toString()
            });
          }
        }
        qualities.sort((a, b) => (b.height || 0) - (a.height || 0));
      }
    } catch {}
  }

  return {
    platform: "dailymotion",
    title: meta.title || "Dailymotion Video",
    author: meta.owner?.screenname || "Dailymotion",
    thumbnail: meta.posters?.["720"] || meta.posters?.["480"] || "",
    duration: Number(meta.duration || 0),
    qualities
  };
}

async function extractTikTok(urlStr) {
  const res = await fetch(`https://www.tikwm.com/api/?url=${encodeURIComponent(urlStr)}&hd=1`);
  if (!res.ok) throw new Error("TikTok lookup failed");
  const json = await res.json();
  const d = json?.data;
  if (!d) throw new Error("TikTok video not found");

  const qualities = [];
  if (d.hdplay) qualities.push({ label: "1080p HD", badge: "No Watermark", format: "MP4 • HD", url: d.hdplay });
  if (d.play) qualities.push({ label: "720p", badge: "No Watermark", format: "MP4", url: d.play });
  if (d.wmplay) qualities.push({ label: "360p", badge: "Standard", format: "MP4", url: d.wmplay });
  if (d.music) qualities.push({ label: "Audio", badge: "MP3", format: "Original Sound", url: d.music });

  return {
    platform: "tiktok",
    title: d.title || "TikTok Video",
    author: d.author?.nickname || d.author?.unique_id || "TikTok",
    thumbnail: d.cover || d.origin_cover || "",
    duration: Number(d.duration || 0),
    qualities
  };
}

async function extractTwitter(urlStr) {
  const u = new URL(urlStr);
  const res = await fetch(`https://api.fxtwitter.com${u.pathname}`);
  if (!res.ok) throw new Error("X/Twitter lookup failed");
  const json = await res.json();
  const tweet = json?.tweet;
  const videos = tweet?.media?.videos || [];
  const qualities = [];

  if (videos.length) {
    const v = videos[0];
    const variants = (v.variants || [])
      .filter((x) => x.content_type === "video/mp4" && x.url)
      .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));

    variants.forEach((variant, idx) => {
      const m = variant.url.match(/\/(\d+)x(\d+)\//);
      const h = m ? Math.min(Number(m[1]), Number(m[2])) : 0;
      const label = h >= 1080 ? "1080p" : h >= 720 ? "720p" : h >= 480 ? "480p" : h > 0 ? `${h}p` : `HD ${idx + 1}`;
      qualities.push({ label, badge: idx === 0 ? "Best HD" : "MP4", format: "MP4", url: variant.url });
    });
  }

  return {
    platform: "twitter",
    title: tweet?.text || "X / Twitter Video",
    author: tweet?.author?.name || "X / Twitter",
    thumbnail: videos[0]?.thumbnail_url || "",
    duration: Number(videos[0]?.duration || 0),
    qualities
  };
}

// Universal Deep Media Scanner — works on Instagram, Facebook, Snapchat, Vimeo, Reddit,
// AND any future (2027+) video platform using OpenGraph, JSON-LD, <video>, or embedded streams.
async function extractUniversalDeep(urlStr, depth = 0) {
  const res = await fetch(urlStr, {
    redirect: "follow",
    headers: {
      "User-Agent": "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36",
      "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9"
    }
  });
  const finalUrl = res.url || urlStr;
  const html = await res.text();
  const base = new URL(finalUrl);

  const pickMeta = (prop) => {
    const r1 = new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]+content=["']([^"']+)["']`, "i");
    const r2 = new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${prop}["']`, "i");
    const m = html.match(r1) || html.match(r2);
    return m ? decodeEntities(m[1]) : "";
  };

  const title = pickMeta("og:title") || pickMeta("twitter:title") || (html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1] || "Social Video").trim();
  const thumbnail = pickMeta("og:image") || pickMeta("twitter:image") || "";

  const qualities = [];
  const seen = new Set();
  const addQuality = (label, badge, format, rawCandidate) => {
    if (!rawCandidate) return;
    let resolved = decodeEntities(rawCandidate).replace(/\\u0025/g, "%").replace(/\\u0026/g, "&").replace(/\\\//g, "/").trim();
    if (resolved.startsWith("//")) resolved = `${base.protocol}${resolved}`;
    else if (resolved.startsWith("/")) resolved = `${base.origin}${resolved}`;
    if (!/^https?:\/\//i.test(resolved) || seen.has(resolved)) return;
    seen.add(resolved);
    qualities.push({ label, badge, format, url: resolved });
  };

  // 1. JSON HD/SD patterns (Facebook, Instagram, Snapchat, Threads, generic APIs)
  const jsonPatterns = [
    { re: /"(?:playable_url_quality_hd|browser_native_hd_url|hd_src|hd_src_no_ratelimit|video_url|mp4Url)"\s*:\s*"([^"]+)"/g, label: "1080p / HD", badge: "HD" },
    { re: /"(?:contentUrl|playbackUrl|streamUrl)"\s*:\s*"(https?:[^"]+\.(?:mp4|webm|m3u8)[^"]*)"/gi, label: "Original HD", badge: "MP4" },
    { re: /"(?:playable_url|browser_native_sd_url|sd_src|sd_src_no_ratelimit)"\s*:\s*"([^"]+)"/g, label: "360p / SD", badge: "SD" }
  ];
  for (const p of jsonPatterns) {
    let m;
    while ((m = p.re.exec(html)) !== null) {
      addQuality(p.label, p.badge, "MP4", m[1]);
    }
  }

  // 2. OpenGraph / Twitter meta video tags
  addQuality("Original HD", "MP4", "Direct Video", pickMeta("og:video:secure_url") || pickMeta("og:video:url") || pickMeta("og:video") || pickMeta("twitter:player:stream"));

  // 3. HTML5 <video> / <source> tags
  const sourceRegex = /<(?:video|source)[^>]+(?:src|data-src)=["']([^"']+)["']/gi;
  let sm;
  while ((sm = sourceRegex.exec(html)) !== null) {
    if (/\.(mp4|webm|mov|m4v|m3u8)/i.test(sm[1]) || sm[1].includes("video")) {
      addQuality("Original Video", "MP4", "HTML5 Stream", sm[1]);
    }
  }

  // 4. Direct .mp4 / .m3u8 URLs embedded anywhere in scripts
  const rawMediaRegex = /https?:\/\/[^\s"'<>\\]+\.(?:mp4|webm|m4v)(?:\?[^\s"'<>\\]*)?/gi;
  let rm;
  while ((rm = rawMediaRegex.exec(html)) !== null && qualities.length < 6) {
    addQuality(qualities.length === 0 ? "Original HD" : `Stream ${qualities.length + 1}`, "MP4", "Direct MP4", rm[0]);
  }

  // 5. Recurse 1 hop into embedded iframe players if no direct media found yet
  if (!qualities.length && depth === 0) {
    const iframeMatch = html.match(/<iframe[^>]+src=["']([^"']+)["']/i);
    if (iframeMatch?.[1]) {
      try {
        const iframeUrl = new URL(iframeMatch[1], base).toString();
        const nested = await extractUniversalDeep(iframeUrl, 1);
        if (nested.qualities?.length) return { ...nested, title: title || nested.title, thumbnail: thumbnail || nested.thumbnail };
      } catch {}
    }
  }

  return { title, author: base.hostname, thumbnail, duration: 0, qualities };
}

function decodeEntities(s) {
  return String(s || "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}
