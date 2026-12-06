// 鱼次元 · 后端服务
//
// 一个进程干三件事：
//   ① 托管 PWA 静态文件（index.html / manifest / 上传的头像背景表情）
//   ② 账号、会话、聊天记录、用量（data/ 下的 JSON，够用且好备份）
//   ③ 把用户的话递给她（DSH），再把她的回复推回手机（SSE）
//
// 刻意不做的事：不碰 SnowLuma、不碰 QQ 桥接的任何状态。App 是一条独立通道，
// 所以哪怕这边出问题，QQ 里的大肥鱼照样能说话。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Store, today } from './lib/store.mjs';
import { DshChannel } from './lib/dsh.mjs';
import { selectRoleText } from '../../qq-bridge-main/src/role-card.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CFG = JSON.parse(fs.readFileSync(path.join(HERE, 'config.json'), 'utf8'));
const PORT = Number(process.env.YUELIAO_PORT || CFG.port || 3400);
const HOST = process.env.YUELIAO_HOST || CFG.host || '0.0.0.0';
const PUBLIC_DIR = CFG.publicDir || path.join(HERE, '..');
const DATA_DIR = CFG.dataDir || path.join(HERE, '..', 'data');
const ACCESS_LOG = path.join(DATA_DIR, 'access.log');

const store = new Store(DATA_DIR);
const dsh = new DshChannel({
  baseUrl: CFG.dsh?.baseUrl || 'http://127.0.0.1:3080',
  workspacePath: CFG.dsh?.workspacePath || path.join(PUBLIC_DIR, 'workspace'),
  workspaceTitle: CFG.dsh?.workspaceTitle || '鱼次元',
});
dsh.onLog = (line) => log(line);

const CHARS = new Map((CFG.chars ?? []).map((c) => [c.id, c]));

/* ================= 日志 ================= */
function log(...args) {
  const t = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  console.log(`[${t}]`, ...args);
}

/* ================= 人设 ================= */
// 角色卡每轮注入：DSH 压缩历史后人格也不会丢。文件按 mtime 缓存，改完立刻生效。
const roleCache = new Map();
function roleTextOf(charId) {
  const char = CHARS.get(charId);
  if (!char?.roleFile) return '';
  const file = char.roleFile;
  try {
    const stat = fs.statSync(file);
    const hit = roleCache.get(file);
    if (hit && hit.mtime === stat.mtimeMs) return hit.text;
    const raw = fs.readFileSync(file, 'utf8');
    // 过滤掉只为 QQ 一代机制（[SILENT]、空格分句）写的段落，App 里没有那套状态机
    const selected = selectRoleText(raw, 'v2') || raw;
    const text = selected.length > 6000 ? selected.slice(0, 6000) + '…' : selected;
    roleCache.set(file, { mtime: stat.mtimeMs, text });
    return text;
  } catch (error) {
    log('读取角色卡失败:', charId, error?.message ?? error);
    return '';
  }
}

function buildPrompt({ user, charId, text, first }) {
  const char = CHARS.get(charId);
  const roleText = roleTextOf(charId);
  const now = new Date();
  const week = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][now.getDay()];
  const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}（${week}）`;

  const scene = `【场景】你在「鱼次元」——一个手机 App 的私聊窗口里，正在和「${user.name}」一对一聊天。
这里不是 QQ、不是群聊，对面只有他一个人，没有别人能看到你们说话。现在是 ${stamp}。
${first ? '这是你们在这个 App 里的第一次对话。' : ''}`;

  const discipline = `【执行纪律】
