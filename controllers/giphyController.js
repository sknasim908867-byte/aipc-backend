/**
 * Giphy GIF search proxy — keeps API key on the server (free beta tier: 100 req/hr).
 * GET /social/gifs/search?q=&offset=
 */

const GIPHY_BASE = "https://api.giphy.com/v1/gifs";

function mapGiphyItem(item) {
  const images = item?.images || {};
  const preview = images.fixed_width_small || images.fixed_height_small || images.preview_gif;
  const full = images.fixed_width || images.fixed_height || images.downsized_medium;
  return {
    id: String(item?.id || ""),
    title: String(item?.title || "GIF").slice(0, 120),
    previewUrl: preview?.url || full?.url || "",
    url: full?.url || preview?.url || "",
    width: Number(full?.width || preview?.width || 200),
    height: Number(full?.height || preview?.height || 200),
  };
}

function getGiphyApiKey() {
  return String(process.env.GIPHY_API_KEY || process.env.EXPO_PUBLIC_GIPHY_API_KEY || "").trim();
}

/**
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
export async function searchGifs(req, res) {
  try {
    const apiKey = getGiphyApiKey();
    if (!apiKey) {
      return res.json({
        success: true,
        data: { items: [], hasMore: false, noKey: true },
      });
    }

    const q = String(req.query.q || "study").trim().slice(0, 50);
    const offset = Math.max(0, parseInt(String(req.query.offset || "0"), 10) || 0);
    const params = new URLSearchParams({
      api_key: apiKey,
      q,
      limit: "24",
      offset: String(offset),
      rating: "g",
      lang: "en",
    });

    const giphyRes = await fetch(`${GIPHY_BASE}/search?${params.toString()}`);
    if (!giphyRes.ok) {
      const status = giphyRes.status;
      const msg = status === 429
        ? "GIF search rate limit reached. Try again in a few minutes."
        : "Giphy request failed.";
      return res.status(status === 429 ? 429 : 502).json({ success: false, message: msg });
    }

    const json = await giphyRes.json();
    const items = (json.data || []).map(mapGiphyItem).filter((row) => row.url);
    const total = Number(json.pagination?.total_count || 0);
    const nextOffset = offset + items.length;

    return res.json({
      success: true,
      data: {
        items,
        hasMore: nextOffset < total,
      },
    });
  } catch (e) {
    console.error("[giphy/search]", e?.message || e);
    return res.status(500).json({ success: false, message: "GIF search failed." });
  }
}

export function isGiphyServerConfigured() {
  return getGiphyApiKey().length > 0;
}
