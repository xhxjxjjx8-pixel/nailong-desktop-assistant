// MOSS 克隆音色（付费，扣他 MOSS 积分）：主进程逐句流式合成。
// 密钥和 voice_id 是用户在设置里自己填的、只存他电脑本地，成品里没有任何密钥。
// 没填或失败就抛错，界面自动回退自然神经语音，不会没声。
// 官方文档 platform.moss.cn：POST https://api.mosi.cn/v1/audio/speech
// model=moss-tts-1.5-flash，voice_id 必填，stream=true 时 response_format 必须 pcm。
const https = require('https');
const { _normalizeText } = require('./tts');

const ENDPOINT = 'https://api.mosi.cn/v1/audio/speech';
const MODEL = 'moss-tts-1.5-flash';
// 连接复用：不开 keepAlive 的话每句都要重新 TLS 握手，第一声白等几百毫秒
const agent = new https.Agent({ keepAlive: true, maxSockets: 4, keepAliveMsecs: 30000 });

// 预连接：用户发消息时先把 TLS 建好放池里，大模型思考的时间正好够。
// 只连不花钱（HEAD 根路径，不带密钥、不生成语音）。
let warmCooldownUntil = 0;
function warm() {
  if (Date.now() < warmCooldownUntil) return;
  warmCooldownUntil = Date.now() + 20000;
  // 一次预建3条连接：前几句并行生成时不用各自再握手
  for (let i = 0; i < 3; i++) {
    try {
      const r = https.request('https://api.mosi.cn/', { method: 'HEAD', agent, timeout: 8000 }, (res) => {
        res.resume();
      });
      r.on('error', () => {});
      r.on('timeout', () => r.destroy());
      r.end();
    } catch (e) {}
  }
}

// 组请求（单独导出，方便无密钥时测请求构造对不对）
function buildRequest(text, voiceId) {
  const clean = _normalizeText(String(text || '').replace(/[\u0000-\u001f]/g, ' ')).slice(0, 600);
  return {
    url: ENDPOINT,
    body: {
      model: MODEL,
      input: clean,
      voice_id: String(voiceId || '').trim(),
      language: 'Chinese',
      stream: true,
      response_format: 'pcm'
    }
  };
}

// PCM 裸流包成 WAV，界面 Audio 才能直接播。采样率/声道优先读响应头，读不到按 48000 单声道。
function pcmToWav(pcm, sampleRate, channels) {
  const rate = sampleRate || 48000;
  const ch = channels || 1;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + pcm.length, 4); header.write('WAVE', 8);
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20);
  header.writeUInt16LE(ch, 22); header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * ch * 2, 28); header.writeUInt16LE(ch * 2, 32); header.writeUInt16LE(16, 34);
  header.write('data', 36); header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function parsePcmHeader(contentType) {
  const s = String(contentType || '');
  const rate = /rate=(\d+)/.exec(s);
  const ch = /channels=(\d+)/.exec(s);
  return { sampleRate: rate ? parseInt(rate[1], 10) : 48000, channels: ch ? parseInt(ch[1], 10) : 1 };
}

// 流式合成一句，成功返回 WAV Buffer。apiKey/voiceId 没填直接抛错走回退。
// opts.onChunk(chunk, meta)：PCM 块一到就推给界面边到边播，不等整句下完
// （以前 stream=true 却等整句，流式白开）。首块超时就放弃，界面换免费语音不干等。
function synthesize(text, apiKey, voiceId, opts) {
  const timeoutMs = typeof opts === 'number' ? opts : (opts && opts.timeoutMs);
  const onChunk = opts && opts.onChunk;
  const firstChunkTimeoutMs = opts && opts.firstChunkTimeoutMs;
  return new Promise((resolve, reject) => {
    const key = String(apiKey || '').trim();
    const req = buildRequest(text, voiceId);
    if (!key || !req.body.voice_id) return reject(new Error('MOSS 密钥或 voice_id 没填'));
    if (!req.body.input) return reject(new Error('空文本'));
    const payload = JSON.stringify(req.body);
    let settled = false;
    let gotChunk = false;
    const done = (fn, v) => { if (!settled) { settled = true; fn(v); } };
    // 首块计时从发请求就算起，服务端连响应头都不回也不能干等
    const firstTimer = firstChunkTimeoutMs ? setTimeout(() => {
      if (!gotChunk && !settled) r.destroy(new Error('MOSS 首块超时'));
    }, firstChunkTimeoutMs) : null;
    const clearFirst = () => { if (firstTimer) clearTimeout(firstTimer); };
    const r = https.request(req.url, {
      method: 'POST',
      agent,
      headers: {
        'Authorization': 'Bearer ' + key,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      },
      timeout: timeoutMs || 30000
    }, (res) => {
      const chunks = [];
      const ct = String(res.headers['content-type'] || '');
      const isPcm = res.statusCode >= 200 && res.statusCode < 300 && !/wav|mpeg|mp3|ogg|json/i.test(ct);
      const meta = parsePcmHeader(ct);
      let carry = null; // PCM 是16位采样，块边界可能切在半个采样上，留1字节拼下一块
      res.on('data', (c) => {
        gotChunk = true; clearFirst();
        chunks.push(c);
        if (onChunk && isPcm) {
          let b = carry ? Buffer.concat([carry, c]) : c;
          carry = null;
          if (b.length % 2) { carry = b.slice(b.length - 1); b = b.slice(0, b.length - 1); }
          if (b.length) { try { onChunk(b, meta); } catch (e) {} }
        }
      });
      res.on('end', () => {
        clearFirst();
        const buf = Buffer.concat(chunks);
        if (res.statusCode < 200 || res.statusCode >= 300) {
          let msg = 'MOSS 返回 ' + res.statusCode;
          try {
            const j = JSON.parse(buf.toString('utf8'));
            const e = j.error || j;
            if (e && (e.message || e.code)) msg += '：' + (e.message || e.code);
          } catch (err) {}
          return done(reject, new Error(msg));
        }
        if (buf.length < 100) return done(reject, new Error('MOSS 没返回音频'));
        // 万一服务端回的不是 PCM（比如 wav/mp3），原样给界面播，不包头
        if (!isPcm) return done(resolve, { buf, mime: ct.split(';')[0] || 'audio/wav' });
        done(resolve, { buf: pcmToWav(buf, meta.sampleRate, meta.channels), mime: 'audio/wav', sampleRate: meta.sampleRate, channels: meta.channels });
      });
      res.on('error', (e) => { clearFirst(); done(reject, new Error('MOSS 连不上：' + (e.message || e))); });
    });
    r.on('timeout', () => r.destroy(new Error('MOSS 生成超时')));
    r.on('error', (e) => { clearFirst(); done(reject, new Error(e.message && e.message.indexOf('MOSS') === 0 ? e.message : 'MOSS 连不上：' + (e.message || e))); });
    r.end(payload);
  });
}

module.exports = { synthesize, warm, buildRequest, pcmToWav, parsePcmHeader, MODEL, ENDPOINT };
