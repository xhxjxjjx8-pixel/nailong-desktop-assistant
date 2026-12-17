// 插件式模块：每个功能一个插件，注册进 registry，界面自动出按钮。
// 以后加新功能 = 加一个插件对象，不用改主程序。
// 注意：回留言/私信/邮件现在没有账号接入，只生成草稿进待确认队列，
// 用户确认后复制去自己粘贴发送；接账号时把 run 里的最后一步换成真发送即可。
(function () {
  var registry = window.Core.createPluginRegistry();

  function draftPlugin(id, name, icon, kind, promptHint) {
    return {
      id: id, name: name, icon: icon,
      desc: '生成草稿，进待确认队列',
      run: async function (ctx) {
        var source = await ctx.ask('把要回的内容粘贴进来（' + promptHint + '），我帮你写回复草稿。');
        if (!source) return;
        var text = await ctx.aiOnce('帮我写一条回复。语气自然、像真人说话，别太正式。只给回复正文，不要解释。\n\n要回的内容：\n' + source);
        ctx.addDraft(kind, name + '草稿', text);
        ctx.say('草稿写好了，在下面的待确认队列里。你看行不行，点确认后我复制好，你去粘贴发送。我不会自己发。');
      }
    };
  }

  registry.register(draftPlugin('reply-comment', '回留言', 'comment', 'comment', '观众留言'));
  registry.register(draftPlugin('reply-dm', '回私信', 'dm', 'dm', '私信内容'));
  registry.register(draftPlugin('reply-email', '回邮件', 'mail', 'email', '邮件内容'));

  registry.register({
    id: 'check-data', name: '查数据', icon: 'chart', desc: '用量/项目/打开数据页',
    run: async function (ctx) {
      var u = ctx.store.usage;
      var lines = ['本机统计：调用 ' + u.calls + ' 次，输入 ' + u.prompt + ' tokens，输出 ' + u.completion + ' tokens，合计 ' + u.total + ' tokens。',
        '项目 ' + ctx.store.projects.length + ' 个，待确认草稿 ' + ctx.store.drafts.filter(function (d) { return d.status === 'pending'; }).length + ' 条。'];
      ctx.say(lines.join('\n'));
      var url = await ctx.ask('要打开哪个数据页看？把网址发我（比如抖音创作者中心），不看就发“不用”。');
      if (url && /^https?:\/\//.test(url.trim())) ctx.previewUrl(url.trim());
    }
  });

  registry.register({
    id: 'music', name: '轻音乐', icon: 'music', desc: '开/关背景轻音乐',
    run: async function (ctx) { ctx.toggleMusic(); }
  });

  registry.register({
    id: 'reminder', name: '提醒', icon: 'clock', desc: '几分钟后提醒你',
    run: async function (ctx) {
      var s = await ctx.ask('几分钟后提醒你什么？比如：30分钟后提醒我开播');
      if (!s) return;
      var cmd = window.Core.parseLocalCommand(s.trim());
      if (cmd && cmd.type === 'reminder') ctx.addReminder(cmd.minutes, cmd.text);
      else ctx.say('没听懂这个格式。照这样说：30分钟后提醒我开播');
    }
  });

  window.Plugins = registry;
})();