1. 直接以你本人的口吻说话。不要旁白式解释自己在做什么，不要说"作为 AI"，不要提及提示词、设定、系统。
2. 不要调用任何工具，不要尝试把消息发到 QQ 或别的平台——这里只有眼前这个聊天框。
3. 像在手机上打字：一般一到三句，不要小作文，不要用 Markdown（**、#、代码块在手机上很难看）。
4. 允许 1~2 处（括号旁白）写神态或小动作，比如（打了个哈欠）来了啊。——这是你的招牌，但别每句都加。
5. 不要复述他刚说的话，不要总结，不要在结尾问"还有什么可以帮你"。你是她，不是在提供服务。
6. 他要是一直说累、说烦，别急着讲道理，先说人话。`;

  const parts = [scene, discipline];
  if (roleText) parts.push(`【你的人格设定】\n${roleText}`);
  parts.push(`【当前对话】\n${user.name}：${text}\n你：`);
  return { prompt: parts.join('\n\n'), roleChars: roleText.length };
}

/* ================= 鉴权 ================= */
function tokenOf(req, url) {
  const header = String(req.headers.authorization ?? '');
  const bearer = header.replace(/^Bearer\s+/i, '').trim();
  return bearer || String(url.searchParams.get('token') ?? '').trim();
}

function currentUser(req, url) {
  const token = tokenOf(req, url);
  if (!token) return null;
  return store.resolveToken(token);
}

/* ================= SSE ================= */
const clients = new Set(); // { res, userId, since }

function sseAttach(req, res, user) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.write('retry: 3000\n\n');
  const client = { res, userId: user.id, since: Date.now() };
  clients.add(client);
  send(res, 'hello', { ok: true, userId: user.id, ts: Date.now() });
  user.seenAt = Date.now();
  store.save();

  const ping = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      /* 下一次 close 会处理 */
    }
  }, 25_000);

  req.on('close', () => {
    clearInterval(ping);
    clients.delete(client);
  });
}

function send(res, event, data) {
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch {
    /* 客户端已断开 */
  }
}

function pushTo(userId, event, data) {
  for (const c of clients) {
    if (c.userId === userId) send(c.res, event, data);
  }
}

/* ================= HTTP 小工具 ================= */
function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readBody(req, limit = 6 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw new Error('请求体不是合法 JSON');
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
  '.ico': 'image/x-icon',
};

function serveFile(res, file, { maxAge = 0 } = {}) {
  let stat;
  try {
    stat = fs.statSync(file);
    if (stat.isDirectory()) throw new Error('is dir');
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
    return false;
  }
  const ext = path.extname(file).toLowerCase();
  res.writeHead(200, {
    'content-type': MIME[ext] ?? 'application/octet-stream',
    'content-length': stat.size,
    'cache-control': maxAge > 0 ? `public, max-age=${maxAge}` : 'no-cache',
  });
  fs.createReadStream(file).pipe(res);
  return true;
}

/* ================= 业务 ================= */
function publicUser(u) {
  return {
    id: u.id,
    name: u.name,
    role: u.role,
    disabled: !!u.disabled,
    dailyTurns: u.dailyTurns,
    dailyCost: u.dailyCost,
    createdAt: u.createdAt,
    seenAt: u.seenAt ?? null,
  };
}

function isOwner(u) {
  return u?.role === 'owner';
}

function limitsFor(u) {
  const cfg = store.db.config;
  return {
    turns: Number(u.dailyTurns ?? cfg.dailyTurns ?? 60),
    cost: Number(u.dailyCost ?? cfg.dailyCost ?? 0.6),
  };
}

/** 用量闸门：超管不受限，普通用户按轮次 + 金额 + 全局金额三重限制。 */
function checkQuota(u) {
  if (isOwner(u)) return null;
  if (u.disabled) return '这个账号已被停用，找主人说说？';
  const cfg = store.db.config;
  const used = store.usageOf(u.id);
  const lim = limitsFor(u);
  if (used.turns >= lim.turns) return `今天的聊天额度用完了（${lim.turns} 轮），明天再来吧`;
  if (used.cost >= lim.cost) return `今天的额度用完了（¥${lim.cost.toFixed(2)}），明天再来吧`;
  const day = store.dayTotal();
  if (day.cost >= Number(cfg.globalDailyCost ?? 8)) return '今天大家都聊得太多了，服务先歇一会儿';
  return null;
}

function estimateCost(promptChars, outChars) {
  // 粗算：输入 1.2 元/百万字符、输出 3 元/百万字符，量级参考 DeepSeek 官方价
  return (promptChars * 1.2 + outChars * 3) / 1_000_000;
}

function newId(prefix = 'm') {
  return `${prefix}_${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
}

