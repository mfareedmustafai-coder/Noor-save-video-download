// Combined Vercel Serverless Backend (handles both /api/extract and /api/download)
// Works directly at project root alongside index.html and vercel.json — no folders needed.

const UA = "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Range");
  res.setHeader("Access-Control-Expose-Headers", "Content-Range, Content-Length, Accept-Ranges, Content-Type");

  if (req.method === "OPTIONS") return res.status(200).end();

  const urlObj = (() => {
    try { return new URL(req.url || "/", "http://localhost"); } catch { return null; }
  })();
  const sp = urlObj ? urlObj.searchParams : null;
  const getParam = (k) => (req.query && req.query[k] !== undefined ? req.query[k] : sp?.get(k) ?? undefined);

  const urlPath = (urlObj ? urlObj.pathname : String(req.url || "")).toLowerCase();
  const isDownloadRequest =
    req.method === "HEAD" ||
    getParam("download") === "1" ||
    getParam("ping") === "1" ||
    getParam("probe") === "1" ||
    getParam("raw") === "1" ||
    getParam("start") !== undefined ||
    Boolean(getParam("filename")) ||
    urlPath.includes("/download");

  if (isDownloadRequest) {
    return handleDownload(req, res, getParam);
  }
  return handleExtract(req, res, getParam);
};

// ============================================================================
// 1. STREAM / CHUNKED FILE DOWNLOAD PROXY (/api/download)
// ============================================================================
function buildMediaHeaders(parsedUrl) {
  const h = parsedUrl.hostname.toLowerCase();
  if (h.includes("googlevideo.com")) {
    const clientType = String(parsedUrl.searchParams.get("c") || "").toUpperCase();
    if (clientType === "IOS") {
      return {
        "User-Agent": "com.google.ios.youtube/19.45.4 (iPhone16,2; U; CPU iOS 18_1_0 like Mac OS X;)",
        "Accept": "*/*",
        "Accept-Encoding": "identity"
      };
    }
    if (clientType === "ANDROID_VR") {
      return {
        "User-Agent": "com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip",
        "Accept": "*/*",
        "Accept-Encoding": "identity"
      };
    }
    if (clientType.startsWith("ANDROID")) {
      return {
        "User-Agent": "com.google.android.youtube/19.44.38 (Linux; U; Android 14) gzip",
        "Accept": "*/*",
        "Accept-Encoding": "identity"
      };
    }
    if (clientType.startsWith("TVHTML5")) {
      return {
        "User-Agent": "Mozilla/5.0 (ChromiumStylePlatform) Cobalt/Version",
        "Referer": "https://www.youtube.com/",
        "Origin": "https://www.youtube.com",
        "Accept": "*/*",
        "Accept-Encoding": "identity"
      };
    }
    return {
      "User-Agent": UA,
      "Referer": "https://www.youtube.com/",
      "Origin": "https://www.youtube.com",
      "Accept": "*/*",
      "Accept-Encoding": "identity"
    };
  }

  const headers = {
    "User-Agent": UA,
    "Accept": "*/*",
    "Accept-Encoding": "identity"
  };
  if (h.includes("dmcdn.net") || h.includes("dailymotion.com")) {
    headers["Referer"] = "https://www.dailymotion.com/";
  } else if (h.includes("youtube.com") || h.includes("ytimg.com")) {
    headers["Referer"] = "https://www.youtube.com/";
  } else if (h.includes("tiktok")) {
    headers["Referer"] = "https://www.tiktok.com/";
  } else if (h.includes("fbcdn.net") || h.includes("facebook.com")) {
    headers["Referer"] = "https://www.facebook.com/";
  } else if (h.includes("cdninstagram.com") || h.includes("instagram.com")) {
    headers["Referer"] = "https://www.instagram.com/";
  }
  return headers;
}

