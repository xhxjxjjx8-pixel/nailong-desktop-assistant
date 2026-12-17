// 小补丁更新：补丁包只有程序代码（几百KB），不含 Electron 运行时。
// 补丁包格式：patch.json {version} + app/ 下的程序文件。
// 应用流程：解压到临时目录 -> 校验 -> 备份旧代码 -> 覆盖 -> 调用方重启。失败回滚。
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

// 最小 zip 读取（只支持 store/deflate，够补丁包用，不加依赖）
function unzipTo(buf, destDir) {
  // 找 End of Central Directory
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 66000; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的补丁包（zip 损坏）');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const files = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error('补丁包目录损坏');
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    off += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;
    // 防路径穿越
    const rel = path.normalize(name);
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('补丁包路径不合法：' + name);
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const comp = buf.subarray(dataStart, dataStart + compSize);
    let data;
    if (method === 0) data = Buffer.from(comp);
    else if (method === 8) data = zlib.inflateRawSync(comp);
    else throw new Error('补丁包压缩方式不支持');
    const out = path.join(destDir, rel);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, data);
    files.push(rel);
  }
  return files;
}

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

// appDir: 当前程序代码目录（resources/app）；patchZip: 补丁包路径；workDir: 临时/备份放哪
function applyPatch(appDir, patchZip, workDir) {
  const tmp = path.join(workDir, 'patch-tmp');
  const backup = path.join(workDir, 'patch-backup');
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  const files = unzipTo(fs.readFileSync(patchZip), tmp);
  // 校验：必须有 patch.json 和 app/main.js、app/package.json
  let meta;
  try { meta = JSON.parse(fs.readFileSync(path.join(tmp, 'patch.json'), 'utf8')); }
  catch (e) { throw new Error('不是奶龙补丁包（缺 patch.json）'); }
  for (const need of ['main.js', 'package.json', path.join('renderer', 'index.html')]) {
    if (!fs.existsSync(path.join(tmp, 'app', need))) throw new Error('补丁包不完整（缺 app/' + need + '）');
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(tmp, 'app', 'package.json'), 'utf8'));
  // 备份旧代码，再覆盖；覆盖失败回滚
  fs.rmSync(backup, { recursive: true, force: true });
  copyDir(appDir, backup);
  try {
    copyDir(path.join(tmp, 'app'), appDir);
  } catch (e) {
    copyDir(backup, appDir);
    throw new Error('覆盖失败，已回滚旧版：' + e.message);
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  return { version: meta.version || pkg.version, files: files.length };
}


// ---------- 自动更新（固定网址） ----------
// 固定地址：用户 GitHub 公开仓库，只放程序代码，没有任何密钥/私人信息。
const crypto = require('crypto');
const https = require('https');
const http = require('http');
// 多镜像：jsDelivr 优先（国内网络通常能连），raw 备用；逐个试，一个连不上换下一个。
const UPDATE_BASES = [
  'https://cdn.jsdelivr.net/gh/xhxjxjjx8-pixel/nailong-desktop-assistant@main/',
  'https://raw.githubusercontent.com/xhxjxjjx8-pixel/nailong-desktop-assistant/main/'
];
const UPDATE_BASE = UPDATE_BASES[0];
const VERSION_URL = UPDATE_BASE + 'version.json';
function basesOf(baseUrl) { // 测试可注入单个/多个地址
  const list = !baseUrl ? UPDATE_BASES : (Array.isArray(baseUrl) ? baseUrl : [baseUrl]);
  return list.map(b => b.endsWith('/') ? b : b + '/');
}

