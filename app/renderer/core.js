// 纯逻辑层：不碰界面、不碰网络，方便单独实测。插件也都走这里注册。
(function (root) {
  'use strict';

  function defaultStore() {
    return {
      settings: { apiKey: '', model: 'deepseek-chat', voiceReply: true, voice: 'xiaoxiao', mossKey: '', mossVoiceId: '', maxContextChars: 6000 },
      messages: [],        // {role, content, ts}
      projects: [],        // {name, progress, notes, updated}
      drafts: [],          // {id, kind, title, content, status: pending|approved, ts}
      reminders: [],       // {id, text, at, done}
      usage: { calls: 0, prompt: 0, completion: 0, total: 0 }
    };
  }

  // 成本控制：只带最近对话 + 项目进度摘要，总字数封顶，避免无上限烧余额
  function buildContext(store, systemPrompt) {
    var msgs = [{ role: 'system', content: systemPrompt }];
    var proj = store.projects.map(function (p) {
      return '项目《' + p.name + '》进度：' + p.progress + (p.notes ? '；备注：' + p.notes : '');
    }).join('\n');
    if (proj) msgs.push({ role: 'system', content: '长期记忆（项目进度）：\n' + proj });
    // 上限6000字：带太多历史大模型首字就慢，旧设置里存的12000也压到6000
    var cap = Math.min((store.settings && store.settings.maxContextChars) || 6000, 6000);
    var recent = [];
    var used = 0;
    for (var i = store.messages.length - 1; i >= 0 && recent.length < 24; i--) {
      var m = store.messages[i];
      if (used + m.content.length > cap && recent.length) break;
      recent.unshift({ role: m.role, content: m.content });
      used += m.content.length;
    }
    return msgs.concat(recent);
  }

  function addUsage(store, u) {
    if (!u) return store.usage;
    store.usage.calls += 1;
    store.usage.prompt += u.prompt_tokens || 0;
    store.usage.completion += u.completion_tokens || 0;
    store.usage.total += u.total_tokens || ((u.prompt_tokens || 0) + (u.completion_tokens || 0));
    return store.usage;
  }

  function upsertProject(store, name, progress, notes) {
    var p = store.projects.find(function (x) { return x.name === name; });
    if (!p) { p = { name: name, progress: '', notes: '', updated: 0 }; store.projects.push(p); }
    if (progress != null) p.progress = progress;
    if (notes != null) p.notes = notes;
    p.updated = Date.now();
    return p;
  }

  // 人工审批队列：动真格动作先 pending，用户点了确认才执行
  function createApprovalQueue() {
    var pending = null;
    return {
      ask: function (action) { // action: {title, detail, run}
        return new Promise(function (resolve) {
          pending = { action: action, resolve: resolve };
        });
      },
      current: function () { return pending ? pending.action : null; },
      decide: async function (approved) {
        if (!pending) return null;
        var p = pending; pending = null;
        if (!approved) { p.resolve({ approved: false }); return { approved: false }; }
        var result = await p.action.run();
        p.resolve({ approved: true, result: result });
        return { approved: true, result: result };
      }
    };
  }

  // 插件式模块：每个功能一个插件对象 {id,name,icon,desc,run(ctx)}，注册后界面自动出入口
  function createPluginRegistry() {
    var plugins = [];
    return {
      register: function (p) {
        if (!p || !p.id || typeof p.run !== 'function') throw new Error('插件缺少 id 或 run');
        if (plugins.some(function (x) { return x.id === p.id; })) throw new Error('插件 id 重复: ' + p.id);
        plugins.push(p); return p;
      },
      list: function () { return plugins.slice(); },
      get: function (id) { return plugins.find(function (x) { return x.id === id; }) || null; }
    };
  }

  // 本地指令解析：不用花 API 的事先本地办（打开网页/记项目/提醒/音乐）
  function parseLocalCommand(text) {
    var t = (text || '').trim();
    var m;
    if ((m = t.match(/^(打开网页|打开网站|打开)\s*(https?:\/\/\S+)$/))) return { type: 'open-url', url: m[2] };
    if ((m = t.match(/^打开\s*(\S+\.(com|cn|net|org|io|tv|bilibili\.com)(\/\S*)?)$/i))) return { type: 'open-url', url: 'https://' + m[1] };
    if ((m = t.match(/^记(住|下)?项目[:：\s]*(.+?)[，,]\s*(?:进度[:：]?\s*)?(.+)$/))) return { type: 'project', name: m[2].trim(), progress: m[3].trim() };
    if ((m = t.match(/^(\d+)\s*分钟后提醒我[:：\s]*(.+)$/))) return { type: 'reminder', minutes: parseInt(m[1], 10), text: m[2].trim() };
    if (/^(放|播放)?(点)?轻音乐$|^放音乐$|^来点音乐$/.test(t)) return { type: 'music', on: true };
    if (/^(停|关)(音乐|轻音乐)$/.test(t)) return { type: 'music', on: false };
    if (/^(看)?(我的)?项目进度$/.test(t)) return { type: 'show-projects' };
    return null;
  }

  // 流式语音：把边生成边到的文字切成整句，整句一到就播，不等全文。
  // opts.first=true 表示这是回复开头（前两段）：到第一个逗号就先切出来播（哪怕只有
  // “好，”），不等整句；9字内没标点就先切7字播（补逗号语调不落死）。首段越短，
  // 等大模型攒字的时��越短，第一声越快。长句超过18字还没句号，也在逗号处切一刀。
  function splitSentences(buffer, opts) {
    var sentences = [];
    var rest = buffer;
    var first = !!(opts && opts.first);
    var re = /^([\s\S]*?[。！？!?；;\n])/;
    var m;
    while (rest) {
      m = rest.match(re);
      // 第一句提前切：整句还没到、或整句太长时，先切到第一个小分句
      if (first && sentences.length === 0) {
        var clause = rest.match(/^([\s\S]{1,9}?[，、：,:])/);
        if (clause && (!m || clause[1].length < m[1].length)) {
          var cs = clause[1].trim();
          if (cs) sentences.push(cs);
          rest = rest.slice(clause[1].length);
          continue;
        }
        // 开头没标点又攒太长：先切7字出声，剩下的接着生成
        if (!m && rest.length >= 9 && !(opts && opts.noHardCut)) {
          sentences.push(rest.slice(0, 7).trim() + '，');
          rest = rest.slice(7);
          continue;
        }
      }
      if (m) {
        var s = m[1].trim();
        if (s) sentences.push(s);
        rest = rest.slice(m[1].length);
        continue;
      }
      // 没有整句：太长就在最后一个逗号处切，剩下的继续等
      if (rest.length > 18) {
        var cut = Math.max(rest.lastIndexOf('，'), rest.lastIndexOf('、'), rest.lastIndexOf('：'));
        if (cut >= 8) {
          var part = rest.slice(0, cut + 1).trim();
          if (part) sentences.push(part);
          rest = rest.slice(cut + 1);
          continue;
        }
      }
      break;
    }
    return { sentences: sentences, rest: rest };
  }

  var Core = { defaultStore, buildContext, addUsage, upsertProject, createApprovalQueue, createPluginRegistry, parseLocalCommand, splitSentences };
  if (typeof module !== 'undefined' && module.exports) module.exports = Core;
  root.Core = Core;
})(typeof window !== 'undefined' ? window : globalThis);
