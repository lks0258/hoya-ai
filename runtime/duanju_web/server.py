# -*- coding: utf-8 -*-
"""短剧转剧本 Web 服务。

设计取舍：
  - 抽帧在本地跑 ffmpeg（复用离线包内核），视频不出本机
  - 台词三层优先级照搬 SKILL.md：外挂 SRT > Whisper ASR > 跳过
  - 帧图不整集丢给模型，按时间切块逐块分析，最后合并（解上下文爆掉的问题）
  - AI 接口由用户填，走 OpenAI 兼容协议，由本服务转发以绕开浏览器 CORS

启动：
  python -m uvicorn server:app --host 127.0.0.1 --port 8330
  然后浏览器打开 http://127.0.0.1:8330
"""
from __future__ import annotations

import asyncio
import base64
import json
import os
import re
import shutil
import threading
import time
import uuid
from pathlib import Path
from typing import Any

import httpx
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field

from core.lapiang_core import (
    build_srt,
    cleanup_dir,
    default_workdir,
    extract_embedded_subtitle,
    extract_frames,
    extract_subtitle_strips,
    ffprobe,
    lines_from_asr,
    lines_from_srt_file,
    parse_srt_text,
    pick_subtitle_stream,
    probe_subtitle_streams,
    write_srt_file,
)
from core.script_prompt import (
    DEFAULT_ASR_PROMPT,
    STYLE_BOTH,
    STYLE_JUBENTI,
    STYLE_WENXUE,
    build_merge_prompt,
    build_script_prompt,
)

WEB_DIR = Path(__file__).parent / "web"
JOBS: dict[str, dict[str, Any]] = {}
JOB_TTL_SECONDS = 60 * 60 * 6   # 任务产物保留 6 小时

app = FastAPI(title="短剧转剧本", docs_url=None, redoc_url=None)

# hoya AI 桌面端集成：宿主页面（http://127.0.0.1:{hoya端口}）需跨源 fetch 本服务
from fastapi.middleware.cors import CORSMiddleware  # noqa: E402

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

STYLE_CHOICES = {STYLE_JUBENTI, STYLE_WENXUE, STYLE_BOTH}


# ---------------------------------------------------------------- 配置

class AiConfig(BaseModel):
    """AI 接口配置。由前端传，服务端不落盘。"""
    baseUrl: str = Field(..., description="OpenAI 兼容端点，如 https://xxx/v1")
    apiKey: str
    model: str
    timeoutSeconds: int = Field(default=600, ge=30, le=1800)


class AnalyzeRequest(BaseModel):
    ai: AiConfig
    style: str = STYLE_JUBENTI
    extraNotes: str = ""
    chunkSeconds: int = Field(default=90, ge=30, le=300)
    maxFramesPerChunk: int = Field(default=16, ge=4, le=40)


# ---------------------------------------------------------------- 工具

def _touch(job_id: str) -> None:
    job = JOBS.get(job_id)
    if job:
        job["updatedAt"] = time.time()


def _sweep_jobs() -> None:
    """清理过期任务的临时文件，防止磁盘被抽帧图撑爆。"""
    cutoff = time.time() - JOB_TTL_SECONDS
    for jid in [k for k, v in JOBS.items() if v.get("updatedAt", 0) < cutoff]:
        shutil.rmtree(JOBS.get(jid, {}).get("dir", ""), ignore_errors=True)
        JOBS.pop(jid, None)


def _jpg_b64(path: str | Path, max_side: int = 1024) -> str:
    """读图并转 base64 data URL。超尺寸的先等比缩，避免请求体爆掉。"""
    import io

    from PIL import Image
    with Image.open(path) as im:
        im = im.convert("RGB")
        w, h = im.size
        if max(w, h) > max_side:
            scale = max_side / max(w, h)
            im = im.resize((int(w * scale), int(h * scale)), Image.LANCZOS)
        buf = io.BytesIO()
        im.save(buf, format="JPEG", quality=78, optimize=True)
    return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode()


def _split_time_ranges(duration: float, chunk_seconds: float) -> list[tuple[float, float]]:
    """按固定时长切块。块边界对齐到整秒，方便和字幕时间轴对齐。"""
    if duration <= 0:
        return [(0.0, 0.0)]
    ranges: list[tuple[float, float]] = []
    start = 0.0
    while start < duration - 0.01:
        end = min(start + chunk_seconds, duration)
        ranges.append((start, end))
        start = end
    return ranges


def _segs_in_range(segments: list[dict], start: float, end: float) -> list[dict]:
    """取落在时间范围内的字幕段。跨边界的段也带上（宁可多带不可漏句）。"""
    return [s for s in segments if s["end"] >= start and s["start"] <= end]


def _extract_json(text: str) -> str:
    """AI 可能返回带代码块的 JSON，先剥掉。"""
    t = text.strip()
    fenced = re.search(r"```(?:json)?\s*([\s\S]*?)\s*```", t)
    return fenced.group(1).strip() if fenced else t


# ---------------------------------------------------------------- 抽帧任务

def _frames_total_estimate(duration: float, fps: float) -> int:
    """与 core.extract_frames 内部一致的帧数预估口径。"""
    fps = max(0.2, min(fps, 8))
    est = int(max(duration, 0) * fps)
    return max(1, min(600, max(est + 1, 1)))


# ================= ASR 模型档位（Whisper 多档，参考业界通用做法） =================

