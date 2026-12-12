/**
 * Cloudflare Worker: /api/v1/stream/{videoid}  /api/v1/audio/{videoid}
 *
 * プロバイダを順番に試して、最初に成功した結果を返します。
 *   1. ytdlp     : 別サーバーで動かしている yt-dlp (backend/server.py) を呼ぶ
 *   2. innertube : Worker から YouTube 内部API(Innertube)を直接呼ぶ
 *   3. freemake  : FREEMAKE_URL の外部エンドポイントを呼ぶ (Freemake 等の差し込み口)
 *   4. custom    : CUSTOM_PROVIDER_URL の外部エンドポイントを呼ぶ
 *
 * 環境変数 (wrangler.toml の [vars] / wrangler secret put で設定)
 *   YTDLP_BACKEND       例: https://ytdlp.example.com  (server.py のURL)  ※MP3配信にも必須
 *   YTDLP_BACKEND_TOKEN yt-dlpバックエンド用トークン (任意)
 *   FREEMAKE_URL        例: https://example.com/freemake?id={id}   ({id} は動画IDに置換)
 *   CUSTOM_PROVIDER_URL 例: https://example.com/extract?id={id}
 *   API_KEY             設定するとすべての /api/v1 に x-api-key ヘッダーが必須になる (任意)
 *
 * エンドポイント:
 *   GET /api/v1/stream/{id}                    全フォーマット + best + hls + mp3 のJSON
 *   GET /api/v1/stream/{id}?type=hls           HLS(m3u8)候補のみ
 *   GET /api/v1/stream/{id}?type=hls&redirect=1  最良HLSへ302
 *   GET /api/v1/stream/{id}?max_height=1080    指定高さ以下で最良を選ぶ (高画質: 省略=上限なし)
 *   GET /api/v1/stream/{id}?redirect=1         最良の映像+音声へ302
 *   GET /api/stream/{id}?type=audio            音声を取得 (/api/v1/... も可)。既定は MP3 (YTDLP_BACKEND必須)
 *   GET /api/audio/{id}                        同上
 *     ?bitrate=128|192|320                     MP3のビットレート (既定192)
 *     ?download=1                              保存用に添付扱い
 *     ?format=raw                              変換せず最良の音声URL(m4a/webm)をJSONで返す
 *                                              (YTDLP_BACKEND未設定時も自動でこちら)
 *     ?format=raw&redirect=1                   その音声URLへ302
 *
 * 共通クエリ: provider=ytdlp|innertube|freemake|custom, nocache=1
 */

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const CACHE_TTL = 300; // 秒 (ストリームURLは期限付きなので短め)
const PROVIDER_TIMEOUT_MS = 12000;
const MP3_TIMEOUT_MS = 180000; // 変換に時間がかかるので長め
const BITRATES = ["128", "192", "320"];

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return withCors(new Response(null, { status: 204 }));
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);

    const url = new URL(request.url);
    const match = url.pathname.match(/^\/api\/(?:v1\/)?(stream|audio)\/([^/]+)\/?$/);
    if (!match) {
      return json(
        {
          error: "not_found",
          usage: ["/api/stream/{videoid}", "/api/stream/{videoid}?type=audio", "/api/audio/{videoid}"],
        },
        404
      );
    }

    if (env.API_KEY && request.headers.get("x-api-key") !== env.API_KEY) {
      return json({ error: "unauthorized" }, 401);
    }

    const id = match[2];
    if (!VIDEO_ID_RE.test(id)) return json({ error: "invalid_video_id" }, 400);

    const type = url.searchParams.get("type");
    if (match[1] === "audio" || type === "audio" || type === "mp3") {
      return handleAudio(env, ctx, id, url);
    }
    return handleStream(env, ctx, id, url);
  },
};

/* ---------------- Stream (JSON / HLS / redirect) ---------------- */