async function fetchMediaCandidate(urlStr, extraHeaders = {}, timeoutMs = 15000) {
  const parsed = new URL(urlStr);
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error("Invalid protocol");
  }
  const doFetch = async (target, hdrs) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(target, {
        redirect: "follow",
        headers: { ...buildMediaHeaders(parsed), ...hdrs },
        signal: controller.signal
      });
    } finally {
      clearTimeout(timer);
    }
  };

  let upstream = await doFetch(urlStr, extraHeaders);
  if (upstream.status === 403 && parsed.hostname.includes("googlevideo.com") && extraHeaders.Range) {
    const m = String(extraHeaders.Range).match(/bytes=(\d+-\d+)/);
    if (m) {
      try { upstream.body?.cancel(); } catch {}
      const rangeUrl = new URL(urlStr);
      rangeUrl.searchParams.set("range", m[1]);
      const noRangeHdrs = { ...extraHeaders };
      delete noRangeHdrs.Range;
      upstream = await doFetch(rangeUrl.toString(), noRangeHdrs);
    }
  }
  return { upstream, parsed };
}

async function probeStreamReachable(urlStr, fallbackUrl = "") {
  const list = [urlStr, fallbackUrl].filter((u) => typeof u === "string" && u.startsWith("http"));
  for (const candidate of list) {
    try {
      const { upstream } = await fetchMediaCandidate(candidate, { "Range": "bytes=0-511" }, 4000);
      const ct = (upstream.headers.get("content-type") || "").toLowerCase();
      try { upstream.body?.cancel(); } catch {}
      if ((upstream.ok || upstream.status === 206) && !ct.includes("text/html") && !ct.includes("application/json")) {
        return true;
      }
    } catch {}
  }
  return false;
}

async function streamM3u8ToResponse(playlistUrl, safeFilename, res) {
  const { upstream: plRes } = await fetchMediaCandidate(playlistUrl);
  if (!plRes.ok) return false;
  let text = await plRes.text();
  let basePlaylistUrl = plRes.url || playlistUrl;

  if (text.includes("#EXT-X-STREAM-INF")) {
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    if (!lines.length) return false;
    const subUrl = new URL(lines[lines.length - 1], basePlaylistUrl).toString();
    const { upstream: subRes } = await fetchMediaCandidate(subUrl);
    if (!subRes.ok) return false;
    text = await subRes.text();
    basePlaylistUrl = subRes.url || subUrl;
  }

  const segLines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  if (!segLines.length) return false;

  const tsFilename = safeFilename.replace(/\.(mp4|m4a)$/i, ".ts");
  res.setHeader("Content-Disposition", `attachment; filename="${tsFilename}"`);
  res.setHeader("Content-Type", "video/mp2t");
  res.setHeader("Cache-Control", "no-store");

  const BATCH = 5;
  for (let i = 0; i < segLines.length; i += BATCH) {
    const slice = segLines.slice(i, i + BATCH);
    const buffers = await Promise.all(slice.map(async (seg) => {
      try {
        const segUrl = new URL(seg, basePlaylistUrl).toString();
        const { upstream: segRes } = await fetchMediaCandidate(segUrl);
        if (!segRes.ok) return null;
        return Buffer.from(await segRes.arrayBuffer());
      } catch {
        return null;
      }
    }));
    for (const buf of buffers) {
      if (buf && buf.length) res.write(buf);
    }
  }
  res.end();
  return true;
}

function parseTotalSizeFromHeaders(headers, status) {
  const cr = headers.get("content-range") || "";
  const m = cr.match(/\/(\d+)\s*$/);
  if (m) return Number(m[1]) || 0;
  if (status === 200) {
    return Number(headers.get("content-length") || 0) || 0;
  }
  return 0;
}

const ytLambdaCache = new Map();

async function getSameIpYouTubeCandidates(ytId, itag) {
  if (!ytId) return [];
  const cacheKey = `${ytId}:${itag || ""}`;
  const cached = ytLambdaCache.get(cacheKey);
  if (cached && cached.exp > Date.now()) {
    return cached.urls;
  }
  try {
    const info = await extractYouTube(`https://www.youtube.com/watch?v=${encodeURIComponent(ytId)}`);
    const qs = info?.qualities || [];
    const match = (itag && qs.find((q) => String(q.itag || "") === String(itag)))
      || (itag === "140" && qs.find((q) => q.height === -1))
      || qs[0];
    if (match) {
      const urls = [match.url, match.fallbackUrl].filter((u) => typeof u === "string" && u.startsWith("http"));
      if (urls.length) {
        ytLambdaCache.set(cacheKey, { urls, exp: Date.now() + 240000 });
      }
      return urls;
    }
  } catch {}
  return [];
}