ASR_MODELS = {
    "base": {"label": "快速 · base", "size": "约 140MB",
             "hint": "速度最快，准确度一般，适合快速试提取"},
    "small": {"label": "均衡 · small（推荐）", "size": "约 460MB",
              "hint": "已内置，完全离线；准确度明显更好，日常默认"},
    "medium": {"label": "高精度 · medium", "size": "约 1.5GB",
               "hint": "较高精度，更慢更吃内存，适合成片校对"},
    "large-v3": {"label": "最大 · large-v3", "size": "约 3.1GB",
                 "hint": "中文识别通常最好，最吃内存与时间"},
}
DEFAULT_ASR_MODEL = "small"


def _asr_download_root() -> Path:
    """非内置档位的模型下载/缓存目录：与字幕根同级的「模型缓存」（非 C 盘优先）。"""
    root = _subtitle_root().parent / "模型缓存"
    root.mkdir(parents=True, exist_ok=True)
    return root


def _builtin_model_dir(model_key: str) -> "str | None":
    """内置模型目录（安装包只内置 small）。找得到返回路径，否则 None。

    探测顺序（不依赖主程序 env 注入，服务自己找）：
      1. 环境变量 DUANJU_MODEL_DIR（侧车主进程注入 / 用户级环境变量）
      2. 服务自身相对路径：<本文件目录>/../models/faster-whisper-small
    """
    if model_key != DEFAULT_ASR_MODEL:
        return None
    env_dir = os.environ.get("DUANJU_MODEL_DIR")
    here = Path(__file__).resolve().parent
    cands = ([env_dir] if env_dir else []) + [
        str(here.parent / "models" / "faster-whisper-small")]
    for c in cands:
        if c and (Path(c) / "model.bin").is_file():
            return str(c)
    return None


def _asr_model_ready(model_key: str) -> bool:
    """档位当前是否可用：内置，或缓存目录里已下载过。"""
    if _builtin_model_dir(model_key):
        return True
    d = _asr_download_root() / f"models--Systran--faster-whisper-{model_key}"
    return d.is_dir() and any(d.rglob("model.bin"))


def _run_asr(video: str, model_key: str, prompt: str) -> list[dict]:
    """按档位跑离线 ASR：small 用内置模型；其他档位首次使用时下载到非 C 盘缓存目录。"""
    key = model_key if model_key in ASR_MODELS else DEFAULT_ASR_MODEL
    builtin = _builtin_model_dir(key)
    return lines_from_asr(
        video, key, prompt or DEFAULT_ASR_PROMPT, builtin, "cpu",
        download_root=None if builtin else _asr_download_root())


def _resolve_asr_model_dir() -> "str | None":
    """（兼容保留）默认档位的内置模型目录。"""
    return _builtin_model_dir(DEFAULT_ASR_MODEL)


# ================= 字幕落盘（非 C 盘优先 + 可配置） =================

SETTINGS_FILE = Path(__file__).resolve().parent / "data" / "settings.json"


