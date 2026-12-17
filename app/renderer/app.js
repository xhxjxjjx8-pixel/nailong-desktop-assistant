(function () {
  'use strict';
  var Core = window.Core;
  var store = Core.defaultStore();
  var approvals = Core.createApprovalQueue();
  var pendingAsk = null; // 插件向用户提问时，下一条输入是回答
  var SYSTEM = '你是奶龙，用户的桌面私人助理。说话用大白话、简单直接，像朋友聊天，不要作文腔。' +
    '你记得他的项目进度（在长期记忆里）。不知道的就说不知道，不要编。' +
    '回留言/发消息这类事你只能写草稿、等他确认，不能自己发。' +
    '回复时第一句不超过8个字，比如“好，我听着。”，再展开说，因为第一句会先念出来。' +
    '总回复尽量短，没问细节就别长篇大论。';

  var $ = function (id) { return document.getElementById(id); };

  async function save() { try { await window.bridge.saveStore(store); } catch (e) {} }
  async function load() {
    try {
      var data = await window.bridge.loadStore();
      if (data) store = Object.assign(Core.defaultStore(), data);
    } catch (e) {}
  }

  // ---------- 界面渲染 ----------
  function addMsg(role, text) {
    var div = document.createElement('div');
    div.className = 'msg ' + role;
    div.textContent = text;
    $('chat').appendChild(div);
    $('chat').scrollTop = $('chat').scrollHeight;
    return div;
  }
  function renderProjects() {
    var box = $('projects');
    box.innerHTML = store.projects.length ? '' : '<p class="hint">还没有。跟我说：记住项目：抖音，进度 刚发一条</p>';
    store.projects.forEach(function (p) {
      var d = document.createElement('div');
      d.className = 'proj';
      d.innerHTML = '<b></b><br><span></span><br><span class="when"></span>';
      d.querySelector('b').textContent = p.name;
      d.querySelectorAll('span')[0].textContent = p.progress + (p.notes ? '（' + p.notes + '）' : '');
      d.querySelector('.when').textContent = p.updated ? new Date(p.updated).toLocaleString() : '';
      box.appendChild(d);
    });
  }
  function renderUsage() {
    var u = store.usage;
    $('usage').textContent = '用量：调用 ' + u.calls + ' 次 · 合计 ' + u.total + ' tokens（模型 ' + store.settings.model + '）' +
      (lastTiming ? ' · 首字 ' + (lastTiming.firstText / 1000).toFixed(1) + '秒 · 首声 ' + (lastTiming.firstVoice / 1000).toFixed(1) + '秒' : '');
  }
  function renderDrafts() {
    var box = $('drafts');
    var pending = store.drafts.filter(function (d) { return d.status === 'pending'; });
    box.innerHTML = pending.length ? '' : '<p class="hint">没有待确认的草稿。</p>';
    pending.forEach(function (d) {
      var el = document.createElement('div');
      el.className = 'draft';
      var head = document.createElement('b'); head.textContent = d.title;
      var body = document.createElement('div'); body.textContent = d.content;
      var row = document.createElement('div'); row.className = 'row';
      var ok = document.createElement('button'); ok.textContent = '确认并复制（去粘贴发送）';
      var no = document.createElement('button'); no.textContent = '不要了'; no.className = 'ghost';
      ok.onclick = function () {
        approvals.ask({
          title: '确认这条草稿？',
          detail: '确认后我把内容复制好，你自己去粘贴发送。我没有登录你的账号，不会替你发。\n\n' + d.content,
          run: async function () {
            d.status = 'approved'; await window.bridge.copy(d.content); await save(); renderDrafts();
            addMsg('system', '已复制，去粘贴发送吧。');
          }
        }).then(showApproval);
      };
      no.onclick = async function () { d.status = 'rejected'; await save(); renderDrafts(); };
      row.appendChild(ok); row.appendChild(no);
      el.appendChild(head); el.appendChild(body); el.appendChild(row);
      box.appendChild(el);
    });
  }
  function renderPlugins() {
    var box = $('plugins');
    window.Plugins.list().forEach(function (p) {
      var b = document.createElement('button');
      b.className = 'plugin';
      b.innerHTML = '<b></b><span class="pdesc"></span>';
      b.querySelector('b').innerHTML = window.Icons.svg(p.icon) + '<span class="pname"></span>';
      b.querySelector('.pname').textContent = p.name;
      b.querySelector('.pdesc').textContent = p.desc;
      b.onclick = function () { p.run(pluginCtx); };
      box.appendChild(b);
    });
  }

  // ---------- 人工审批弹窗 ----------
  function showApproval() {
    var a = approvals.current();
    if (!a) return;
    $('approve-title').textContent = a.title;
    $('approve-detail').textContent = a.detail;
    $('modal-approve').classList.remove('hidden');
  }
  $('btn-approve-yes').onclick = async function () { $('modal-approve').classList.add('hidden'); await approvals.decide(true); };
  $('btn-approve-no').onclick = async function () { $('modal-approve').classList.add('hidden'); await approvals.decide(false); addMsg('system', '取消了，没执行。'); };

  // ---------- 语音：自然神经语音逐句播（下一句提前生成，不卡顿；失败回退系统语音） ----------
  var ttsBuffer = '';
  var speakQueue = [];       // {text, audio: Promise<base64|null>, force}
  var speakingNow = false;
  var currentAudio = null;
  var neuralWarned = false;
  // 代次号：每次 stopSpeech 就 +1，旧播报循环发现代次变了立刻退出，不再等被暂停的音频。
  // （v1.1 bug：pause 不触发 onended，旧循环永远等下去，speakingNow 一直 true，之后彻底无声。）
  var speechGen = 0;
  var currentPlayDone = null; // 当前正在播的那句的放行函数，stopSpeech 时主动调用
  function cleanForSpeech(s) {
    // 只做最粗的清理，细整理在主进程 tts.js 的 normalizeText；~ 和 - 不能在这里删，
    // 20~30 删了会变成 2030。markdown 链接要在这里先处理，免得系统语音回退时念出网址。
    return s.replace(/\[([^\]]+)\]\((?:https?:\/\/)[^)]+\)/g, '$1')
      .replace(/[*#`>|]/g, '').replace(/https?:\/\/\S+/g, '链接').trim();
  }
  function pickVoice() {
    var vs = speechSynthesis.getVoices().filter(function (v) { return /^zh/i.test(v.lang); });
    var pref = vs.find(function (v) { return /natural|neural|xiaoxiao|yunxi|xiaoyi/i.test(v.name); });
    return pref || vs[0] || null;
  }
  function speakSystem(s) { // 回退：系统语音
    return new Promise(function (resolve) {
      var done = false;
      var timer = setTimeout(finish, Math.max(3000, s.length * 400)); // 兜底：事件不来也不卡死
      function finish() {
        if (done) return; done = true; clearTimeout(timer);
        if (currentPlayDone === finish) currentPlayDone = null;
        resolve();
      }
      currentPlayDone = finish;
      try {
        var u = new SpeechSynthesisUtterance(s);
        var v = pickVoice(); if (v) { try { u.voice = v; } catch (e) {} }
        u.lang = 'zh-CN'; u.rate = 1.02; u.pitch = 1.0;
        u.onend = finish; u.onerror = finish;
        speechSynthesis.speak(u);
      } catch (e) { finish(); }
    });
  }
  var mossWarned = false;
  var replyStartAt = 0, replyFirstTextAt = 0, lastTiming = null; // 计时：首字/首声多久，显示在顶栏方便查慢在哪
  function mossCfg() {
    return (store.settings.mossKey && store.settings.mossVoiceId)
      ? { key: store.settings.mossKey, voiceId: store.settings.mossVoiceId } : null;
  }
  // 流式合成：主进程音频块一到就推过来，这里逐块播，第一声不等整句生成完。
  var streamSeq = 0;
  var streamRegistry = {}; // id -> stream
  var synthActive = 0;     // 正在生成的句数，封顶4句并行预生成
  var currentItem = null;  // 正在播的这句，打断时也要作废它（它已不在队列里）
  function b64ToBytes(b64) {
    var bin = atob(b64), arr = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return arr;
  }
  if (window.bridge.onTtsChunk) {
    window.bridge.onTtsChunk(function (chunk) {
      var st = streamRegistry[chunk.id];
      if (!st || st.cancelled) return;
      st.kind = chunk.kind;
      if (chunk.sampleRate) st.sampleRate = chunk.sampleRate;
      if (chunk.channels) st.channels = chunk.channels;
      st.chunks.push(b64ToBytes(chunk.data));
      if (replyStartAt && st.chunks.length === 1) {
        lastTiming = { firstText: replyFirstTextAt ? replyFirstTextAt - replyStartAt : 0, firstVoice: Date.now() - replyStartAt };
        replyStartAt = 0; renderUsage();
      }
      st.notify();
    });
  }
  function startSynth(item) {
    if (item.stream) return item.stream;
    var st = {
      id: ++streamSeq, kind: null, chunks: [], ended: false, failed: false,
      result: null, cancelled: false, sampleRate: 48000, channels: 1, waiters: [],
      notify: function () { var w = this.waiters; this.waiters = []; w.forEach(function (r) { r(); }); },
      wait: function () { var self = this; return new Promise(function (r) { self.waiters.push(r); }); }
    };
    item.stream = st;
    streamRegistry[st.id] = st;
    synthActive++;
    var done = function (r) {
      synthActive--;
      st.result = r; st.ended = true;
      if (r && r.mossError && !mossWarned) {
        mossWarned = true;
        addMsg('system', 'MOSS 克隆音色没用上（' + String(r.mossError).slice(0, 60) + '），先用免费自然语音。检查设置里的密钥和音色 ID。');
      }
      if ((!r || !r.ok) && !st.chunks.length) st.failed = true;
      delete streamRegistry[st.id];
      st.notify();
    };
    if (window.bridge.ttsStream) {
      window.bridge.ttsStream(st.id, item.text, store.settings.voice || 'xiaoxiao', mossCfg())
        .then(done).catch(function () { done(null); });
    } else { // 老版本兜底：整句合成
      window.bridge.tts(item.text, store.settings.voice || 'xiaoxiao', mossCfg())
        .then(function (r) {
          if (r && r.ok) { st.kind = /wav/i.test(r.mime || '') ? 'wav' : 'mp3'; st.chunks.push(b64ToBytes(r.data)); }
          done(r);
        }).catch(function () { done(null); });
    }
    return st;
  }
  function playBlob(bytes, mime) {
    return new Promise(function (resolve) {
      var url = URL.createObjectURL(new Blob([bytes], { type: mime }));
      var audio = new Audio(url);
      currentAudio = audio;
      var done = false;
      var timer = setTimeout(finish, 60000);
      function finish() {
        if (done) return; done = true; clearTimeout(timer);
        if (currentPlayDone === finish) currentPlayDone = null;
        if (currentAudio === audio) currentAudio = null;
        URL.revokeObjectURL(url); resolve(true);
      }
      currentPlayDone = finish;
      audio.onended = finish;
      audio.onerror = finish;
      audio.onloadedmetadata = function () {
        if (audio.duration && isFinite(audio.duration)) {
          clearTimeout(timer);
          timer = setTimeout(finish, audio.duration * 1000 + 5000);
        }
      };
      var p = audio.play();
      if (p && p.catch) p.catch(finish);
    });
  }
  function concatChunks(chunks) {
    var total = 0; chunks.forEach(function (c) { total += c.length; });
    var out = new Uint8Array(total), off = 0;
    chunks.forEach(function (c) { out.set(c, off); off += c.length; });
    return out;
  }
  // MOSS 的 PCM：WebAudio 逐块排播，块到就排进时间线，不等整句
  var audioCtx = null;
  async function playPcmStream(st) {
    var Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return false;
    if (!audioCtx) audioCtx = new Ctx();
    try { await audioCtx.resume(); } catch (e) {}
    var gain = audioCtx.createGain(); gain.connect(audioCtx.destination);
    var nextTime = audioCtx.currentTime + 0.01;
    var idx = 0, stopped = false;
    var finishResolve;
    var finished = new Promise(function (r) { finishResolve = r; });
    function finish() {
      if (stopped) return; stopped = true;
      if (currentPlayDone === finish) currentPlayDone = null;
      try { gain.disconnect(); } catch (e) {}
      finishResolve(true);
    }
    currentPlayDone = finish;
    (async function () {
      while (!stopped && !st.cancelled) {
        while (idx < st.chunks.length && !stopped) {
          var bytes = st.chunks[idx++];
          var n = Math.floor(bytes.length / 2);
          var view = new DataView(bytes.buffer, bytes.byteOffset, n * 2);
          var buf = audioCtx.createBuffer(st.channels || 1, Math.floor(n / (st.channels || 1)), st.sampleRate || 48000);
          for (var ch = 0; ch < (st.channels || 1); ch++) {
            var data = buf.getChannelData(ch);
            for (var i = 0; i < data.length; i++) data[i] = view.getInt16((i * (st.channels || 1) + ch) * 2, true) / 32768;
          }
          var src = audioCtx.createBufferSource();
          src.buffer = buf; src.connect(gain);
          var at = Math.max(nextTime, audioCtx.currentTime + 0.005);
          src.start(at);
          nextTime = at + buf.duration;
        }
        if (st.ended) break;
        await st.wait();
      }
      if (!stopped) {
        var remain = Math.max(0, (nextTime - audioCtx.currentTime) * 1000);
        setTimeout(finish, remain + 60);
      }
    })();
    return finished;
  }
  // 免费语音的 mp3：MediaSource 逐块喂给播放器边到边播；不支持就攒齐整句播
  async function playMp3Stream(st) {
    var canMse = typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported &&
      MediaSource.isTypeSupported('audio/mpeg');
    if (!canMse) {
      while (!st.ended && !st.cancelled) await st.wait();
      if (!st.chunks.length) return false;
      return playBlob(concatChunks(st.chunks), 'audio/mpeg');
    }
    return new Promise(function (resolve) {
      var ms = new MediaSource();
      var url = URL.createObjectURL(ms);
      var audio = new Audio(url);
      currentAudio = audio;
      var sb = null, idx = 0, done = false, fellBack = false;
      var timer = setTimeout(finish, 60000);
      function finish() {
        if (done) return; done = true; clearTimeout(timer);
        if (currentPlayDone === finish) currentPlayDone = null;
        if (currentAudio === audio) currentAudio = null;
        URL.revokeObjectURL(url); resolve(true);
      }
      currentPlayDone = finish;
      audio.onended = finish;
      audio.onerror = function () { fallback(); };
      function fallback() { // 流式播出问题：攒齐整句用普通方式播，不没声
        if (done || fellBack) return; fellBack = true;
        clearTimeout(timer);
        try { audio.pause(); } catch (e) {}
        (async function () {
          while (!st.ended && !st.cancelled) await st.wait();
          if (st.cancelled || !st.chunks.length) { finish(); return; }
          done = true; // playBlob 接管 currentPlayDone
          URL.revokeObjectURL(url);
          resolve(await playBlob(concatChunks(st.chunks), 'audio/mpeg'));
        })();
      }
      // sourceopen 一直不来（播放器不支持流式）就退回整句播
      var openTimer = setTimeout(function () { if (!sb) fallback(); }, 700);
      ms.addEventListener('sourceopen', function () {
        clearTimeout(openTimer);
        try { sb = ms.addSourceBuffer('audio/mpeg'); } catch (e) { fallback(); return; }
        sb.addEventListener('updateend', pumpAppend);
        sb.addEventListener('error', fallback);
        pumpAppend();
        var p = audio.play();
        if (p && p.catch) p.catch(function () {});
      });
      function pumpAppend() {
        if (done || fellBack || !sb || sb.updating) return;
        if (idx < st.chunks.length) {
          try { sb.appendBuffer(st.chunks[idx++]); } catch (e) { fallback(); }
          return;
        }
        if (st.ended) {
          try { if (ms.readyState === 'open') ms.endOfStream(); } catch (e) {}
        }
      }
      (async function watch() {
        while (!done && !fellBack && !st.cancelled) {
          await st.wait();
          pumpAppend();
        }
      })();
    });
  }
  // 播一句流式语音：等到第一块就开播。返回 false 表示没生成出来，界面回退系统语音。
  async function playStream(item) {
    var st = startSynth(item);
    while (!st.chunks.length && !st.ended && !st.cancelled) await st.wait();
    if (st.cancelled) return true;
    if (!st.chunks.length) return false;
    if (st.kind === 'pcm') {
      var ok = await playPcmStream(st);
      if (ok) return true;
      while (!st.ended && !st.cancelled) await st.wait();
      return st.chunks.length ? playBlob(concatChunks(st.chunks), 'audio/wav') : false;
    }
    if (st.kind === 'wav') {
      while (!st.ended && !st.cancelled) await st.wait();
      return playBlob(concatChunks(st.chunks), 'audio/wav');
    }
    return playMp3Stream(st);
  }
  async function pumpSpeech() {
    if (speakingNow) return;
    speakingNow = true;
    var gen = speechGen;
    window.Orb.setState('speaking');
    try {
      while (speakQueue.length && gen === speechGen) {
        // 前4句并行预生成，播的时候不用等
        speakQueue.slice(0, 4).forEach(startSynth);
        var item = speakQueue.shift();
        currentItem = item;
        if (!$('chk-voice').checked && !item.force) continue;
        var played = await playStream(item);
        if (gen !== speechGen) break;
        if (!played) {
          if (!neuralWarned) { neuralWarned = true; addMsg('system', '自然语音连不上（可能没网），先用系统语音播。'); }
          await speakSystem(item.text);
        }
      }
    } finally {
      speakingNow = false;
      if (!speakQueue.length) window.Orb.setState('idle');
    }
    if (speakQueue.length) pumpSpeech();
  }
  function speakSentence(s, force) {
    var text = cleanForSpeech(s || '');
    if ((!$('chk-voice').checked && !force) || !text) return;
    var item = { text: text, stream: null, force: !!force };
    speakQueue.push(item);
    if (synthActive < 4) startSynth(item); // 队列不长时立刻并行生成
    pumpSpeech();
  }
  function stopSpeech() {
    speechGen++; // 作废旧播报循环
    speakQueue.forEach(function (q) { if (q.stream) { q.stream.cancelled = true; q.stream.notify(); } });
    if (currentItem && currentItem.stream) { currentItem.stream.cancelled = true; currentItem.stream.notify(); }
    speakQueue = [];
    if (currentAudio) { try { currentAudio.pause(); } catch (e) {} currentAudio = null; }
    try { speechSynthesis.cancel(); } catch (e) {}
    // 主动放行正在等的播放，旧循环才能退出、新句子才能接上（v1.1 就是卡在这）
    if (currentPlayDone) { var f = currentPlayDone; currentPlayDone = null; f(); }
  }
  $('chk-voice').addEventListener('change', function () { if (!$('chk-voice').checked) stopSpeech(); });
  var ttsEarlyLeft = 2; // 回复前两段提前切小分句，第一声出得快、第二段也不等整句
  function feedTTS(chunk, flush) {
    ttsBuffer += chunk;
    var r = Core.splitSentences(ttsBuffer, { first: ttsEarlyLeft > 0, noHardCut: ttsEarlyLeft < 2 });
    if (r.sentences.length) ttsEarlyLeft = Math.max(0, ttsEarlyLeft - r.sentences.length);
    r.sentences.forEach(speakSentence);
    ttsBuffer = r.rest;
    if (flush) {
      if (ttsBuffer.trim()) { speakSentence(ttsBuffer.trim()); ttsBuffer = ''; }
      ttsEarlyLeft = 2; // 下一段回复重新算开头
    }
  }

  // ---------- DeepSeek 流式对话 ----------
  async function aiChat(userText) {
    if (!store.settings.apiKey) { openSettings(); addMsg('system', '先填一次 DeepSeek 密钥，我才能聊天。密钥只存在你这台电脑。'); return; }
    window.Orb.setState('thinking');
    replyStartAt = Date.now(); replyFirstTextAt = 0;
    store.messages.push({ role: 'user', content: userText, ts: Date.now() });
    var bubble = addMsg('assistant', '');
    var full = '';
    try {
      var resp = await fetch('https://api.deepseek.com/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + store.settings.apiKey },
        body: JSON.stringify({
          model: store.settings.model,
          messages: Core.buildContext(store, SYSTEM),
          stream: true, stream_options: { include_usage: true }, max_tokens: 700
        })
      });
      if (!resp.ok) throw new Error('接口返回 ' + resp.status + '：' + (await resp.text()).slice(0, 200));
      var reader = resp.body.getReader();
      var decoder = new TextDecoder();
      var buf = '';
      while (true) {
        var part = await reader.read();
        if (part.done) break;
        buf += decoder.decode(part.value, { stream: true });
        var lines = buf.split('\n'); buf = lines.pop();
        for (var i = 0; i < lines.length; i++) {
          var line = lines[i].trim();
          if (!line.startsWith('data:')) continue;
          var payload = line.slice(5).trim();
          if (payload === '[DONE]') continue;
          var json = JSON.parse(payload);
          if (json.usage) Core.addUsage(store, json.usage);
          var delta = json.choices && json.choices[0] && json.choices[0].delta && json.choices[0].delta.content;
          if (delta) { if (!replyFirstTextAt) replyFirstTextAt = Date.now(); full += delta; bubble.textContent = full; $('chat').scrollTop = $('chat').scrollHeight; feedTTS(delta, false); }
        }
      }
      feedTTS('', true);
      store.messages.push({ role: 'assistant', content: full, ts: Date.now() });
      if (store.messages.length > 200) store.messages = store.messages.slice(-200);
      await save(); renderUsage();
      if (!speakingNow) window.Orb.setState('idle');
    } catch (e) {
      bubble.textContent = '出错了：' + e.message + '\n检查一下：密钥填对没、网通不通、DeepSeek 余额够不够。';
      window.Orb.setState('idle');
    }
  }
  async function aiOnce(prompt) {
    if (!store.settings.apiKey) { openSettings(); throw new Error('没填密钥'); }
    var resp = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + store.settings.apiKey },
      body: JSON.stringify({ model: store.settings.model, messages: [{ role: 'user', content: prompt }] })
    });
    if (!resp.ok) throw new Error('接口返回 ' + resp.status);
    var json = await resp.json();
    Core.addUsage(store, json.usage); await save(); renderUsage();
    return json.choices[0].message.content;
  }

  // ---------- 轻音乐（本地合成的舒缓和弦，不用联网、不花钱） ----------
  var music = null;
  function toggleMusic(force) {
    if (music && force !== true) {
      music.nodes.forEach(function (n) { try { n.stop(); } catch (e) {} });
      music.ctx.close(); music = null; addMsg('system', '轻音乐关了。'); return;
    }
    if (music) return;
    var ctx = new (window.AudioContext || window.webkitAudioContext)();
    var gain = ctx.createGain(); gain.gain.value = 0.05; gain.connect(ctx.destination);
    var chords = [[261.6, 329.6, 392], [220, 261.6, 329.6], [174.6, 220, 261.6], [196, 246.9, 293.7]];
    var nodes = [], step = 0;
    function playChord() {
      chords[step % chords.length].forEach(function (f) {
        var o = ctx.createOscillator(), g = ctx.createGain();
        o.type = 'sine'; o.frequency.value = f;
        g.gain.setValueAtTime(0, ctx.currentTime);
        g.gain.linearRampToValueAtTime(0.33, ctx.currentTime + 1.2);
        g.gain.linearRampToValueAtTime(0, ctx.currentTime + 4);
        o.connect(g); g.connect(gain); o.start(); o.stop(ctx.currentTime + 4.1);
        nodes.push(o);
      });
      step++;
    }
    playChord();
    var timer = setInterval(playChord, 4000);
    music = { ctx: ctx, nodes: nodes, timer: timer };
    var oldClose = ctx.close.bind(ctx);
    ctx.close = function () { clearInterval(timer); return oldClose(); };
    addMsg('system', '轻音乐开了。再说一次“停音乐”就关。');
  }

  // ---------- 提醒 ----------
  function armReminder(r) {
    var ms = r.at - Date.now();
    if (r.done || ms <= 0) return;
    setTimeout(async function () {
      r.done = true; await save();
      window.bridge.notify('奶龙提醒', r.text);
      addMsg('system', '提醒：' + r.text);
      speakSentence('提醒你：' + r.text);
    }, ms);
  }
  async function addReminder(minutes, text) {
    var r = { id: Date.now(), text: text, at: Date.now() + minutes * 60000, done: false };
    store.reminders.push(r); await save(); armReminder(r);
    addMsg('system', '好，' + minutes + ' 分钟后提醒你：' + text);
  }

  // ---------- 预览台 ----------
  function previewUrl(url) {
    $('preview').innerHTML = '';
    var f = document.createElement('iframe'); f.src = url;
    $('preview').appendChild(f);
  }
  async function previewFile(path) {
    var r = await window.bridge.readPreview(path);
    var box = $('preview'); box.innerHTML = '';
    if (r.kind === 'image') { var img = document.createElement('img'); img.src = r.data; box.appendChild(img); }
    else if (r.kind === 'html') { var f = document.createElement('iframe'); f.srcdoc = r.data; box.appendChild(f); }
    else if (r.kind === 'text') { var pre = document.createElement('pre'); pre.textContent = r.data; box.appendChild(pre); }
    else box.innerHTML = '<p class="hint"></p>', box.querySelector('p').textContent = r.msg;
    addMsg('system', '预览台打开了：' + (r.name || path));
  }
  $('btn-preview-file').onclick = async function () { var p = await window.bridge.pickFile(); if (p) previewFile(p); };
  $('btn-open-file').onclick = async function () {
    var p = await window.bridge.pickFile(); if (!p) return;
    var r = await window.bridge.openPath(p);
    addMsg('system', r.ok ? '打开了：' + p : '打不开：' + r.msg);
  };

  // ---------- 插件上下文 ----------
  var pluginCtx = {
    get store() { return store; },
    say: function (t) { addMsg('assistant', t); feedTTS(t, true); },
    ask: function (q) {
      addMsg('assistant', q);
      return new Promise(function (resolve) { pendingAsk = resolve; $('input').focus(); });
    },
    aiOnce: aiOnce,
    addDraft: async function (kind, title, content) {
      store.drafts.push({ id: Date.now(), kind: kind, title: title, content: content, status: 'pending', ts: Date.now() });
      await save(); renderDrafts();
    },
    previewUrl: previewUrl,
    toggleMusic: function () { toggleMusic(); },
    addReminder: addReminder
  };

  // ---------- 发送 ----------
  async function handleSend() {
    var text = $('input').value.trim();
    if (!text) return;
    $('input').value = '';
    stopSpeech(); // 你说话了，我先停嘴
    try { // 趁点击手势把音频引擎唤醒，第一声不用等 resume
      var ACtx = window.AudioContext || window.webkitAudioContext;
      if (ACtx) { if (!audioCtx) audioCtx = new ACtx(); if (audioCtx.state === 'suspended') audioCtx.resume(); }
    } catch (e) {}
    if (window.bridge.ttsWarm) window.bridge.ttsWarm(mossCfg()); // 大模型思考时先把语音连接建好，回复第一声不用等握手
    addMsg('user', text);
    if (pendingAsk) { var r = pendingAsk; pendingAsk = null; r(text); return; }
    var cmd = Core.parseLocalCommand(text);
    if (cmd) {
      if (cmd.type === 'open-url') {
        previewUrl(cmd.url);
        addMsg('system', '预览台打开了 ' + cmd.url + '（有些网站不让嵌在里面，空白的话我再用浏览器打开）');
        return;
      }
      if (cmd.type === 'project') {
        Core.upsertProject(store, cmd.name, cmd.progress);
        await save(); renderProjects();
        addMsg('assistant', '记住了：项目《' + cmd.name + '》，进度 ' + cmd.progress + '。关掉重开也还在。');
        return;
      }
      if (cmd.type === 'reminder') { addReminder(cmd.minutes, cmd.text); return; }
      if (cmd.type === 'music') { toggleMusic(cmd.on ? true : false); if (!cmd.on && music) toggleMusic(); return; }
      if (cmd.type === 'show-projects') {
        addMsg('assistant', store.projects.length
          ? store.projects.map(function (p) { return '《' + p.name + '》' + p.progress; }).join('\n')
          : '还没记项目。跟我说：记住项目：抖音，进度 刚发一条');
        return;
      }
    }
    aiChat(text);
  }
  $('btn-send').onclick = handleSend;
  $('input').addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSend(); }
  });

  // ---------- 语音输入 ----------
  $('btn-mic').onclick = function () {
    var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) {
      addMsg('system', '这个版本里语音输入用不了（浏览器内核没带语音识别服务）。先打字，语音回复是好的。以后接云端识别再补上。');
      return;
    }
    var rec = new SR();
    rec.lang = 'zh-CN'; rec.interimResults = true;
    $('btn-mic').classList.add('listening');
    window.Orb.setState('listening');
    rec.onresult = function (e) {
      var t = '';
      for (var i = 0; i < e.results.length; i++) t += e.results[i][0].transcript;
      $('input').value = t;
    };
    rec.onend = function () {
      $('btn-mic').classList.remove('listening');
      window.Orb.setState('idle');
      if ($('input').value.trim()) handleSend();
    };
    rec.onerror = function (e) {
      $('btn-mic').classList.remove('listening');
      window.Orb.setState('idle');
      addMsg('system', '语音输入没成功（' + e.error + '），先打字吧。');
    };
    rec.start();
  };

  // ---------- 设置 ----------
  function openSettings() {
    $('set-key').value = store.settings.apiKey || '';
    $('set-model').value = store.settings.model || 'deepseek-chat';
    $('set-voice').value = store.settings.voice || 'xiaoxiao';
    $('set-moss').value = store.settings.mossKey || '';
    $('set-moss-voice').value = store.settings.mossVoiceId || '';
    $('modal-settings').classList.remove('hidden');
  }
  $('btn-settings').onclick = openSettings;
  // 边栏/预览台收起（小屏腾地方给对话和粒子球），状态记本地，下次打开还是这样
  function applyLayout() {
    var left = document.body.classList.contains('hide-left');
    var right = document.body.classList.contains('hide-right');
    $('btn-toggle-left').setAttribute('aria-pressed', left ? 'true' : 'false');
    $('btn-toggle-right').setAttribute('aria-pressed', right ? 'true' : 'false');
    $('btn-toggle-left').classList.toggle('off', left);
    $('btn-toggle-right').classList.toggle('off', right);
    try { localStorage.setItem('nailong-layout', JSON.stringify({ left: left, right: right })); } catch (e) {}
  }
  try {
    var savedLayout = JSON.parse(localStorage.getItem('nailong-layout') || 'null');
    if (savedLayout) {
      document.body.classList.toggle('hide-left', !!savedLayout.left);
      document.body.classList.toggle('hide-right', !!savedLayout.right);
    } else if (window.innerWidth < 920) {
      document.body.classList.add('hide-right'); // 小屏第一次打开先收预览，对话不挤；点顶栏「预览」能展开
    }
  } catch (e) {}
  $('btn-toggle-left').onclick = function () { document.body.classList.toggle('hide-left'); applyLayout(); };
  $('btn-toggle-right').onclick = function () { document.body.classList.toggle('hide-right'); applyLayout(); };
  applyLayout();
  // 自定义标题栏（无边框窗口一体化）
  var MAX_SVG = '<svg width="12" height="12" viewBox="0 0 12 12"><rect x="1.5" y="1.5" width="9" height="9" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>';
  var RESTORE_SVG = '<svg width="12" height="12" viewBox="0 0 12 12"><rect x="1" y="3.5" width="7.5" height="7.5" fill="none" stroke="currentColor" stroke-width="1.1"/><path d="M3.5 3.5v-2h7.5v7.5h-2" fill="none" stroke="currentColor" stroke-width="1.1"/></svg>';
  function setMaxIcon(maxed) { var b = $('win-max'); if (b) { b.innerHTML = maxed ? RESTORE_SVG : MAX_SVG; b.title = maxed ? '还原' : '最大化'; } }
  if (window.bridge.winMinimize) {
    $('win-min').onclick = function () { window.bridge.winMinimize(); };
    $('win-max').onclick = async function () { setMaxIcon(await window.bridge.winMaximizeToggle()); };
    $('win-close').onclick = function () { window.bridge.winClose(); };
    if (window.bridge.onWinState) window.bridge.onWinState(function (st) { setMaxIcon(!!st.maximized); });
    document.querySelector('header').addEventListener('dblclick', function (e) {
      if (!e.target.closest('button')) $('win-max').click(); // 双击标题栏最大化/还原
    });
  }
  $('btn-voice-test').onclick = function () {
    store.settings.voice = $('set-voice').value; // 先按选中的音色试听，保存后长期生效
    store.settings.mossKey = $('set-moss').value.trim(); // 填了 MOSS 就试听克隆音色
    store.settings.mossVoiceId = $('set-moss-voice').value.trim(); mossWarned = false;
    stopSpeech();
    speakSentence('你好，我是奶龙。听听这个声音，还人机不？', true); // 试听不受语音开关勾选影响
  };
  $('btn-check-update').onclick = async function () {
    $('update-hint').textContent = '正在检查更新…';
    var r = await window.bridge.checkUpdate();
    $('update-hint').textContent = r.msg || '检查完了';
  };
  var shownUpdateMsgs = {};
  if (window.bridge.onUpdateStatus) window.bridge.onUpdateStatus(function (msg) {
    $('update-hint').textContent = msg;
    if (!shownUpdateMsgs[msg]) { shownUpdateMsgs[msg] = 1; addMsg('system', msg); } // 同一条只提示一次
  });
  $('btn-update').onclick = async function () {
    $('update-hint').textContent = '选补丁包…';
    var r = await window.bridge.updatePatch();
    $('update-hint').textContent = r.msg || (r.ok ? '更新好了，正在重启' : '更新失败');
  };
  $('btn-save-settings').onclick = async function () {
    store.settings.apiKey = $('set-key').value.trim();
    store.settings.model = $('set-model').value;
    store.settings.voice = $('set-voice').value;
    store.settings.mossKey = $('set-moss').value.trim();
    store.settings.mossVoiceId = $('set-moss-voice').value.trim(); mossWarned = false;
    store.settings.voiceReply = $('chk-voice').checked;
    await save(); renderUsage();
    $('modal-settings').classList.add('hidden');
    addMsg('system', '保存好了。密钥只存在这台电脑本地。');
  };
  $('btn-clear-memory').onclick = function () {
    $('modal-settings').classList.add('hidden');
    approvals.ask({
      title: '清空全部记忆？',
      detail: '聊天记录、项目进度、草稿、提醒都会删掉，密钥保留。这个删了恢复不了。',
      run: async function () {
        var keep = store.settings;
        store = Core.defaultStore(); store.settings = keep;
        await save(); renderProjects(); renderDrafts(); renderUsage();
        $('chat').innerHTML = ''; addMsg('system', '记忆清空了。');
      }
    }).then(showApproval);
  };

  // ---------- 启动 ----------
  (async function init() {
    window.Orb.init();
    await load();
    $('chk-voice').checked = store.settings.voiceReply !== false;
    $('btn-mic').innerHTML = window.Icons.svg('mic', 22);
    $('logo-icon').innerHTML = window.Icons.svg('orb', 26);
    renderPlugins(); renderProjects(); renderDrafts(); renderUsage();
    store.reminders.forEach(armReminder);
    store.messages.slice(-30).forEach(function (m) { addMsg(m.role, m.content); });
    if (!store.settings.apiKey) {
      addMsg('assistant', '我是奶龙，你的桌面助理。第一次用，先填一次 DeepSeek 密钥（只存这台电脑），然后就能语音+打字聊天了。');
      openSettings();
    } else {
      addMsg('assistant', '回来了。项目进度我都记着，直接聊，或者点左边插件。');
    }
    if (speechSynthesis.onvoiceschanged !== undefined) speechSynthesis.onvoiceschanged = pickVoice;
    if (window.bridge.ttsWarm) window.bridge.ttsWarm(mossCfg()); // 启动先预热语音连接
  })();
})();
