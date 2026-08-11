"""ws-audio-v1 本地测试：websockets 库连真实 uvicorn 服务，测四模式"""
import asyncio
import json

import pytest
import websockets


WS_URL = "ws://127.0.0.1:8105/ws/audio"


def recv_json_msg(ws_msg):
    return json.loads(ws_msg)


@pytest.mark.asyncio
async def test_chat_echo():
    async with websockets.connect(WS_URL) as ws:
        await ws.send(json.dumps({"type": "chat", "msg": "hi"}))
        reply = json.loads(await ws.recv())
        assert reply == {"type": "chat", "msg": "🔊 回声: hi"}


@pytest.mark.asyncio
async def test_ping_pong():
    async with websockets.connect(WS_URL) as ws:
        await ws.send(json.dumps({"type": "ping", "time": 12345}))
        reply = json.loads(await ws.recv())
        assert reply == {"type": "pong", "time": 12345}


@pytest.mark.asyncio
async def test_tone_stream():
    """start_tone 1秒 → 至少收 5 个二进制 WAV 块 + 结束标记"""
    async with websockets.connect(WS_URL) as ws:
        await ws.send(json.dumps({"type": "start_tone", "freq": 440, "sec": 1}))
        # 第一条是 stream_start
        start = json.loads(await ws.recv())
        assert start["type"] == "stream_start"
        assert start["freq"] == 440

        binary_count = 0
        end_seen = False
        for _ in range(30):  # 最多等 30 条
            try:
                msg = await asyncio.wait_for(ws.recv(), timeout=5)
            except asyncio.TimeoutError:
                break
            if isinstance(msg, bytes):
                binary_count += 1
                assert len(msg) == 3200  # 100ms 16bit mono @16kHz
            else:
                obj = json.loads(msg)
                if obj.get("type") == "tone_end":
                    end_seen = True
                    break

        assert binary_count >= 5, f"应收到至少5块, 实际 {binary_count}"
        assert end_seen, "应收到 tone_end 结束标记"


@pytest.mark.asyncio
async def test_tone_stop():
    """start_tone 后 stop → 优雅停止：在途块先发完，stream_stop 后不再有数据"""
    async with websockets.connect(WS_URL) as ws:
        await ws.send(json.dumps({"type": "start_tone", "freq": 880, "sec": 5}))
        assert json.loads(await ws.recv())["type"] == "stream_start"
        await ws.send(json.dumps({"type": "stop"}))

        # 持续收，直到 stream_stop；期间只能有二进制块
        saw_stop = False
        for _ in range(20):
            msg = await asyncio.wait_for(ws.recv(), timeout=3)
            if isinstance(msg, bytes):
                continue  # 在途的音频块，正常
            obj = json.loads(msg)
            if obj.get("type") == "stream_stop":
                saw_stop = True
                break
        assert saw_stop, "应收到 stream_stop"

        # stream_stop 之后不应再有数据（等待 0.5s 确认安静）
        try:
            await asyncio.wait_for(ws.recv(), timeout=0.5)
            assert False, "stream_stop 后不应再收到数据"
        except asyncio.TimeoutError:
            pass


@pytest.mark.asyncio
async def test_talkback_broadcast():
    """两连接 A/B：A 发二进制 → B 收到；A 自己不收到（广播排除发送者）"""
    async with websockets.connect(WS_URL) as a, websockets.connect(WS_URL) as b:
        payload = b"\x00\x01\x02\x03" * 100  # 模拟麦克风 PCM 块

        # A 发二进制
        await a.send(payload)

        # B 应收到
        received = await asyncio.wait_for(b.recv(), timeout=3)
        assert received == payload, "B 应收到 A 的广播数据"

        # A 不应收到自己的
        try:
            await asyncio.wait_for(a.recv(), timeout=0.5)
            assert False, "发送者不应收到自己的广播"
        except asyncio.TimeoutError:
            pass