def _load_settings() -> dict:
    try:
        return json.loads(SETTINGS_FILE.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001
        return {}


def _save_settings(data: dict) -> None:
    SETTINGS_FILE.parent.mkdir(parents=True, exist_ok=True)
    SETTINGS_FILE.write_text(
        json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def _default_subtitle_root() -> Path:
    """字幕根目录默认值：非 C 盘优先（不往 C 盘放数据）。

    顺序：程序所在盘（非 C）→ E 盘 → D 盘 → 用户文档（兜底）。
    """
    here = Path(__file__).resolve()
    drive = (here.drive or "").upper()
    if drive and drive != "C:":
        return Path(here.drive + os.sep) / "视频转剧本" / "字幕"
    for d in ("E:", "D:"):
        try:
            if Path(d + os.sep).exists():
                return Path(d + os.sep) / "视频转剧本" / "字幕"
        except OSError:
            continue
    return Path.home() / "Documents" / "视频转剧本" / "字幕"


def _subtitle_root() -> Path:
    """生效的字幕根目录（设置项优先，其次非 C 盘默认值）。"""
    custom = (_load_settings().get("subtitleDir") or "").strip()
    if custom:
        try:
            p = Path(custom)
            p.mkdir(parents=True, exist_ok=True)
            return p
        except OSError:
            pass
    root = _default_subtitle_root()
    root.mkdir(parents=True, exist_ok=True)
    return root


def _safe_name(name: str) -> str:
    """视频文件名 → 安全的目录/文件基名。"""
    base = Path(name or "").stem or "video"
    base = re.sub(r'[\\/:*?"<>|\r\n\t]+', "_", base).strip(" ._") or "video"
    return base[:80]


def _save_job_subtitles(job: dict, video_name: str, segments: list[dict],
                        source: str, extra: dict | None = None) -> dict:
    """台词落盘：分来源留档 + 覆盖生效版 + 写 meta.json 台账。

    目录：<字幕根>/<视频名>/
        <视频名>.srt           当前生效版（任何来源都会刷新）
        <视频名>.embed.srt     内嵌轨提取留档
        <视频名>.whisper.srt   ASR 识别留档
        <视频名>.manual.srt    人工校对留档
        <视频名>.upload.srt    用户上传的外挂字幕留档
        meta.json              来源链 / 轨信息 / 校对状态
    """
    root = _subtitle_root()
    vname = _safe_name(video_name)
    vdir = root / vname
    # 同名视频默认复用同一目录（重抽/重校对时字幕就地更新）；
    # 若目录已被其它 job 占用且视频不同，则加后缀避免互相覆盖。
    marker = vdir / ".job"
    reuse = True
    try:
        if vdir.exists() and marker.is_file():
            old = marker.read_text(encoding="utf-8").strip()
            old_dur = 0.0
            try:
                old_meta = json.loads((vdir / "meta.json").read_text(encoding="utf-8"))
                old_dur = float(old_meta.get("duration") or 0)
            except Exception:  # noqa: BLE001
                old_dur = 0.0
            new_dur = float((job.get("info") or {}).get("duration") or 0)
            # 同名但时长差异 > 1 秒 → 视为不同视频，另开目录
            if old and old != job["id"] and old_dur and new_dur and abs(old_dur - new_dur) > 1.0:
                reuse = False
                vdir = root / f"{vname}-{job['id'][:6]}"
    except OSError:
        pass
    vdir.mkdir(parents=True, exist_ok=True)
    (vdir / ".job").write_text(job["id"], encoding="utf-8")

    sub: dict = dict(job.get("subtitle") or {})
    saved: list[str] = []
    if source == "embed":
        saved.append(write_srt_file(segments, vdir / f"{vname}.embed.srt").name)
    elif source == "whisper":
        saved.append(write_srt_file(segments, vdir / f"{vname}.whisper.srt").name)
    elif source == "manual":
        saved.append(write_srt_file(segments, vdir / f"{vname}.manual.srt").name)
    elif source == "srt":
        up = sub.get("uploadPath")
        try:
            if up and Path(up).is_file():
                shutil.copyfile(up, vdir / f"{vname}.upload.srt")
                saved.append(f"{vname}.upload.srt")
        except OSError:
            pass
    main_path = write_srt_file(segments, vdir / f"{vname}.srt")

    meta = {
        "video": video_name,
        "duration": (job.get("info") or {}).get("duration", 0),
        "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "activeSource": source,
        "sourceChain": list(sub.get("sourceChain") or []) + [source],
        "embeddedTracks": sub.get("embeddedTracks") or [],
        "lineCount": len(segments),
        "savedFiles": sorted(set((sub.get("files") or []) + saved)),
        **(extra or {}),
    }
    (vdir / "meta.json").write_text(
        json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")

    sub.update({
        "dir": str(vdir),
        "mainPath": str(main_path),
        "activeSource": source,
        "files": meta["savedFiles"],
        "sourceChain": meta["sourceChain"],
        "embeddedTracks": meta["embeddedTracks"],
    })
    return sub


def _set_progress(job: dict, phase: str, frames_done: int | None = None) -> None:
    """更新 job 的进度字段（后台线程与请求线程都会写，GIL 下 dict 赋值安全）。"""
    p = job.setdefault("progress", {})
    p["phase"] = phase
    if frames_done is not None:
        p["framesDone"] = frames_done
        total = max(1, p.get("framesTotal", 1))
        p["pct"] = min(100, round(frames_done * 100 / total))
    if phase == "subs":
        p["framesDone"] = p.get("framesTotal", 0)
        p["pct"] = 100
    job["updatedAt"] = time.time()


def _extract_lines(job: dict, video_path: Path, job_dir: Path,
                   srt_path: "Path | None", useAsr: bool, asrPrompt: str,
                   subtitleTrack: int = -1, sourceMode: str = "auto",
                   asrModel: str = DEFAULT_ASR_MODEL):
    """按来源模式提取台词（抽帧 worker 与「重新提取台词」接口共用）。

    返回 (segments, source, sub_info)；进度写 job["progress"]。
    sourceMode：
      auto  = 外挂 SRT > 内嵌字幕轨 >（useAsr 时）Whisper
      srt   = 只认外挂 SRT（未上传则报错）
      embed = 只认内嵌字幕轨（无轨则报错，不降级）
      asr   = 只用 Whisper（可指定模型档位）
      none  = 不要台词
    """
    segments: list[dict] = []
    source = "none"
    sub_info: dict = dict(job.get("subtitle") or {})

    # 内嵌字幕轨检测（无论最终用哪种来源，都记录到台账 meta.json）
    tracks: list[dict] = []
    try:
        tracks = probe_subtitle_streams(str(video_path))
    except Exception:  # noqa: BLE001
        tracks = []
    if tracks:
        sub_info["embeddedTracks"] = tracks

    mode = sourceMode if sourceMode in {"auto", "srt", "embed", "asr", "none"} else "auto"

    if mode == "none":
        segments, source = [], "none"
    elif mode == "srt":
        if srt_path is None:
            raise RuntimeError("台词来源选的是「外挂字幕文件」，但没有上传字幕文件。")
        segments = lines_from_srt_file(srt_path)
        source = "srt"
        sub_info["uploadPath"] = str(srt_path)
    elif mode == "embed":
        if not tracks:
            raise RuntimeError("台词来源选的是「内嵌字幕轨」，但这个视频里没有检测到字幕轨。"
                               "可改用「自动识别」或「Whisper 离线转写」。")
        _set_progress(job, "embed")
        idx = (subtitleTrack if subtitleTrack >= 0
               else pick_subtitle_stream(tracks))
        emb = extract_embedded_subtitle(
            str(video_path), idx, job_dir / "embedded.srt")
        segments = lines_from_srt_file(emb)
        source = "embed"
        sub_info["usedTrackIndex"] = idx
    elif mode == "asr":
        _set_progress(job, "lines")
        segments = _run_asr(str(video_path), asrModel, asrPrompt)
        source = "whisper"
        sub_info["asrModel"] = asrModel
    else:  # auto：外挂 SRT > 内嵌轨 >（useAsr 时）Whisper
        if srt_path is not None:
            segments = lines_from_srt_file(srt_path)
            source = "srt"
            sub_info["uploadPath"] = str(srt_path)
        elif tracks:
            try:
                _set_progress(job, "embed")
                idx = (subtitleTrack if subtitleTrack >= 0
                       else pick_subtitle_stream(tracks))
                emb = extract_embedded_subtitle(
                    str(video_path), idx, job_dir / "embedded.srt")
                segments = lines_from_srt_file(emb)
                source = "embed"
                sub_info["usedTrackIndex"] = idx
            except Exception as exc:  # noqa: BLE001
                sub_info["embedError"] = str(exc)  # 提取失败 → 降级
                segments = []
        if not segments and useAsr:
            _set_progress(job, "lines")
            segments = _run_asr(str(video_path), asrModel, asrPrompt)
            source = "whisper"
            sub_info["asrModel"] = asrModel

    return segments, source, sub_info


def _extract_worker(job: dict, video_path: Path, job_dir: Path, fps: float,
                    wantStrips: bool, srt_path: Path | None,
                    useAsr: bool, asrPrompt: str,
                    subtitleTrack: int = -1, sourceMode: str = "auto",
                    asrModel: str = DEFAULT_ASR_MODEL) -> None:
    """后台线程：抽帧 → 字幕条 → 台词 → 落盘 SRT → ready。异常落到 job.status=error。

    台词来源模式（sourceMode）：
      auto  = 外挂 SRT > 内嵌字幕轨 > Whisper（逐级择优，useAsr 决定是否兜底转写）
      srt   = 只认外挂 SRT（未上传则报错）
      embed = 只认内嵌字幕轨（无轨则报错，不降级）
      asr   = 只用 Whisper 转写
      none  = 不要台词
    任何来源的最终台词都落盘到「字幕」文件夹（见 _save_job_subtitles）。
    """
    job_id = job["id"]
    try:
        def on_progress(done: int, _total: int) -> None:
            _set_progress(job, "extracting", done)

        frames, info = extract_frames(
            str(video_path), job_dir, fps, 600, 480, on_progress=on_progress)
        job["info"] = info
        job["frameCount"] = len(frames)
        job["frames"] = frames

        strips: list[dict] = []
        if wantStrips:
            _set_progress(job, "subs")
            strips = extract_subtitle_strips(str(video_path), job_dir, info)
        job["stripCount"] = len(strips)
        job["strips"] = strips

        segments, source, sub_info = _extract_lines(
            job, video_path, job_dir, srt_path, useAsr, asrPrompt,
            subtitleTrack, sourceMode, asrModel)

        job["segments"] = segments
        job["linesSource"] = source
        job["subtitle"] = sub_info

        # 统一落盘：任何来源都写「字幕」文件夹（失败不阻断任务，仅记录）
        if segments:
            try:
                job["subtitle"] = _save_job_subtitles(
                    job, job["videoName"], segments, source)
            except Exception as exc:  # noqa: BLE001
                sub_info["saveError"] = str(exc)
                job["subtitle"] = sub_info

        _set_progress(job, "ready")
        job["status"] = "ready"
        job["updatedAt"] = time.time()
    except Exception as exc:  # noqa: BLE001
        job["status"] = "error"
        job["error"] = str(exc)
        job.setdefault("progress", {})["phase"] = "error"
        job["updatedAt"] = time.time()
        cleanup_dir(job_dir)


@app.post("/api/extract")
async def api_extract(
    video: UploadFile = File(...),
    srt: UploadFile | None = File(None),
    fps: float = Form(2.0),
    useAsr: bool = Form(False),
    asrPrompt: str = Form(""),
    wantStrips: bool = Form(True),
    wait: bool = Form(True),
    subtitleTrack: int = Form(-1),
    sourceMode: str = Form("auto"),
    asrModel: str = Form(DEFAULT_ASR_MODEL),
):
    """上传视频，本地抽帧 + 提取台词。

    sourceMode：台词来源模式
      auto（默认）= 外挂 SRT > 内嵌字幕轨 > Whisper（useAsr 为真时兜底）
      srt = 只认外挂 SRT；embed = 只认内嵌字幕轨；asr = 只用 Whisper；none = 不要台词
    subtitleTrack：内嵌字幕轨选择（ffmpeg 全局流索引）；-1 = 自动
    （中文轨优先 → default 标记 → 第一条）。

    wait=true（默认，兼容旧 web/index.html 同步前端）：阻塞到全部完成，一次性返回统计。
    wait=false（hoya 原生面板两段式）：保存文件 + ffprobe 后立即返回
    {jobId, duration, framesTotal}，抽帧在后台线程执行，进度走 GET /api/progress/{id}。
    """
    _sweep_jobs()
    job_id = uuid.uuid4().hex[:12]
    job_dir = default_workdir() / job_id
    job_dir.mkdir(parents=True, exist_ok=True)

    job: dict[str, Any] = {
        "id": job_id, "dir": str(job_dir), "status": "extracting",
        "videoName": video.filename or "video.mp4",
        "updatedAt": time.time(), "error": None,
        "progress": {"phase": "extracting", "framesDone": 0, "framesTotal": 0, "pct": 0},
    }
    JOBS[job_id] = job

    try:
        video_path = job_dir / ("source" + _ext_of(video.filename))
        with video_path.open("wb") as f:
            shutil.copyfileobj(video.file, f)
        if video_path.stat().st_size == 0:
            raise RuntimeError("上传的视频是空文件。")

        # 两段式阶段一：ffprobe 探明时长 → 立即返回，抽帧丢后台线程
        info = ffprobe(str(video_path))
        duration = round(info.get("duration", 0), 2)
        frames_total = _frames_total_estimate(info.get("duration", 0), fps)
        job["info"] = info
        job["progress"]["framesTotal"] = frames_total

        srt_path: Path | None = None
        if srt is not None and srt.filename:
            srt_path = job_dir / ("subtitle" + _ext_of(srt.filename))
            with srt_path.open("wb") as f:
                shutil.copyfileobj(srt.file, f)

        if wait:
            # 兼容模式：在执行线程里同步跑完，响应结构与旧版完全一致
            loop = asyncio.get_running_loop()
            await loop.run_in_executor(
                None, _extract_worker, job, video_path, job_dir, fps,
                wantStrips, srt_path, useAsr, asrPrompt, subtitleTrack, sourceMode,
                asrModel)
            if job["status"] == "error":
                raise RuntimeError(job["error"] or "抽帧失败")
            return {
                "jobId": job_id,
                "videoName": job["videoName"],
                "videoInfo": job["info"],
                "frameCount": job["frameCount"],
                "stripCount": job["stripCount"],
                "linesSource": job["linesSource"],
                "lineCount": len(job.get("segments", [])),
                "duration": duration,
                "subtitle": job.get("subtitle") or {},
            }

        # 两段式：后台线程跑完，请求立即返回
        threading.Thread(
            target=_extract_worker,
            args=(job, video_path, job_dir, fps, wantStrips, srt_path, useAsr,
                  asrPrompt, subtitleTrack, sourceMode, asrModel),
            daemon=True, name=f"duanju-extract-{job_id}",
        ).start()
        return {
            "jobId": job_id,
            "videoName": job["videoName"],
            "videoInfo": info,
            "duration": duration,
            "framesTotal": frames_total,
            "async": True,
        }
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        job["status"] = "error"
        job["error"] = str(exc)
        job.setdefault("progress", {})["phase"] = "error"
        job["updatedAt"] = time.time()
        cleanup_dir(job_dir)
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/progress/{job_id}")
def api_progress(job_id: str):
    """抽帧实时进度（hoya 原生面板每 500ms 轮询）。"""
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="任务不存在或已过期。")
    _touch(job_id)
    p = job.get("progress") or {}
    return {
        "status": job.get("status"),
        "videoName": job.get("videoName"),
        "phase": p.get("phase", "extracting"),
        "framesDone": p.get("framesDone", 0),
        "framesTotal": p.get("framesTotal", 0),
        "pct": p.get("pct", 0),
        "linesSource": job.get("linesSource"),
        "lineCount": len(job.get("segments", [])) if job.get("segments") is not None else None,
        "error": job.get("error"),
        "subtitle": job.get("subtitle") or {},
    }


def _ext_of(name: str | None) -> str:
    if not name or "." not in name:
        return ".mp4"
    ext = "." + name.rsplit(".", 1)[1].lower()
    return ext if len(ext) <= 6 and ext[1:].isalnum() else ".bin"


# ---------------------------------------------------------------- 帧图预览

@app.get("/api/job/{job_id}")
def api_job(job_id: str, offset: int = 0, limit: int = 60):
    """返回任务的帧列表（分页），前端用来做可视化时间轴。"""
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="任务不存在或已过期。")
    _touch(job_id)
    if job.get("status") != "ready":
        return {"status": job.get("status"), "error": job.get("error")}
    frames = job.get("frames", [])
    return {
        "status": "ready",
        "videoName": job["videoName"],
        "videoInfo": job.get("info", {}),
        "linesSource": job.get("linesSource"),
        "lineCount": len(job.get("segments", [])),
        "stripCount": job.get("stripCount", 0),
        "subtitle": job.get("subtitle") or {},
        "frames": [
            {"i": f["i"], "t": f["t"], "url": f"/api/frame/{job_id}/{f['i']}"}
            for f in frames[offset:offset + limit]
        ],
        "frameTotal": len(frames),
        "offset": offset,
    }


@app.get("/api/asr-models")
def api_asr_models():
    """Whisper 识别档位列表（含大小说明与是否已就绪）。"""
    return {
        "default": DEFAULT_ASR_MODEL,
        "downloadRoot": str(_asr_download_root()),
        "models": [
            {"key": k, "label": v["label"], "size": v["size"], "hint": v["hint"],
             "builtin": bool(_builtin_model_dir(k)), "ready": _asr_model_ready(k)}
            for k, v in ASR_MODELS.items()
        ],
    }


@app.post("/api/lines/refresh/{job_id}")
async def api_lines_refresh(
    job_id: str,
    srt: UploadFile | None = File(None),
    sourceMode: str = Form("auto"),
    subtitleTrack: int = Form(-1),
    asrModel: str = Form(DEFAULT_ASR_MODEL),
    asrPrompt: str = Form(""),
):
    """重新提取台词（帧保持不动，只重取台词）。

    抽完帧后想换台词来源（如 Whisper 结果不理想改内嵌轨、或换更高精度模型）时用，
    避免整个重抽帧。结果会更新 job 并重新落盘「字幕」文件夹。
    """
    job = JOBS.get(job_id)
    if not job or job.get("status") != "ready":
        raise HTTPException(status_code=404, detail="任务不存在或未就绪。")
    _touch(job_id)
    job_dir = Path(job["dir"])

    src = next((p for p in job_dir.glob("source.*") if p.is_file()), None)
    if src is None:
        raise HTTPException(status_code=400,
                            detail="找不到已上传的视频文件，请重新上传并抽帧。")

    srt_path: Path | None = None
    if srt is not None and srt.filename:
        srt_path = job_dir / ("subtitle" + _ext_of(srt.filename))
        with srt_path.open("wb") as f:
            shutil.copyfileobj(srt.file, f)
    else:  # 复用之前上传过的字幕文件
        old = next((p for p in job_dir.glob("subtitle.*") if p.is_file()), None)
        if old is not None:
            srt_path = old

    use_asr = sourceMode in ("auto", "asr")
    try:
        segments, source, sub_info = _extract_lines(
            job, src, job_dir, srt_path, use_asr, asrPrompt,
            subtitleTrack, sourceMode, asrModel)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    job["segments"] = segments
    job["linesSource"] = source
    job["subtitle"] = sub_info
    if segments:
        try:
            job["subtitle"] = _save_job_subtitles(job, job["videoName"], segments, source)
        except Exception as exc:  # noqa: BLE001
            sub_info["saveError"] = str(exc)
            job["subtitle"] = sub_info

    return {
        "ok": True,
        "linesSource": source,
        "lineCount": len(segments),
        "segments": segments,
        "subtitle": job.get("subtitle") or {},
    }


@app.get("/api/srt/{job_id}")
def api_srt_download(job_id: str):
    """下载任务的最终 SRT（「字幕」文件夹中的生效版）。"""
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="任务不存在或已过期。")
    _touch(job_id)
    main = (job.get("subtitle") or {}).get("mainPath")
    if not main or not Path(main).is_file():
        raise HTTPException(status_code=404, detail="该任务还没有字幕文件。")
    return FileResponse(str(main), media_type="text/plain; charset=utf-8",
                        filename=Path(main).name)


