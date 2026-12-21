const { execFile } = require("node:child_process");

/**
 * Extract the 11-character YouTube video ID from watch, youtu.be, shorts, or embed URLs.
 */
function extractYouTubeVideoId(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.replace(/^www\.|^m\./i, "").toLowerCase();

    if (host === "youtu.be") {
      const id = parsed.pathname.split("/").filter(Boolean)[0] || "";
      return /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
    }

    if (host === "youtube.com" || host === "youtube-nocookie.com") {
      const v = parsed.searchParams.get("v");
      if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) return v;

      const parts = parsed.pathname.split("/").filter(Boolean);
      if (parts.length >= 2 && ["embed", "shorts", "live"].includes(parts[0])) {
        return /^[a-zA-Z0-9_-]{11}$/.test(parts[1]) ? parts[1] : null;
      }
    }
  } catch {
    return null;
  }

  return null;
}

/**
 * Resolve direct HTTPS stream URLs for a YouTube video without downloading anything to disk.
 */
function resolveYouTubeStreamUrls(url, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const args = [
      "--no-cache-dir",
      "--no-playlist",
      "--force-ipv4",
      "--js-runtimes",
      "node",
      "-g",
      "-f",
      "248+251/247+251/bestvideo[vcodec^=vp9]+bestaudio[acodec=opus]/136+140/298+140/137+140/299+140/bestvideo[vcodec^=avc1]+bestaudio[acodec^=mp4a]/best",
      url,
    ];

    execFile("yt-dlp", args, { timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
      const urls = String(stdout || "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => /^https?:\/\//i.test(line));

      if (urls.length >= 2) {
        resolve({ ok: true, videoUrl: urls[0], audioUrl: urls[1], reason: null });
        return;
      }
      if (urls.length === 1) {
        resolve({ ok: true, videoUrl: urls[0], audioUrl: null, reason: null });
        return;
      }
      resolve({
        ok: false,
        videoUrl: null,
        audioUrl: null,
        reason: err ? err.message : "No stream URLs returned",
      });
    });
  });
}

module.exports = {
  extractYouTubeVideoId,
  resolveYouTubeStreamUrls,
};
