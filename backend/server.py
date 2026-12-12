# yt-dlp バックエンド (Worker の YTDLP_BACKEND に指定するサーバー)
#   pip install flask yt-dlp
#   system: ffmpeg が必要 (MP3変換用)  例) apt install ffmpeg
#   TOKEN=secret python server.py
#
# エンドポイント:
#   GET /extract?id=VIDEO_ID              yt-dlp -J 相当 (全フォーマット)
#   GET /mp3?id=VIDEO_ID&bitrate=192      MP3 (128|192|320) を返す。初回は変換してキャッシュ
import os
import re
import shutil
import tempfile

from flask import Flask, request, jsonify, abort, send_file
import yt_dlp

app = Flask(__name__)
TOKEN = os.environ.get("TOKEN")
VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
BITRATES = {"128", "192", "320"}
CACHE_DIR = os.environ.get("MP3_CACHE_DIR", os.path.join(tempfile.gettempdir(), "nkdlp-mp3"))
os.makedirs(CACHE_DIR, exist_ok=True)


def _check_auth():
    if TOKEN and request.headers.get("authorization") != f"Bearer {TOKEN}":
        abort(401)


def _valid_id(vid):
    return bool(VIDEO_ID_RE.match(vid or ""))


@app.get("/extract")
def extract():
    _check_auth()
    vid = request.args.get("id", "")
    if not _valid_id(vid):
        abort(400)
    opts = {"quiet": True, "skip_download": True, "noplaylist": True}
    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(f"https://www.youtube.com/watch?v={vid}", download=False)
            return jsonify(ydl.sanitize_info(info))
    except yt_dlp.utils.DownloadError:
        abort(502)


@app.get("/mp3")
def mp3():
    _check_auth()
    vid = request.args.get("id", "")
    if not _valid_id(vid):
        abort(400)
    bitrate = request.args.get("bitrate", "192")
    if bitrate not in BITRATES:
        abort(400)

    out = os.path.join(CACHE_DIR, f"{vid}-{bitrate}.mp3")
    if not (os.path.exists(out) and os.path.getsize(out) > 0):
        _convert_to_mp3(vid, bitrate, out)
    return send_file(out, mimetype="audio/mpeg", conditional=True)


def _convert_to_mp3(vid, bitrate, out):
    """bestaudio を取得して ffmpeg で MP3 化し、out へ原子的に配置する。
    同じ動画への同時リクエストは重複変換になり得るが、os.replace で破損はしない。"""
    tmpdir = tempfile.mkdtemp(dir=CACHE_DIR)
    try:
        opts = {
            "quiet": True,
            "no_warnings": True,
            "noplaylist": True,
            "format": "bestaudio/best",
            "outtmpl": os.path.join(tmpdir, "%(id)s.%(ext)s"),
            "postprocessors": [
                {
                    "key": "FFmpegExtractAudio",
                    "preferredcodec": "mp3",
                    "preferredquality": bitrate,
                }
            ],
        }
        try:
            with yt_dlp.YoutubeDL(opts) as ydl:
                ydl.download([f"https://www.youtube.com/watch?v={vid}"])
        except yt_dlp.utils.DownloadError:
            abort(502)

        produced = [f for f in os.listdir(tmpdir) if f.endswith(".mp3")]
        if not produced:
            abort(500)
        os.replace(os.path.join(tmpdir, produced[0]), out)
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", 8080)))
