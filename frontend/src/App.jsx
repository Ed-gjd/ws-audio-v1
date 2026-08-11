import { useCallback, useEffect, useRef, useState } from 'react'

// ─── 共享 WebSocket 连接（订阅发布模型） ────────────────────────────
// 4 个 Tab 共用一条连接，通过 useSocketMessage 注册各自的消息处理器
const WS_URL = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/audio`

function useSocket() {
  const wsRef = useRef(null)
  const handlersRef = useRef(new Set())
  const [connected, setConnected] = useState(false)

  useEffect(() => {
    const ws = new WebSocket(WS_URL)
    wsRef.current = ws
    ws.onopen = () => setConnected(true)
    ws.onclose = () => setConnected(false)
    ws.onerror = () => setConnected(false)
    ws.onmessage = (e) => handlersRef.current.forEach(h => h(e))
    return () => ws.close()
  }, [])

  const send = useCallback((data) => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) wsRef.current.send(data)
  }, [])

  const subscribe = useCallback((handler) => {
    handlersRef.current.add(handler)
    return () => handlersRef.current.delete(handler)
  }, [])

  return { connected, send, subscribe }
}

// ─── 通用 UI 小组件 ─────────────────────────────────────────────────

function StatusDot({ connected }) {
  return (
    <span className={`inline-block w-2.5 h-2.5 rounded-full ${connected ? 'bg-green-400' : 'bg-red-400'}`} />
  )
}

function Card({ title, subtitle, children }) {
  return (
    <div className="bg-slate-800 rounded-xl p-5">
      <h2 className="text-lg font-bold text-white mb-1">{title}</h2>
      <p className="text-sm text-slate-400 mb-4">{subtitle}</p>
      {children}
    </div>
  )
}

// ─── 消息辅助：从事件取二进制或文本 ─────────────────────────────────

async function msgData(e) {
  if (e.data instanceof Blob) return { bytes: new Uint8Array(await e.data.arrayBuffer()) }
  return { text: e.data }
}

// ─── Tab 1：文本回声 ─────────────────────────────────────────────────

function ChatTab({ send, subscribe, connected }) {
  const [msgs, setMsgs] = useState([])
  const [input, setInput] = useState('')

  useEffect(() => subscribe(async (e) => {
    const { text } = await msgData(e)
    if (text) {
      try {
        const obj = JSON.parse(text)
        if (obj.type === 'chat') setMsgs(m => [...m, obj.msg])
      } catch (_) {}
    }
  }), [subscribe])

  const handleSend = () => {
    if (!input.trim()) return
    send(JSON.stringify({ type: 'chat', msg: input }))
    setMsgs(m => [...m, `🙋 ${input}`])
    setInput('')
  }

  return (
    <Card title="文本回声" subtitle="发什么回什么 —— WebSocket 最基本的双向通信">
      <div className="h-40 overflow-y-auto bg-slate-900 rounded-lg p-3 mb-3 space-y-1">
        {msgs.map((m, i) => (
          <div key={i} className="text-sm text-slate-200">{m}</div>
        ))}
      </div>
      <div className="flex gap-2">
        <input
          value={input}
          onChange={e => setInput(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && handleSend()}
          placeholder="输入消息..."
          className="flex-1 px-3 py-2 bg-slate-900 rounded-lg text-white text-sm outline-none focus:ring-2 focus:ring-blue-500"
        />
        <button
          onClick={handleSend}
          disabled={!connected}
          className="px-4 py-2 bg-blue-500 text-white rounded-lg text-sm disabled:opacity-40"
        >发送</button>
      </div>
    </Card>
  )
}

// ─── Tab 2：服务器推流 → AudioContext 播放 ──────────────────────────

function ToneTab({ send, subscribe, connected }) {
  const [status, setStatus] = useState('idle')  // idle | playing | done
  const [streamInfo, setStreamInfo] = useState(null)
  const audioCtxRef = useRef(null)

  useEffect(() => subscribe(async (e) => {
    const { bytes, text } = await msgData(e)
    if (bytes) {
      // 二进制 = WAV 块 → 解码播放
      if (!audioCtxRef.current) audioCtxRef.current = new AudioContext()
      const ctx = audioCtxRef.current
      if (ctx.state === 'suspended') await ctx.resume()
      playWavChunk(ctx, bytes.buffer)
    } else if (text) {
      const obj = JSON.parse(text)
      if (obj.type === 'stream_start') { setStreamInfo({ freq: obj.freq, sec: obj.sec }); setStatus('playing') }
      else if (obj.type === 'tone_end' || obj.type === 'stream_stop') setStatus('done')
    }
  }), [subscribe])

  const play = (freq, sec) => send(JSON.stringify({ type: 'start_tone', freq, sec }))

  return (
    <Card title="服务器推流" subtitle="服务器主动推 WAV 块 → 浏览器解码实时播放（真正的服务器→客户端）">
      <div className="flex gap-2 mb-4">
        {[262, 440, 523].map(f => (
          <button
            key={f}
            onClick={() => play(f, 3)}
            disabled={!connected || status === 'playing'}
            className="flex-1 px-3 py-2 bg-emerald-500 text-white rounded-lg text-sm disabled:opacity-40"
          >▶ {f}Hz · 3s</button>
        ))}
      </div>
      <div className="text-sm text-slate-300">
        状态：{status === 'playing' ? `播放中 ${streamInfo?.freq}Hz` : status === 'done' ? '已结束' : '点击按钮开始'}
      </div>
    </Card>
  )
}

// ─── Tab 3：MSE 边收边播 ────────────────────────────────────────────

function MseTab({ send, subscribe, connected }) {
  const [status, setStatus] = useState('idle')
  const [chunks, setChunks] = useState(0)
  const [audioEl, setAudioEl] = useState(null)
  const msRef = useRef(null)
  const sbRef = useRef(null)

  useEffect(() => {
    // 建 MediaSource + <audio> 元素
    const ms = new MediaSource()
    const el = document.createElement('audio')
    el.controls = true
    el.className = 'w-full'
    el.src = URL.createObjectURL(ms)
    setAudioEl(el)
    msRef.current = ms

    ms.addEventListener('sourceopen', () => {
      if (!MediaSource.isTypeSupported('audio/wav')) {
        setStatus('⚠️ MSE 不支持 audio/wav')
        return
      }
      sbRef.current = ms.addSourceBuffer('audio/wav')
    })

    return () => { URL.revokeObjectURL(el.src) }
  }, [])

  useEffect(() => subscribe(async (e) => {
    const { bytes, text } = await msgData(e)
    if (bytes) {
      if (sbRef.current) {
        sbRef.current.appendBuffer(bytes.buffer)
        setChunks(c => c + 1)
      }
    } else if (text) {
      const obj = JSON.parse(text)
      if (obj.type === 'stream_start') setStatus('playing')
      else if (obj.type === 'tone_end' || obj.type === 'stream_stop') setStatus('done')
    }
  }), [subscribe])

  const play = () => {
    setChunks(0)
    send(JSON.stringify({ type: 'start_tone', freq: 440, sec: 5 }))
  }

  return (
    <Card title="MSE 边收边播" subtitle="MediaSource + SourceBuffer：边收边播，缓冲领先播放头">
      <div className="mb-4">
        <button
          onClick={play}
          disabled={!connected || status === 'playing'}
          className="px-4 py-2 bg-amber-500 text-white rounded-lg text-sm disabled:opacity-40"
        >▶ 开始 440Hz · 5s 流</button>
      </div>
      <div className="mb-3">{audioEl}</div>
      <div className="text-sm text-slate-300">
        状态：{status} · 已追加 {chunks} 块
      </div>
    </Card>
  )
}

// ─── Tab 4：语音对讲 ────────────────────────────────────────────────

function TalkbackTab({ send, subscribe, connected }) {
  const [recording, setRecording] = useState(false)
  const [sentCount, setSentCount] = useState(0)
  const streamRef = useRef(null)
  const scriptNodeRef = useRef(null)
  const micSourceRef = useRef(null)
  const audioCtxRef = useRef(null)
  const pcmBufRef = useRef([])
  const playQueueRef = useRef([])
  const playingRef = useRef(false)

  // 播放队列：收到的 WAV 块串行播放（防叠加乱音）
  const playNext = useCallback(() => {
    if (playingRef.current || playQueueRef.current.length === 0) return
    playingRef.current = true
    const buf = playQueueRef.current.shift()
    const ctx = audioCtxRef.current
    ctx.decodeAudioData(buf, (audioBuf) => {
      const src = ctx.createBufferSource()
      src.buffer = audioBuf
      src.connect(ctx.destination)
      src.onended = () => { playingRef.current = false; playNext() }
      src.start()
    })
  }, [])

  // 收广播：别人发来的声音
  useEffect(() => subscribe(async (e) => {
    const { bytes } = await msgData(e)
    if (bytes) {
      if (!audioCtxRef.current) audioCtxRef.current = new AudioContext()
      playQueueRef.current.push(bytes.buffer)
      playNext()
    }
  }), [subscribe, playNext])

  const startRec = async () => {
    const ctx = audioCtxRef.current || (audioCtxRef.current = new AudioContext())
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    streamRef.current = stream
    const mic = ctx.createMediaStreamSource(stream)
    micSourceRef.current = mic

    const node = ctx.createScriptProcessor(4096, 1, 1)
    scriptNodeRef.current = node
    node.onaudioprocess = (e) => {
      pcmBufRef.current.push(...e.inputBuffer.getChannelData(0))
    }
    // ScriptProcessor 必须连到 audio graph 才触发，静音防啸叫
    const mute = ctx.createGain()
    mute.gain.value = 0
    mic.connect(node)
    node.connect(mute)
    mute.connect(ctx.destination)

    pcmBufRef.current = []
    setRecording(true)
  }

  const stopRec = () => {
    if (pcmBufRef.current.length > 0) {
      send(packWav(pcmBufRef.current))
      setSentCount(c => c + 1)
      pcmBufRef.current = []
    }
    scriptNodeRef.current?.disconnect()
    micSourceRef.current?.disconnect()
    streamRef.current?.getTracks().forEach(t => t.stop())
    setRecording(false)
  }

  return (
    <Card title="语音对讲" subtitle="按住说话：麦克风 → 服务器广播 → 别人听到（开两个窗口互相对讲）">
      <button
        onMouseDown={startRec}
        onMouseUp={stopRec}
        onMouseLeave={stopRec}
        disabled={!connected}
        className={`w-32 h-32 mx-auto block rounded-full border-4 text-white font-bold text-lg transition
          ${recording ? 'bg-red-500 border-red-700 scale-95' : 'bg-slate-700 border-slate-500'}
          disabled:opacity-40`}
      >
        {recording ? '🎤 录音中...' : '🎙 按住说话'}
      </button>
      <div className="text-center text-sm text-slate-300 mt-3">
        已发送 {sentCount} 段 · 两个窗口同时打开即可对讲
      </div>
    </Card>
  )
}

// ─── 工具函数 ───────────────────────────────────────────────────────

function packWav(samples) {
  const sampleRate = 16000
  const numSamples = samples.length
  const buf = new ArrayBuffer(44 + numSamples * 2)
  const v = new DataView(buf)
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)) }
  w(0, 'RIFF'); v.setUint32(4, 36 + numSamples * 2, true); w(8, 'WAVE')
  w(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true)
  v.setUint16(22, 1, true); v.setUint32(24, sampleRate, true)
  v.setUint32(28, sampleRate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true)
  w(36, 'data'); v.setUint32(40, numSamples * 2, true)
  let off = 44
  for (let i = 0; i < numSamples; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]))
    v.setInt16(off, s < 0 ? s * 32768 : s * 32767, true)
    off += 2
  }
  return buf
}

function playWavChunk(ctx, buf) {
  ctx.decodeAudioData(buf, (audioBuf) => {
    const src = ctx.createBufferSource()
    src.buffer = audioBuf
    src.connect(ctx.destination)
    src.start()
  })
}

// ─── 主组件 ─────────────────────────────────────────────────────────

const TABS = [
  { key: 'chat', label: '💬 文本回声', comp: ChatTab },
  { key: 'tone', label: '🎵 服务器推流', comp: ToneTab },
  { key: 'mse', label: '📺 MSE 边收边播', comp: MseTab },
  { key: 'talk', label: '🎙 语音对讲', comp: TalkbackTab },
]

export default function App() {
  const [tab, setTab] = useState('chat')
  const { connected, send, subscribe } = useSocket()

  const Active = TABS.find(t => t.key === tab).comp

  return (
    <div className="min-h-screen bg-slate-900 py-8 px-4">
      <div className="max-w-3xl mx-auto">
        <header className="flex items-center justify-between mb-6">
          <div>
            <h1 className="text-2xl font-bold text-white">🎙 ws-audio-v1</h1>
            <p className="text-sm text-slate-400">WebSocket 流式音频 · 4 模式</p>
          </div>
          <div className="flex items-center gap-2 bg-slate-800 rounded-full px-4 py-2">
            <StatusDot connected={connected} />
            <span className="text-sm text-slate-300">{connected ? '已连接' : '未连接'}</span>
          </div>
        </header>

        <div className="flex gap-2 mb-6 flex-wrap">
          {TABS.map(t => (
            <button
              key={t.key}
              onClick={() => setTab(t.key)}
              className={`px-4 py-2 rounded-lg text-sm transition
                ${tab === t.key ? 'bg-blue-500 text-white' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'}`}
            >{t.label}</button>
          ))}
        </div>

        <Active send={send} subscribe={subscribe} connected={connected} />
      </div>
    </div>
  )
}