class SettingsUpdate(BaseModel):
    subtitleDir: str | None = None
    asrModel: str | None = None


@app.get("/api/settings")
def api_settings_get():
    """读取设置（字幕保存目录、默认识别档位等）。"""
    s = _load_settings()
    custom = (s.get("subtitleDir") or "").strip()
    model = s.get("asrModel") if s.get("asrModel") in ASR_MODELS else DEFAULT_ASR_MODEL
    return {
        "subtitleDir": custom or str(_default_subtitle_root()),
        "effectiveSubtitleDir": str(_subtitle_root()),
        "isCustom": bool(custom),
        "asrModel": model,
        "defaultAsrModel": DEFAULT_ASR_MODEL,
        "asrDownloadRoot": str(_asr_download_root()),
    }


@app.post("/api/settings")
def api_settings_set(body: SettingsUpdate):
    """更新设置（字幕保存目录 / 默认识别档位）。"""
    s = _load_settings()
    if body.subtitleDir is not None:
        s["subtitleDir"] = body.subtitleDir.strip()
    if body.asrModel is not None and body.asrModel in ASR_MODELS:
        s["asrModel"] = body.asrModel
    _save_settings(s)
    return {"ok": True, "effectiveSubtitleDir": str(_subtitle_root()),
            "asrModel": s.get("asrModel") or DEFAULT_ASR_MODEL}