async function handleStream(env, ctx, id, url) {
  const forced = url.searchParams.get("provider");
  const type = url.searchParams.get("type") || "video"; // video | hls
  const wantRedirect = url.searchParams.get("redirect") === "1";
  const noCache = url.searchParams.get("nocache") === "1";
  const maxHeight = parseInt(url.searchParams.get("max_height") || "", 10) || null;

  if (type !== "video" && type !== "hls") {
    return json({ error: "invalid_type", allowed: ["video", "hls"] }, 400);
  }

  const result = await getStreamData(env, ctx, id, forced, noCache);
  if (!result.data) return json(result.body, result.status);
  const data = result.data;

  const hls = data.formats.filter(isHls).sort(byHeightDesc);
  const best = pickBest(data.formats, { maxHeight });

  if (wantRedirect) {
    const target = type === "hls" ? hls[0] : best.muxed || best.video;
    if (!target) return json({ error: "no_playable_format", type }, 404);
    return withCors(Response.redirect(target.url, 302));
  }

  if (type === "hls") {
    if (!hls.length) return json({ error: "no_hls_format", provider: data.provider }, 404);
    return json(
      {
        id: data.id,
        title: data.title,
        author: data.author,
        duration: data.duration,
        thumbnail: data.thumbnail,
        provider: data.provider,
        hls,
      },
      200
    );
  }

  return json(
    {
      ...data,
      best,
      hls,
      maxHeight,
      mp3: env.YTDLP_BACKEND ? `${url.origin}/api/v1/audio/${id}` : null,
    },
    200
  );
}

/** プロバイダ結果の取得 (キャッシュ付き)。成功時は { data }、失敗時は { status, body } */
async function getStreamData(env, ctx, id, forced, noCache) {
  const cache = caches.default;
  const cacheKey = new Request(`https://cache.local/stream/${id}/${forced || "auto"}`);

  if (!noCache) {
    const hit = await cache.match(cacheKey);
    if (hit) return { data: await hit.json() };
  }

  const providers = buildProviders(env, forced);
  if (providers.length === 0) {
    return { status: 400, body: { error: "no_provider_available", forced: forced || null } };
  }

  const errors = [];
  for (const p of providers) {
    try {
      const data = await p.fn(id);
      if (data && data.formats && data.formats.length) {
        data.provider = p.name;
        ctx.waitUntil(
          cache.put(
            cacheKey,
            new Response(JSON.stringify(data), {
              headers: {
                "content-type": "application/json",
                "cache-control": `max-age=${CACHE_TTL}`,
              },
            })
          )
        );
        return { data };
      }
      errors.push({ provider: p.name, error: "no_formats" });
    } catch (e) {
      errors.push({ provider: p.name, error: String(e && e.message ? e.message : e) });
    }
  }
  return { status: 502, body: { error: "extract_failed", details: errors } };
}

/* ---------------- Audio (MP3) ---------------- */

async function handleAudio(env, ctx, id, url) {
  // format=raw、または YTDLP_BACKEND 未設定のときは、変換せず最良の音声ストリームURLを返す
  const wantRaw = url.searchParams.get("format") === "raw";
  if (wantRaw || !env.YTDLP_BACKEND) {
    const result = await getStreamData(
      env,
      ctx,
      id,
      url.searchParams.get("provider"),
      url.searchParams.get("nocache") === "1"
    );
    if (!result.data) return json(result.body, result.status);
    const audio = pickBest(result.data.formats).audio;
    if (!audio) return json({ error: "no_audio_format", provider: result.data.provider }, 404);
    if (url.searchParams.get("redirect") === "1") return withCors(Response.redirect(audio.url, 302));
    return json({ id, provider: result.data.provider, title: result.data.title, audio }, 200);
  }

  // MP3 (yt-dlp backend で ffmpeg 変換)
  const req = url.searchParams.get("bitrate");
  const bitrate = BITRATES.includes(req) ? req : "192";
  const download = url.searchParams.get("download") === "1";

  let res;
  try {
    res = await fetch(`${backendBase(env)}/mp3?id=${id}&bitrate=${bitrate}`, {
      headers: backendHeaders(env),
      signal: AbortSignal.timeout(MP3_TIMEOUT_MS),
    });
  } catch (e) {
    return json({ error: "mp3_backend_unreachable", details: String(e) }, 502);
  }
  if (!res.ok) return json({ error: "mp3_failed", backend_status: res.status }, 502);

  const h = new Headers();
  h.set("content-type", "audio/mpeg");
  h.set("content-disposition", `${download ? "attachment" : "inline"}; filename="${id}-${bitrate}k.mp3"`);
  h.set("cache-control", "private, max-age=300");
  return withCors(new Response(res.body, { status: 200, headers: h }));
}

/* ---------------- Providers ---------------- */