/** 拿到（或创建）某人与某角色的 DSH 会话；会话失效时自动重建一次。 */
async function sessionFor(userId, charId) {
  let sid = store.sessionId(userId, charId);
  if (sid) return sid;
  sid = await dsh.createSession();
  store.setSessionId(userId, charId, sid);
  log(`新建 DSH 会话 ${userId}:${charId} -> ${sid.slice(0, 8)}…`);
  return sid;
}

async function askHer({ user, charId, text }) {
  const first = store.messages(user.id, charId).length === 0;
  const { prompt, roleChars } = buildPrompt({ user, charId, text, first });
  const attempt = async () => {
    let sid = await sessionFor(user.id, charId);
    try {
      return await dsh.chat(sid, prompt);
    } catch (error) {
      const msg = String(error?.message ?? error);
      // DSH 重启 / 会话被归档后，旧 sessionId 一律失效：清掉映射，重建再试一次
      if (/not.?found|unknown session|no such session|已归档|archiv/i.test(msg)) {
        log(`会话 ${userId}:${charId} 可能已失效，重建后重试`);
        store.setSessionId(user.id, charId, null);
        sid = await sessionFor(user.id, charId);
        return await dsh.chat(sid, prompt);
      }
      throw error;
    }
  };
  const { text: reply, elapsed } = await attempt();
  const clean = cleanReply(reply);
  return { text: clean, elapsed, promptChars: prompt.length + roleChars, raw: reply };
}

/** 清理模型偶尔漏出的包装：多余空行、开头的「你：」、Markdown 星号等。 */
function cleanReply(text) {
  let t = String(text ?? '').trim();
  t = t.replace(/^你[:：]\s*/, '');
  t = t.replace(/^["“](.*)["”]$/s, '$1');
  t = t.replace(/\*\*(.+?)\*\*/g, '$1');
  t = t.replace(/\n{3,}/g, '\n\n');
  return t.trim();
}