@app.get("/api/frame/{job_id}/{index}")
def api_frame(job_id: str, index: int):
    """返回单张帧图（原始分辨率），供前端放大看细节。"""
    job = JOBS.get(job_id)
    if not job or job.get("status") != "ready":
        raise HTTPException(status_code=404, detail="任务不存在或未就绪。")
    for f in job.get("frames", []):
        if f["i"] == index:
            p = Path(f["file"])
            if p.is_file():
                _touch(job_id)
                return FileResponse(p, media_type="image/jpeg")
    raise HTTPException(status_code=404, detail="帧不存在。")


@app.get("/api/subtitle/{job_id}/{index}")
def api_subtitle(job_id: str, index: int):
    """返回单张字幕条图。"""
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="任务不存在。")
    for s in job.get("strips", []):
        if s["i"] == index:
            p = Path(s["file"])
            if p.is_file():
                return FileResponse(p, media_type="image/jpeg")
    raise HTTPException(status_code=404, detail="字幕条不存在。")


@app.get("/api/lines/{job_id}")
def api_lines(job_id: str):
    """返回台词转写全文（前端预览 + 用户校对）。"""
    job = JOBS.get(job_id)
    if not job or job.get("status") != "ready":
        raise HTTPException(status_code=404, detail="任务不存在或未就绪。")
    _touch(job_id)
    return {
        "source": job.get("linesSource"),
        "count": len(job.get("segments", [])),
        "segments": job.get("segments", []),
        "srt": build_srt(job.get("segments", [])),
    }


