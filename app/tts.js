// 自然神经语音（Edge 朗读接口，免密钥、不花余额）：主进程逐句合成，返回 mp3。
// 连不上就抛错，界面自动回退系统语音。这里没有任何用户密钥。
// Sec-MS-GEC v2 令牌算法参考开源项目 msedge-tts（MIT）与 rany2/edge-tts 的分析。
const crypto = require('crypto');
let WebSocket = null;
try { WebSocket = require('ws'); } catch (e) { /* 没打包进来时界面走系统语音 */ }

const TRUSTED_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const GEC_VERSION = '2-143.0.3650.96';
const VOICES = {
  xiaoxiao: 'zh-CN-XiaoxiaoNeural', // 晓晓 女声，自然（默认）
  yunxi: 'zh-CN-YunxiNeural',       // 云希 男声，自然
  xiaoyi: 'zh-CN-XiaoyiNeural',     // 晓伊 女声，活泼
  yunjian: 'zh-CN-YunjianNeural'    // 云健 男声，沉稳
};

// ---- Sec-MS-GEC v2： "<CS64校验>-<SHA256>"，输入是版权行 + 时间戳 + 令牌 ----
const EDGE_COPYRIGHT = 'Copyright (C) Microsoft Corporation. All rights reserved.';
const SWAP_FIRST = { w: 0xEF0569FB, s: 0x76F50F34, p: 0xC3EFEA97 };
const SWAP_SECOND = { w: 0xC31713DB, s: 0x1881CE3C, p: 0x35BD1EC9 };
const MIX_FIRST = [0xCF98B111, 0x87085B9F, 0x12CEB96D, 0x257E1D83];
const MIX_SECOND = [0xA27416F5, 0xD38396FF, 0x7C932B89, 0xBFA49F69];
function swapHalves(v) { return ((v << 16) | (v >>> 16)) >>> 0; }
function swapTerm(word, key, m) {
  const sum = Math.imul(word, key) + Math.imul(swapHalves(word), m.w);
  const product = Math.imul(swapHalves(sum), m.s) >>> 0;
  return (Math.imul(swapHalves(product), m.p) + product) >>> 0;
}
function swapAndMultiply(value, multipliers) {
  for (const m of multipliers) value = Math.imul(swapHalves(value), m) >>> 0;
  return value;
}
function cs64(message, digest) {
  const dv = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
  const firstKey = (dv.getUint32(0, true) | 1) >>> 0;
  const secondKey = (dv.getUint32(4, true) | 1) >>> 0;
  const padded = new Uint8Array(Math.ceil(message.length / 8) * 8);
  padded.set(message);
  const words = new DataView(padded.buffer);
  let swapSum = 0, lastSwap = 0, mix = 0, mixSum = 0;
  for (let off = 0; off < padded.length; off += 8) {
    const firstWord = words.getUint32(off, true);
    const secondWord = words.getUint32(off + 4, true);
    const firstSwap = swapTerm(firstWord, firstKey, SWAP_FIRST);
    lastSwap = swapTerm(secondWord, secondKey, SWAP_SECOND);
    swapSum = (swapSum + firstSwap + lastSwap) >>> 0;
    mix = swapAndMultiply(Math.imul(mix + firstWord, firstKey), MIX_FIRST);
    mixSum = (mixSum + mix) >>> 0;
    mix = swapAndMultiply(Math.imul(mix + secondWord, secondKey), MIX_SECOND);
    mixSum = (mixSum + mix) >>> 0;
  }
  const out = new Uint8Array(8);
  const ov = new DataView(out.buffer);
  ov.setUint32(0, (lastSwap ^ mix) >>> 0, true);
  ov.setUint32(4, (swapSum ^ mixSum) >>> 0, true);
  return out;
}
function secMsGec() {
  const ticks = Math.floor(Date.now() / 1000) + 11644473600; // 转 Windows 纪元秒
  const rounded = ticks - (ticks % 300);                      // 向下取整到 5 分钟
  const message = Buffer.from(EDGE_COPYRIGHT + (rounded * 10000000) + TRUSTED_TOKEN, 'utf8');
  const digest = crypto.createHash('sha256').update(message).digest();
  const hex = (b) => Buffer.from(b).toString('hex').toUpperCase();
  return hex(cs64(message, digest)) + '-' + hex(digest);
}

function escXml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