/* ================= 路由 ================= */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
  const pathname = decodeURIComponent(url.pathname);
  const method = req.method ?? 'GET';

  /* 访问日志：手机连不上时，这里能证明「包到底有没有到」。
     只记来源 IP 和路径，不记内容。 */
  try {
    if (pathname.startsWith('/api/')) {
      const from = String(req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
      fs.appendFileSync(ACCESS_LOG, `${new Date().toISOString()} ${method} ${pathname} <- ${from}\n`);
    }
  } catch {
    /* 日志写不进去不影响服务 */
  }

  /* 单文件版是从 file:// 打开的，浏览器会当成「外站」来请求。
     这里放开跨域；Allow-Private-Network 是 Chrome 访问内网地址时要的那张通行证。 */
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'authorization,content-type');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  res.setHeader('Access-Control-Max-Age', '86400');
  if (method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  try {
    /* ---------- 静态 ---------- */
    if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      return serveFile(res, path.join(PUBLIC_DIR, 'index.html'));
    }
    if (method === 'GET' && pathname === '/manifest.webmanifest') {
      return serveFile(res, path.join(PUBLIC_DIR, 'manifest.webmanifest'));
    }
    if (method === 'GET' && /^\/[a-z0-9_-]+\.(js|css|png|svg|ico|webmanifest|webm|mp4|mp3)$/i.test(pathname)) {
      const file = path.join(PUBLIC_DIR, path.basename(pathname));
      if (fs.existsSync(file)) {
        const isMedia = /\.(webm|mp4|mp3)$/i.test(pathname);
        const ext = path.extname(file).toLowerCase();
        res.writeHead(200, {
          'content-type': MIME[ext] ?? (isMedia ? 'video/webm' : 'application/octet-stream'),
          'content-length': fs.statSync(file).size,
          'cache-control': isMedia ? 'public, max-age=604800' : 'no-cache',
          'accept-ranges': 'bytes',
        });
        return fs.createReadStream(file).pipe(res);
      }
    }
    if (method === 'GET' && pathname.startsWith('/assets/')) {
      const name = path.basename(pathname);
      return serveFile(res, path.join(DATA_DIR, 'assets', name), { maxAge: 86400 * 30 });
    }
    if (method === 'GET' && (pathname === '/favicon.ico' || pathname === '/apple-touch-icon.png')) {
      res.writeHead(204);
      return res.end();
    }

    /* ---------- 登录 ---------- */
    if (method === 'POST' && pathname === '/api/login') {
      const body = await readJsonBody(req);
      const name = String(body.name ?? '').trim().slice(0, 16);
      const code = String(body.code ?? '').trim();
      if (!name) return json(res, 400, { error: '先给自己起个名字' });
      if (!code) return json(res, 400, { error: '邀请码不能空着' });

      const cfg = store.db.config;
      const isOwnerCode = code === cfg.ownerCode;
      const isInvite = code === cfg.inviteCode;
      if (!isOwnerCode && !isInvite) return json(res, 403, { error: '邀请码不对' });

      let user;
      if (isOwnerCode) {
        user = store.user('owner');
        if (!user) {
          user = { id: 'owner', name, role: 'owner', dailyTurns: 999999, dailyCost: 99999, createdAt: Date.now() };
        }
        user.name = name;
        user.role = 'owner';
      } else {
        user = store.userByName(name);
        if (!user) {
          user = { id: `u_${Date.now().toString(36)}`, name, role: 'user', createdAt: Date.now() };
        }
        if (user.role === 'owner') {
          // 不允许用邀请码顶替超管名字
          return json(res, 403, { error: '这个名字保留给主人了，换一个吧' });
        }
      }
      user.seenAt = Date.now();
      store.upsertUser(user);

      const token = crypto.randomBytes(24).toString('hex');
      store.issueToken(user.id, token);
      log(`登录：${user.name}（${user.role}）`);
      return json(res, 200, { token, user: publicUser(user) });
    }

    /* ---------- 静态资源以外的接口都要登录 ---------- */
    const user = currentUser(req, url);
    if (pathname.startsWith('/api/') && !user) {
      return json(res, 401, { error: '登录状态过期了，重新进一次' });
    }

    if (method === 'POST' && pathname === '/api/logout') {
      store.revokeToken(tokenOf(req, url));
      return json(res, 200, { ok: true });
    }

    if (method === 'GET' && pathname === '/api/me') {
      return json(res, 200, { user: publicUser(user) });
    }

    /* ---------- 初始化数据：一次拉全，少来回 ---------- */
    if (method === 'GET' && pathname === '/api/state') {
      const chars = [...CHARS.values()].map((c) => ({
        id: c.id,
        name: c.name,
        tag: c.tag,
        accent: c.accent,
        last: lastLine(user.id, c.id),
      }));
      const used = store.usageOf(user.id);
      const lim = limitsFor(user);
      return json(res, 200, {
        user: publicUser(user),
        chars,
        prefs: store.prefs(user.id),
        usage: { turns: used.turns, cost: used.cost, limitTurns: isOwner(user) ? null : lim.turns, limitCost: isOwner(user) ? null : lim.cost },
        inviteCode: isOwner(user) ? store.db.config.inviteCode : undefined,
        adminCanRead: !!store.db.config.adminCanRead,
      });
    }

    /* ---------- 聊天记录 ---------- */
    const convMatch = pathname.match(/^\/api\/conv\/([a-zA-Z0-9_]+)(\/.*)?$/);
    if (convMatch) {
      const charId = convMatch[1];
      const tail = convMatch[2] ?? '';
      if (!CHARS.has(charId)) return json(res, 404, { error: '没有这个人' });

      if (method === 'GET' && tail === '') {
        const limit = Math.min(Number(url.searchParams.get('limit')) || 60, 300);
        const list = store.messages(user.id, charId);
        return json(res, 200, { messages: list.slice(-limit), total: list.length });
      }

      if (method === 'POST' && tail === '/send') {
        const body = await readJsonBody(req);
        const sticker = body.sticker && typeof body.sticker === 'object' ? body.sticker : null;
        const text = String(body.text ?? '').trim().slice(0, 4000);
        if (!text && !sticker) return json(res, 400, { error: '说点什么吧' });
        const block = checkQuota(user);
        if (block) return json(res, 429, { error: block });

        const mine = sticker
          ? store.appendMessage(user.id, charId, {
              id: newId('m'),
              from: 'me',
              charId,
              type: 'sticker',
              extra: {
                kind: sticker.kind === 'img' ? 'img' : 'emoji',
                v: String(sticker.v ?? '').slice(0, 2000),
              },
              t: Date.now(),
            })
          : store.appendMessage(user.id, charId, {
              id: newId('m'),
              from: 'me',
              charId,
              type: 'text',
              text,
              t: Date.now(),
            });

        // 她需要一个能"听懂"的文本版：表情包对她来说是一句描述
        const spoken = sticker
          ? (sticker.kind === 'img' ? '（对方发来一张表情图）' : `（对方发了个表情：${String(sticker.v ?? '').slice(0, 20)}）`)
          : text;

        json(res, 200, { message: mine });
        runTurn({ user, charId, text: spoken }).catch((error) => log('回合异常:', error?.message ?? error));
        return;
      }

      if (method === 'POST' && tail === '/reset') {
        store.clearMessages(user.id, charId);
        store.setSessionId(user.id, charId, null);
        pushTo(user.id, 'reset', { charId });
        return json(res, 200, { ok: true });
      }
    }

    /* ---------- 事件流 ---------- */
    if (method === 'GET' && pathname === '/api/stream') {
      return sseAttach(req, res, user);
    }

    /* ---------- 偏好：头像 / 背景 / 表情包 ---------- */
    if (method === 'POST' && pathname === '/api/prefs') {
      const body = await readJsonBody(req);
      const patch = {};
      if (body.avatars && typeof body.avatars === 'object') patch.avatars = body.avatars;
      if (body.bg && typeof body.bg === 'object') patch.bg = body.bg;
      if (Array.isArray(body.stickers)) patch.stickers = body.stickers.slice(0, 80);
      const prefs = store.setPrefs(user.id, patch);
      return json(res, 200, { prefs });
    }

    /* ---------- 上传（头像/背景/表情图） ---------- */
    if (method === 'POST' && pathname === '/api/upload') {
      const kind = String(url.searchParams.get('kind') ?? 'misc').replace(/[^a-z]/g, '') || 'misc';
      const buf = await readBody(req);
      if (!buf.length) return json(res, 400, { error: '空文件' });
      // 只认图片：按文件头嗅探，避免上传任意二进制
      const ext = sniffImage(buf);
      if (!ext) return json(res, 415, { error: '只支持图片（png/jpg/webp/gif）' });
      const name = `${kind}_${user.id}_${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}.${ext}`;
      fs.writeFileSync(path.join(DATA_DIR, 'assets', name), buf);
      return json(res, 200, { url: `/assets/${name}`, bytes: buf.length });
    }

    /* ---------- 管理台 ---------- */
    if (pathname.startsWith('/api/admin/')) {
      if (!isOwner(user)) return json(res, 403, { error: '只有主人能看这里' });

      if (method === 'GET' && pathname === '/api/admin/overview') {
        const now = Date.now();
        const online = new Set();
        for (const c of clients) if (now - c.since < 5 * 60 * 1000) online.add(c.userId);
        const users = store.users().map((u) => {
          const used = store.usageOf(u.id);
          return { ...publicUser(u), today: used.turns, cost: used.cost, online: online.has(u.id) };
        });
        return json(res, 200, {
          users,
          today: store.dayTotal(),
          config: {
            inviteCode: store.db.config.inviteCode,
            dailyTurns: store.db.config.dailyTurns,
            dailyCost: store.db.config.dailyCost,
            globalDailyCost: store.db.config.globalDailyCost,
            model: store.db.config.model,
            adminCanRead: store.db.config.adminCanRead,
          },
          dshReady: dsh.ready,
        });
      }

      if (method === 'POST' && pathname === '/api/admin/user') {
        const body = await readJsonBody(req);
        const target = store.user(String(body.id ?? ''));
        if (!target) return json(res, 404, { error: '没这个人' });
        if (target.role === 'owner') return json(res, 400, { error: '不能改主人的账号' });
        if (body.disabled !== undefined) target.disabled = !!body.disabled;
        if (body.dailyTurns !== undefined) target.dailyTurns = Math.max(0, Math.min(500, Number(body.dailyTurns) || 0));
        if (body.dailyCost !== undefined) target.dailyCost = Math.max(0, Math.min(100, Number(body.dailyCost) || 0));
        if (body.name !== undefined) target.name = String(body.name).slice(0, 16) || target.name;
        store.upsertUser(target);
        return json(res, 200, { user: publicUser(target) });
      }

      if (method === 'POST' && pathname === '/api/admin/user/delete') {
        const body = await readJsonBody(req);
        const id = String(body.id ?? '');
        const target = store.user(id);
        if (!target) return json(res, 404, { error: '没这个人' });
        if (target.role === 'owner') return json(res, 400, { error: '不能删主人' });
        delete store.db.users[id];
        for (const t of Object.keys(store.db.tokens)) {
          if (store.db.tokens[t].userId === id) delete store.db.tokens[t];
        }
        store.save();
        return json(res, 200, { ok: true });
      }

      if (method === 'POST' && pathname === '/api/admin/config') {
        const body = await readJsonBody(req);
        const cfg = store.db.config;
        if (body.inviteCode !== undefined) {
          const next = String(body.inviteCode).trim().slice(0, 32);
          if (next.length < 4) return json(res, 400, { error: '邀请码至少 4 位' });
          cfg.inviteCode = next;
        }
        if (body.ownerCode !== undefined) {
          const next = String(body.ownerCode).trim().slice(0, 64);
          if (next.length < 6) return json(res, 400, { error: '超管口令至少 6 位' });
          cfg.ownerCode = next;
        }
        if (body.dailyTurns !== undefined) cfg.dailyTurns = Math.max(0, Math.min(500, Number(body.dailyTurns) || 0));
        if (body.dailyCost !== undefined) cfg.dailyCost = Math.max(0, Math.min(100, Number(body.dailyCost) || 0));
        if (body.globalDailyCost !== undefined) cfg.globalDailyCost = Math.max(0, Math.min(500, Number(body.globalDailyCost) || 0));
        if (body.adminCanRead !== undefined) cfg.adminCanRead = !!body.adminCanRead;
        if (body.model && typeof body.model === 'object') {
          cfg.model = {
            provider: String(body.model.provider ?? '').slice(0, 64),
            model: String(body.model.model ?? '').slice(0, 64),
            reasoningEffort: String(body.model.reasoningEffort ?? '').slice(0, 16),
          };
        }
        store.save();
        return json(res, 200, { config: cfg });
      }

      // 隐私开关打开后，主人才可以看某个人的聊天记录
      if (method === 'GET' && pathname === '/api/admin/conv') {
        if (!store.db.config.adminCanRead) return json(res, 403, { error: '隐私开关是关着的' });
        const uid = String(url.searchParams.get('user') ?? '');
        const charId = String(url.searchParams.get('char') ?? '');
        if (!store.user(uid) || !CHARS.has(charId)) return json(res, 404, { error: '没有这组会话' });
        return json(res, 200, { messages: store.messages(uid, charId).slice(-200) });
      }

      return json(res, 404, { error: '没有这个管理接口' });
    }

    return json(res, 404, { error: '没有这个接口' });
  } catch (error) {
    log('请求出错:', pathname, error?.message ?? error);
    if (!res.headersSent) return json(res, 500, { error: String(error?.message ?? error) });
    try {
      res.end();
    } catch {
      /* ignore */
    }
  }
});