function buildProviders(env, forced) {
  const all = [];
  if (env.YTDLP_BACKEND) all.push({ name: "ytdlp", fn: (id) => viaYtdlp(env, id) });
  all.push({ name: "innertube", fn: (id) => viaInnertube(id) });
  if (env.FREEMAKE_URL) {
    all.push({ name: "freemake", fn: (id) => viaHttpProvider(env.FREEMAKE_URL, id, "freemake") });
  }
  if (env.CUSTOM_PROVIDER_URL) {
    all.push({ name: "custom", fn: (id) => viaHttpProvider(env.CUSTOM_PROVIDER_URL, id, "custom") });
  }
  return forced ? all.filter((p) => p.name === forced) : all;
}

// 1) yt-dlp バックエンド (server.py)
async function viaYtdlp(env, id) {
  const res = await fetch(`${backendBase(env)}/extract?id=${id}`, {
    headers: backendHeaders(env),
    signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS * 2),
  });
  if (!res.ok) throw new Error(`ytdlp backend HTTP ${res.status}`);
  const info = await res.json(); // yt-dlp -J 相当
  const formats = (info.formats || [])
    .filter((f) => f.url && f.protocol !== "mhtml" && !String(f.format_id).startsWith("sb"))
    .map((f) => ({
      id: String(f.format_id),
      url: f.url,
      ext: f.ext || null,
      mime: null,
      quality: f.format_note || (f.height ? `${f.height}p` : null),
      width: f.width || null,
      height: f.height || null,
      fps: f.fps || null,
      bitrate: f.tbr ? Math.round(f.tbr * 1000) : null,
      hasVideo: !!f.vcodec && f.vcodec !== "none",
      hasAudio: !!f.acodec && f.acodec !== "none",
      contentLength: f.filesize || f.filesize_approx || null,
      protocol: f.protocol || null,
    }));
  return {
    id,
    title: info.title || null,
    author: info.uploader || info.channel || null,
    duration: info.duration || null,
    thumbnail: info.thumbnail || null,
    formats,
  };
}

// 2) Innertube 直叩き (ANDROID クライアント)
async function viaInnertube(id) {
  const body = {
    videoId: id,
    contentCheckOk: true,
    racyCheckOk: true,
    context: {
      client: {
        clientName: "ANDROID",
        clientVersion: "20.10.38",
        androidSdkVersion: 30,
        osName: "Android",
        osVersion: "11",
        hl: "ja",
        gl: "JP",
      },
    },
  };
  const res = await fetch("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent": "com.google.android.youtube/20.10.38 (Linux; U; Android 11) gzip",
      "x-youtube-client-name": "3",
      "x-youtube-client-version": "20.10.38",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`innertube HTTP ${res.status}`);
  const j = await res.json();
  const status = j.playabilityStatus && j.playabilityStatus.status;
  if (status !== "OK") {
    throw new Error(`playability: ${status} ${(j.playabilityStatus && j.playabilityStatus.reason) || ""}`.trim());
  }

  const sd = j.streamingData || {};
  const raw = [...(sd.formats || []), ...(sd.adaptiveFormats || [])].filter((f) => f.url); // 署名暗号(cipher)付きは除外

  const formats = raw.map((f) => {
    const mime = f.mimeType || "";
    return {
      id: String(f.itag),
      url: f.url,
      ext: mime.includes("webm") ? "webm" : mime.includes("mp4") ? (mime.startsWith("audio") ? "m4a" : "mp4") : null,
      mime,
      quality: f.qualityLabel || f.audioQuality || null,
      width: f.width || null,
      height: f.height || null,
      fps: f.fps || null,
      bitrate: f.bitrate || null,
      hasVideo: mime.startsWith("video/"),
      hasAudio: mime.startsWith("audio/") || !!f.audioQuality,
      contentLength: f.contentLength ? Number(f.contentLength) : null,
      protocol: "https",
    };
  });

  // HLS マニフェスト (ライブ/一部VOD)
  if (sd.hlsManifestUrl) {
    formats.push({
      id: "hls",
      url: sd.hlsManifestUrl,
      ext: "m3u8",
      mime: "application/x-mpegURL",
      quality: "HLS",
      width: null,
      height: null,
      fps: null,
      bitrate: null,
      hasVideo: true,
      hasAudio: true,
      contentLength: null,
      protocol: "m3u8_native",
    });
  }

  const vd = j.videoDetails || {};
  return {
    id,
    title: vd.title || null,
    author: vd.author || null,
    duration: vd.lengthSeconds ? Number(vd.lengthSeconds) : null,
    thumbnail: vd.thumbnail && vd.thumbnail.thumbnails ? vd.thumbnail.thumbnails.slice(-1)[0].url : null,
    formats,
  };
}

