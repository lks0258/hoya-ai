# -*- coding: utf-8 -*-
"""抽帧内核 —— 从离线包 lapiang.py 复制改造。

原版是 CLI（argparse + 落盘 manifest.json + 联系表），Web 化时改为纯函数：
输入视频路径，返回内存中的产物，不写中间文件。

保留的能力：
  - ffprobe 探测时长 / 尺寸 / 帧率
  - ffmpeg 抽全帧（HEVC 直解，不受浏览器编码限制）
  - 字幕条 4fps 抽取 + 灰度差分去重（Web 端原本没有的能力）
  - SRT / ASS / 带时间戳纯文本的宽松解析
  - Whisper 离线 ASR（faster-whisper small，离线模型）

改动：
  - 去掉 argparse / 落盘 / 联系表拼图（可视化交给前端）
  - imread_u / imwrite_u 保留中文路径安全（Windows 下 cv2.imread 不支持非 ASCII）
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import tempfile
from pathlib import Path

import cv2
import numpy as np

# ffmpeg 在 PATH 里就能用；离线包场景可由调用方把自带 bin 目录插到 PATH 最前
FFMPEG_BIN_DIR: str | None = None


def use_bundled_ffmpeg(bin_dir: str | Path | None) -> None:
    """把指定目录插到 PATH 最前，让 ffmpeg/ffprobe 优先用随包那份。"""
    global FFMPEG_BIN_DIR
    if not bin_dir:
        return
    d = str(Path(bin_dir).resolve())
    if not (Path(d) / ("ffmpeg.exe" if os.name == "nt" else "ffmpeg")).is_file():
        return
    os.environ["PATH"] = d + os.pathsep + os.environ.get("PATH", "")
    FFMPEG_BIN_DIR = d


def imread_u(path):
    """Unicode 安全读图（Windows 下 cv2.imread 不支持非 ASCII 路径）。"""
    return cv2.imdecode(np.fromfile(str(path), dtype=np.uint8), cv2.IMREAD_COLOR)


def ffprobe(video: str) -> dict:
    """探测视频基本信息。"""
    cmd = [
        "ffprobe", "-v", "error", "-select_streams", "v:0",
        "-show_entries", "stream=width,height,r_frame_rate,codec_name:format=duration",
        "-of", "json", str(video),
    ]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
    except FileNotFoundError:
        raise RuntimeError("系统找不到 ffprobe。请安装 ffmpeg 并加入 PATH。") from None
    if r.returncode != 0:
        raise RuntimeError("视频无法解析：" + (r.stderr or "")[-300:])
    info = json.loads(r.stdout or "{}")
    st = (info.get("streams") or [{}])[0]
    num, _, den = (st.get("r_frame_rate") or "25/1").partition("/")
    try:
        fps = float(num) / float(den or 1)
    except (ValueError, ZeroDivisionError):
        fps = 25.0
    return {
        "width": int(st.get("width", 0)),
        "height": int(st.get("height", 0)),
        "fps": fps,
        "codec": st.get("codec_name", ""),
        "duration": float(info.get("format", {}).get("duration", 0) or 0),
    }


def extract_frames(
    video: str,
    workdir: str | Path,
    fps: float = 2.0,
    max_frames: int = 600,
    width: int = 480,
    on_progress: "callable | None" = None,
) -> tuple[list[dict], dict]:
    """抽全帧并压到指定宽度。

    返回 (frames, info)，frames 每项 {i, t, file}，file 是 workdir 下的绝对路径。
    浏览器 canvas 抽帧只出 320px，这里默认 480px，让 AI 看清字幕和构图细节。

    on_progress(done, total)：可选回调，ffmpeg 每输出一帧调用一次（done 为已抽帧数，
    total 为按时长预估的总帧数）；不传则行为与旧版完全一致。
    """
    workdir = Path(workdir)
    frames_dir = workdir / "frames"
    frames_dir.mkdir(parents=True, exist_ok=True)

    info = ffprobe(video)
    if info["duration"] <= 0:
        raise RuntimeError("读不到视频时长，文件可能损坏。")

    fps = max(0.2, min(fps, 8))
    # 按实际时长预估帧数，别让 max_frames 大到离谱
    est = int(info["duration"] * fps)
    max_frames = max(1, min(max_frames, max(est + 1, 1)))

    cmd = [
        "ffmpeg", "-y", "-i", str(video),
        "-vf", f"fps={fps},scale={width}:-2",
        "-q:v", "3", "-frames:v", str(max_frames),
        # -progress pipe:1 -nostats：把机器可读进度写到 stdout，便于逐行解析
        "-progress", "pipe:1", "-nostats",
        str(frames_dir / "f_%05d.jpg"),
    ]
    # stderr 落文件而不是管道：ffmpeg 的 stderr 日志量大，管道读不满会卡死
    err_log = workdir / "ffmpeg_stderr.log"
    done = 0
    with err_log.open("wb") as errf:
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=errf,
                                text=True, encoding="utf-8", errors="replace")
        try:
            assert proc.stdout is not None
            for line in proc.stdout:
                line = line.strip()
                if line.startswith("frame=") and on_progress is not None:
                    try:
                        done = int(line.split("=", 1)[1])
                    except ValueError:
                        continue
                    on_progress(min(done, max_frames), max_frames)
            proc.wait(timeout=1800)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
            raise RuntimeError("ffmpeg 抽帧超时（30 分钟）。") from None
    if proc.returncode != 0:
        tail = ""
        try:
            tail = err_log.read_text(encoding="utf-8", errors="replace")[-300:]
        except OSError:
            pass
        raise RuntimeError("ffmpeg 抽帧失败：" + tail)

    files = sorted(frames_dir.glob("f_*.jpg"))
    if not files:
        raise RuntimeError("没有抽出任何帧，视频可能是纯音频或编码不支持。")
    frames = [{"i": i, "t": round(i / fps, 2), "file": str(f)} for i, f in enumerate(files)]
    return frames, info


def extract_subtitle_strips(video: str, workdir: str | Path, info: dict) -> list[dict]:
    """抽字幕条：4fps 裁底部 + 灰度差分去重，只保留字幕发生变化的帧。

    这是离线包独有的能力 —— 短剧字幕信息密度极高，逐帧读图必漏句，
    只把变化的那几帧给 AI，比把每帧都喂进去省得多也更准。
    """
    workdir = Path(workdir)
    subs_dir = workdir / "subs"
    subs_dir.mkdir(parents=True, exist_ok=True)

    h, w = info.get("height", 0), info.get("width", 0)
    if not h or not w:
        return []
    crop_h = max(80, int(h * 0.22))
    crop_y = max(0, h - crop_h - int(h * 0.02))

    cmd = [
        "ffmpeg", "-y", "-i", str(video),
        "-vf", f"fps=4,crop={w}:{crop_h}:0:{crop_y},scale=640:-2",
        "-q:v", "4", "-frames:v", "4000",
        str(subs_dir / "s_%05d.jpg"),
    ]
    try:
        subprocess.run(cmd, capture_output=True, text=True, timeout=1800)
    except subprocess.TimeoutExpired:
        return []

    strips: list[dict] = []
    prev = None
    for i, f in enumerate(sorted(subs_dir.glob("s_*.jpg"))):
        img = imread_u(f)
        if img is None:
            f.unlink(missing_ok=True)
            continue
        small = cv2.resize(cv2.cvtColor(img, cv2.COLOR_BGR2GRAY), (320, 48))
        if prev is not None and float(np.mean(cv2.absdiff(small, prev))) < 6.0:
            f.unlink(missing_ok=True)   # 字幕没变，丢弃
            continue
        prev = small
        strips.append({"i": i, "t": round(i / 4.0, 2), "file": str(f)})
    return strips


def parse_srt_text(text: str) -> list[dict]:
    """解析 SRT / ASS / 带时间戳纯文本，统一为 [{start, end, text}]。"""
    segs: list[dict] = []

    def ts(s: str) -> float:
        s = s.strip().replace(",", ".")
        parts = [float(x) for x in s.split(":")]
        while len(parts) < 3:
            parts.insert(0, 0)
        return parts[0] * 3600 + parts[1] * 60 + parts[2]

    if ".ass" in text.lower()[:200] or text.lstrip().startswith("[Script Info]"):
        for line in text.splitlines():
            if line.startswith("Dialogue:"):
                p = line.split(":", 1)[1].split(",")
                if len(p) >= 10:
                    segs.append({
                        "start": ts(p[1]), "end": ts(p[2]),
                        "text": p[9].replace("{\\*}", "").replace("\\N", " ").strip(),
                    })
        return segs

    blocks = re.split(r"\n\s*\n", text.strip())
    for b in blocks:
        lines = [l for l in b.strip().splitlines() if l.strip()]
        if not lines:
            continue
        m = re.search(
            r"(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3})", b)
        if m:
            body = [l for l in lines if "-->" not in l and not l.strip().isdigit()]
            segs.append({
                "start": ts(m.group(1)), "end": ts(m.group(2)),
                "text": " ".join(x.strip() for x in body),
            })
            continue
        m2 = re.match(
            r"^\s*[\[(]?(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)"
            r"\s*[-–—→>]+\s*(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)?[\])]?\s*(.+)$",
            lines[0])
        if m2:
            segs.append({
                "start": ts(m2.group(1)),
                "end": ts(m2.group(2)) if m2.group(2) else ts(m2.group(1)) + 2,
                "text": (m2.group(3) or "").strip(),
            })
            continue
        if len(lines) >= 2 and re.match(r"^\d+$", lines[0].strip()):
            segs.append({"start": 0, "end": 0, "text": lines[1].strip()})
    return [s for s in segs if s["text"]]


def lines_from_srt_file(srt_path: str | Path) -> list[dict]:
    text = Path(srt_path).read_text(encoding="utf-8-sig", errors="replace")
    segs = parse_srt_text(text)
    if not segs:
        raise RuntimeError("字幕文件没解析出任何字幕行，请确认格式。")
    return segs


def lines_from_asr(
    video: str,
    model_size: str = "small",
    prompt: str = "",
    model_dir: str | Path | None = None,
    device: str = "cpu",
    download_root: str | Path | None = None,
) -> list[dict]:
    """Whisper 离线转写。faster-whisper + CTranslate2，全本地不联网。

    model_dir：内置模型目录（优先，完全离线）。
    download_root：未内置时的模型下载/缓存目录（默认 HF 缓存；调用方可指定非 C 盘目录）。
    """
    os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
    # 兼容补丁：PyAV 19 移除了 metadata_errors，faster-whisper 传入会报错，导入时剥掉
    from faster_whisper import audio as _fwa
    _orig = _fwa.av.open
    _fwa.av.open = lambda *a, **kw: _orig(
        *a, **{k: v for k, v in kw.items() if k != "metadata_errors"})

    from faster_whisper import WhisperModel
    if model_dir:
        model = WhisperModel(str(model_dir), device=device, compute_type="int8",
                             cpu_threads=4)
    else:
        kwargs: dict = {"device": device, "compute_type": "int8", "cpu_threads": 4}
        if download_root:
            Path(download_root).mkdir(parents=True, exist_ok=True)
            kwargs["download_root"] = str(download_root)
        model = WhisperModel(model_size, **kwargs)
    segments, _info = model.transcribe(video, beam_size=5, vad_filter=True,
                                       language="zh", initial_prompt=prompt or None)
    return [{"start": round(s.start, 2), "end": round(s.end, 2), "text": s.text.strip()}
            for s in segments]


def build_srt(segments: list[dict]) -> str:
    """把台词分段转成 SRT 文本，喂给 AI 当权威台词源。"""

    def fmt(sec: float) -> str:
        ms = max(0, int(round(sec * 1000)))
        h, ms = divmod(ms, 3600000)
        m, ms = divmod(ms, 60000)
        s, ms = divmod(ms, 1000)
        return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"

    return "\n\n".join(
        "\n".join([str(i + 1), f"{fmt(x['start'])} --> {fmt(x['end'])}", x["text"], ""])
        for i, x in enumerate(segments)
    )


def probe_subtitle_streams(video: str) -> list[dict]:
    """列出视频内嵌字幕轨（softsub）。

    返回 [{index, codec, language, title, default}]；无字幕轨或探测失败返回 []。
    index 是 ffmpeg 全局流索引，供 -map 0:<index> 提取。
    """
    cmd = [
        "ffprobe", "-v", "error", "-select_streams", "s",
        "-show_entries",
        "stream=index,codec_name:stream_tags=language,title:stream_disposition=default",
        "-of", "json", str(video),
    ]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
    except FileNotFoundError:
        return []
    if r.returncode != 0:
        return []
    try:
        data = json.loads(r.stdout or "{}")
    except json.JSONDecodeError:
        return []
    out: list[dict] = []
    for st in data.get("streams") or []:
        tags = st.get("tags") or {}
        disp = st.get("disposition") or {}
        out.append({
            "index": int(st.get("index", 0)),
            "codec": st.get("codec_name", ""),
            "language": (tags.get("language") or "").lower(),
            "title": tags.get("title") or "",
            "default": bool(disp.get("default")),
        })
    return out


def pick_subtitle_stream(tracks: list[dict]) -> "int | None":
    """选轨策略：中文轨（语言标记或标题含中文）优先 → default 标记 → 第一条。"""
    if not tracks:
        return None
    zh = {"chi", "zho", "zh", "chs", "cht", "zh-cn", "zh-tw", "cmn", "zh-hans", "zh-hant"}
    for t in tracks:
        if t.get("language") in zh:
            return t["index"]
    for t in tracks:
        title = t.get("title") or ""
        if any(k in title for k in ("中文", "简体", "繁體", "繁体", "中字")):
            return t["index"]
    for t in tracks:
        if t.get("default"):
            return t["index"]
    return tracks[0]["index"]


def extract_embedded_subtitle(video: str, stream_index: int, out_path: str | Path) -> Path:
    """提取内嵌字幕轨并转成 SRT（subrip/ass/vtt/mov_text 统一转 srt）。

    ass/ssa 只保留文本与时间轴，样式丢弃（属预期行为）。
    """
    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        "ffmpeg", "-y", "-v", "error", "-i", str(video),
        "-map", f"0:{int(stream_index)}", "-c:s", "srt", str(out_path),
    ]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=600)
    except FileNotFoundError:
        raise RuntimeError("系统找不到 ffmpeg，无法提取内嵌字幕。") from None
    if r.returncode != 0 or not out_path.is_file() or out_path.stat().st_size == 0:
        raise RuntimeError("内嵌字幕轨提取失败：" + (r.stderr or "")[-300:])
    return out_path


def write_srt_file(segments: list[dict], path: str | Path, bom: bool = True) -> Path:
    """把台词分段写成 SRT 文件。

    默认 UTF-8 with BOM（Windows 播放器 / 剪辑软件识别中文的兼容写法）。
    文本用 \\n 换行并禁用平台换行转换，保证跨平台一致。
    """
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    text = build_srt(segments)
    data = text.encode("utf-8-sig" if bom else "utf-8")
    path.write_bytes(data)
    return path


def cleanup_dir(path: str | Path) -> None:
    """删掉一次任务的临时目录。中文路径可能有占用失败，忽略即可。"""
    import shutil
    try:
        shutil.rmtree(path, ignore_errors=True)
    except Exception:
        pass


def default_workdir() -> Path:
    return Path(tempfile.gettempdir()) / "duanju_web_jobs"