class LinesUpdate(BaseModel):
    """用户校对后的台词。text 是 SRT 格式或「[起 → 止] 台词」格式的纯文本。"""
    text: str


def _parse_lines_text(text: str) -> list[dict]:
    """解析台词编辑框的文本。

    支持三种格式（前端预填的是第 1 种）：
    1. `[12.30s → 15.80s] 台词`（秒，一行一条）
    2. 标准 SRT 块（序号 + 时:分:秒,毫秒 --> ...）
    3. 纯文本行（无时间轴，调用方兜底继承原时间轴）
    """
    segs: list[dict] = []
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        m = re.match(
            r"^\[?\s*(\d+(?:\.\d+)?)\s*s?\s*[-–—→>]+\s*(\d+(?:\.\d+)?)\s*s?\s*\]?\s*(.+)$",
            line)
        if m:
            segs.append({"start": float(m.group(1)), "end": float(m.group(2)),
                         "text": m.group(3).strip()})
    if segs:
        return segs
    srt_segs = parse_srt_text(text)
    if srt_segs:
        return srt_segs
    # 兜底：每行一句纯台词，时间置 0，由调用方继承原时间轴
    plain = [{"start": 0.0, "end": 0.0, "text": t.strip()}
             for t in (l.strip() for l in text.splitlines()) if t]
    return plain


