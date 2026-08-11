# WebSocket 流式音频 ws-audio-v1

服务器主动推流 + 4 模式：文本回声 / 音频块播放 / MSE 边收边播 / 语音对讲广播。

源自 7 月 ws-audio 探索 Demo 的工程化改造——把"服务器只会回声"升级为"服务器主动推真实音频流"。

## 功能

- **文本回声**：发什么回什么，WebSocket 最基本的双向通信
- **服务器推流**：服务器主动生成 WAV 块（正弦波）推给浏览器，AudioContext 解码实时播放
- **MSE 边收边播**：MediaSource + SourceBuffer 流式播放，缓冲领先播放头
- **语音对讲**：麦克风采集 → WebSocket 上行 → 服务器广播给其他连接 → 队列串行播放（两个窗口可互相对讲）

## 核心设计

- 单 WebSocket 端点 `/ws/audio`，消息分三类：文本（JSON 指令）/ 二进制（WAV 音频帧），靠 `isBinary` 区分
- **服务器主动推流**：`start_tone` 后开 async 任务每 100ms 推一个 WAV 块，`stop` 用 Event 标志优雅停止——**发送顺序完全由推流函数控制，无取消竞态**
- 异步任务取消竞态：`task.cancel()` 无法保证"取消后不再发数据"，改用 `asyncio.Event` 让推流自己检查退出（秒杀课"门闩"思想的异步版）
- 广播对讲：`broadcast_bytes` 发给除发送者外所有连接，发送者不收自己
- 纯 Python 生成 WAV（`struct.pack` 打包 16bit PCM），无 numpy 依赖
- 前端订阅发布模型：4 Tab 共用一条连接，`useSocketMessage` 分发消息

## 技术栈

- 后端：Python FastAPI + WebSocket（websockets 库）
- 前端：React 19 + Vite + Tailwind v4
- 部署：Docker Compose（web + nginx 双容器，`/ws/` 升级代理三件套）

## 演示

- 线上（VM）：http://192.168.169.133:8105/

## 本地运行

```bash
.venv/bin/python -m uvicorn main:app --app-dir projects/ws-audio-v1 --port 8105
cd projects/ws-audio-v1/frontend && npm install && npm run dev   # http://localhost:5194
```

## 验收

- 本地 5/5 ALL GREEN → 线上 7/7 ALL GREEN（含服务器推流 10 块 + 对讲广播 200B）