async function handleDownload(req, res, getParam) {
  try {
    if (req.method === "HEAD" || getParam("ping") === "1") {
      return res.status(200).send("ok");
    }

    const targetUrl = getParam("url");
    const fallbackUrl = getParam("fallback");
    const ytId = getParam("ytId") || "";
    const itag = getParam("itag") || "";
    const rawName = getParam("filename") || "NoorSave_video.mp4";
    if (!targetUrl || typeof targetUrl !== "string") {
      return res.status(400).send("Missing url parameter");
    }

    const safeFilename = String(rawName).replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 100) || "NoorSave_video.mp4";
    const candidates = [targetUrl];
    if (fallbackUrl && typeof fallbackUrl === "string" && fallbackUrl !== targetUrl) {
      candidates.push(fallbackUrl);
    }

    const getExtendedCandidates = async () => {
      if (!ytId) return candidates;
      const fresh = await getSameIpYouTubeCandidates(ytId, itag);
      return Array.from(new Set([...candidates, ...fresh]));
    };

    // Raw text mode for HLS .m3u8 playlists
    if (getParam("raw") === "1") {
      for (const candidate of candidates) {
        try {
          const { upstream } = await fetchMediaCandidate(candidate, {}, 10000);
          if (!upstream.ok) continue;
          const ct = (upstream.headers.get("content-type") || "").toLowerCase();
          if (ct.includes("text/html")) continue;
          const text = await upstream.text();
          if (text && !text.trim().startsWith("<")) {
            res.setHeader("Content-Type", "text/plain; charset=utf-8");
            res.setHeader("Cache-Control", "no-store");
            return res.status(200).send(text);
          }
        } catch {}
      }
      return res.status(502).send("Playlist unavailable");
    }

    // Probe mode: checks reachability, content-type, exact size, and Range support
    if (getParam("probe") === "1") {
      const tryProbeList = async (list) => {
        for (const candidate of list) {
          try {
            const parsed = new URL(candidate);
            if (!["http:", "https:"].includes(parsed.protocol)) continue;
            if (parsed.pathname.toLowerCase().includes(".m3u8")) {
              const { upstream: plRes } = await fetchMediaCandidate(candidate, {}, 8000);
              if (plRes.ok) {
                const txt = await plRes.text();
                if (txt.includes("#EXTM3U")) {
                  return { ok: true, url: candidate, isHls: true, size: 0, acceptRanges: false };
                }
              }
              continue;
            }

            let { upstream: r } = await fetchMediaCandidate(candidate, { "Range": "bytes=0-1023" }, 9000);
            if (!r.ok && r.status !== 206) {
              try { r.body?.cancel(); } catch {}
              ({ upstream: r } = await fetchMediaCandidate(candidate, {}, 9000));
            }
            if (r.ok || r.status === 206) {
              const ct = (r.headers.get("content-type") || "").toLowerCase();
              if (ct.includes("text/html") || ct.includes("application/json")) {
                try { r.body?.cancel(); } catch {}
                continue;
              }
              if (ct.includes("mpegurl")) {
                const txt = await r.text();
                if (txt.includes("#EXTM3U")) {
                  return { ok: true, url: candidate, isHls: true, size: 0, acceptRanges: false };
                }
                continue;
              }
              const size = parseTotalSizeFromHeaders(r.headers, r.status);
              const acceptRanges = r.status === 206 || (r.headers.get("accept-ranges") || "").toLowerCase() === "bytes";
              try { r.body?.cancel(); } catch {}
              return { ok: true, url: candidate, isHls: false, size, acceptRanges, contentType: ct };
            }
          } catch {}
        }
        return null;
      };

      const probed = (await tryProbeList(candidates)) || (ytId ? await tryProbeList(await getSameIpYouTubeCandidates(ytId, itag)) : null);
      if (probed) return res.status(200).json(probed);
      return res.status(502).json({ ok: false, error: "Upstream unavailable" });
    }

    // Chunked Range mode (<= 4MB per request so Vercel never times out or hits payload limits)
    const startParam = getParam("start");
    const endParam = getParam("end");
    if (startParam !== undefined && endParam !== undefined) {
      const start = Math.max(0, parseInt(String(startParam), 10) || 0);
      const end = Math.max(start, parseInt(String(endParam), 10) || start);
      if (end - start > 4 * 1024 * 1024) {
        return res.status(400).send("Chunk too large");
      }
      const list = (ytId && ytLambdaCache.has(`${ytId}:${itag}`))
        ? await getExtendedCandidates()
        : candidates;
      const tryChunk = async (urls) => {
        for (const candidate of urls) {
          try {
            const { upstream } = await fetchMediaCandidate(candidate, { "Range": `bytes=${start}-${end}` }, 14000);
            if (!upstream.ok && upstream.status !== 206) continue;
            const ct = (upstream.headers.get("content-type") || "application/octet-stream").toLowerCase();
            if (ct.includes("text/html") || ct.includes("application/json")) continue;

            const buf = Buffer.from(await upstream.arrayBuffer());
            res.setHeader("Content-Type", ct);
            const cr = upstream.headers.get("content-range");
            if (cr) res.setHeader("Content-Range", cr);
            res.setHeader("Content-Length", String(buf.length));
            res.setHeader("Cache-Control", "no-store");
            res.status(upstream.status).send(buf);
            return true;
          } catch {}
        }
        return false;
      };
      if (await tryChunk(list)) return;
      if (ytId && await tryChunk(await getSameIpYouTubeCandidates(ytId, itag))) return;
      return res.status(502).send("Chunk fetch failed");
    }

    // Direct / full stream download mode
    for (const candidate of candidates) {
      try {
        if (candidate.toLowerCase().includes(".m3u8")) {
          const ok = await streamM3u8ToResponse(candidate, safeFilename, res);
          if (ok) return;
          continue;
        }

        const extra = req.headers.range ? { "Range": req.headers.range } : {};
        const { upstream } = await fetchMediaCandidate(candidate, extra, 20000);
        if ((!upstream.ok && upstream.status !== 206) || !upstream.body) continue;

        const contentType = (upstream.headers.get("content-type") || "application/octet-stream").toLowerCase();
        if (contentType.includes("mpegurl")) {
          try { upstream.body.cancel(); } catch {}
          const ok = await streamM3u8ToResponse(candidate, safeFilename, res);
          if (ok) return;
          continue;
        }
        if (contentType.includes("text/html") || contentType.includes("application/json")) continue;

        const contentLength = upstream.headers.get("content-length");
        const contentRange = upstream.headers.get("content-range");
        res.status(upstream.status);
        res.setHeader("Content-Disposition", `attachment; filename="${safeFilename}"`);
        res.setHeader("Content-Type", contentType);
        if (contentLength) res.setHeader("Content-Length", contentLength);
        if (contentRange) res.setHeader("Content-Range", contentRange);
        res.setHeader("Accept-Ranges", "bytes");
        res.setHeader("Cache-Control", "no-store");

        const reader = upstream.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(Buffer.from(value));
        }
        res.end();
        return;
      } catch {}
    }

    if (!res.headersSent) {
      return res.status(502).send("Unable to fetch upstream media");
    }
    res.end();
  } catch {
    if (!res.headersSent) {
      res.status(500).send("Download proxy error");
    } else {
      res.end();
    }
  }
}

