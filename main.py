"""
ws-audio-v1: FastAPI WebSocket 流式音频
4 模式: 文本回声 / 服务器推流(WAV块) / MSE边收边播 / 语音对讲(广播)
7月 ws-audio Demo 的工程化改造：服务器从"只会回声"升级为"主动推流"
"""

import asyncio
import json
import math
import struct
from contextlib import asynccontextmanager

from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles


# ─── 音频生成：纯 Python 造 sine → WAV 块 ────────────────────────────────

SAMPLE_RATE = 16000          # 16kHz，够清晰且块小
BLOCK_MS = 100               # 每块 100ms 音频
CHUNK_BYTES = SAMPLE_RATE * 2 * BLOCK_MS // 1000  # 100ms 16bit mono = 3200B


def sine_wav(freq: float, sample_rate: int = SAMPLE_RATE, ms: int = BLOCK_MS) -> bytes:
    """生成一段正弦波 WAV 二进制帧（16bit PCM 单声道）"""
    n = sample_rate * ms // 1000
    # 采样点: sin(2πf·t)，幅值 0.4，渐入渐出避免爆音
    fade = min(64, n // 8)
    frames = bytearray()
    for i in range(n):
        t = i / sample_rate
        v = math.sin(2 * math.pi * freq * t) * 0.4
        if i < fade:
            v *= i / fade
        elif i > n - fade:
            v *= (n - i) / fade
        frames += struct.pack("<h", int(v * 32767))
    return bytes(frames)


# ─── 连接管理器：跟踪所有 WS 客户端 ──────────────────────────────────────

class ConnectionManager:
    def __init__(self):
        self.connections: set[WebSocket] = set()

    async def connect(self, ws: WebSocket):
        await ws.accept()
        self.connections.add(ws)

    def disconnect(self, ws: WebSocket):
        self.connections.discard(ws)

    async def broadcast_bytes(self, data: bytes, sender: WebSocket):
        """对讲: 发给除发送者外的所有连接"""
        for conn in self.connections:
            if conn is not sender:
                try:
                    await conn.send_bytes(data)
                except Exception:
                    pass


manager = ConnectionManager()

# 每个连接一个推流任务 + 一个停止标志
# 用 Event 而非 cancel：发送顺序完全由 push_tone 自己控制，无竞态
stream_tasks: dict[WebSocket, asyncio.Task] = {}
stream_stop_events: dict[WebSocket, asyncio.Event] = {}


def get_stop_event(ws: WebSocket) -> asyncio.Event:
    """连接级停止标志：首次取创建"""
    ev = stream_stop_events.get(ws)
    if ev is None:
        ev = asyncio.Event()
        stream_stop_events[ws] = ev
    return ev


async def push_tone(ws: WebSocket, freq: float, duration: float):
    """服务器主动推流: 每 BLOCK_MS 推一个 WAV 块，持续 duration 秒。
    stop_event 被 set 时立即停并回 stream_stop —— 发送顺序唯一由本函数控制。
    """
    ev = get_stop_event(ws)
    blocks = int(duration * 1000 / BLOCK_MS)
    for _ in range(blocks):
        if ev.is_set():
            break
        await ws.send_bytes(sine_wav(freq))
        await asyncio.sleep(BLOCK_MS / 1000)
    if ev.is_set():
        await ws.send_text(json.dumps({"type": "stream_stop"}))
    else:
        await ws.send_text(json.dumps({"type": "tone_end"}))


# ─── FastAPI 应用 ───────────────────────────────────────────────────────

@asynccontextmanager
async def lifespan(app: FastAPI):
    yield
    # 关服时取消所有推流任务
    for task in stream_tasks.values():
        task.cancel()
    stream_tasks.clear()


app = FastAPI(title="ws-audio-v1", lifespan=lifespan)


@app.websocket("/ws/audio")
async def audio_ws(ws: WebSocket):
    await manager.connect(ws)
    try:
        while True:
            msg = await ws.receive()

            # ── 文本消息（JSON 指令） ──
            if msg["type"] == "websocket.receive":
                if msg.get("text") is not None:
                    await handle_text(ws, msg["text"])
                elif msg.get("bytes") is not None:
                    # 对讲: 麦克风上行，广播给其他人
                    await manager.broadcast_bytes(msg["bytes"], sender=ws)

            # ── 断开 ──
            elif msg["type"] == "websocket.disconnect":
                break
    except WebSocketDisconnect:
        pass
    finally:
        # 清理连接与推流任务
        task = stream_tasks.pop(ws, None)
        if task:
            get_stop_event(ws).set()
            task.cancel()
        manager.disconnect(ws)


async def handle_text(ws: WebSocket, text: str):
    try:
        cmd = json.loads(text)
    except json.JSONDecodeError:
        return

    t = cmd.get("type")

    # 文本回声
    if t == "chat":
        await ws.send_text(json.dumps({"type": "chat", "msg": f"🔊 回声: {cmd.get('msg','')}"}))

    # 服务器主动推流
    elif t == "start_tone":
        # 若已有推流先停止
        old = stream_tasks.pop(ws, None)
        if old:
            get_stop_event(ws).set()
        get_stop_event(ws).clear()
        freq = float(cmd.get("freq", 440))
        sec = float(cmd.get("sec", 3))
        # 先发确认，再启动推流——保证 stream_start 永远排在第一个 WAV 块之前
        await ws.send_text(json.dumps({"type": "stream_start", "freq": freq, "sec": sec}))
        task = asyncio.create_task(push_tone(ws, freq, sec))
        stream_tasks[ws] = task

    elif t == "stop":
        task = stream_tasks.pop(ws, None)
        if task:
            # 设停止标志，让 push_tone 自己发 stream_stop（发送顺序无竞态）
            get_stop_event(ws).set()
        else:
            await ws.send_text(json.dumps({"type": "stream_stop"}))

    # 延迟测试
    elif t == "ping":
        await ws.send_text(json.dumps({"type": "pong", "time": cmd.get("time")}))


# ─── 静态资源（前端 build 产物） ─────────────────────────────────────────
# 目录不存在时跳过挂载（本地开发前端未 build 也能起后端）

import os

_DIST = "frontend/dist"


@app.get("/")
async def index():
    if os.path.exists(f"{_DIST}/index.html"):
        return FileResponse(f"{_DIST}/index.html")
    return {"msg": "ws-audio-v1 API 已启动，前端未 build"}


if os.path.exists(f"{_DIST}/assets"):
    app.mount("/assets", StaticFiles(directory=f"{_DIST}/assets"), name="assets")


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("main:app", host="0.0.0.0", port=8105)