// 3) 任意の外部プロバイダ (FREEMAKE_URL / CUSTOM_PROVIDER_URL 共通)
//    テンプレートに {id} があればそこに、無ければ ?id= を付けて呼ぶ。
//    返すJSONは次のどちらでも可:
//      { title, author, duration, thumbnail, formats:[{url, ext, height|quality, hasVideo, hasAudio, ...}] }
//      { url, ext, height, ... }  (単一ファイル)
async function viaHttpProvider(template, id, name) {
  const endpoint = template.includes("{id}")
    ? template.replaceAll("{id}", encodeURIComponent(id))
    : `${template.replace(/\/$/, "")}?id=${encodeURIComponent(id)}`;

  const res = await fetch(endpoint, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`${name} HTTP ${res.status}`);
  const j = await res.json();
  return normalizeExternal(j, id);
}

function normalizeExternal(j, id) {
  const raw = Array.isArray(j.formats) ? j.formats : j.url || j.downloadUrl || j.link ? [j] : [];
  const formats = raw
    .map((f, i) => {
      const url = f && (f.url || f.downloadUrl || f.link);
      if (!url) return null;
      const height = f.height || parseHeight(f.quality || f.qualityLabel || f.format_note);
      const ext = f.ext || null;
      const isAudioExt = ["mp3", "m4a", "aac", "opus", "ogg"].includes(ext);
      return {
        id: String(f.id ?? f.format_id ?? i),
        url,
        ext,
        mime: f.mime || null,
        quality: f.quality || f.qualityLabel || (height ? `${height}p` : null),
        width: f.width || null,
        height: height || null,
        fps: f.fps || null,
        bitrate: f.bitrate || null,
        hasVideo: f.hasVideo ?? !isAudioExt,
        hasAudio: f.hasAudio ?? true,
        contentLength: f.contentLength || null,
        protocol: f.protocol || (ext === "m3u8" ? "m3u8_native" : "https"),
      };
    })
    .filter(Boolean);

  return {
    id,
    title: j.title || null,
    author: j.author || null,
    duration: j.duration || null,
    thumbnail: j.thumbnail || null,
    formats,
  };
}

/* ---------------- Helpers ---------------- */

function isHls(f) {
  return /m3u8/i.test(f.protocol || "") || f.ext === "m3u8";
}

function byHeightDesc(a, b) {
  return (b.height || 0) - (a.height || 0) || (b.bitrate || 0) - (a.bitrate || 0);
}

function parseHeight(s) {
  const m = String(s || "").match(/(\d{3,4})p/);
  return m ? Number(m[1]) : null;
}

/**
 * 再生用の最良フォーマットを選ぶ。
 *  - muxed : 映像+音声一体 (非HLSを優先)
 *  - video : 映像のみ (高画質用。音声と組み合わせて再生)
 *  - audio : 音声のみ (ビットレート最大)
 * maxHeight を指定すると、その高さ以下から選ぶ (高さ不明のものは対象に残す)
 */
function pickBest(formats, { maxHeight = null } = {}) {
  const pool = formats.filter((f) => !maxHeight || !f.height || f.height <= maxHeight);
  const muxed =
    pool
      .filter((f) => f.hasVideo && f.hasAudio)
      .sort((a, b) => Number(isHls(a)) - Number(isHls(b)) || byHeightDesc(a, b))[0] || null;
  const video = pool.filter((f) => f.hasVideo && !f.hasAudio && !isHls(f)).sort(byHeightDesc)[0] || null;
  const audio =
    formats
      .filter((f) => !f.hasVideo && f.hasAudio)
      .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0] || null;
  return { muxed, video, audio };
}

function backendBase(env) {
  return env.YTDLP_BACKEND.replace(/\/$/, "");
}

function backendHeaders(env) {
  const headers = {};
  if (env.YTDLP_BACKEND_TOKEN) headers["authorization"] = `Bearer ${env.YTDLP_BACKEND_TOKEN}`;
  return headers;
}

function json(obj, status = 200) {
  return withCors(
    new Response(JSON.stringify(obj), {
      status,
      headers: { "content-type": "application/json; charset=utf-8" },
    })
  );
}

function withCors(res) {
  const h = new Headers(res.headers);
  h.set("access-control-allow-origin", "*");
  h.set("access-control-allow-headers", "content-type, x-api-key");
  h.set("access-control-allow-methods", "GET, OPTIONS");
  h.set("access-control-expose-headers", "content-type, content-disposition, content-length");
  return new Response(res.body, { status: res.status, headers: h });
}