// ============================================================================
// 2. UNIVERSAL VIDEO EXTRACTOR (/api/extract)
// ============================================================================
async function handleExtract(req, res, getParam) {
  try {
    const bodyObj = typeof req.body === "string" ? (() => { try { return JSON.parse(req.body); } catch { return {}; } })() : (req.body || {});
    const rawUrl = (req.method === "GET" ? getParam("url") : bodyObj?.url)?.trim();
    if (!rawUrl) return res.status(400).json({ error: "Missing video URL" });

    let parsed;
    try {
      parsed = new URL(rawUrl);
      if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("Protocol");
    } catch {
      return res.status(400).json({ error: "Invalid URL" });
    }

    if (/\.(mp4|webm|mov|m4v|mp3|m4a)(\?|$)/i.test(parsed.pathname)) {
      return res.status(200).json({
        platform: parsed.hostname,
        title: parsed.pathname.split("/").pop() || "Direct Media",
        author: parsed.hostname,
        thumbnail: "",
        duration: 0,
        qualities: [{ label: "Original HD", badge: "Video + Audio", format: "MP4", url: rawUrl, hasAudio: true }]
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
  if (u.pathname.includes("/live/")) return u.pathname.split("/live/")[1]?.split("/")[0] || null;
  return u.searchParams.get("v");
}

function buildYouTubeQualitiesFromStreamingData(streaming, videoId = "", fallbackAudioHostUrl = "") {
  const muxedMap = new Map();
  const adaptiveVideoMap = new Map();
  let bestAudio = null;

  // Prefer mp4a (AAC in M4A) audio for universal MP4 muxing
  for (const f of streaming.adaptiveFormats || []) {
    if (!f.url) continue;
    const mt = String(f.mimeType || "").toLowerCase();
    if (mt.includes("audio/mp4")) {
      if (!bestAudio || Number(f.bitrate || 0) > Number(bestAudio.bitrate || 0)) {
        bestAudio = f;
      }
    }
  }
  if (!bestAudio) {
    bestAudio = (streaming.adaptiveFormats || []).find((f) => f.url && String(f.mimeType || "").toLowerCase().startsWith("audio/")) || null;
  }
  const audioUrl = bestAudio?.url || fallbackAudioHostUrl || "";
  const audioItag = String(bestAudio?.itag || "140");

  // Collect muxed formats (already contain Video + Audio)
  for (const f of streaming.formats || []) {
    if (!f.url || !f.qualityLabel) continue;
    const h = Number(f.height || parseInt(f.qualityLabel, 10) || 360);
    const label = `${h}p`;
    if (!muxedMap.has(label)) {
      muxedMap.set(label, {
        ytId: videoId,
        itag: String(f.itag || (h >= 720 ? "22" : "18")),
        height: h,
        label,
        badge: h >= 720 ? "HD • Video + Audio" : "Video + Audio",
        format: "MP4 (Video + Audio)",
        url: f.url,
        muxAudioUrl: "",
        muxAudioItag: "",
        hasAudio: true
      });
    }
  }

  // Collect adaptive video/mp4 formats (prefer avc1 H.264 over av01 for max compatibility)
  for (const f of streaming.adaptiveFormats || []) {
    if (!f.url || !f.qualityLabel) continue;
    const mt = String(f.mimeType || "").toLowerCase();
    if (!mt.includes("video/mp4")) continue;
    const h = Number(f.height || parseInt(f.qualityLabel, 10) || 0);
    if (!h) continue;
    const label = `${h}p`;
    if (muxedMap.has(label)) continue;

    const isAvc = mt.includes("avc1");
    const prev = adaptiveVideoMap.get(label);
    if (!prev || (isAvc && !prev.isAvc)) {
      adaptiveVideoMap.set(label, {
        isAvc,
        ytId: videoId,
        itag: String(f.itag || ""),
        height: h,
        label,
        badge: audioUrl
          ? (h >= 1080 ? "Full HD • Video + Audio" : h >= 720 ? "HD • Video + Audio" : "Video + Audio")
          : (h >= 1080 ? "Full HD" : h >= 720 ? "HD" : "MP4"),
        format: audioUrl ? "MP4 (Video + Audio)" : "MP4 Video",
        url: f.url,
        muxAudioUrl: audioUrl,
        muxAudioItag: audioUrl ? audioItag : "",
        hasAudio: Boolean(audioUrl)
      });
    }
  }

  const list = [...muxedMap.values(), ...Array.from(adaptiveVideoMap.values()).map(({ isAvc, ...rest }) => rest)];
  list.sort((a, b) => (b.height || 0) - (a.height || 0));

  if (audioUrl) {
    list.push({
      ytId: videoId,
      itag: audioItag,
      height: -1,
      label: "Audio",
      badge: "M4A • Audio",
      format: "Audio Track Only",
      url: audioUrl,
      muxAudioUrl: "",
      muxAudioItag: "",
      hasAudio: true
    });
  }

  return list;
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

  // 1. Primary: YouTube InnerTube multi-client extraction (verified reachable!)
  const clients = [
    {
      clientId: "28",
      ua: "com.google.android.apps.youtube.vr.oculus/1.61.48 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip",
      body: {
        context: {
          client: {
            clientName: "ANDROID_VR",
            clientVersion: "1.61.48",
            deviceMake: "Oculus",
            deviceModel: "Quest 3",
            osName: "Android",
            osVersion: "12L",
            androidSdkVersion: 32,
            hl: "en",
            gl: "US"
          }
        },
        videoId,
        contentCheckOk: true,
        racyCheckOk: true
      }
    },
    {
      clientId: "5",
      ua: "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
      body: {
        context: {
          client: {
            clientName: "IOS",
            clientVersion: "20.10.4",
            deviceMake: "Apple",
            deviceModel: "iPhone16,2",
            osName: "iPhone",
            osVersion: "18.3.2.22D82",
            hl: "en",
            gl: "US"
          }
        },
        videoId,
        contentCheckOk: true,
        racyCheckOk: true
      }
    },
    {
      clientId: "3",
      ua: "com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip",
      body: {
        context: {
          client: {
            clientName: "ANDROID",
            clientVersion: "20.10.38",
            androidSdkVersion: 34,
            hl: "en",
            gl: "US"
          }
        },
        videoId,
        contentCheckOk: true,
        racyCheckOk: true
      }
    },
    {
      clientId: "85",
      ua: "Mozilla/5.0 (ChromiumStylePlatform) Cobalt/Version",
      body: {
        context: {
          client: {
            clientName: "TVHTML5_SIMPLY_EMBEDDED_PLAYER",
            clientVersion: "2.0",
            hl: "en",
            gl: "US"
          },
          thirdParty: { embedUrl: "https://www.youtube.com/" }
        },
        videoId,
        contentCheckOk: true,
        racyCheckOk: true
      }
    }
  ];

  for (const c of clients) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const pRes = await fetch("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": c.ua,
          "X-YouTube-Client-Name": c.clientId,
          "X-YouTube-Client-Version": c.body.context.client.clientVersion
        },
        body: JSON.stringify(c.body),
        signal: controller.signal
      });
      clearTimeout(timer);
      if (!pRes.ok) continue;
      const data = await pRes.json();
      const vd = data?.videoDetails;
      if (vd) {
        title = vd.title || title;
        author = vd.author || author;
        duration = Number(vd.lengthSeconds || duration);
      }
      const streaming = data?.streamingData;
      if (!streaming) continue;

      const list = buildYouTubeQualitiesFromStreamingData(streaming, videoId);
      const testItem = list.find((x) => x.height === 360) || list.find((x) => x.height > 0);
      if (testItem && await probeStreamReachable(testItem.url)) {
        qualities = list;
        break;
      }
    } catch {}
  }

  // 2. Fallback: Piped public instances (verified reachable!)
  if (!qualities.length) {
    const pipedHosts = [
      "https://pipedapi.kavin.rocks",
      "https://pipedapi.adminforge.de",
      "https://api.piped.private.coffee",
      "https://pipedapi.leptons.xyz",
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

        const audio = (data.audioStreams || []).find((f) => f.url && String(f.mimeType || "").includes("mp4"))
          || (data.audioStreams || []).find((f) => f.url);
        const audioUrl = audio?.url || "";

        const seen = new Set();
        const list = [];
        const sorted = [...(data.videoStreams || [])].sort((a, b) => (a.videoOnly ? 1 : 0) - (b.videoOnly ? 1 : 0));
        for (const f of sorted) {
          const resLabel = f.quality || (f.height ? `${f.height}p` : "");
          if (f.url && resLabel && String(f.mimeType || "").includes("mp4") && !seen.has(resLabel)) {
            seen.add(resLabel);
            const h = f.height || parseInt(resLabel, 10) || 360;
            const needsMux = Boolean(f.videoOnly);
            list.push({
              ytId: videoId,
              itag: String(f.itag || ""),
              height: h,
              label: resLabel,
              badge: h >= 1080 ? "Full HD • Video + Audio" : h >= 720 ? "HD • Video + Audio" : "Video + Audio",
              format: "MP4 (Video + Audio)",
              url: f.url,
              muxAudioUrl: needsMux ? audioUrl : "",
              muxAudioItag: needsMux && audioUrl ? String(audio?.itag || "140") : "",
              hasAudio: !needsMux || Boolean(audioUrl)
            });
          }
        }
        if (audioUrl) {
          list.push({ ytId: videoId, itag: String(audio?.itag || "140"), height: -1, label: "Audio", badge: "M4A • Audio", format: "Audio Track Only", url: audioUrl, muxAudioUrl: "", muxAudioItag: "", hasAudio: true });
        }
        const testItem = list.find((x) => x.height === 360) || list.find((x) => x.height > 0);
        if (testItem && await probeStreamReachable(testItem.url)) {
          list.sort((a, b) => (b.height || 0) - (a.height || 0));
          qualities = list;
          break;
        }
      } catch {}
    }
  }

  // 3. Fallback: Dynamic Invidious instances (verified reachable!)
  if (!qualities.length) {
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

    for (const host of invidiousHosts) {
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

        const audio = (data.adaptiveFormats || []).find((f) => f.url && String(f.type || "").includes("audio/mp4"))
          || (data.adaptiveFormats || []).find((f) => f.url && String(f.type || "").startsWith("audio/"));
        const audioItag = String(audio?.itag || "140");
        const audioProxyUrl = `${host}/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(audioItag)}&local=true`;
        const audioUrl = audio?.url || audioProxyUrl;

        const seen = new Set();
        const list = [];
        for (const f of data.formatStreams || []) {
          const resLabel = f.resolution || f.qualityLabel || "";
          if (f.url && resLabel && !seen.has(resLabel)) {
            seen.add(resLabel);
            const h = parseInt(resLabel, 10) || 360;
            const itag = String(f.itag || (h >= 720 ? "22" : "18"));
            list.push({
              ytId: videoId,
              itag,
              height: h,
              label: resLabel,
              badge: h >= 720 ? "HD • Video + Audio" : "Video + Audio",
              format: "MP4 (Video + Audio)",
              url: f.url,
              fallbackUrl: `${host}/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(itag)}&local=true`,
              muxAudioUrl: "",
              muxAudioItag: "",
              hasAudio: true
            });
          }
        }
        for (const f of data.adaptiveFormats || []) {
          const resLabel = f.resolution || f.qualityLabel || "";
          if (f.url && resLabel && String(f.type || "").includes("video/mp4") && !seen.has(resLabel)) {
            seen.add(resLabel);
            const h = parseInt(resLabel, 10) || 0;
            const itag = String(f.itag || "136");
            list.push({
              ytId: videoId,
              itag,
              height: h,
              label: resLabel,
              badge: h >= 1080 ? "Full HD • Video + Audio" : h >= 720 ? "HD • Video + Audio" : "Video + Audio",
              format: "MP4 (Video + Audio)",
              url: f.url,
              fallbackUrl: `${host}/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(itag)}&local=true`,
              muxAudioUrl: audioUrl,
              muxAudioFallbackUrl: audioProxyUrl,
              muxAudioItag: audioItag,
              hasAudio: true
            });
          }
        }
        if (audioUrl) {
          list.push({
            ytId: videoId,
            itag: audioItag,
            height: -1,
            label: "Audio",
            badge: "M4A • Audio",
            format: "Audio Track Only",
            url: audioUrl,
            fallbackUrl: audioProxyUrl,
            muxAudioUrl: "",
            muxAudioItag: "",
            hasAudio: true
          });
        }
        const testItem = list.find((x) => x.height === 360) || list.find((x) => x.height > 0);
        if (testItem && await probeStreamReachable(testItem.url, testItem.fallbackUrl)) {
          list.sort((a, b) => (b.height || 0) - (a.height || 0));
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
  const dmId = u.hostname.includes("dai.ly")
    ? u.pathname.split("/").filter(Boolean)[0]
    : (u.pathname.match(/\/video\/([a-zA-Z0-9]+)/)?.[1] || null);
  if (!dmId) throw new Error("Invalid Dailymotion link");

  const dmHeaders = {
    "User-Agent": UA,
    "Referer": "https://www.dailymotion.com/",
    "Origin": "https://www.dailymotion.com",
    "Accept-Language": "en-US,en;q=0.9"
  };
  const metaRes = await fetch(`https://www.dailymotion.com/player/metadata/video/${encodeURIComponent(dmId)}`, {
    headers: dmHeaders
  });
  if (!metaRes.ok) throw new Error("Dailymotion metadata unavailable");
  const cookieHeader = (typeof metaRes.headers.getSetCookie === "function" ? metaRes.headers.getSetCookie() : [])
    .map((c) => c.split(";")[0])
    .filter(Boolean)
    .join("; ");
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
        badge: Number(qKey) >= 1080 ? "Full HD • Video + Audio" : Number(qKey) >= 720 ? "HD • Video + Audio" : "Video + Audio",
        format: picked.type === "video/mp4" ? "MP4 (Video + Audio)" : "HLS (Video + Audio)",
        url: picked.url,
        hasAudio: true
      });
    }
  }

  if (!qualities.length && Array.isArray(qObj.auto) && qObj.auto[0]?.url) {
    try {
      const m3u8Url = qObj.auto[0].url;
      const m3Headers = cookieHeader ? { ...dmHeaders, Cookie: cookieHeader } : dmHeaders;
      const m3Res = await fetch(m3u8Url, { headers: m3Headers });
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
              badge: h >= 1080 ? "Full HD • Video + Audio" : h >= 720 ? "HD • Video + Audio" : "Video + Audio",
              format: "HLS (Video + Audio)",
              url: new URL(nextLine, m3Res.url || m3u8Url).toString(),
              hasAudio: true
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
  if (d.hdplay) qualities.push({ label: "1080p HD", badge: "No Watermark • Video + Audio", format: "MP4 • HD", url: d.hdplay, hasAudio: true });
  if (d.play) qualities.push({ label: "720p", badge: "No Watermark • Video + Audio", format: "MP4", url: d.play, hasAudio: true });
  if (d.wmplay) qualities.push({ label: "360p", badge: "Video + Audio", format: "MP4", url: d.wmplay, hasAudio: true });
  if (d.music) qualities.push({ label: "Audio", badge: "MP3", format: "Original Sound", url: d.music, hasAudio: true });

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
      qualities.push({ label, badge: idx === 0 ? "Best HD • Video + Audio" : "MP4 • Video + Audio", format: "MP4", url: variant.url, hasAudio: true });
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

async function extractUniversalDeep(urlStr, depth = 0) {
  const res = await fetch(urlStr, {
    redirect: "follow",
    headers: {
      "User-Agent": UA,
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
    qualities.push({ label, badge, format, url: resolved, hasAudio: true });
  };

  const jsonPatterns = [
    { re: /"(?:playable_url_quality_hd|browser_native_hd_url|hd_src|hd_src_no_ratelimit|video_url|mp4Url)"\s*:\s*"([^"]+)"/g, label: "1080p / HD", badge: "HD • Video + Audio" },
    { re: /"(?:contentUrl|playbackUrl|streamUrl)"\s*:\s*"(https?:[^"]+\.(?:mp4|webm|m3u8)[^"]*)"/gi, label: "Original HD", badge: "MP4 • Video + Audio" },
    { re: /"(?:playable_url|browser_native_sd_url|sd_src|sd_src_no_ratelimit)"\s*:\s*"([^"]+)"/g, label: "360p / SD", badge: "SD • Video + Audio" }
  ];
  for (const p of jsonPatterns) {
    let m;
    while ((m = p.re.exec(html)) !== null) {
      addQuality(p.label, p.badge, "MP4", m[1]);
    }
  }

  addQuality("Original HD", "MP4 • Video + Audio", "Direct Video", pickMeta("og:video:secure_url") || pickMeta("og:video:url") || pickMeta("og:video") || pickMeta("twitter:player:stream"));

  const sourceRegex = /<(?:video|source)[^>]+(?:src|data-src)=["']([^"']+)["']/gi;
  let sm;
  while ((sm = sourceRegex.exec(html)) !== null) {
    if (/\.(mp4|webm|mov|m4v|m3u8)/i.test(sm[1]) || sm[1].includes("video")) {
      addQuality("Original Video", "MP4 • Video + Audio", "HTML5 Stream", sm[1]);
    }
  }

  const rawMediaRegex = /https?:\/\/[^\s"'<>\\]+\.(?:mp4|webm|m4v)(?:\?[^\s"'<>\\]*)?/gi;
  let rm;
  while ((rm = rawMediaRegex.exec(html)) !== null && qualities.length < 6) {
    addQuality(qualities.length === 0 ? "Original HD" : `Stream ${qualities.length + 1}`, "MP4 • Video + Audio", "Direct MP4", rm[0]);
  }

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