// ---- 自然度：先把文字整理成适合念的样子，再用带情感风格的 SSML ----
// 大模型回复常带 markdown、链接、emoji，原样念出来很人机；整理掉只留要念的话。
function normalizeText(text) {
  let s = String(text || '');
  s = s.replace(/\[([^\]]+)\]\((?:https?:\/\/)[^)]+\)/g, '$1'); // [文字](链接) 只念文字
  s = s.replace(/https?:\/\/\S+/g, '链接');                       // 裸链接不逐字念
  s = s.replace(/[*_`#>]+/g, '');                                 // markdown 符号
  s = s.replace(/^\s*[-+]\s+/gm, '');                             // 列表符号
  s = s.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, ''); // emoji 不念
  s = s.replace(/(\d)\s*[~～]\s*(\d)/g, '$1到$2');               // 20~30 念成 20到30
  s = s.replace(/(\d)\s*[-—]\s*(\d)/g, '$1到$2');                // 20-30 同理
  s = s.replace(/…{1,2}|\.{3,}/g, '。');                          // 省略号变停顿
  s = s.replace(/([。！？])\1+/g, '$1');                           // 重复句末标点合并
  s = s.replace(/([一-鿿]),/g, '$1，').replace(/([一-鿿])\./g, '$1。')
       .replace(/([一-鿿])!/g, '$1！').replace(/([一-鿿])\?/g, '$1？')
       .replace(/([一-鿿]);/g, '$1；').replace(/([一-鿿]):/g, '$1：'); // 半角标点变全角，停顿语调才对
  s = s.replace(/([一-鿿])([A-Za-z])/g, '$1 $2').replace(/([A-Za-z])([一-鿿])/g, '$1 $2'); // 中英文之间留空，读音不粘
  s = s.replace(/\s+/g, ' ').trim();
  if (s && !/[。！？!?；;，、：:]$/.test(s)) s += '。'; // 没句末标点就补上，语调能落下来不悬着
  return s;
}

// 组 SSML。注意：这个免费朗读接口不支持情感风格（mstts:express-as）和停顿标签
// （<break>），2026-12-17 实测一加就断连，所以自然度靠文本规范化+语速+标点整形。
// 语速 +2%（之前 +6% 偏赶、显机械；第一声快靠预热和首句提前切，不靠语速）。
function buildSsml(text, voiceKey) {
  const voice = VOICES[voiceKey] || VOICES.xiaoxiao;
  return "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='zh-CN'>" +
    "<voice name='" + voice + "'><prosody pitch='+0Hz' rate='+2%' volume='+0%'>" +
    escXml(text) + '</prosody></voice></speak>';
}

// ---- 连接池：提前建好连接放着，合成时直接用，省 TLS+握手，第一声出得快 ----
// 用完的连接放回池里复用；服务器把闲置连接断了也没事，合成失败会自动换新连接重试一次。
const POOL_MAX = 4; // 队列前4句并行预生成，池子要够4条
const POOL_MAX_AGE_MS = 90000; // 闲置超过90秒的连接不用了，怕已被服务器断掉
const pool = [];               // {ws, born}
let warming = 0;
let warmCooldownUntil = 0;
const stats = { fresh: 0, reused: 0, retries: 0, firstAudioMs: [] };

function connect() {
  return new Promise((resolve, reject) => {
    if (!WebSocket) return reject(new Error('语音模块没打包进来'));
    const url = 'wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1' +
      '?TrustedClientToken=' + TRUSTED_TOKEN +
      '&Sec-MS-GEC=' + secMsGec() +
      '&Sec-MS-GEC-Version=' + GEC_VERSION +
      '&ConnectionId=' + crypto.randomUUID().replace(/-/g, '');
    const ws = new WebSocket(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0',
        'Origin': 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
        'Pragma': 'no-cache', 'Cache-Control': 'no-cache',
        'Accept-Encoding': 'gzip, deflate, br', 'Accept-Language': 'zh-CN,zh;q=0.9'
      },
      handshakeTimeout: 8000
    });
    const onErr = (e) => reject(new Error('语音连接失败：' + (e.message || e)));
    ws.once('error', onErr);
    ws.once('open', () => {
      ws.removeListener('error', onErr);
      ws.on('error', () => {}); // 闲置期间出错不抛，取用时检查状态
      resolve(ws);
    });
  });
}

function takeFromPool() {
  while (pool.length) {
    const entry = pool.pop();
    if (entry.ws.readyState === 1 && Date.now() - entry.born < POOL_MAX_AGE_MS) return entry.ws;
    try { entry.ws.close(); } catch (e) {}
  }
  return null;
}
function returnToPool(ws) {
  if (ws.readyState === 1 && pool.length < POOL_MAX) pool.push({ ws, born: Date.now() });
  else { try { ws.close(); } catch (e) {} }
}
// 预热：把池子补满。失败不吵闹，冷却10秒再试，免得断网时反复连。
function warm() {
  if (!WebSocket || Date.now() < warmCooldownUntil) return;
  while (pool.length + warming < POOL_MAX) {
    warming++;
    connect().then((ws) => { warming--; returnToPool(ws); })
      .catch(() => { warming--; warmCooldownUntil = Date.now() + 10000; });
  }
}

// 在一条已打开的连接上合成一句。onChunk 有的话，音频块一到就推给界面边到边播，
// 不等整句生成完；首块超过 firstChunkTimeoutMs 还没来就放弃，界面赶紧换路不干等。
function synthesizeOn(ws, ssml, timeoutMs, onFirstAudio, onChunk, firstChunkTimeoutMs) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let done = false;
    const t0 = Date.now();
    const timer = setTimeout(() => finish(new Error('语音生成超时')), timeoutMs || 15000);
    const firstTimer = firstChunkTimeoutMs
      ? setTimeout(() => { if (!chunks.length) finish(new Error('语音首块超时')); }, firstChunkTimeoutMs)
      : null;
    function finish(err, buf) {
      if (done) return; done = true; clearTimeout(timer);
      if (firstTimer) clearTimeout(firstTimer);
      ws.removeListener('message', onMsg);
      ws.removeListener('error', onErr);
      ws.removeListener('close', onClose);
      if (err) reject(err); else resolve(buf);
    }
    function onErr(e) { finish(new Error('语音连接失败：' + (e.message || e))); }
    function onClose() { finish(new Error('语音连接提前断了')); }
    function onMsg(data, isBinary) {
      if (isBinary) {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
        if (buf.length < 2) return;
        const headerLen = buf.readUInt16BE(0);
        const header = buf.slice(2, 2 + headerLen).toString('utf8');
        if (header.indexOf('Path:audio') !== -1) {
          const audio = buf.slice(2 + headerLen);
          if (!audio.length) return;
          if (!chunks.length) {
            stats.firstAudioMs.push(Date.now() - t0);
            if (onFirstAudio) { try { onFirstAudio(Date.now() - t0); } catch (e) {} }
          }
          chunks.push(audio);
          if (onChunk) { try { onChunk(audio); } catch (e) {} } // 边到边播，不等整句
        }
      } else if (data.toString('utf8').indexOf('Path:turn.end') !== -1) {
        const audio = Buffer.concat(chunks);
        if (audio.length > 100) finish(null, audio);
        else finish(new Error('没收到音频'));
      }
    }
    ws.on('message', onMsg);
    ws.once('error', onErr);
    ws.once('close', onClose);
    const ts = new Date().toISOString();
    try {
      ws.send('X-Timestamp:' + ts + '\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n' +
        JSON.stringify({ context: { synthesis: { audio: {
          metadataoptions: { sentenceBoundaryEnabled: 'false', wordBoundaryEnabled: 'false' },
          outputFormat: 'audio-24khz-48kbitrate-mono-mp3'
        } } } }));
      ws.send('X-RequestId:' + crypto.randomUUID().replace(/-/g, '') +
        '\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:' + ts + 'Z\r\nPath:ssml\r\n\r\n' + ssml);
    } catch (e) { finish(new Error('语音连接失败：' + (e.message || e))); }
  });
}

// 合成一句，成功返回 mp3 Buffer，失败抛错。优先用预热好的连接。
async function synthesize(text, voiceKey, opts) {
  const clean = normalizeText(String(text || '').replace(/[\u0000-\u001f]/g, ' ')).slice(0, 600);
  if (!clean) throw new Error('空文本');
  const timeoutMs = typeof opts === 'number' ? opts : (opts && opts.timeoutMs);
  const onFirstAudio = opts && opts.onFirstAudio;
  const onChunk = opts && opts.onChunk;
  const firstChunkTimeoutMs = opts && opts.firstChunkTimeoutMs;
  let emitted = false;
  const emit = onChunk ? (c) => { emitted = true; onChunk(c); } : null;
  let ws = takeFromPool();
  const pooled = !!ws;
  if (ws) stats.reused++; else { stats.fresh++; ws = await connect(); }
  try {
    const buf = await synthesizeOn(ws, buildSsml(clean, voiceKey), timeoutMs, onFirstAudio, emit, firstChunkTimeoutMs);
    returnToPool(ws); // 连接还能用，放回去给下一句
    warm();           // 顺手把池子补满
    return buf;
  } catch (e) {
    try { ws.close(); } catch (err) {}
    if (!pooled || emitted) throw e; // 已经推过音频块就不能重试，免得同一句播两遍
    // 预热的连接可能已被服务器断掉，换新连接重试一次，不让用户没声
    stats.retries++;
    const ws2 = await connect();
    try {
      const buf = await synthesizeOn(ws2, buildSsml(clean, voiceKey), timeoutMs, onFirstAudio, emit, firstChunkTimeoutMs);
      returnToPool(ws2); warm();
      return buf;
    } catch (e2) {
      try { ws2.close(); } catch (err) {}
      throw e2;
    }
  }
}

module.exports = { synthesize, warm, VOICES, _stats: stats, _normalizeText: normalizeText, _buildSsml: buildSsml };
