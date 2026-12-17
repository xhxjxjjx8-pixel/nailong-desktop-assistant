const { app, BrowserWindow, ipcMain, shell, dialog, Notification, clipboard, screen } = require('electron');
const fs = require('fs');
const path = require('path');

let win = null;
function storePath() { return path.join(app.getPath('userData'), 'nailong-store.json'); }

function createWindow() {
  // 按电脑屏幕大小开窗：占工作区约92%，大屏上限1500x950，小屏不溢出
  const wa = screen.getPrimaryDisplay().workAreaSize;
  const W = Math.max(760, Math.min(1500, Math.round(wa.width * 0.92)));
  const H = Math.max(560, Math.min(950, Math.round(wa.height * 0.92)));
  win = new BrowserWindow({
    width: W, height: H, minWidth: 640, minHeight: 520,
    backgroundColor: '#05070f', autoHideMenuBar: true,
    frame: false, // 无边框：去掉白色系统标题栏，用界面自己的深色标题栏融为一体
    title: '奶龙桌面助理',
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false
    }
  });
  const sendState = () => { if (!win.isDestroyed()) win.webContents.send('win:state', { maximized: win.isMaximized() }); };
  win.on('maximize', sendState); win.on('unmaximize', sendState);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

app.whenReady().then(() => { createWindow(); setTimeout(() => autoUpdate(false), 3000); });
app.on('window-all-closed', () => app.quit());
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });

// 本地存储：只存在这台电脑的用户目录里（密钥、记忆、项目进度都在这）
ipcMain.handle('store:load', () => {
  try { return JSON.parse(fs.readFileSync(storePath(), 'utf8')); }
  catch (e) { return null; }
});
ipcMain.handle('store:save', (_e, data) => {
  fs.mkdirSync(path.dirname(storePath()), { recursive: true });
  fs.writeFileSync(storePath(), JSON.stringify(data, null, 2), 'utf8');
  return true;
});

// 基础工具：打开网页 / 打开文件（普通动作，不用审批）
ipcMain.handle('tool:open-url', async (_e, url) => {
  if (!/^https?:\/\//i.test(url)) return { ok: false, msg: '只打开 http/https 网页' };
  await shell.openExternal(url);
  return { ok: true };
});
ipcMain.handle('tool:pick-file', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openFile'] });
  if (r.canceled || !r.filePaths.length) return null;
  return r.filePaths[0];
});
ipcMain.handle('tool:open-path', async (_e, p) => {
  const err = await shell.openPath(p);
  return { ok: !err, msg: err || '' };
});
// 预览台读文件：文本截断、图片转 dataURL，只读用户自己选的文件
ipcMain.handle('tool:read-preview', (_e, p) => {
  try {
    const stat = fs.statSync(p);
    if (stat.size > 8 * 1024 * 1024) return { kind: 'error', msg: '文件太大（超过8MB），预览台不打开，请用打开文件' };
    const ext = path.extname(p).toLowerCase();
    if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'].includes(ext)) {
      const mime = ext === '.jpg' ? 'image/jpeg' : 'image/' + ext.slice(1);
      return { kind: 'image', name: path.basename(p), data: 'data:' + mime + ';base64,' + fs.readFileSync(p).toString('base64') };
    }
    if (['.html', '.htm'].includes(ext)) {
      return { kind: 'html', name: path.basename(p), data: fs.readFileSync(p, 'utf8').slice(0, 200000) };
    }
    return { kind: 'text', name: path.basename(p), data: fs.readFileSync(p, 'utf8').slice(0, 200000) };
  } catch (e) { return { kind: 'error', msg: String(e.message || e) }; }
});
// 动真格：删文件（界面先弹窗确认，确认后才走到这里；删进回收站可恢复）
ipcMain.handle('tool:trash-file', async (_e, p) => {
  try { await shell.trashItem(p); return { ok: true }; }
  catch (e) { return { ok: false, msg: String(e.message || e) }; }
});
ipcMain.handle('tool:copy', (_e, text) => { clipboard.writeText(String(text || '')); return true; });
ipcMain.handle('tool:notify', (_e, title, body) => {
  if (Notification.isSupported()) new Notification({ title, body }).show();
  return true;
});
// 小补丁更新：选补丁包 -> 校验备份覆盖 -> 自动重启。密钥记忆在用户目录，不碰。
ipcMain.handle('update:pick-patch', async () => {
  const r = await dialog.showOpenDialog(win, { title: '选奶龙小补丁包', properties: ['openFile'], filters: [{ name: '补丁包', extensions: ['zip'] }] });
  if (r.canceled || !r.filePaths.length) return { ok: false, msg: '没选补丁包' };
  try {
    const { applyPatch } = require('./updater');
    const res = applyPatch(__dirname, r.filePaths[0], app.getPath('userData'));
    setTimeout(() => { app.relaunch(); app.exit(0); }, 600);
    return { ok: true, version: res.version, msg: '更新到 v' + res.version + '，正在重启' };
  } catch (e) { return { ok: false, msg: e.message }; }
});
// 自动更新：启动后自动检查固定网址，有新版自动下载安装重启；失败不崩、留在旧版。
let updating = false;
let updateFailNotified = false; // 失败只提示一次，不刷屏
async function autoUpdate(manual) {
  if (updating) return { ok: false, msg: '正在检查更新…' };
  updating = true;
  const send = (msg) => { if (win && !win.isDestroyed()) win.webContents.send('update:status', msg); };
  try {
    const { downloadAndApply } = require('./updater');
    const res = await downloadAndApply(app.getVersion(), __dirname, app.getPath('userData'), null, send);
    if (res.updated) { send(res.msg); setTimeout(() => { app.relaunch(); app.exit(0); }, 800); }
    else if (manual) send(res.msg);
    return { ok: true, updated: res.updated, version: res.version, msg: res.msg };
  } catch (e) {
    const msg = '自动更新没成功，先用现在这版，不影响使用。';
    if (!updateFailNotified) { updateFailNotified = true; send(msg); }
    return { ok: false, msg };
  } finally { updating = false; }
}
ipcMain.handle('update:check', () => autoUpdate(true));
// 自定义标题栏按钮（无边框窗口）
ipcMain.handle('win:minimize', () => { if (win) win.minimize(); return true; });
ipcMain.handle('win:maximize-toggle', () => { if (win) { if (win.isMaximized()) win.unmaximize(); else win.maximize(); } return win ? win.isMaximized() : false; });
ipcMain.handle('win:close', () => { if (win) win.close(); return true; });
ipcMain.handle('app:info', () => ({ version: app.getVersion(), store: storePath(), platform: process.platform }));