function compareVersion(a, b) { // a>b 返回1，a<b -1，相等0
  const pa = String(a).split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) { if ((pa[i]||0) !== (pb[i]||0)) return (pa[i]||0) > (pb[i]||0) ? 1 : -1; }
  return 0;
}
function fetchBuf(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('http://') ? http : https;
    const req = lib.get(url, { headers: { 'User-Agent': 'nailong-desktop-assistant' } }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume(); return fetchBuf(res.headers.location, timeoutMs).then(resolve, reject);
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('下载失败 HTTP ' + res.statusCode)); }
      const chunks = []; let size = 0;
      res.on('data', c => { size += c.length; if (size > 5 * 1024 * 1024) { req.destroy(); reject(new Error('更新文件太大')); } else chunks.push(c); });
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs || 15000, () => { req.destroy(); reject(new Error('连更新网址超时')); });
    req.on('error', reject);
  });
}
// 检查有没有新版。baseUrl 可注入（测试用），默认固定网址。
async function checkForUpdate(currentVersion, baseUrl) {
  // 每个源都试，取版本号最高的（jsDelivr 有缓存可能旧，raw 连不上时靠它兜底）
  let best = null, lastErr;
  for (const base of basesOf(baseUrl)) {
    try {
      const buf = await fetchBuf(base + 'version.json?t=' + Date.now(), 10000);
      const meta = JSON.parse(buf.toString('utf8'));
      if (!meta.version || !Array.isArray(meta.files)) throw new Error('更新信息格式不对');
      if (!best || compareVersion(meta.version, best.meta.version) > 0) best = { meta, base };
    } catch (e) { lastErr = e; }
  }
  if (!best) throw lastErr || new Error('更新网址连不上');
  return { meta: best.meta, base: best.base, hasUpdate: compareVersion(best.meta.version, currentVersion) > 0 };
}
// 下载新版代码文件、逐个校验 sha256、备份旧代码、覆盖；任何一步失败不改/回滚。
async function downloadAndApply(currentVersion, appDir, workDir, baseUrl, onStatus) {
  const bases = basesOf(baseUrl);
  const { meta, hasUpdate, base: firstBase } = await checkForUpdate(currentVersion, bases);
  // 下载文件时先用查版本成功的源，失败再逐个换其他源
  const ordered = [firstBase, ...bases.filter(b => b !== firstBase)];
  if (!hasUpdate) return { updated: false, version: currentVersion, msg: '已经是最新版 v' + currentVersion };
  if (onStatus) onStatus('发现新版 v' + meta.version + '，正在自动下载…');
  const tmp = path.join(workDir, 'auto-update-tmp');
  const backup = path.join(workDir, 'patch-backup');
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  try {
    for (const f of meta.files) {
      const rel = path.normalize(String(f.path || ''));
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('更新文件路径不合法：' + f.path);
      let data, lastErr;
      for (const base of ordered) {
        try { data = await fetchBuf(base + 'app/' + rel.split(path.sep).join('/') + '?t=' + Date.now(), 10000); break; }
        catch (e) { lastErr = e; }
      }
      if (!data) throw lastErr || new Error('更新文件下载失败：' + rel);
      const sha = crypto.createHash('sha256').update(data).digest('hex');
      if (f.sha256 && sha !== f.sha256) throw new Error('更新文件校验不过：' + rel);
      const out = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, data);
    }
    for (const need of ['main.js', 'package.json', path.join('renderer', 'index.html')]) {
      if (!fs.existsSync(path.join(tmp, need))) throw new Error('新版不完整（缺 ' + need + '）');
    }
    const pkg = JSON.parse(fs.readFileSync(path.join(tmp, 'package.json'), 'utf8'));
    if (compareVersion(pkg.version, currentVersion) <= 0) throw new Error('新版版本号不对');
    fs.rmSync(backup, { recursive: true, force: true });
    copyDir(appDir, backup);
    try { copyDir(tmp, appDir); }
    catch (e) { copyDir(backup, appDir); throw new Error('覆盖失败，已回滚旧版：' + e.message); }
    fs.rmSync(tmp, { recursive: true, force: true });
    return { updated: true, version: meta.version, msg: '已自动更新到 v' + meta.version + '，正在重启' };
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
}
module.exports = { applyPatch, unzipTo, compareVersion, checkForUpdate, downloadAndApply, UPDATE_BASE, UPDATE_BASES, VERSION_URL };
