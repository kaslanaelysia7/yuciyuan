// 鱼次元后端 · 轻量持久化
//
// 设计约束：
//   ① 单进程、低并发（家里 PC，最多几十个用户），JSON 文件足够，不引数据库；
//   ② 所有写操作走「临时文件 + rename」，避免断电/被系统回收时写坏 db.json；
//   ③ 聊天记录按会话分文件，单人爆量不会拖慢整体读写。
import fs from 'node:fs';
import path from 'node:path';

export function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
  return p;
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(file, data) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

export const DEFAULT_CONFIG = {
  // 普通用户入场券：可轮换，轮换后旧码立即失效
  inviteCode: 'yueliao',
  // 超管口令：只有持有它的人才会被授予 owner 角色
  ownerCode: 'wo-shi-zhuren',
  // 单用户每日轮次与金额上限（金额按 token 估算，单位元）
  dailyTurns: 60,
  dailyCost: 0.6,
  // 全局日上限：所有普通用户合计，防止一条邀请码被转发后失控
  globalDailyCost: 8,
  // 模型设置（与桥接 config.json 的 dsh 段同义）
  model: { provider: '', model: '', reasoningEffort: '' },
  // 隐私开关：超管默认看不到别人的聊天内容
  adminCanRead: false,
};

export class Store {
  constructor(root) {
    this.root = ensureDir(root);
    this.dbFile = path.join(this.root, 'db.json');
    this.convDir = ensureDir(path.join(this.root, 'conv'));
    this.assetDir = ensureDir(path.join(this.root, 'assets'));
    this.db = readJson(this.dbFile, null) ?? {
      users: {},
      tokens: {},
      sessions: {},
      usage: {},
      config: { ...DEFAULT_CONFIG },
    };
    // 老数据补齐字段，避免读取处到处判空
    this.db.users ??= {};
    this.db.tokens ??= {};
    this.db.sessions ??= {};
    this.db.usage ??= {};
    this.db.config = { ...DEFAULT_CONFIG, ...(this.db.config ?? {}) };
    this.db.config.model = { ...DEFAULT_CONFIG.model, ...(this.db.config.model ?? {}) };
    // 写入节流：高频 save 合并成一次落盘
    this._dirty = false;
    this._timer = null;
  }

  save() {
    this._dirty = true;
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      if (!this._dirty) return;
      this._dirty = false;
      try {
        writeJsonAtomic(this.dbFile, this.db);
      } catch (e) {
        console.error('[store] 落盘失败:', e.message);
      }
    }, 300);
  }

  flush() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    this._dirty = false;
    writeJsonAtomic(this.dbFile, this.db);
  }

  /* ---------------- 用户 ---------------- */

  users() {
    return Object.values(this.db.users);
  }

  user(id) {
    return this.db.users[id] ?? null;
  }

  userByName(name) {
    const lower = String(name).toLowerCase();
    return this.users().find((u) => String(u.name).toLowerCase() === lower) ?? null;
  }

  upsertUser(user) {
    this.db.users[user.id] = user;
    this.save();
    return user;
  }

  /* ---------------- 令牌 ---------------- */

  issueToken(userId, token) {
    this.db.tokens[token] = { userId, ts: Date.now() };
    this.save();
  }

  resolveToken(token) {
    const hit = this.db.tokens[token];
    if (!hit) return null;
    return this.db.users[hit.userId] ?? null;
  }

  revokeToken(token) {
    delete this.db.tokens[token];
    this.save();
  }

  /* ---------------- 会话映射 ---------------- */

  sessionId(userId, charId) {
    return this.db.sessions[`${userId}:${charId}`] ?? null;
  }

  setSessionId(userId, charId, sessionId) {
    if (sessionId) this.db.sessions[`${userId}:${charId}`] = sessionId;
    else delete this.db.sessions[`${userId}:${charId}`];
    this.save();
  }

  /* ---------------- 用量 ---------------- */

  usageOf(userId, date = today()) {
    const day = (this.db.usage[date] ??= {});
    return (day[userId] ??= { turns: 0, cost: 0 });
  }

  addUsage(userId, cost = 0, turns = 1, date = today()) {
    const u = this.usageOf(userId, date);
    u.turns += turns;
    u.cost = Math.round((u.cost + cost) * 10000) / 10000;
    this.save();
    return u;
  }

  dayTotal(date = today()) {
    const day = this.db.usage[date] ?? {};
    return Object.values(day).reduce(
      (acc, u) => ({ turns: acc.turns + (u.turns || 0), cost: acc.cost + (u.cost || 0) }),
      { turns: 0, cost: 0 }
    );
  }

  /* ---------------- 聊天记录 ---------------- */

  _convFile(userId, charId) {
    return path.join(this.convDir, `${userId}__${charId}.json`);
  }

  messages(userId, charId) {
    return readJson(this._convFile(userId, charId), []) ?? [];
  }

  appendMessage(userId, charId, msg) {
    const list = this.messages(userId, charId);
    list.push(msg);
    // 单会话最多保留 2000 条，够翻很久，也不至于把文件撑爆
    const trimmed = list.length > 2000 ? list.slice(list.length - 2000) : list;
    writeJsonAtomic(this._convFile(userId, charId), trimmed);
    return msg;
  }

  patchMessage(userId, charId, msgId, patch) {
    const list = this.messages(userId, charId);
    const hit = list.find((m) => m.id === msgId);
    if (!hit) return null;
    Object.assign(hit, patch);
    writeJsonAtomic(this._convFile(userId, charId), list);
    return hit;
  }

  clearMessages(userId, charId) {
    writeJsonAtomic(this._convFile(userId, charId), []);
  }

  /* ---------------- 用户偏好（头像/背景/表情） ---------------- */

  prefs(userId) {
    return this.db.users[userId]?.prefs ?? { avatars: {}, bg: { kind: 'preset', id: 'deep' }, stickers: null };
  }

  setPrefs(userId, prefs) {
    const u = this.db.users[userId];
    if (!u) return null;
    u.prefs = { ...(u.prefs ?? {}), ...prefs };
    this.save();
    return u.prefs;
  }
}

export function today(d = new Date()) {
  const tz = new Date(d.getTime() + 8 * 3600 * 1000);
  return tz.toISOString().slice(0, 10);
}
