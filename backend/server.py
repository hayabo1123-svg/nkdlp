# yt-dlp バックエンド (Worker の YTDLP_BACKEND に指定するサーバー)
#   pip install flask yt-dlp gunicorn
#   TOKEN=secret gunicorn -b 0.0.0.0:8080 server:app
#
# エンドポイント:
#   GET /extract?id=VIDEO_ID   yt-dlp -J 相当 (全フォーマット・字幕トラック)
import os
import re

from flask import Flask, request, jsonify, abort
import yt_dlp

app = Flask(__name__)
TOKEN = os.environ.get("TOKEN")
VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")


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
    except yt_dlp.utils.DownloadError as e:
        # 失敗理由を Worker 側に返す (Worker のエラーに載せて原因を追えるようにする)
        return jsonify({"error": "extract_failed", "message": str(e)[:500]}), 502


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", 8080)))