@app.post("/api/lines/{job_id}")
def api_lines_update(job_id: str, body: LinesUpdate):
    """接收用户在页面上校对过的台词，存回任务。

    校对后的台词标记为 manual（人工），权威级别高于 Whisper，
    出剧本时 prompt 会按「逐字原则」对待它。这是免 SRT 文件的核心：
    Whisper 转写 → 页面上直接改同音字 → 存回来就是权威台词源。
    """
    job = JOBS.get(job_id)
    if not job or job.get("status") != "ready":
        raise HTTPException(status_code=404, detail="任务不存在或未就绪。")
    _touch(job_id)

    segs = _parse_lines_text(body.text)
    # 纯文本没有时间轴时，兜底按原顺序继承原时间轴，避免时间信息丢失
    old = job.get("segments", [])
    if segs and all(s["start"] == 0 and s["end"] == 0 for s in segs) and len(old) == len(segs):
        for new, o in zip(segs, old):
            new["start"], new["end"] = o["start"], o["end"]
    if not segs:
        raise HTTPException(status_code=400,
                            detail="没解析出任何台词行。请保留「[时间 → 时间] 台词」格式，或直接删掉时间部分只留台词。")

    job["segments"] = segs
    job["linesSource"] = "manual"

    # 校对结果回写「字幕」文件夹：更新生效版 SRT + 留档 manual 版 + 刷新台账
    sub = dict(job.get("subtitle") or {})
    try:
        job["subtitle"] = _save_job_subtitles(job, job["videoName"], segs, "manual")
    except Exception as exc:  # noqa: BLE001
        sub["saveError"] = str(exc)
        job["subtitle"] = sub

    return {"ok": True, "count": len(segs), "source": "manual",
            "subtitle": job.get("subtitle") or {}}


# ---------------------------------------------------------------- AI 分析

async def _call_ai(cfg: AiConfig, messages: list[dict]) -> str:
    """调OpenAI 兼容接口。失败时把上游原文抛回去，便于排查。"""
    base = cfg.baseUrl.rstrip("/")
    if not base.startswith("https://") and not base.startswith("http://"):
        raise RuntimeError("接口地址必须以 http(s):// 开头")
    url = f"{base}/chat/completions"
    payload = {"model": cfg.model, "messages": messages, "stream": False}
    try:
        async with httpx.AsyncClient(timeout=cfg.timeoutSeconds) as client:
            r = await client.post(
                url, json=payload,
                headers={"Authorization": f"Bearer {cfg.apiKey}",
                         "Content-Type": "application/json"})
    except httpx.TimeoutException as exc:
        raise RuntimeError(f"AI 接口超时（{cfg.timeoutSeconds} 秒）。可调小块或换更快的模型。") from exc
    except httpx.HTTPError as exc:
        raise RuntimeError(f"无法连接 AI 接口：{exc}") from exc

    if r.status_code != 200:
        raise RuntimeError(f"AI 接口返回 HTTP {r.status_code}：{r.text[:400]}")
    try:
        data = r.json()
    except json.JSONDecodeError as exc:
        raise RuntimeError("AI 返回的不是合法 JSON：" + r.text[:300]) from exc
    if data.get("error"):
        err = data["error"]
        msg = err.get("message") if isinstance(err, dict) else str(err)
        raise RuntimeError(f"AI 服务报错：{msg}")
    choices = data.get("choices") or []
    if not choices:
        raise RuntimeError("AI 返回内容为空。")
    content = choices[0].get("message", {}).get("content")
    if isinstance(content, list):
        content = "".join(p.get("text", "") for p in content if isinstance(p, dict))
    if not isinstance(content, str) or not content.strip():
        raise RuntimeError("AI 返回内容为空。")
    return content


def _build_chunk_text(
    frames: list[dict], strips: list[dict], segments: list[dict],
    start: float, end: float, style: str, has_srt: bool,
    manual: bool, extra_notes: str,
) -> str:
    """组装单块的文字说明部分（帧图另行拼成 image_url part）。"""
    prompt = build_script_prompt(
        style=style, duration=end - start,
        subtitle_count=len(segments), has_srt=has_srt, manual=manual,
        extra_notes=extra_notes)

    parts: list[str] = [prompt, "", f"## 本块时间范围：{start:.1f} 秒 - {end:.1f} 秒"]

    if segments:
        parts += ["", "## 本块字幕（时间为全片时间轴，仅保留落在本块范围内的行）", "",
                  build_srt(segments)]

    if strips:
        parts += ["", f"## 本块字幕条（烧录字幕特写，已按变化去重，共 {len(strips)} 张，"
                      f"对应 {start:.1f}-{end:.1f}s）"]
    else:
        parts += ["", "## 本块画面", f"共 {len(frames)} 抽帧，时间范围 {start:.1f}-{end:.1f} 秒"]

    return "\n".join(parts)


@app.post("/api/analyze")
async def api_analyze(job_id: str = Form(...), req: str = Form(...)):
    """把整集切块逐块喂给 AI，再合并成完整剧本。

    这是「上传 AI 直接出剧本」的主流程。
    """
    try:
        return await _analyze_inner(job_id, req)
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        # 任何未预期异常都要变成前端能显示的中文提示，不能漏成 500
        raise HTTPException(status_code=502, detail=f"生成剧本时出错：{exc}") from exc