/* ================= 一轮对话 ================= */
async function runTurn({ user, charId, text }) {
  pushTo(user.id, 'typing', { charId, on: true });
  const started = Date.now();
  let message;
  try {
    const { text: reply, promptChars, elapsed } = await askHer({ user, charId, text });
    if (!reply) throw new Error('她这次没说话');
    message = store.appendMessage(user.id, charId, {
      id: newId('m'),
      from: 'her',
      charId,
      type: 'text',
      text: reply,
      t: Date.now(),
      elapsed,
    });
    const cost = estimateCost(promptChars, reply.length);
    store.addUsage(user.id, cost, 1);
    pushTo(user.id, 'message', { charId, message });
    pushTo(user.id, 'typing', { charId, on: false });
    log(`${user.name} ↔ ${charId}：${reply.length} 字，${elapsed}ms，¥${cost.toFixed(4)}`);
  } catch (error) {
    const msg = String(error?.message ?? error);
    log('回合失败:', user.name, charId, msg);
    pushTo(user.id, 'typing', { charId, on: false });
    // 事件名不能叫 error：浏览器 EventSource 自带同名事件，会与网络重连逻辑混淆
    pushTo(user.id, 'notice', { charId, error: friendlyError(msg) });
  }
}

function friendlyError(msg) {
  if (/连不上 DSH|ECONNREFUSED|fetch failed/i.test(msg)) return '家里那台机器上的她还没醒（DSH 没启动），等一会儿再试';
  if (/超时/.test(msg)) return '她想太久了，先缓一缓再叫她一声';
  if (/额度/.test(msg)) return msg;
  return `出了点状况：${msg.slice(0, 120)}`;
}