// 自然神经语音：逐句合成 mp3 给界面播；失败返回 ok:false，界面自动回退系统语音
const tts = require('./tts');
const mossTts = require('./moss-tts');
let mossCooldownUntil = 0; // MOSS 慢/失败熔断到期时间
ipcMain.handle('tts:warm', (_e, moss) => {
  tts.warm();
  if (moss && moss.key && moss.voiceId) mossTts.warm(); // MOSS 也预连接
  return true;
}); // 预热语音连接，第一句不用等握手
// 流式合成：音频块一到就通过 tts:chunk 推给界面边到边播，不等整句。
// 返回值只报成败/引擎；整句音频不回传（界面已经逐块收到了），省一次大拷贝。
ipcMain.handle('tts:stream', async (e, id, text, voice, moss) => {
  const send = (kind, buf, meta) => {
    if (!e.sender.isDestroyed()) {
      e.sender.send('tts:chunk', Object.assign({ id, kind, data: buf.toString('base64') }, meta || {}));
    }
  };
  let emitted = false;
  // MOSS 熔断：失败或首块超过3.5秒，接下来2分钟直接用免费语音，
  // 免得每一句都先干等 MOSS，越等越慢。2分钟后自动再试克隆音色。
  if (moss && moss.key && moss.voiceId && Date.now() >= mossCooldownUntil) {
    const t0 = Date.now(); let firstChunkMs = null;
    try {
      await mossTts.synthesize(String(text || ''), moss.key, moss.voiceId, {
        firstChunkTimeoutMs: 4000,
        onChunk: (buf, meta) => { if (firstChunkMs === null) firstChunkMs = Date.now() - t0; emitted = true; send('pcm', buf, meta); }
      });
      if (firstChunkMs !== null && firstChunkMs > 3500) mossCooldownUntil = Date.now() + 120000;
      return { ok: true, engine: 'moss', streamed: emitted, firstChunkMs };
    } catch (err) {
      mossCooldownUntil = Date.now() + 120000;
      if (emitted) return { ok: true, engine: 'moss', streamed: true, partial: true }; // 已出声就不重播
      // MOSS 没出声就失败：落到下面免费语音，原因带回去提示一次
      try {
        await tts.synthesize(String(text || ''), String(voice || 'xiaoxiao'), {
          firstChunkTimeoutMs: 4000,
          onChunk: (buf) => { emitted = true; send('mp3', buf); }
        });
        return { ok: true, engine: 'edge', streamed: emitted, mossError: String(err.message || err) };
      } catch (e2) {
        return { ok: false, streamed: emitted, msg: String(e2.message || e2), mossError: String(err.message || err) };
      }
    }
  }
  try {
    await tts.synthesize(String(text || ''), String(voice || 'xiaoxiao'), {
      firstChunkTimeoutMs: 4000,
      onChunk: (buf) => { emitted = true; send('mp3', buf); }
    });
    return { ok: true, engine: 'edge', streamed: emitted };
  } catch (err) {
    return { ok: false, streamed: emitted, msg: String(err.message || err) };
  }
});
ipcMain.handle('tts:synthesize', async (_e, text, voice, moss) => {
  // 填了 MOSS 密钥+voice_id 就优先克隆音色（付费扣积分）；没填/失败自动回退自然语音
  if (moss && moss.key && moss.voiceId) {
    try {
      const r = await mossTts.synthesize(String(text || ''), moss.key, moss.voiceId);
      return { ok: true, data: r.buf.toString('base64'), mime: r.mime, engine: 'moss' };
    } catch (e) {
      // MOSS 失败不没声，落到下面自然语音；原因带回去界面提示一次
      try {
        const buf = await tts.synthesize(String(text || ''), String(voice || 'xiaoxiao'));
        return { ok: true, data: buf.toString('base64'), mime: 'audio/mpeg', engine: 'edge', mossError: String(e.message || e) };
      } catch (e2) {
        return { ok: false, msg: String(e2.message || e2), mossError: String(e.message || e) };
      }
    }
  }
  try {
    const buf = await tts.synthesize(String(text || ''), String(voice || 'xiaoxiao'));
    return { ok: true, data: buf.toString('base64'), mime: 'audio/mpeg', engine: 'edge' };
  } catch (e) {
    return { ok: false, msg: String(e.message || e) };
  }
});