async def _analyze_inner(job_id: str, req: str):
    try:
        request = AnalyzeRequest.model_validate_json(req)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=400, detail=f"参数不合法：{exc}") from exc

    job = JOBS.get(job_id)
    if not job or job.get("status") != "ready":
        raise HTTPException(status_code=404, detail="任务不存在或未就绪，请先抽帧。")
    if request.style not in STYLE_CHOICES:
        raise HTTPException(status_code=400, detail="剧本格式只能是剧本体、文学剧本或两者都要。")
    _touch(job_id)

    cfg = request.ai
    all_frames = job.get("frames", [])
    all_strips = job.get("strips", [])
    all_segments = job.get("segments", [])
    has_srt = job.get("linesSource") == "srt"
    duration = float(job.get("info", {}).get("duration", 0) or 0)

    ranges = _split_time_ranges(duration, float(request.chunkSeconds))
    drafts: list[str] = []
    errors: list[str] = []
    total = len(ranges)

    for idx, (start, end) in enumerate(ranges, start=1):
        frames = [f for f in all_frames if start <= f["t"] <= end]
        strips = [s for s in all_strips if start <= s["t"] <= end]
        segments = _segs_in_range(all_segments, start, end)

        # 优先用字幕条（信息密度高且已去重），帧图作为补充
        images = strips[:request.maxFramesPerChunk] if strips else frames[:request.maxFramesPerChunk]
        if not images:
            continue

        parts = _build_chunk_text(
            frames, strips, segments, start, end,
            request.style, has_srt,
            job.get("linesSource") == "manual", request.extraNotes)

        # 字幕条本身已是裁切图，不用再抽帧图，避免重复占用上下文
        content: list[dict] = [{"type": "text", "text": parts}]
        for item in images:
            try:
                b64 = await asyncio.to_thread(_jpg_b64, item["file"])
            except Exception:  # noqa: BLE001, PERF203
                continue
            content.append({"type": "image_url", "image_url": {"url": b64}})

        try:
            text = await _call_ai(cfg, [{"role": "user", "content": content}])
            drafts.append(f"【第 {idx}/{total} 块·{start:.0f}-{end:.0f}s】\n{text.strip()}")
        except Exception as exc:  # noqa: BLE001, PERF203
            errors.append(f"第 {idx} 块（{start:.0f}-{end:.0f}s）失败：{exc}")

    if not drafts:
        detail = "；".join(errors) or "没有可分析的内容。"
        raise HTTPException(status_code=502, detail=f"全部块都失败。{detail}")

    # 单块直接返回，不做无意义的合并调用
    if len(drafts) == 1:
        return {"script": drafts[0], "chunkCount": 1, "errors": errors,
                "chunkSeconds": request.chunkSeconds}

    merge_text = None
    if len(errors) < total:
        try:
            merge_text = await _call_ai(cfg, [{
                "role": "user",
                "content": (build_merge_prompt(request.style)
                            + "\n\n以下是各块草稿：\n\n"
                            + "\n\n---\n\n".join(drafts)),
            }])
        except Exception as exc:  # noqa: BLE001
            errors.append(f"合并阶段失败（不影响分块草稿）：{exc}")

    return {
        "script": merge_text or "\n\n---\n\n".join(drafts),
        "chunkCount": len(drafts),
        "errors": errors,
        "merged": bool(merge_text),
    }


# ---------------------------------------------------------------- 导出

@app.post("/api/export")
def api_export(job_id: str = Form(...), script: str = Form(...), fmt: str = Form("md")):
    """导出剧本。md 直接返回；docx 用 python-docx 生成。"""
    job = JOBS.get(job_id)
    title = (job or {}).get("videoName", "剧本").rsplit(".", 1)[0] or "剧本"

    if fmt == "docx":
        try:
            import docx  # python-docx
        except ImportError as exc:
            raise HTTPException(status_code=500, detail="未安装 python-docx，请先 pip install python-docx。") from exc
        d = docx.Document()
        d.add_heading(title, level=0)
        for raw in script.splitlines():
            line = raw.rstrip()
            if not line.strip():
                continue
            if re.match(r"^\d+-\d+\s", line) or line.strip() == "---":
                d.add_paragraph(line, style="Heading 2")
            elif line.startswith("△"):
                d.add_paragraph(line)
            else:
                d.add_paragraph(line)
        buf = Path(JOBS.get(job_id, {}).get("dir", ".")) / f"{title}.docx"
        d.save(buf)
        return FileResponse(buf, filename=f"{title}.docx",
                            media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document")

    out = Path(JOBS.get(job_id, {}).get("dir", ".")) / f"{title}.md"
    out.write_text(script, encoding="utf-8")
    return FileResponse(out, filename=f"{title}.md", media_type="text/markdown; charset=utf-8")


@app.delete("/api/job/{job_id}")
def api_delete(job_id: str):
    """手动清理某个任务的临时文件。"""
    job = JOBS.pop(job_id, None)
    if job:
        cleanup_dir(job.get("dir", ""))
    return {"ok": True}


@app.get("/api/health")
def api_health():
    return {"ok": True, "jobs": len(JOBS), "styles": sorted(STYLE_CHOICES)}


# ---------------------------------------------------------------- 静态页面

@app.get("/")
def index():
    return FileResponse(WEB_DIR / "index.html")


@app.get("/{path:path}")
def static_files(path: str):
    target = (WEB_DIR / path).resolve()
    if not str(target).startswith(str(WEB_DIR.resolve())) or not target.is_file():
        return JSONResponse({"detail": "not found"}, status_code=404)
    return FileResponse(target)