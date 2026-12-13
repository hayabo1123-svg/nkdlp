/**
 * Cloudflare Worker
 *
 * エンドポイント:
 *   GET /api/stream/{id}                  映像(stream)と音声(audio)を1つのJSONで返す
 *   GET /api/stream/{id}?redirect=1       最良の映像(音声一体)へ302
 *   GET /api/stream/{id}?max_height=1080  指定高さ以下で最良を選ぶ (省略=上限なし)
 *   GET /api/subtitle/{id}                字幕トラック一覧 (JSON)
 *   GET /api/subtitle/{id}?lang=ja        指定言語の字幕 (既定は JSON: cues)
 *     ?format=json|vtt|srt|txt            出力形式 (既定 json)
 *     ?download=1                         保存用に添付扱い
 *   (/api/v1/ 付きのパスも可)
 *
 * 共通クエリ: provider=ytdlp|innertube|freemake|custom, nocache=1
 *
 * プロバイダは上から順に試し、取得できた時点で終了します。
 *   1. ytdlp     : 別サーバーで動かしている yt-dlp (backend/server.py)  ※YTDLP_BACKEND
 *   2. innertube : Worker から YouTube 内部API(Innertube)を直接呼ぶ
 *   3. freemake  : FREEMAKE_URL の外部エンドポイント (下記「外部プロバイダの返すJSON」)
 *   4. custom    : CUSTOM_PROVIDER_URL の外部エンドポイント (同じ形式)
 *
 * 字幕は、取得できたプロバイダの中で本文の取得に失敗したら次のトラック・次のプロバイダを試します。
 *
 * 環境変数 (wrangler.toml の [vars] / wrangler secret put で設定)
 *   YTDLP_BACKEND       例: https://ytdlp.example.com
 *   YTDLP_BACKEND_TOKEN yt-dlpバックエンド用トークン (任意)
 *   FREEMAKE_URL        例: https://example.com/freemake?id={id}
 *   FREEMAKE_TOKEN      freemake に送る Bearer トークン (任意)
 *   CUSTOM_PROVIDER_TOKEN custom に送る Bearer トークン (任意)
 *   CUSTOM_PROVIDER_URL 例: https://example.com/extract?id={id}
 *
 * 外部プロバイダの返すJSON (freemake / custom 共通。stream・audio・字幕を1つで返せる):
 *   {
 *     title, author, duration, thumbnail,
 *     formats: [{ url, ext, height|quality, bitrate, hasVideo, hasAudio, ... }],   // もしくは単一の { url, ... }
 *     subtitles: [
 *       { lang: "ja", name?, auto?, url }           // URL先の字幕 (VTT / SRT / json3 / timedtext XML)
 *       { lang: "ja", auto?, cues: [{start,end,text}] } // 本文を直接入れる場合
 *     ]
 *   }
 *   API_KEY             設定するとすべての /api に x-api-key ヘッダーが必須になる (任意)
 */

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const CACHE_TTL = 300; // 秒 (ストリームURLは期限付きなので短め)
const PROVIDER_TIMEOUT_MS = 12000;
const TOTAL_BUDGET_MS = 40000; // 1リクエストで全プロバイダに使ってよい合計時間 (超えたら打ち切る)
const SUB_TRACK_TRIES = 3; // 1プロバイダ内で本文取得を試す字幕トラックの数
const SUB_HEADERS = {
  "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
  "accept-language": "ja,en;q=0.8",
};

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return withCors(new Response(null, { status: 204 }));
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);

    const url = new URL(request.url);
    const match = url.pathname.match(/^\/api\/(?:v1\/)?(stream|subtitle)\/([^/]+)\/?$/);
    if (!match) {
      return json(
        {
          error: "not_found",
          usage: [
            "/api/stream/{videoid}",
            "/api/stream/{videoid}?redirect=1",
            "/api/subtitle/{videoid}?lang=ja",
          ],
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
    return handleStream(env, ctx, id, url);
  },
};

/* ---------------- Stream (映像 + 音声 / HLS / redirect) ---------------- */

async function handleStream(env, ctx, id, url) {
  const forced = url.searchParams.get("provider");
  const noCache = url.searchParams.get("nocache") === "1";
  const wantRedirect = url.searchParams.get("redirect") === "1";
  const maxHeight = parseInt(url.searchParams.get("max_height") || "", 10) || null;

  const providers = buildProviders(env, forced);
  if (!providers.length) return json({ error: "no_provider_available", forced: forced || null }, 400);

  const budget = newBudget();
  const errors = [];
  let data = null;
  for (const p of providers) {
    const started = Date.now();
    try {
      data = await getProviderData(env, ctx, id, p, budget, noCache);
      break;
    } catch (e) {
      errors.push(providerError(id, p, e, started));
    }
  }
  if (!data) return json({ error: "extract_failed", details: errors }, 502);

  const hls = data.formats.filter(isHls).sort(byHeightDesc);
  const best = pickBest(data.formats, { maxHeight });

  if (wantRedirect) {
    const target = best.muxed || best.video;
    if (!target) return json({ error: "no_playable_format" }, 404);
    return withCors(Response.redirect(target.url, 302));
  }

  const { subtitles: _subtitles, ...body } = data; // 字幕はストリームJSONに含めない
  return json(
    {
      ...body,
      maxHeight,
      // stream: 映像。muxed は映像+音声一体、video は映像のみ(高画質DASH・音声は audio と組み合わせる)
      stream: { muxed: best.muxed, video: best.video, hls: hls[0] || null },
      // audio: 最良の音声のみ
      audio: best.audio,
      hls,
    },
    200
  );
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

  const providers = buildProviders(env, forced);
  if (!providers.length) return json({ error: "no_provider_available", forced: forced || null }, 400);

  const budget = newBudget();
  const errors = [];
  let sawFailure = false; // 取得処理そのものが失敗した (字幕が単に無い場合とは区別する)

  for (const p of providers) {
    const started = Date.now();
    let data;
    try {
      data = await getProviderData(env, ctx, id, p, budget, noCache);
    } catch (e) {
      sawFailure = true;
      errors.push(providerError(id, p, e, started));
      continue;
    }

    const tracks = data.subtitles || [];

    // 言語指定なし: 最初に字幕を持つプロバイダのトラック一覧
    if (!lang) {
      if (tracks.length) {
        return json(
          {
            id,
            title: data.title || null,
            provider: p.name,
            tracks: tracks.map((t) => ({ lang: t.lang, name: t.name, auto: t.auto })),
            errors,
          },
          200
        );
      }
      errors.push({ provider: p.name, error: "no_subtitles" });
      continue;
    }

    if (!tracks.length) {
      errors.push({ provider: p.name, error: "no_subtitles" });
      continue;
    }

    const candidates = rankTracks(tracks, lang);
    if (!candidates.length) {
      errors.push({
        provider: p.name,
        error: "lang_not_found",
        available: [...new Set(tracks.map((t) => t.lang))],
      });
      continue;
    }

    // 手動字幕 → 自動字幕の順に本文取得を試し、失敗したら次のトラックへ
    for (const track of candidates.slice(0, SUB_TRACK_TRIES)) {
      const started2 = Date.now();
      try {
        const cues = track.cues ? track.cues : await fetchCues(track.url, budget);
        const payload =
          format === "json"
            ? JSON.stringify(
                { id, lang: track.lang, name: track.name, auto: track.auto, provider: p.name, cues },
                null,
                2
              )
            : renderCues(cues, format);
        return fileResponse(payload, SUB_MIME[format], `${id}.${track.lang}.${format}`, download);
      } catch (e) {
        sawFailure = true;
        const error = "fetch_failed: " + msgOf(e);
        console.warn(`[${p.name}] ${id} subtitle ${track.lang}${track.auto ? " (auto)" : ""}: ${error}`);
        errors.push({
          provider: p.name,
          lang: track.lang,
          auto: track.auto,
          error,
          ms: Date.now() - started2,
        });
      }
    }
  }

  const status = sawFailure ? 502 : 404;
  if (!lang) return json({ error: "no_subtitles", errors }, status);
  return json({ error: "subtitle_unavailable", lang, errors }, status);
}

/**
 * 言語を選ぶ順番: 手動 > 自動、完全一致 > 言語コードの前方一致 (en → en-US など)
 * 候補を優先度順に全部返す (呼び出し側で本文取得に失敗したら次を試す)
 */
function rankTracks(tracks, lang) {
  const want = lang.toLowerCase();
  const base = want.split("-")[0];
  const score = (t) => {
    const tl = t.lang.toLowerCase();
    let s;
    if (tl === want) s = 0;
    else if (tl.split("-")[0] === base) s = 2;
    else return null;
    return s + (t.auto ? 1 : 0);
  };
  return tracks
    .map((t) => ({ t, s: score(t) }))
    .filter((x) => x.s !== null)
    .sort((a, b) => a.s - b.s)
    .map((x) => x.t);
}

/**
 * 字幕本文を取得して cues [{start, end, text}] にする。
 * YouTube の場合は json3 → vtt → 元のURL の順に試す (形式や空応答への対策)。
 */
async function fetchCues(trackUrl, budget) {
  const base = new URL(trackUrl);
  const variants = [];
  if (base.hostname.endsWith("youtube.com")) {
    variants.push({ label: "json3", url: withParam(trackUrl, "fmt", "json3") });
    variants.push({ label: "vtt", url: withParam(trackUrl, "fmt", "vtt") });
  }
  variants.push({ label: "raw", url: trackUrl });

  const errors = [];
  for (const v of variants) {
    try {
      const res = await fetch(v.url, {
        headers: SUB_HEADERS,
        signal: timeoutSignal(budget, PROVIDER_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      if (!text.trim()) throw new Error("empty body");
      const cues = parseSubtitleText(text);
      if (cues.length) return fixCues(cues);
      throw new Error("no cues");
    } catch (e) {
      errors.push(`${v.label}: ${msgOf(e)}`);
    }
  }
  throw new Error(errors.join(" | "));
}

function withParam(u, key, value) {
  const x = new URL(u);
  x.searchParams.set(key, value);
  return x.toString();
}

/** 本文の先頭を見て形式を判定する (json3 / WebVTT / timedtext XML) */
function parseSubtitleText(text) {
  const head = text.trimStart().slice(0, 16);
  if (head.startsWith("{")) return parseJson3(text);
  if (head.startsWith("WEBVTT") || text.includes("-->")) return parseVtt(text); // VTT と SRT は同じ時刻行で読める
  return parseTimedtextXml(text);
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

/** WebVTT (fmt=vtt) を読む */
function parseVtt(text) {
  const cues = [];
  for (const block of text.replace(/\r/g, "").split(/\n\n+/)) {
    const lines = block.split("\n");
    const i = lines.findIndex((l) => l.includes("-->"));
    if (i < 0) continue;
    const m = lines[i].match(/([\d:.,]+)\s+-->\s+([\d:.,]+)/);
    if (!m) continue;
    const body = decodeEntities(lines.slice(i + 1).join("\n")).trim();
    if (body) cues.push({ start: parseVttTime(m[1]), end: parseVttTime(m[2]), text: body });
  }
  return cues;
}

function parseVttTime(s) {
  return s.replace(",", ".").split(":").reduce((acc, p) => acc * 60 + Number(p), 0);
}

/** timedtext の XML (srv3: <p t d>, srv1: <text start dur>) を読む */
function parseTimedtextXml(text) {
  const cues = [];
  for (const m of text.matchAll(/<p\s+t="(\d+)"(?:\s+d="(\d+)")?[^>]*>([\s\S]*?)<\/p>/g)) {
    const start = Number(m[1]) / 1000;
    cues.push({ start, end: start + Number(m[2] || 0) / 1000, text: decodeEntities(m[3]).trim() });
  }
  if (!cues.length) {
    for (const m of text.matchAll(/<text\s+start="([\d.]+)"(?:\s+dur="([\d.]+)")?[^>]*>([\s\S]*?)<\/text>/g)) {
      const start = Number(m[1]);
      cues.push({ start, end: start + Number(m[2] || 0), text: decodeEntities(m[3]).trim() });
    }
  }
  return cues.filter((c) => c.text);
}

function decodeEntities(s) {
  return s
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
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

/* ---------------- Providers ---------------- */

function buildProviders(env, forced) {
  const all = [];
  if (env.YTDLP_BACKEND) all.push({ name: "ytdlp", fn: (id, b) => viaYtdlp(env, id, b) });
  all.push({ name: "innertube", fn: (id, b) => viaInnertube(id, b) });
  if (env.FREEMAKE_URL) {
    all.push({ name: "freemake", fn: (id, b) => viaHttpProvider(env.FREEMAKE_URL, id, "freemake", b, env.FREEMAKE_TOKEN) });
  }
  if (env.CUSTOM_PROVIDER_URL) {
    all.push({ name: "custom", fn: (id, b) => viaHttpProvider(env.CUSTOM_PROVIDER_URL, id, "custom", b, env.CUSTOM_PROVIDER_TOKEN) });
  }
  return forced ? all.filter((p) => p.name === forced) : all;
}

/**
 * プロバイダの抽出結果を取得 (キャッシュ付き)。
 * ストリームも字幕も同じ抽出結果を使うので、キャッシュはプロバイダ単位で持つ。
 * 取得できなければ例外を投げる。
 */
async function getProviderData(env, ctx, id, p, budget, noCache) {
  const cache = caches.default;
  const key = new Request(`https://cache.local/provider/${p.name}/${id}`);

  if (!noCache) {
    const hit = await cache.match(key);
    if (hit) return await hit.json();
  }

  const data = await p.fn(id, budget);
  if (!data || !Array.isArray(data.formats) || !data.formats.length) throw new Error("no_formats");
  data.provider = p.name;

  ctx.waitUntil(
    cache.put(
      key,
      new Response(JSON.stringify(data), {
        headers: { "content-type": "application/json", "cache-control": `max-age=${CACHE_TTL}` },
      })
    )
  );
  return data;
}

// 1) yt-dlp バックエンド (server.py)
async function viaYtdlp(env, id, budget) {
  const res = await fetch(`${backendBase(env)}/extract?id=${id}`, {
    headers: backendHeaders(env),
    signal: timeoutSignal(budget, PROVIDER_TIMEOUT_MS * 2),
  });
  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).slice(0, 200);
    throw new Error(`ytdlp backend HTTP ${res.status}${detail ? ` ${detail}` : ""}`);
  }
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
//    複数クライアントを順に試し、再生可能 (playability OK) な最初の応答を使う。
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
// 接続先。googleapis/youtubei は鍵なし、www.youtube.com は鍵付き
const INNERTUBE_HOSTS = [
  { base: "https://youtubei.googleapis.com", keyed: false },
  { base: "https://www.youtube.com", keyed: true },
];
const INNERTUBE_TIMEOUT_MS = 6000;

/** クライアント × 接続先を順に試し、playability が OK の最初の応答を返す */
async function innertubePlayer(id, budget) {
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
        `${host.base}/youtubei/v1/player?prettyPrint=false` + (host.keyed ? `&key=${encodeURIComponent(c.key)}` : "");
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
          signal: timeoutSignal(budget, INNERTUBE_TIMEOUT_MS),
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
        errors.push(`${name}@${new URL(host.base).hostname}: ${msgOf(e)}`);
      }
    }
  }
  throw new Error(`innertube: ${errors.join(" | ")}`);
}

async function viaInnertube(id, budget) {
  const { json: j } = await innertubePlayer(id, budget);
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
async function viaHttpProvider(template, id, name, budget, token) {
  const endpoint = template.includes("{id}")
    ? template.replaceAll("{id}", encodeURIComponent(id))
    : `${template.replace(/\/$/, "")}?id=${encodeURIComponent(id)}`;

  const headers = { accept: "application/json" };
  if (token) headers["authorization"] = `Bearer ${token}`;

  const res = await fetch(endpoint, { headers, signal: timeoutSignal(budget, PROVIDER_TIMEOUT_MS) });
  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).slice(0, 200);
    throw new Error(`${name} HTTP ${res.status}${detail ? ` ${detail}` : ""}`);
  }
  const j = await res.json();
  return normalizeExternal(j, id);
}

/** 外部プロバイダの応答を内部形式 (formats + subtitles) に揃える */
function normalizeExternal(j, id) {
  if (!j || typeof j !== "object") throw new Error("invalid_response");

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
    subtitles: normalizeExternalSubtitles(j.subtitles || j.captions),
  };
}

