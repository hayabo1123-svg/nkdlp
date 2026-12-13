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
 *   GET /api/subtitle/{id}                     字幕トラック一覧 (JSON)
 *   GET /api/subtitle/{id}?lang=ja             指定言語の字幕 (既定は JSON: cues)
 *     ?format=json|vtt|srt|txt                 出力形式 (既定 json)
 *     ?download=1                              保存用に添付扱い
 *   (手動字幕を優先し、無ければ自動生成字幕。/api/v1/subtitle/... も可)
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
    const match = url.pathname.match(/^\/api\/(?:v1\/)?(stream|audio|subtitle)\/([^/]+)\/?$/);
    if (!match) {
      return json(
        {
          error: "not_found",
          usage: ["/api/stream/{videoid}", "/api/stream/{videoid}?type=audio", "/api/audio/{videoid}", "/api/subtitle/{videoid}?lang=ja"],
        },
        404
      );
    }

    if (env.API_KEY && request.headers.get("x-api-key") !== env.API_KEY) {
      return json({ error: "unauthorized" }, 401);
    }

    const id = match[2];
    if (!VIDEO_ID_RE.test(id)) return json({ error: "invalid_video_id" }, 400);

    if (match[1] === "subtitle") return handleSubtitle(env, ctx, id, url);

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

  const { subtitles: _subtitles, ...body } = data; // 字幕はストリームJSONに含めない
  return json(
    {
      ...body,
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

/* ---------------- Subtitles ---------------- */

const SUB_FORMATS = ["json", "vtt", "srt", "txt"];
const SUB_MIME = {
  json: "application/json; charset=utf-8",
  vtt: "text/vtt; charset=utf-8",
  srt: "application/x-subrip; charset=utf-8",
  txt: "text/plain; charset=utf-8",
};

async function handleSubtitle(env, ctx, id, url) {
  const forced = url.searchParams.get("provider");
  const noCache = url.searchParams.get("nocache") === "1";
  const lang = (url.searchParams.get("lang") || "").trim();
  const format = url.searchParams.get("format") || "json";
  const download = url.searchParams.get("download") === "1";

  if (!SUB_FORMATS.includes(format)) {
    return json({ error: "invalid_format", allowed: SUB_FORMATS }, 400);
  }

  const found = await getSubtitleTracks(env, ctx, id, forced, noCache);

  // 言語指定なし: 利用可能なトラックの一覧
  if (!lang) {
    return json(
      {
        id,
        title: found.title,
        provider: found.provider,
        tracks: found.tracks.map((t) => ({ lang: t.lang, name: t.name, auto: t.auto })),
        errors: found.errors,
      },
      200
    );
  }

  if (!found.tracks.length) {
    return json({ error: "no_subtitles", errors: found.errors }, 404);
  }

  const track = pickTrack(found.tracks, lang);
  if (!track) {
    return json(
      { error: "lang_not_found", lang, available: [...new Set(found.tracks.map((t) => t.lang))] },
      404
    );
  }

  let cues;
  try {
    cues = await fetchCues(track.url);
  } catch (e) {
    return json(
      {
        error: "subtitle_fetch_failed",
        provider: found.provider,
        lang: track.lang,
        details: String(e && e.message ? e.message : e),
      },
      502
    );
  }

  const body =
    format === "json"
      ? JSON.stringify({ id, lang: track.lang, name: track.name, auto: track.auto, provider: found.provider, cues }, null, 2)
      : renderCues(cues, format);
  return fileResponse(body, SUB_MIME[format], `${id}.${track.lang}.${format}`, download);
}

/**
 * 字幕トラックを持つプロバイダを順に探す (見つかった時点で終了)。
 * 字幕の無いプロバイダや失敗したプロバイダは errors に記録して次へ進む。
 */
async function getSubtitleTracks(env, ctx, id, forced, noCache) {
  const cache = caches.default;
  const cacheKey = new Request(`https://cache.local/subtitles/${id}/${forced || "auto"}`);

  if (!noCache) {
    const hit = await cache.match(cacheKey);
    if (hit) return await hit.json();
  }

  const errors = [];
  for (const p of buildProviders(env, forced)) {
    try {
      const data = await p.fn(id);
      const tracks = data.subtitles || [];
      if (tracks.length) {
        const result = { tracks, provider: p.name, title: data.title || null, errors };
        ctx.waitUntil(
          cache.put(
            cacheKey,
            new Response(JSON.stringify(result), {
              headers: { "content-type": "application/json", "cache-control": `max-age=${CACHE_TTL}` },
            })
          )
        );
        return result;
      }
      errors.push({ provider: p.name, error: "no_subtitles" });
    } catch (e) {
      errors.push({ provider: p.name, error: String(e && e.message ? e.message : e) });
    }
  }
  return { tracks: [], provider: null, title: null, errors };
}

/** 言語を選ぶ: 手動 > 自動、完全一致 > 言語コードの前方一致 (en → en-US など) */
function pickTrack(tracks, lang) {
  const want = lang.toLowerCase();
  const base = want.split("-")[0];
  const same = (t) => t.lang.toLowerCase() === want;
  const near = (t) => t.lang.toLowerCase().split("-")[0] === base;
  return (
    tracks.find((t) => same(t) && !t.auto) ||
    tracks.find((t) => same(t)) ||
    tracks.find((t) => near(t) && !t.auto) ||
    tracks.find((t) => near(t)) ||
    null
  );
}

/**
 * 字幕本文を取得して cues [{start, end, text}] にする。
 * 1) YouTube なら json3 形式 (fmt=json3) を試す
 * 2) 空・失敗なら元の URL (srv1/srv3 の XML) を試す
 */
async function fetchCues(trackUrl) {
  const attempts = [];
  const u = new URL(trackUrl);
  if (u.hostname.endsWith("youtube.com")) {
    const j = new URL(trackUrl);
    j.searchParams.set("fmt", "json3");
    attempts.push({ label: "json3", url: j.toString(), parse: parseJson3 });
  }
  attempts.push({ label: "xml", url: trackUrl, parse: parseTimedtextXml });

  const errors = [];
  for (const a of attempts) {
    try {
      const res = await fetch(a.url, { signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      if (!text.trim()) throw new Error("empty body");
      const cues = a.parse(text);
      if (cues.length) return fixCues(cues);
      throw new Error("no cues");
    } catch (e) {
      errors.push(`${a.label}: ${String(e && e.message ? e.message : e)}`);
    }
  }
  throw new Error(errors.join(" | "));
}

function parseJson3(text) {
  const j = JSON.parse(text);
  return (j.events || [])
    .filter((e) => Array.isArray(e.segs))
    .map((e) => {
      const start = (e.tStartMs || 0) / 1000;
      const end = ((e.tStartMs || 0) + (e.dDurationMs || 0)) / 1000;
      const body = e.segs.map((s) => s.utf8 || "").join("").replace(/\n+/g, "\n").trim();
      return { start, end, text: body };
    })
    .filter((c) => c.text);
}

/** timedtext の XML (srv3: <p t d>, srv1: <text start dur>) を読む */
function parseTimedtextXml(text) {
  const decode = (s) =>
    s
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'");

  const cues = [];
  for (const m of text.matchAll(/<p\s+t="(\d+)"(?:\s+d="(\d+)")?[^>]*>([\s\S]*?)<\/p>/g)) {
    const start = Number(m[1]) / 1000;
    cues.push({ start, end: start + Number(m[2] || 0) / 1000, text: decode(m[3]).trim() });
  }
  if (!cues.length) {
    for (const m of text.matchAll(/<text\s+start="([\d.]+)"(?:\s+dur="([\d.]+)")?[^>]*>([\s\S]*?)<\/text>/g)) {
      const start = Number(m[1]);
      cues.push({ start, end: start + Number(m[2] || 0), text: decode(m[3]).trim() });
    }
  }
  return cues.filter((c) => c.text);
}

/** 長さ0のキューは次のキューの開始時刻、無ければ2秒として補正 */
function fixCues(cues) {
  for (let i = 0; i < cues.length; i++) {
    if (cues[i].end <= cues[i].start) {
      const nxt = cues[i + 1];
      cues[i].end = nxt && nxt.start > cues[i].start ? nxt.start : cues[i].start + 2;
    }
  }
  return cues;
}

function renderCues(cues, format) {
  if (format === "txt") return cues.map((c) => c.text).join("\n") + "\n";
  if (format === "vtt") {
    return (
      "WEBVTT\n\n" +
      cues.map((c) => `${toTimestamp(c.start, ".")} --> ${toTimestamp(c.end, ".")}\n${c.text}\n`).join("\n")
    );
  }
  // srt
  return cues
    .map((c, i) => `${i + 1}\n${toTimestamp(c.start, ",")} --> ${toTimestamp(c.end, ",")}\n${c.text}\n`)
    .join("\n");
}

function toTimestamp(sec, sep) {
  const ms = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const r = ms % 1000;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}${sep}${String(r).padStart(3, "0")}`;
}

function fileResponse(body, mime, filename, download) {
  const h = new Headers();
  h.set("content-type", mime);
  h.set(
    "content-disposition",
    `${download ? "attachment" : "inline"}; filename="${filename.replace(/[^\w.-]/g, "_")}"`
  );
  h.set("cache-control", "public, max-age=300");
  return withCors(new Response(body, { status: 200, headers: h }));
}

/** yt-dlp の info.subtitles / automatic_captions から字幕トラックを作る */
function ytdlpSubtitles(info) {
  const out = [];
  const collect = (map, auto) => {
    for (const [lang, entries] of Object.entries(map || {})) {
      const list = Array.isArray(entries) ? entries : [];
      const pick = list.find((e) => e.ext === "json3") || list[0];
      if (pick && pick.url) out.push({ lang, name: pick.name || lang, auto, url: pick.url });
    }
  };
  collect(info.subtitles, false);
  collect(info.automatic_captions, true);
  return out;
}

/** Innertube の player レスポンスから字幕トラックを作る (kind === "asr" が自動生成) */
function innertubeSubtitles(j) {
  const r = j.captions && j.captions.playerCaptionsTracklistRenderer;
  const tracks = (r && r.captionTracks) || [];
  return tracks
    .filter((t) => t.baseUrl)
    .map((t) => ({
      lang: t.languageCode,
      name: (t.name && (t.name.simpleText || (t.name.runs || []).map((x) => x.text).join(""))) || t.languageCode,
      auto: t.kind === "asr",
      url: t.baseUrl,
    }));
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
    subtitles: ytdlpSubtitles(info),
  };
}

// 2) Innertube 直叩き
//    複数クライアントを順に試す (JS版 NKYS TUBE PRO の playerChain / clients を参考)。
//    再生可能 (playability OK) な最初の応答を使う。字幕 (captionTracks) もこの応答から取る。
const INNERTUBE_CLIENTS = {
  ANDROID: {
    key: "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8",
    ver: "21.26.364",
    id: "3",
    ua: "com.google.android.youtube/21.26.364 (Linux; U; Android 11) gzip",
    ctx: { clientName: "ANDROID", clientVersion: "21.26.364", androidSdkVersion: 30, osName: "Android", osVersion: "11" },
  },
  ANDROID_OLD: {
    key: "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8",
    ver: "20.10.38",
    id: "3",
    ua: "com.google.android.youtube/20.10.38 (Linux; U; Android 11) gzip",
    ctx: { clientName: "ANDROID", clientVersion: "20.10.38", androidSdkVersion: 30, osName: "Android", osVersion: "11" },
  },
  IOS: {
    key: "AIzaSyB-63vPrdThhKuerbB2N_l7Kwwcxj6yUAc",
    ver: "21.26.3",
    id: "5",
    ua: "com.google.ios.youtube/21.26.3 (iPhone17,5; U; CPU iOS 26_0 like Mac OS X)",
    ctx: { clientName: "IOS", clientVersion: "21.26.3", deviceMake: "Apple", deviceModel: "iPhone17,5", osName: "iOS", osVersion: "26.0.0.23A344" },
  },
};
// [クライアント名, params]。params "2AMB" は JS版 playerChain と同じ
const INNERTUBE_CHAIN = [
  ["ANDROID", "2AMB"],
  ["ANDROID_OLD", "2AMB"],
  ["IOS", "2AMB"],
  ["ANDROID", null],
];
// 接続先。JS版と同じく googleapis/youtubei は鍵なし、www.youtube.com は鍵付き
const INNERTUBE_HOSTS = [
  { base: "https://youtubei.googleapis.com", keyed: false },
  { base: "https://www.youtube.com", keyed: true },
];
const INNERTUBE_TIMEOUT_MS = 6000;

/** クライアント × 接続先を順に試し、playability が OK の最初の応答を返す */
async function innertubePlayer(id) {
  const errors = [];
  for (const [name, params] of INNERTUBE_CHAIN) {
    const c = INNERTUBE_CLIENTS[name];
    const body = {
      context: { client: { ...c.ctx, hl: "ja", gl: "JP" } },
      videoId: id,
      contentCheckOk: true,
      racyCheckOk: true,
    };
    if (params) body.params = params;

    for (const host of INNERTUBE_HOSTS) {
      const url =
        `${host.base}/youtubei/v1/player?prettyPrint=false` +
        (host.keyed ? `&key=${encodeURIComponent(c.key)}` : "");
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "user-agent": c.ua,
            "x-youtube-client-name": c.id,
            "x-youtube-client-version": c.ver,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(INNERTUBE_TIMEOUT_MS),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const j = await res.json();
        const status = j.playabilityStatus && j.playabilityStatus.status;
        if (status !== "OK") {
          const reason = (j.playabilityStatus && j.playabilityStatus.reason) || "";
          throw new Error(`playability: ${status} ${reason}`.trim());
        }
        return { client: name, json: j };
      } catch (e) {
        errors.push(`${name}@${new URL(host.base).hostname}: ${String(e && e.message ? e.message : e)}`);
      }
    }
  }
  throw new Error(`innertube: ${errors.join(" | ")}`);
}

async function viaInnertube(id) {
  const { client, json: j } = await innertubePlayer(id);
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
    subtitles: innertubeSubtitles(j),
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