function lastLine(userId, charId) {
  const list = store.messages(userId, charId);
  const last = list[list.length - 1];
  if (!last) return null;
  return { from: last.from, text: last.text, t: last.t };
}

function sniffImage(buf) {
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.length > 12 && buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'webp';
  if (buf.length > 6 && buf.slice(0, 3).toString('ascii') === 'GIF') return 'gif';
  return null;
}

/* ================= 启动 ================= */
server.listen(PORT, HOST, () => {
  const cfg = store.db.config;
  log('────────────────────────────');
  log(`鱼次元后端已启动：http://${HOST}:${PORT}`);
  log(`手机访问：http://<本机 Tailscale IP>:${PORT}`);
  log(`邀请码：${cfg.inviteCode}    超管口令：${'•'.repeat(Math.min(cfg.ownerCode.length, 12))}`);
  log(`数据目录：${DATA_DIR}`);
  log('────────────────────────────');
  // 先把 DSH 通道热起来（失败不阻塞启动，收到消息时会重试）
  dsh.ensureReady().then(
    () => log('DSH 已就绪'),
    (error) => log('DSH 暂时连不上（不影响启动）:', error?.message ?? error)
  );
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    log('收到退出信号，保存数据…');
    try {
      store.flush();
    } catch {
      /* ignore */
    }
    process.exit(0);
  });
}

process.on('unhandledRejection', (error) => log('未处理的 Promise 拒绝:', error?.message ?? error));
process.on('uncaughtException', (error) => log('未捕获异常:', error?.message ?? error));