/** 外部の字幕: URL 付き、または本文 (cues) を直接持つものの両方を受ける */
function normalizeExternalSubtitles(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map((s) => {
      if (!s || !s.lang) return null;
      const cues = Array.isArray(s.cues)
        ? s.cues
            .filter((c) => c && typeof c.text === "string" && c.text.trim())
            .map((c) => ({ start: Number(c.start) || 0, end: Number(c.end) || 0, text: c.text.trim() }))
        : [];
      const url = s.url || s.downloadUrl || s.link || null;
      if (!url && !cues.length) return null;
      return {
        lang: String(s.lang),
        name: s.name || String(s.lang),
        auto: !!s.auto,
        url,
        cues: cues.length ? fixCues(cues) : null,
      };
    })
    .filter(Boolean);
}

/* ---------------- Helpers ---------------- */

/** 1リクエスト分の合計時間の管理。超えていたら以降の通信を行わない */
function newBudget() {
  return { deadline: Date.now() + TOTAL_BUDGET_MS };
}

function timeoutSignal(budget, ms) {
  const left = budget.deadline - Date.now();
  if (left <= 0) throw new Error("time budget exceeded");
  return AbortSignal.timeout(Math.min(ms, left));
}

function msgOf(e) {
  return String(e && e.message ? e.message : e);
}

function providerError(id, p, e, started) {
  const error = msgOf(e);
  console.warn(`[${p.name}] ${id}: ${error}`); // wrangler tail で時間帯ごとの原因を追えるように
  return { provider: p.name, error, ms: Date.now() - started };
}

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
 *  - video : 映像のみ (高画質用。audio と組み合わせて再生)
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
