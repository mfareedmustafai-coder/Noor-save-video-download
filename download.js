// Vercel Serverless Download Proxy (/api/download)
// Forces Content-Disposition: attachment so browsers ALWAYS download the video file
// instead of opening it in a new tab. Supports direct MP4/Audio AND HLS (.m3u8) segment streaming.

const UA = "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";

function buildHeaders(parsedUrl) {
  return {
    "User-Agent": UA,
    "Referer": `${parsedUrl.protocol}//${parsedUrl.host}/`
  };
}

async function fetchCandidate(urlStr) {
  const parsed = new URL(urlStr);
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error("Invalid protocol");
  }
  const upstream = await fetch(urlStr, {
    redirect: "follow",
    headers: buildHeaders(parsed)
  });
  return { upstream, parsed };
}

async function streamM3u8ToResponse(playlistUrl, safeFilename, res) {
  const { upstream: plRes } = await fetchCandidate(playlistUrl);
  if (!plRes.ok) return false;
  let text = await plRes.text();
  let basePlaylistUrl = plRes.url || playlistUrl;

  // If master playlist, pick highest bandwidth stream
  if (text.includes("#EXT-X-STREAM-INF")) {
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    if (!lines.length) return false;
    const subUrl = new URL(lines[lines.length - 1], basePlaylistUrl).toString();
    const { upstream: subRes } = await fetchCandidate(subUrl);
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

  for (const seg of segLines) {
    const segUrl = new URL(seg, basePlaylistUrl).toString();
    const { upstream: segRes } = await fetchCandidate(segUrl);
    if (!segRes.ok || !segRes.body) continue;
    const reader = segRes.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(Buffer.from(value));
    }
  }
  res.end();
  return true;
}

module.exports = async function handler(req, res) {
  try {
    if (req.method === "HEAD" || req.query?.ping === "1") {
      return res.status(200).send("ok");
    }

    const targetUrl = req.query?.url;
    const fallbackUrl = req.query?.fallback;
    const rawName = req.query?.filename || "NoorSave_video.mp4";
    if (!targetUrl || typeof targetUrl !== "string") {
      return res.status(400).send("Missing url parameter");
    }

    const safeFilename = String(rawName).replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 100) || "NoorSave_video.mp4";
    const candidates = [targetUrl];
    if (fallbackUrl && typeof fallbackUrl === "string" && fallbackUrl !== targetUrl) {
      candidates.push(fallbackUrl);
    }

    // Probe mode: check if at least one candidate responds cleanly without downloading the full body
    if (req.query?.probe === "1") {
      for (const candidate of candidates) {
        try {
          const parsed = new URL(candidate);
          if (!["http:", "https:"].includes(parsed.protocol)) continue;
          const r = await fetch(candidate, {
            method: "GET",
            redirect: "follow",
            headers: { ...buildHeaders(parsed), "Range": "bytes=0-1023" }
          });
          if (r.ok || r.status === 206) {
            try { r.body?.cancel(); } catch {}
            return res.status(200).json({ ok: true, url: candidate });
          }
        } catch {}
      }
      return res.status(502).json({ ok: false, error: "Upstream unavailable" });
    }

    for (const candidate of candidates) {
      try {
        if (candidate.toLowerCase().includes(".m3u8")) {
          const ok = await streamM3u8ToResponse(candidate, safeFilename, res);
          if (ok) return;
          continue;
        }

        const { upstream } = await fetchCandidate(candidate);
        if (!upstream.ok || !upstream.body) continue;

        const contentType = (upstream.headers.get("content-type") || "application/octet-stream").toLowerCase();
        if (contentType.includes("mpegurl")) {
          try { upstream.body.cancel(); } catch {}
          const ok = await streamM3u8ToResponse(candidate, safeFilename, res);
          if (ok) return;
          continue;
        }
        if (contentType.includes("text/html")) continue;

        const contentLength = upstream.headers.get("content-length");
        res.setHeader("Content-Disposition", `attachment; filename="${safeFilename}"`);
        res.setHeader("Content-Type", contentType);
        if (contentLength) {
          res.setHeader("Content-Length", contentLength);
        }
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
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).send("Download proxy error");
    } else {
      res.end();
    }
  }
};
