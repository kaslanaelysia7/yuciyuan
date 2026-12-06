/* 鱼次元 · 前端逻辑
 *
 * 与后端的分工：
 *   · 聊天记录、账号、用量、头像背景表情 —— 全在后端（人可以在多台设备上接着聊）
 *   · 这里只做渲染和交互；本地只留一个登录令牌
 */
/* 版本号只在这里改一处：设置页右上角、反馈里带的版本都读它 */
const APP_VER = 'v2.8.1';
window.APP_VER = APP_VER;

const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);

/* ================= 本地存储 =================
 *
 * 落盘的永远是密文。值的加解密交给壳里的 Android Keystore：
 * 密钥是设备安全区里一把不可导出的 AES-256，文件拷走也只有 base64。
 * 键名不加密（要能按名字读），内容加密。
 *
 * 网页版没有壳、拿不到 Keystore，自动退回明文——浏览器里本来也没有更强的手段，
 * 而且网页版本就不在「上架合规」的范围内。
 *
 * 老数据是明文：第一次读到就顺手补一份密文回去，不需要单独的迁移步骤。
 */
const ZY_ENC = 'ZY1:';
const zyCache = new Map();

function zySeal(plain) {
  try { return window.ZyStore ? String(window.ZyStore.seal(plain) || '') : ''; } catch { return ''; }
}
function zyUnseal(b64) {
  try { return window.ZyStore ? window.ZyStore.unseal(b64) : null; } catch { return null; }
}

/* 有些手机浏览器打开本地文件时会禁用 localStorage，直接用它会让整个脚本报错中断。
   所以统一包一层：读不到就当没有，写不进就算了。 */
function safeGet(key) {
  let raw;
  try { raw = localStorage.getItem(key); } catch { return ''; }
  if (raw == null || raw === '') return '';
  if (raw.startsWith(ZY_ENC)) {
    if (zyCache.has(key)) return zyCache.get(key);
    const plain = zyUnseal(raw.slice(ZY_ENC.length));
    /* 解不开 = 这把密钥不在本机（换签名重装 / 从备份恢复）。当作没有这份数据，
       别把密文当明文丢给上层渲染。 */
    if (plain == null) return '';
    zyCache.set(key, plain);
    return plain;
  }
  /* 明文（老版本留下的，或网页版）：先读出来用，能加密就补一份回去 */
  if (window.ZyStore) {
    const enc = zySeal(raw);
    if (enc) { try { localStorage.setItem(key, ZY_ENC + enc); } catch { /* 配额满了就先留着明文 */ } }
  }
  zyCache.set(key, raw);
  return raw;
}
function safeSet(key, value) {
  const v = value == null ? '' : String(value);
  zyCache.set(key, v);
  if (window.ZyStore) {
    const enc = zySeal(v);
    if (enc) {
      try { localStorage.setItem(key, ZY_ENC + enc); return true; } catch { /* 配额不够，走下面的明文兜底 */ }
    }
  }
  /* 加密不可用或密文塞不进配额：宁可明文，也不丢用户的记录。
     明文至少还能读回来；写失败就真的没了。 */
  try { localStorage.setItem(key, v); return true; } catch { return false; }
}
function safeDel(key) {
  zyCache.delete(key);
  try { localStorage.removeItem(key); } catch { /* 忽略 */ }
}
/* 其他脚本（打卡、反馈）也要走同一套，别各自摸 localStorage */
window.ZYS = { get: safeGet, set: safeSet, del: safeDel };

/* ================= 角色 ================= */
/* 默认只放一位伙伴（小鲸鱼）；其余伙伴由用户自己加，名字/标签/人设都存在这台手机上 */
const BASE_CHARS = {
  luo: {
    id: 'luo', name: '小鲸鱼', tag: 'DeepSeek', accent: '#5FD3C4', state: '在听你说话',
    avatar: `<img src="/char-luo.png" alt="">`,
  },
};
/* 老版本内置过的第二位伙伴。新装的人看不到；老装机继续保留，
   否则她的聊天记录会「看不见了」，等于第二次丢数据 */
const LEGACY_CHARS = {
  fish: {
    id: 'fish', name: '大肥鱼', tag: '爱莉小鲸鱼', accent: '#7FB2FF', state: '懒得动，但在',
    avatar: `<img src="/char-fish.png" alt="">`,
  },
};

/* 首页给几位伙伴：首次启动时定一次，之后不再变 */
const SOLO_KEY = 'yueliao.solo';
let soloCache = null;
function soloMode() {
  if (soloCache !== null) return soloCache;
  const v = safeGet(SOLO_KEY);
  if (v === '0' || v === '1') { soloCache = v === '1'; return soloCache; }
  /* 第一次跑这个版本：本机有痕迹就是老装机，什么都没有才是干净安装 */
  const traces = ['yueliao.chars', 'yueliao.me', 'yueliao.conv.luo', 'yueliao.conv.fish'];
  soloCache = !traces.some((k) => safeGet(k));
  safeSet(SOLO_KEY, soloCache ? '1' : '0');
  return soloCache;
}
function builtinChars() {
  return soloMode() ? BASE_CHARS : { ...BASE_CHARS, ...LEGACY_CHARS };
}
const CHARS = {};
const ACCENTS = ['#5FD3C4', '#7FB2FF', '#F2A7C3', '#E9C46A', '#9C8CF5', '#7ED9A7', '#EF9F76'];

/* 主人改过的名字、标签、人设，以及自己加的伙伴，都记在这里 */
const CHARS_KEY = 'yueliao.chars';
function charPrefs() {
  try {
    const o = JSON.parse(safeGet(CHARS_KEY) || '{}');
    return o && typeof o === 'object' ? o : {};
  } catch { return {}; }
}
function saveCharPrefs(o) { safeSet(CHARS_KEY, JSON.stringify(o)); scheduleSync(); }
function isCustomChar(id) { return !!charPrefs()[id]?.custom; }

/** 按「内置 + 本地改动 + 自己加的伙伴」重建 CHARS；删掉的伙伴不会再出现 */
function syncChars() {
  const prefs = charPrefs();
  Object.keys(CHARS).forEach((k) => { delete CHARS[k]; });

  const builtins = builtinChars();
  Object.keys(builtins).forEach((id) => {
    const p = prefs[id] || {};
    if (p.removed) return;
    CHARS[id] = { ...builtins[id] };
    if (p.name) CHARS[id].name = p.name;
    if (p.tag) CHARS[id].tag = p.tag;
  });

  Object.keys(prefs).forEach((id, i) => {
    const p = prefs[id];
    if (!p || !p.custom || p.removed) return;
    CHARS[id] = {
      id,
      name: p.name || '新伙伴',
      tag: p.tag || '',
      accent: p.accent || ACCENTS[i % ACCENTS.length],
      state: p.state || '在听你说话',
      avatar: '',
    };
  });
}

/** 人设：主人改过就用改过的，否则用内置那份 */
function personaOf(id) {
  const c = charPrefs()[id] || {};
  return c.persona || window.PERSONAS?.[id]?.roleText || '';
}

/* ---------- 记忆：她该记得的事，跟着人设一起存 ---------- */
const MEM_MAX = 60;          // 最多留 60 条，防止把上下文撑爆
const MEM_CHARS = 280;       // 单条字数上限

function memOf(id) {
  const m = charPrefs()[id]?.mem;
  return Array.isArray(m) ? m.filter((x) => typeof x === 'string' && x.trim()) : [];
}
function memSave(id, list) {
  const all = charPrefs();
  const rec = all[id] || {};
  const clean = list.map((s) => String(s).trim().slice(0, MEM_CHARS)).filter(Boolean).slice(-MEM_MAX);
  if (clean.length) rec.mem = clean; else delete rec.mem;
  all[id] = rec;
  saveCharPrefs(all);
  renderMemList(id);
  return clean;
}
function memAdd(id, text) {
  const t = String(text || '').trim();
  if (!t) return 0;
  const list = memOf(id);
  if (list.includes(t.slice(0, MEM_CHARS))) { toast('这条已经记着了'); return list.length; }
  const next = memSave(id, list.concat(t));
  return next.length;
}
function renderMemList(id) {
  const box = $('#memList');
  if (!box) return;
  const list = memOf(id);
  box.innerHTML = list.length
    ? list.map((t, i) => `
      <div class="item mem">
        <span class="k mem-t">${escapeHtml(t)}</span>
        <div class="mini-btn" data-delmem="${i}">删</div>
      </div>`).join('')
    : `<div class="item"><span class="k" style="color:var(--text-3)">还没有记忆——她对你的事一片空白</span></div>`;
  $$('#memList [data-delmem]').forEach((el) => {
    el.onclick = () => {
      const i = Number(el.dataset.delmem);
      const next = memOf(id).slice();
      next.splice(i, 1);
      memSave(id, next);
    };
  });
  const cnt = $('#memCount');
  if (cnt) cnt.textContent = list.length ? `已记 ${list.length} 条 · 上限 ${MEM_MAX} 条` : '0 条';
}

const BG_PRESETS = [
  { id: 'deep', name: '深夜', css: 'radial-gradient(120% 80% at 80% 0%, #16283A 0%, #0B1219 55%, #070B10 100%)' },
  { id: 'sea', name: '海面', css: 'radial-gradient(100% 70% at 20% 100%, #0E3F4E 0%, #0A1E2B 55%, #07121A 100%)' },
  { id: 'dusk', name: '暮紫', css: 'radial-gradient(110% 80% at 70% 10%, #2C1E40 0%, #150F22 55%, #0A0710 100%)' },
  { id: 'pine', name: '松绿', css: 'radial-gradient(110% 80% at 30% 10%, #15321F 0%, #0C1A13 55%, #060E09 100%)' },
];

const DEFAULT_STICKERS = [
  { kind: 'emoji', v: '🌙' }, { kind: 'emoji', v: '🐟' }, { kind: 'emoji', v: '💤' }, { kind: 'emoji', v: '😑' },
  { kind: 'emoji', v: '🥱' }, { kind: 'emoji', v: '🫧' }, { kind: 'emoji', v: '💔' }, { kind: 'emoji', v: '🎵' },
];

/* ================= 运行状态 ================= */
const TOKEN_KEY = 'yueliao.token';
let token = safeGet(TOKEN_KEY);
let me = null;
let state = { avatars: {}, bg: { kind: 'preset', id: 'deep' }, stickers: DEFAULT_STICKERS.slice(), balance: null };
let usage = { turns: 0, costUsd: 0, tin: 0, tout: 0, hit: 0, miss: 0, limitTurns: null, limitCost: null };
let adminData = null;
const convs = {};           // charId -> 消息数组
const loaded = {};          // charId -> 是否已拉过历史
const typingOf = {};        // charId -> 对方是否正在输入
let current = 'luo', playing = null, manageMode = false, pickTarget = null;
let prefsWarned = false;
let es = null;
let prefsTimer = null;

const views = $$('.view');

/* ================= 与服务端通信 ================= */
/* 单文件版是从 file:// 打开的，接口还在电脑上，得显式记住那个地址；
   正常从 http://电脑:3400 打开时则是同源，不需要前缀。 */
const SERVER_KEY = 'yueliao.server';
let runtimeServer = '';   // 内存里的地址，防本地存储不可用
/* 打包单文件时会被替换成当时电脑的地址，省得你在手机上现填 */
const DEFAULT_SERVER = '__DEFAULT_SERVER__';
function serverBase() {
  if (location.protocol !== 'file:') return '';
  /* 优先级：这次输入的 > 以前存下的 > 打包时写死的。
     浏览器禁掉本地存储时，至少还能靠内存里这份和默认值工作。 */
  const chosen = runtimeServer
    || safeGet(SERVER_KEY).trim()
    || (typeof DEFAULT_SERVER === 'string' && DEFAULT_SERVER.startsWith('http') ? DEFAULT_SERVER : '');
  return chosen.replace(/\/+$/, '');
}
function mediaUrl(path) {
  const base = serverBase();
  return base ? base + path : path.slice(1);
}
/* 后端存的图片是 /assets/xxx 这种绝对路径，单文件版得补上前缀才找得到 */
function assetUrl(u) {
  if (!u) return u;
  if (/^(data:|blob:|https?:)/i.test(u)) return u;
  const base = serverBase();
  return base ? base + u : u;
}

async function api(path, { method = 'GET', body, raw, signal } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  let payload;
  if (raw) {
    payload = raw;
    headers['content-type'] = raw.type || 'application/octet-stream';
  } else if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(serverBase() + path, { method, headers, body: payload, signal });
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    const base = serverBase();
    throw new Error(base
      ? `连不上 ${base} —— 电脑开着吗？手机和电脑是同一个网吗？`
      : '网络断了，等会儿再试');
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  if (!res.ok) {
    const err = new Error(data?.error || `请求失败（${res.status}）`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function setToken(next) {
  token = next || '';
  if (token) safeSet(TOKEN_KEY, token);
  else safeDel(TOKEN_KEY);
}

/* ================= 工具 ================= */
function toast(msg) {
  const el = document.createElement('div');
  el.textContent = msg;
  el.style.cssText = 'position:absolute;left:50%;bottom:96px;transform:translateX(-50%);background:rgba(20,30,40,.96);color:#fff;font-size:13px;padding:9px 16px;border-radius:12px;z-index:99;border:1px solid rgba(255,255,255,.1);box-shadow:0 8px 24px rgba(0,0,0,.5);max-width:80%;text-align:center';
  $('#app').appendChild(el);
  setTimeout(() => el.remove(), 2200);
}
function avaInner(id) {
  const custom = state.avatars[id];
  if (custom) return `<img src="${assetUrl(custom)}" alt="">`;
  const built = CHARS[id]?.avatar;
  if (built) return built;
  const ch = (CHARS[id]?.name || '?').trim().slice(0, 1) || '?';
  return `<span class="ini">${escapeHtml(ch)}</span>`;
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}
/** 把（动作）高亮成灰字旁白，其余原样 */
function fmt(text) {
  return escapeHtml(text).replace(/（[^）]{1,60}）/g, (m) => `<span class="act">${m}</span>`);
}
function clockOf(ts) {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
function dayLabel(ts) {
  const d = new Date(ts), now = new Date();
  const sameDay = (a, b) => a.toDateString() === b.toDateString();
  const yesterday = new Date(now.getTime() - 86400000);
  if (sameDay(d, now)) return `今天 ${clockOf(ts)}`;
  if (sameDay(d, yesterday)) return `昨天 ${clockOf(ts)}`;
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${clockOf(ts)}`;
}

function applyBg() {
  const app = $('#app');
  if (state.bg?.kind === 'custom' && state.bg.data) {
    app.style.setProperty('--bg-image', `linear-gradient(rgba(6,10,14,.62),rgba(6,10,14,.80)), url("${state.bg.data}")`);
  } else {
    const p = BG_PRESETS.find((x) => x.id === state.bg?.id) || BG_PRESETS[0];
    app.style.setProperty('--bg-image', p.css);
  }
  const nm = state.bg?.kind === 'custom' ? '自定义' : (BG_PRESETS.find((x) => x.id === state.bg?.id) || {}).name || '深夜';
  const el = $('#bgName'); if (el) el.textContent = nm;
  $$('.swatch').forEach((s) => {
    const hit = (state.bg?.kind === 'preset' && s.dataset.bg === state.bg.id) ||
                (state.bg?.kind === 'custom' && s.dataset.bg === 'custom');
    s.classList.toggle('sel', hit);
  });
}

/* ================= 偏好同步 ================= */
/** 头像/背景/表情存服务端，换手机也还在；本地立刻生效，上传防抖合并。 */
function savePrefs() {
  if (prefsTimer) clearTimeout(prefsTimer);
  /* Key 模式没有服务器，头像/背景/表情直接落在这台手机上 */
  if (keyMode()) {
    const ok = safeSet(LPREF_KEY, JSON.stringify({ avatars: state.avatars, bg: state.bg, stickers: state.stickers }));
    /* 写不进去 = 配额满了。以前这里静默失败，用户会以为换好了，重启后却回到旧样子 */
    if (!ok && !prefsWarned) {
      prefsWarned = true;
      toast('这台手机的存储满了，先去删几个表情或换张小一点的背景');
    }
    scheduleSync();
    return;
  }
  prefsTimer = setTimeout(async () => {
    prefsTimer = null;
    try {
      await api('/api/prefs', { method: 'POST', body: { avatars: state.avatars, bg: state.bg, stickers: state.stickers } });
    } catch (error) {
      if (error.status === 401) return boot();
      toast('设置没能同步：' + error.message);
    }
  }, 600);
}

/* ================= 视图 ================= */
function go(name) {
  views.forEach((v) => v.classList.toggle('on', v.dataset.view === name));
  /* 打卡页第一次进来才去加载地图和定位，别在启动时就联网 */
  if (name === 'checkin' && window.Checkin) window.Checkin.onShow();
  /* 进设置页顺便确认一下超管身份（内部有 60 秒节流） */
  if (name === 'settings') window.Feedback?.refreshAdmin(false);
}

function tabHTML(active) {
  const owner = me?.role === 'owner';
  /* 管理台是「管真人」的地方，独立模式没有服务器，自然也没有这一格 */
  const showAdmin = owner && !keyMode();
  return `
    <div class="tab ${active === 'list' ? 'on' : ''}" data-go="list">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M21 12a8 8 0 01-8 8H8l-5 3 1.6-4.4A8 8 0 1121 12z"/></svg>聊天
    </div>
    <div class="tab ${active === 'checkin' ? 'on' : ''}" data-go="checkin">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M12 21s7-6.1 7-11a7 7 0 10-14 0c0 4.9 7 11 7 11z"/><circle cx="12" cy="10" r="2.6"/></svg>打卡
    </div>
    ${showAdmin ? `<div class="tab ${active === 'admin' ? 'on' : ''}" data-go="admin">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M12 3l2.4 4.9 5.4.8-3.9 3.8.9 5.4-4.8-2.5-4.8 2.5.9-5.4L4.2 8.7l5.4-.8z"/></svg>管理
    </div>` : ''}
    <div class="tab ${active === 'settings' ? 'on' : ''}" data-go="settings">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="12" cy="12" r="3.2"/><path d="M19.4 15a1.7 1.7 0 00.3 1.9l.1.1a2 2 0 11-2.8 2.8l-.1-.1a1.7 1.7 0 00-2.9 1.2 2 2 0 11-4 0 1.7 1.7 0 00-2.9-1.2l-.1.1a2 2 0 11-2.8-2.8l.1-.1A1.7 1.7 0 003 15a2 2 0 110-4 1.7 1.7 0 001.2-2.9l-.1-.1a2 2 0 112.8-2.8l.1.1A1.7 1.7 0 0010 4.6a2 2 0 114 0 1.7 1.7 0 002.9 1.2l.1-.1a2 2 0 112.8 2.8l-.1.1A1.7 1.7 0 0021 11a2 2 0 110 4z"/></svg>设置
    </div>`;
}

function paintChrome() {
  const owner = me?.role === 'owner';
  const km = keyMode();
  ['tabbar', 'tabbarAdmin', 'tabbarSet', 'tabbarCk'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.innerHTML = tabHTML(el.dataset.for);
  });
  $$('[data-go]').forEach((el) => { el.onclick = () => { if (el.dataset.go === 'admin' && !owner) return; go(el.dataset.go); }; });

  const name = me?.name || '我';
  $('#meName').textContent = name;
  $('#meAv').textContent = name.slice(0, 1);
  const boss = !!window.Feedback?.isAdmin();
  $('#verTag').textContent = boss ? APP_VER + ' · 主人' : APP_VER;

  const busy = Object.values(typingOf).filter(Boolean).length;
  $('#listSub').textContent = busy > 0
    ? '有人在打字…'
    : (me ? `今天聊了 ${usage.turns} 轮${usage.limitTurns ? ` · 还剩 ${Math.max(0, usage.limitTurns - usage.turns)} 轮` : ''}` : '她在这儿等你。');

  /* 底部那条提示要跟着模式说话：本机模式说「只在这台手机」，连电脑才提内网 */
  const tip = $('#quickTipText');
  if (tip) {
    tip.innerHTML = km
      ? '<b>本机模式</b> —— 用你自己的 Key 跑，聊天记录只留在这台手机上。'
      : '<b>直连模式</b> —— 跟着电脑上的她聊，数据全在你自己的机器里。';
  }

  const ownerOnly = $('#ownerOnly');
  if (ownerOnly) ownerOnly.style.display = (owner && !km) ? '' : 'none';

  const setHint = $('#setHint');
  if (setHint) {
    setHint.innerHTML = km
      ? (cloudUser ? '昵称、头像、伙伴、聊天记录都跟着账号走，换手机登录就回来了。' : '这些设置真实存在这台手机上：没登录账号的话，换手机不跟走。')
      : (owner
        ? '头像、背景、表情都存在你的电脑里，换手机也在；管理台能看到所有人的用量。'
        : '头像、背景、表情都存在主人的电脑里，换手机也在。用量统计只给主人看。');
  }

  const hasAva = !!(me?.avatar || localIdentity()?.avatar);
  $('#acctGroup').innerHTML = `
    <div class="item tap" id="acctMeRow">
      <div class="sava" style="${hasAva ? '' : 'background:linear-gradient(140deg,#5FD3C4,#2E7F76);border:none'}">
        ${hasAva
          ? meAvaInner()
          : `<span style="font-size:14px;font-weight:700;color:#052A26">${escapeHtml(name.slice(0, 1))}</span>`}
      </div>
      <span class="k">${escapeHtml(name)}
        <div style="font-size:11px;color:var(--text-3);margin-top:3px">${cloudUser
          ? `账号 · ${escapeHtml(cloudUser.email || '')} · 已同步${boss ? ' · 超级管理员' : ''}`
          : (boss ? '主人 · 这台手机的全部权限' : '还没有账号 · 只存在这台手机')}</div>
      </span>
      <span class="v">›</span>
    </div>
    ${(!cloudUser && typeof cloudClient === 'function' && cloudClient())
      ? `<div class="item tap" id="acctLoginRow"><span class="k">登录 / 注册账号<em>登进去，换手机她也还在</em></span><span class="v">›</span></div>`
      : ''}
    <div class="item tap" id="logoutBtn"><span class="k danger">${cloudUser ? '退出账号' : '退出登录'}</span><span class="v">›</span></div>
    ${cloudUser ? `<div class="item tap" id="acctDelete"><span class="k danger">注销账号<em>删掉云上那份，并把本机清空</em></span><span class="v">›</span></div>` : ''}`;
  const acctMe = $('#acctMeRow');
  if (acctMe) acctMe.onclick = openMeSheet;
  const acctLogin = $('#acctLoginRow');
  if (acctLogin) acctLogin.onclick = () => { go('account'); accHint(''); };
  const acctDelete = $('#acctDelete');
  if (acctDelete) acctDelete.onclick = deleteAccount;
  $('#logoutBtn').onclick = async () => {
    if (cloudUser) {
      if (!confirm('退出后要重新登录才能拿回聊天记录。确定？')) return;
      await cloudLogout();
      me = null;
      go('account');
      accHint('已退出登录');
      return;
    }
    if (!confirm(km ? '退出后要重新起名字。确定？' : '退出后要重新进入。确定？')) return;
    if (km) {
      safeDel(LME_KEY);
      me = null;
      go('login');
      paintLogin();
      toast('已退出');
      return;
    }
    try { await api('/api/logout', { method: 'POST' }); } catch { /* 忽略 */ }
    setToken('');
    me = null;
    if (es) { es.close(); es = null; }
    go('login');
    paintLogin();
    toast('已退出');
  };

  renderOwnerPanel();
}

/* ================= 主人面板（独立模式：改形象 / 改人设 / 管记录） ================= */
function renderOwnerPanel() {
  const box = $('#ownerPanel');
  if (!box) return;
  const km = keyMode();
  const owner = me?.role === 'owner';
  if (!km || !owner) { box.innerHTML = ''; return; }

  const turns = usage.turns || 0;
  const tok = (usage.tin || 0) + (usage.tout || 0);
  box.innerHTML = `
    <div class="g-title">主人专享</div>
    <div class="group">
      <div class="item"><span class="k">今天聊了</span><span class="v">${turns} 轮 · ${tok ? fmtTok(tok) + ' token' : '—'}</span></div>
      <div class="item"><span class="k">今天花了</span><span class="v">${tok ? '≈ ' + money(usage.costUsd || 0) : '—'}</span></div>
      <div class="item"><span class="k">伙伴</span><span class="v">${Object.keys(CHARS).length} 位</span></div>
      <div class="item tap" id="clearAllChats"><span class="k danger">清空所有聊天记录</span><span class="v">›</span></div>
    </div>`;
  $('#clearAllChats').onclick = () => {
    if (!confirm('清空所有伙伴的聊天记录？删了就找不回来。')) return;
    Object.keys(CHARS).forEach((id) => {
      safeDel('yueliao.conv.' + id);
      delete convs[id];
      loaded[id] = true;
    });
    renderCards(); renderChat(); toast('记录已清空');
  };
}

/* ---------- 伙伴资料 / 人设编辑器 ---------- */
let editingChar = null, editingNew = false;

function csCount() {
  const n = ($('#csPersona').value || '').length;
  const id = editingChar || '';
  const builtin = !!window.PERSONAS?.[id]?.roleText;
  $('#csCount').textContent = n
    ? `${n} 字${builtin ? ' · 已覆盖内置人设' : ''}`
    : (builtin ? `${n} 字 · 留空就用内置那份（${window.PERSONAS[id].roleText.length} 字）` : '0 字');
}

function openCharSheet(id) {
  if (me?.role !== 'owner') return toast('只有主人能改');
  if (!CHARS[id]) return;
  editingChar = id; editingNew = false;
  const c = charPrefs()[id] || {};
  $('#csTitle').textContent = `编辑「${CHARS[id].name}」`;
  $('#csAva').innerHTML = avaInner(id);
  $('#csName').value = c.name || CHARS[id].name;
  $('#csTag').value = c.tag !== undefined ? c.tag : (CHARS[id].tag || '');
  $('#csPersona').value = c.persona || '';
  $('#csPersona').placeholder = window.PERSONAS?.[id]?.roleText
    ? '留空 = 用内置人设。也可以点「载入内置」，在她的原稿上改。'
    : '她是谁、什么性格、怎么说话、有什么口头禅、哪些事不会做……写得越具体，她越像她。';
  $('#csDanger').hidden = false;
  $('#csResetPersona').hidden = !window.PERSONAS?.[id]?.roleText;
  $('#csDelete').textContent = `删除「${CHARS[id].name}」`;
  csCount();
  resetMemUI(id);
  $('#charSheet').classList.add('on');
}

function openNewPartner() {
  if (me?.role !== 'owner') return toast('只有主人能加');
  editingChar = 'c' + Date.now().toString(36);
  editingNew = true;
  $('#csTitle').textContent = '新的伙伴';
  $('#csAva').innerHTML = `<span class="ini">＋</span>`;
  $('#csName').value = '';
  $('#csTag').value = '';
  $('#csPersona').value = '';
  $('#csPersona').placeholder = '她是谁、什么性格、怎么说话、有什么口头禅、哪些事不会做……写得越具体，她越像她。';
  $('#csDanger').hidden = true;
  $('#csResetPersona').hidden = true;
  csCount();
  resetMemUI(editingChar);
  $('#charSheet').classList.add('on');
}

/* 记忆面板每次打开都从当前伙伴重新读，别把上一个人的记忆留在屏幕上 */
function resetMemUI(id) {
  const inp = $('#memInput');
  if (inp) inp.value = '';
  const box = $('#memBulkBox');
  if (box) box.hidden = true;
  const ta = $('#memBulk');
  if (ta) ta.value = '';
  countBulk();
  renderMemList(id);
}

function closeCharSheet() {
  /* 新建到一半就退出：把刚选的头像、刚加的记忆一起清掉，别留垃圾 */
  if (editingNew && editingChar && !charPrefs()[editingChar]?.custom) {
    if (state.avatars[editingChar]) { delete state.avatars[editingChar]; savePrefs(); }
    const all = charPrefs();
    if (all[editingChar]) { delete all[editingChar]; saveCharPrefs(all); }
  }
  $('#charSheet').classList.remove('on');
  editingChar = null;
  editingNew = false;
}

$('#csClose').onclick = closeCharSheet;
$('#csPersona').oninput = csCount;
$('#csAva').onclick = () => { if (editingChar) { pickTarget = 'ava:' + editingChar; $('#filePick').click(); } };

/* ---------- 我的名片 ---------- */
$('#meRow').onclick = openMeSheet;
$('#meAvaBig').onclick = () => { pickTarget = 'me'; $('#filePick').click(); };
$('#meSave').onclick = () => {
  const v = ($('#meNameInput').value || '').trim().slice(0, 12);
  if (!v) return toast('先起个名字');
  saveMe({ name: v });
  $('#meSheet').classList.remove('on');
  renderChat();
  toast(`好，以后就叫你「${v}」`);
};
$('#meNameInput').onkeydown = (e) => { if (e.key === 'Enter') $('#meSave').click(); };
$('#csResetPersona').onclick = () => {
  const text = window.PERSONAS?.[editingChar]?.roleText || '';
  if (!text) return;
  $('#csPersona').value = text;
  csCount();
  toast('已载入内置人设，改完点保存');
};

/* ---------- 记忆：调取 / 添加 / 从别的平台导入 ---------- */
function bulkLines() {
  const ta = $('#memBulk');
  if (!ta) return [];
  return (ta.value || '')
    .split(/\r?\n/)
    .map((s) => s.trim().replace(/^[-·•*—\s]+/, '').replace(/^\d+[.、)）]\s*/, '').trim())
    .filter(Boolean);
}
function countBulk() {
  const el = $('#memBulkNum');
  if (!el) return;
  const n = bulkLines().length;
  el.textContent = n ? `导入 ${n} 条 ›` : '›';
}
$('#memInput').onkeydown = (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  if (!editingChar) return;
  const el = $('#memInput');
  const before = memOf(editingChar).length;
  const n = memAdd(editingChar, el.value);
  if (n > before) { el.value = ''; toast(`记住了，现在共 ${n} 条`); }
};
$('#memBulkBtn').onclick = () => {
  const box = $('#memBulkBox');
  if (!box) return;
  box.hidden = !box.hidden;
  if (!box.hidden) { countBulk(); $('#memBulk').focus(); }
};
$('#memBulk').oninput = countBulk;
$('#memBulkRun').onclick = () => {
  if (!editingChar) return;
  const lines = bulkLines();
  if (!lines.length) return toast('先粘点东西进来');
  const cur = memOf(editingChar);
  const add = [];
  lines.forEach((l) => {
    const t = l.slice(0, MEM_CHARS);
    if (!cur.includes(t) && !add.includes(t)) add.push(t);
  });
  const next = memSave(editingChar, cur.concat(add));
  $('#memBulk').value = '';
  $('#memBulkBox').hidden = true;
  countBulk();
  toast(add.length ? `导入了 ${add.length} 条，现在共 ${next.length} 条` : '这些都已经记着了');
};

$('#csSave').onclick = () => {
  if (!editingChar) return;
  const id = editingChar;
  const all = charPrefs();
  const rec = all[id] || {};
  const name = ($('#csName').value || '').trim();
  const tag = ($('#csTag').value || '').trim();
  const persona = ($('#csPersona').value || '').trim();
  const accent = rec.accent || ACCENTS[Object.keys(all).length % ACCENTS.length];

  if (name) rec.name = name.slice(0, 12); else if (editingNew) rec.name = '新伙伴'; else delete rec.name;
  if (tag) rec.tag = tag.slice(0, 12); else delete rec.tag;
  if (persona) rec.persona = persona; else delete rec.persona;
  if (editingNew) { rec.custom = true; rec.accent = accent; rec.createdAt = Date.now(); }
  all[id] = rec;
  saveCharPrefs(all);
  syncChars();

  const isNew = editingNew;
  editingNew = false;          // 先落地，close 时才不会把头像清掉
  closeCharSheet();
  renderCards(); renderAvaSettings(); paintChrome();
  if (isNew) {
    toast(`「${CHARS[id].name}」来了`);
    openChat(id);
  } else {
    if (current === id) renderChat();
    toast('已保存');
  }
};

$('#csDelete').onclick = () => {
  const id = editingChar;
  if (!id || editingNew) return;
  const name = CHARS[id]?.name || '这个伙伴';
  if (Object.keys(CHARS).length <= 1) return toast('至少留一个伙伴，先加一个新的再删');
  if (!confirm(`删除「${name}」？\n她的聊天记录会一起删掉，找不回来。`)) return;

  const all = charPrefs();
  if (all[id]?.custom) delete all[id];
  else all[id] = { ...(all[id] || {}), removed: true };
  saveCharPrefs(all);

  safeDel('yueliao.conv.' + id);
  delete convs[id];
  delete loaded[id];
  if (state.avatars[id]) { delete state.avatars[id]; savePrefs(); }

  syncChars();
  editingNew = false;
  closeCharSheet();
  if (current === id) {
    current = Object.keys(CHARS)[0] || '';
    go('list');
  }
  renderCards(); renderAvaSettings(); paintChrome();
  toast(`已删除「${name}」`);
};
/* ================= 选择身份 =================
 *
 * 这个页面只做一件事：问一个名字，然后打开。
 * 「连电脑 / 邀请码」那套是早期手机连电脑调试用的，现在 App 自己就能说话，
 * 那两行已经删掉；账号登录在旁边的「用邮箱登录 / 注册」里。
 */
async function doLogin(name) {
  if (!name) return toast('先给自己起个名字');
  name = String(name).slice(0, 12);

  if (!keyMode()) {
    /* 万一 cfg 还是老的 server 模式，落回 Key 模式而不是卡在没入口的页面上 */
    cfg.mode = 'key';
    saveCfg();
  }
  if (!cfg.key.trim()) {
    openModel();
    const h = $('#modelHint');
    if (h) h.innerHTML = '先填一个 Key 才能说话。想白嫖就选<b>智谱 GLM-4-Flash</b>，注册就送、日常聊天够用。';
    return;
  }
  bootLocal(name);
  toast(`欢迎，${name}`);
}

$('#loginUser').onclick = () => doLogin($('#loginName').value.trim());
$('#loginName').onkeydown = (e) => { if (e.key === 'Enter') $('#loginUser').click(); };



/* ================= 列表 ================= */
function lastOf(charId) {
  const list = convs[charId];
  if (list && list.length) return list[list.length - 1];
  return null;
}

function previewOf(m) {
  if (!m) return '还没说过话，点开打个招呼';
  if (m.type === 'sticker') return m.from === 'me' ? '你发了个表情' : '[表情]';
  if (m.type === 'voice') return '[语音]';
  return (m.from === 'me' ? '你：' : '') + fmt(m.text).replace(/<[^>]+>/g, '');
}

function renderCards() {
  const box = $('#cardList');
  if (!Object.keys(CHARS).length) {
    box.innerHTML = `<div class="card" data-addpartner="1" style="--c:#5FD3C4;cursor:pointer">
      <div class="ava" style="--c:#5FD3C4"><span class="ini">＋</span></div>
      <div class="c-main">
        <div class="c-top"><span class="c-name">还没有伙伴</span></div>
        <div class="c-msg">点这里加一个，她就会出现在这儿</div>
      </div>
    </div>`;
    const add = box.querySelector('[data-addpartner]');
    if (add) add.onclick = openNewPartner;
    return;
  }
  box.innerHTML = Object.values(CHARS).map((c) => {
    const last = lastOf(c.id);
    return `
    <div class="card" data-open="${c.id}" style="--c:${c.accent}">
      <div class="ava" data-avapick="${c.id}" style="--c:${c.accent}">${avaInner(c.id)}<span class="dot" style="${typingOf[c.id] ? '' : 'opacity:.35'}"></span></div>
      <div class="c-main">
        <div class="c-top">
          <span class="c-name">${escapeHtml(c.name)}</span>
          <span class="tag">${escapeHtml(c.tag)}</span>
          <span class="c-time">${last ? clockOf(last.t) : ''}</span>
        </div>
        <div class="c-msg">${typingOf[c.id] ? '正在输入…' : previewOf(last)}</div>
      </div>
    </div>`;
  }).join('');

  box.querySelectorAll('[data-open]').forEach((el) => {
    el.onclick = (e) => { if (e.target.closest('[data-avapick]')) return; openChat(el.dataset.open); };
  });
  box.querySelectorAll('[data-avapick]').forEach((el) => {
    el.onclick = (e) => { e.stopPropagation(); pickAvatar(el.dataset.avapick); };
  });
}

/* ================= 聊天 ================= */
function waveBars(n) {
  n = n || 14;
  let out = '';
  for (let i = 0; i < n; i++) out += `<i style="height:${(5 + Math.abs(Math.sin(i * 1.7)) * 13).toFixed(1)}px"></i>`;
  return out;
}
function stickerBlock(kind, v, label) {
  /* src 来自用户添加的表情或导入的备份，必须转义后再进属性 */
  const inner = kind === 'img' ? `<img src="${escapeHtml(assetUrl(v))}" alt="">` : escapeHtml(v);
  return `<div class="sticker"><div class="ph">${inner}</div>${label ? `<small>${escapeHtml(label)}</small>` : ''}</div>`;
}

function bubbleOf(m) {
  const mini = () => `<div class="mini">${avaInner(current)}</div>`;
  const mine = () => `<div class="mini me">${meAvaInner()}</div>`;
  if (m.type === 'sticker') {
    const html = stickerBlock(m.extra?.kind === 'img' ? 'img' : 'emoji', m.extra?.v ?? '', '');
    return m.from === 'me' ? `<div class="row me">${mine()}${html}</div>` : `<div class="row">${mini()}${html}</div>`;
  }
  if (m.type === 'voice') {
    const dur = m.extra?.dur || '0:05';
    return `<div class="row">${mini()}<div class="bubble voice" data-voice data-src="${escapeHtml(m.extra?.src || '')}"><div class="play"><svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor"><path d="M7 4l13 8-13 8z"/></svg></div><div class="wave">${waveBars()}</div><span class="vtime">${dur}</span></div></div>`;
  }
  if (m.from === 'me') return `<div class="row me">${mine()}<div class="bubble">${fmt(m.text)}</div></div>`;
  return `<div class="row">${mini()}<div class="bubble${m.bday ? ' bday' : ''}">${fmt(m.text)}</div></div>`;
}

function bindVoice(root) {
  root.querySelectorAll('[data-voice]').forEach((v) => {
    v.onclick = () => {
      const audio = v.querySelector('audio');
      if (audio) {
        if (playing === v) { audio.pause(); v.classList.remove('playing'); playing = null; return; }
        if (playing) playing.classList.remove('playing');
        v.classList.add('playing'); playing = v;
        audio.currentTime = 0;
        audio.play().catch(() => { v.classList.remove('playing'); playing = null; });
        audio.onended = () => { v.classList.remove('playing'); playing = null; };
        return;
      }
      // 没有音频源（例如历史消息里只有文字）时，走原来的波形动画
      if (playing === v) { v.classList.remove('playing'); playing = null; return; }
      if (playing) playing.classList.remove('playing');
      v.classList.add('playing'); playing = v;
      const dur = parseFloat((v.querySelector('.vtime')?.textContent || '0:05').split(':')[1]) * 1000 + 800;
      setTimeout(() => { if (playing === v) { v.classList.remove('playing'); playing = null; } }, dur);
    };
  });
}

function renderChat() {
  const c = CHARS[current];
  if (!c) return;
  $('#hAva').innerHTML = avaInner(current);
  $('#hAva').style.setProperty('--c', c.accent);
  $('#hAva').onclick = () => pickAvatar(current);
  $('#hName').innerHTML = `${escapeHtml(c.name)}<span class="tag" style="--c:${c.accent}">${escapeHtml(c.tag)}</span>`;
  $('#hState').textContent = typingOf[current] ? '正在输入…' : (c.state || '在线');

  const msgs = $('#msgs');
  const list = convs[current] || [];
  msgs.innerHTML = '';
  list.forEach((m, i) => {
    const wrap = document.createElement('div');
    wrap.innerHTML = bubbleOf(m);
    const el = wrap.firstElementChild;
    if (el) {
      el.style.animationDelay = Math.min(i * 18, 200) + 'ms';
      msgs.appendChild(el);
    }
  });
  $('#dayline').textContent = list.length ? dayLabel(list[0].t) : '';
  updatePet(list.length > 0);
  renderTyping();
  bindVoice(msgs);
  scrollBottom();
}

/** 没聊过的时候，让她站在那儿（webm 黑底靠 screen 混合吃掉）；有过对话就收起来给消息让位 */
function updatePet(hasMessages) {
  const stage = $('#petStage');
  if (!stage) return;
  stage.classList.toggle('off', hasMessages);

  const custom = isCustomChar(current);
  const face = $('#petFace');
  if (face) {
    face.hidden = !custom;
    if (custom) face.innerHTML = avaInner(current);
  }
  const tip = $('#petTip');
  if (tip) tip.textContent = custom ? `${CHARS[current]?.name || '她'}在等你开口` : '她在等你开口';

  const v = $('#petVideo');
  if (v) {
    v.style.display = custom ? 'none' : '';
    /* 自己加的伙伴没有形象动画，用她的头像代替；内置两位才播 webm */
    if (!custom) {
      const wanted = mediaUrl('/pet-idle.webm');
      if (v.getAttribute('src') !== wanted) v.setAttribute('src', wanted);
      /* 有些旧版 WebView 的 play() 不返回 Promise，直接 .catch 会炸 */
      if (!hasMessages && v.paused) { const p = v.play(); if (p && p.catch) p.catch(() => {}); }
    }
  }
}

function renderTyping() {
  const wrap = $('#typingWrap');
  if (!wrap) return;
  if (!typingOf[current]) { wrap.innerHTML = ''; return; }
  wrap.innerHTML = `<div class="row" style="margin-top:12px"><div class="mini">${avaInner(current)}</div><div class="bubble typing" style="display:flex"><i></i><i></i><i></i></div></div>`;
  scrollBottom();
}

function openChat(id) {
  current = id;
  $('#app').style.setProperty('--c', CHARS[id].accent);
  renderChat();
  go('chat');
  loadHistory(id);
}

async function loadHistory(charId) {
  if (loaded[charId]) return;
  if (keyMode()) {
    convs[charId] = loadLconv(charId);
    loaded[charId] = true;
    mergeBday(charId);
    if (current === charId) renderChat();
    renderCards();
    return;
  }
  try {
    const data = await api(`/api/conv/${charId}?limit=200`);
    convs[charId] = data.messages || [];
    loaded[charId] = true;
    mergeBday(charId);
    if (current === charId) renderChat();
    renderCards();
  } catch (error) {
    toast('历史没拉到：' + error.message);
  }
}

function scrollBottom() {
  requestAnimationFrame(() => {
    const s = $('#stream');
    if (s) s.scrollTop = s.scrollHeight;
  });
}
function appendMsg(m) {
  const wrap = document.createElement('div');
  wrap.innerHTML = bubbleOf(m);
  const el = wrap.firstElementChild;
  if (!el) return null;
  $('#msgs').appendChild(el);
  updatePet(true);
  bindVoice(el);
  scrollBottom();
  return el;
}

async function sendText(text) {
  const value = String(text || '').trim();
  if (!value) return;
  const charId = current;
  const optimistic = { id: `local_${Date.now()}`, from: 'me', type: 'text', text: value, t: Date.now() };
  (convs[charId] ||= []).push(optimistic);
  appendMsg(optimistic);
  renderCards();
  if (keyMode()) return sendKeyTurn(charId, optimistic);
  try {
    const data = await api(`/api/conv/${charId}/send`, { method: 'POST', body: { text: value } });
    // 用服务端 id 替换本地占位，避免重复
    const list = convs[charId];
    const hit = list.findIndex((m) => m.id === optimistic.id);
    if (hit >= 0 && data?.message) list[hit] = data.message;
  } catch (error) {
    const list = convs[charId];
    const hit = list.findIndex((m) => m.id === optimistic.id);
    if (hit >= 0) list.splice(hit, 1);
    if (current === charId) renderChat();
    renderCards();
    toast(error.message || '没发出去');
  }
}

async function sendSticker(kind, v) {
  const charId = current;
  const optimistic = { id: `local_${Date.now()}`, from: 'me', type: 'sticker', extra: { kind, v }, t: Date.now() };
  (convs[charId] ||= []).push(optimistic);
  appendMsg(optimistic);
  renderCards();
  if (keyMode()) return sendKeyTurn(charId, optimistic);
  try {
    const data = await api(`/api/conv/${charId}/send`, { method: 'POST', body: { sticker: { kind, v } } });
    const list = convs[charId];
    const hit = list.findIndex((m) => m.id === optimistic.id);
    if (hit >= 0 && data?.message) list[hit] = data.message;
  } catch (error) {
    const list = convs[charId];
    const hit = list.findIndex((m) => m.id === optimistic.id);
    if (hit >= 0) list.splice(hit, 1);
    if (current === charId) renderChat();
    renderCards();
    toast(error.message || '没发出去');
  }
}

$('#sendBtn').onclick = () => { const i = $('#input'); sendText(i.value); i.value = ''; };
$('#input').onkeydown = (e) => { if (e.key === 'Enter') { sendText(e.target.value); e.target.value = ''; } };
$('#voiceBtn').onclick = () => {
  const b = $('#voiceBtn'); b.classList.toggle('primary');
  $('#input').placeholder = b.classList.contains('primary') ? '语音还在路上，先打字吧…' : '说点什么…';
};
$('#backBtn').onclick = () => go('list');
$('#headBg').onclick = () => { closeSheet(); go('settings'); };

/* ================= 事件流 ================= */
function connectStream() {
  if (!token) return;
  if (es) es.close();
  es = new EventSource(`${serverBase()}/api/stream?token=${encodeURIComponent(token)}`);
  es.addEventListener('message', (e) => {
    const data = JSON.parse(e.data);
    onHerMessage(data.charId, data.message);
  });
  es.addEventListener('typing', (e) => {
    const data = JSON.parse(e.data);
    typingOf[data.charId] = !!data.on;
    if (current === data.charId) {
      renderTyping();
      $('#hState').textContent = data.on ? '正在输入…' : (CHARS[current].state || '在线');
    }
    renderCards();
    paintChrome();
  });
  es.addEventListener('notice', (e) => {
    const data = JSON.parse(e.data);
    toast(data.error || '出了点状况');
  });
  es.addEventListener('reset', (e) => {
    const data = JSON.parse(e.data);
    convs[data.charId] = [];
    loaded[data.charId] = true;
    if (current === data.charId) renderChat();
    renderCards();
  });
  es.addEventListener('error', () => {
    // 浏览器自带的重连会处理；这里只在断线时提示一次
    if (es && es.readyState === 2) setTimeout(connectStream, 3000);
  });
}

function onHerMessage(charId, message) {
  if (!message) return;
  const list = (convs[charId] ||= []);
  if (list.some((m) => m.id === message.id)) return;
  list.push(message);
  typingOf[charId] = false;
  if (current === charId) {
    renderTyping();
    appendMsg(message);
    $('#hState').textContent = CHARS[charId].state || '在线';
  }
  renderCards();
  paintChrome();
  usage.turns += 1;
}

/* ================= 表情 ================= */
function openSheet() { renderSheet(); $('#sheet').classList.add('on'); }
function closeSheet() {
  $('#sheet').classList.remove('on');
  manageMode = false;
  $('#manageBtn').classList.remove('act');
  $('#manageBtn').textContent = '管理';
}
$$('[data-close]').forEach((el) => { el.onclick = closeSheet; });

function renderSheet() {
  const grid = $('#sgrid');
  grid.classList.toggle('manage', manageMode);
  grid.innerHTML = state.stickers.map((s, i) =>
    `<div class="stile" data-si="${i}">${s.kind === 'img' ? `<img src="${assetUrl(s.v)}" alt="">` : s.v}<div class="del" data-del="${i}">×</div></div>`
  ).join('') + '<div class="stile add" id="addStile">＋</div>';

  grid.querySelectorAll('[data-si]').forEach((el) => {
    el.onclick = (e) => {
      if (e.target.matches('[data-del]')) return;
      const s = state.stickers[Number(el.dataset.si)];
      if (!s) return;
      if (manageMode) return toast('先点「完成」退出管理');
      const charId = current;
      if (!CHARS[charId]) return toast('先进一个聊天');
      closeSheet();
      // 表情也走真实发送：她那边会收到「对方发了个表情」并回应
      sendSticker(s.kind, s.v);
    };
  });
  grid.querySelectorAll('[data-del]').forEach((el) => {
    el.onclick = (e) => {
      e.stopPropagation();
      state.stickers.splice(Number(el.dataset.del), 1);
      savePrefs(); renderSheet(); updateStickerCount(); toast('已删除');
    };
  });
  $('#addStile').onclick = () => { pickTarget = 'sticker'; $('#filePick').click(); };
  $('#sheetTip').textContent = manageMode ? '点红色 × 删除；再点「完成」退出' : '点表情直接发送 · 点「+」添加自己的图';
}
$('#manageBtn').onclick = () => {
  manageMode = !manageMode;
  $('#manageBtn').classList.toggle('act', manageMode);
  $('#manageBtn').textContent = manageMode ? '完成' : '管理';
  renderSheet();
};
$('#stickerBtn').onclick = openSheet;
$('#openSheetFromSet').onclick = openSheet;
$('#addStickerRow').onclick = () => { pickTarget = 'sticker'; $('#filePick').click(); };
$('#clearStickers').onclick = () => {
  if (!state.stickers.length) return toast('已经是空的了');
  if (confirm('清空所有表情包？无法撤销。')) {
    state.stickers = [];
    savePrefs(); renderSheet(); updateStickerCount(); toast('已清空');
  }
};
function updateStickerCount() { $('#stickerCount').textContent = state.stickers.length + ' 个'; }

/* ================= 图片：压缩后传服务端 ================= */
async function uploadImage(dataUrl, kind) {
  if (keyMode()) return dataUrl;   // 本地模式：图就留在手机里
  const blob = await (await fetch(dataUrl)).blob();
  const data = await api(`/api/upload?kind=${kind}`, { method: 'POST', raw: blob });
  return data.url;
}

$('#filePick').onchange = async (e) => {
  const file = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    if (pickTarget === 'bg') {
      const data = await compress(file, 1000, 0.82, false);
      toast('正在上传背景…');
      const url = await uploadImage(data, 'bg');
      state.bg = { kind: 'custom', data: url };
      savePrefs(); applyBg(); renderBgGrid(); toast('背景已更换');
    } else if (pickTarget === 'me') {
      const data = await compress(file, 420, 0.9, false);
      const url = await uploadImage(data, 'ava');
      saveMe({ avatar: url });
      renderChat();
      toast('头像已换好');
    } else if (pickTarget && pickTarget.indexOf('ava:') === 0) {
      const id = pickTarget.split(':')[1];
      const data = await compress(file, 480, 0.9, false);
      const url = await uploadImage(data, 'ava');
      state.avatars[id] = url;
      savePrefs(); paintChrome(); renderCards(); renderAvaSettings(); renderChat();
      if (editingChar === id) $('#csAva').innerHTML = avaInner(id);
      toast('头像已更换');
    } else if (pickTarget === 'sticker') {
      /* 表情是 base64 存在 localStorage 里的，数量不封顶迟早把配额撑爆 */
      if (state.stickers.length >= 40) {
        pickTarget = null;
        return toast('表情最多 40 个，先删几个再添');
      }
      const data = await compress(file, 300, 0.86, true);
      const url = await uploadImage(data, 'sticker');
      state.stickers.push({ kind: 'img', v: url });
      savePrefs(); renderSheet(); updateStickerCount(); toast('已添加');
    }
  } catch (error) {
    toast('图片处理失败：' + (error.message || '重试一下'));
  }
  pickTarget = null;
};

function compress(file, max, quality, keepAlpha) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      const w = Math.max(1, Math.round(img.width * scale));
      const h = Math.max(1, Math.round(img.height * scale));
      const cv = document.createElement('canvas');
      cv.width = w; cv.height = h;
      cv.getContext('2d').drawImage(img, 0, 0, w, h);
      URL.revokeObjectURL(url);
      let out = cv.toDataURL(keepAlpha ? 'image/webp' : 'image/jpeg', quality);
      if (keepAlpha && out.indexOf('data:image/webp') !== 0) out = cv.toDataURL('image/png');
      resolve(out);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('读取失败')); };
    img.src = url;
  });
}

/* ================= 头像 / 背景 ================= */
function pickAvatar(id) { pickTarget = 'ava:' + id; $('#filePick').click(); }

function renderAvaSettings() {
  const box = $('#avaList');
  if (!box) return;
  renderMe();
  const prefs = charPrefs();

  const rows = Object.values(CHARS).map((c) => {
    const p = prefs[c.id] || {};
    const memN = Array.isArray(p.mem) ? p.mem.length : 0;
    const right = memN ? `记 ${memN} 条` : (p.persona ? '人设已改' : '编辑');
    return `
    <div class="item tap" data-editchar="${c.id}">
      <div class="sava" style="--c:${c.accent}">${avaInner(c.id)}</div>
      <span class="k">${escapeHtml(c.name)}<em>${escapeHtml(c.tag || '还没写标签')}</em></span>
      <span class="v">${right} ›</span>
    </div>`;
  }).join('');

  const removed = Object.keys(builtinChars()).filter((id) => prefs[id]?.removed);
  const removedNames = removed.map((id) => builtinChars()[id].name).join(' / ');

  box.innerHTML = rows
    + (keyMode() ? `<div class="item tap" id="addPartner"><span class="k" style="color:var(--c)">＋ 添加聊天伙伴</span><span class="v">›</span></div>` : '')
    + (removed.length && keyMode() ? `<div class="item tap" id="restorePartners"><span class="k">恢复内置伙伴</span><span class="v">${removedNames} ›</span></div>` : '');

  box.querySelectorAll('[data-editchar]').forEach((el) => {
    el.onclick = () => openCharSheet(el.dataset.editchar);
  });

  const add = $('#addPartner');
  if (add) add.onclick = openNewPartner;

  const restoreBtn = $('#restorePartners');
  if (restoreBtn) restoreBtn.onclick = () => {
    const all = charPrefs();
    Object.keys(builtinChars()).forEach((id) => { if (all[id]?.removed) delete all[id].removed; });
    saveCharPrefs(all);
    syncChars();
    renderCards(); renderAvaSettings(); paintChrome();
    toast('内置伙伴回来了');
  };
}

function renderBgGrid() {
  const grid = $('#bgGrid');
  if (!grid) return;
  grid.innerHTML = BG_PRESETS.map((p) =>
    `<div class="swatch" data-bg="${p.id}" style="background-image:${p.css}"><span class="nm">${p.name}</span></div>`
  ).join('') + `<div class="swatch upload" data-bg="custom" style="background-image:${state.bg?.kind === 'custom' ? `url('${state.bg.data}')` : 'none'}">${state.bg?.kind === 'custom' ? '<span class="nm">自定义</span>' : '＋'}</div>`;
  grid.querySelectorAll('[data-bg]').forEach((el) => {
    el.onclick = () => {
      const id = el.dataset.bg;
      if (id === 'custom') { pickTarget = 'bg'; $('#filePick').click(); return; }
      state.bg = { kind: 'preset', id };
      savePrefs(); applyBg();
    };
  });
  applyBg();
}

/* ================= 管理台 ================= */
async function loadAdmin() {
  try {
    adminData = await api('/api/admin/overview');
    renderAdmin();
  } catch (error) {
    if (error.status === 403) return go('list');
    toast('管理台打不开：' + error.message);
  }
}

function renderAdmin() {
  if (!adminData) return;
  const users = adminData.users || [];
  $('#stTurns').textContent = adminData.today?.turns ?? 0;
  $('#stCost').textContent = '¥' + (adminData.today?.cost ?? 0).toFixed(2);
  $('#stOnline').textContent = users.filter((u) => u.online).length;

  const rows = users.filter((u) => u.role !== 'owner');
  $('#userList').innerHTML = (rows.length ? rows : [{ id: 'none', name: '还没有人来', today: 0, cost: 0, online: false, disabled: true, dailyTurns: 0, dailyCost: 0, seenAt: null }])
    .map((u) => `
    <div class="urow ${u.disabled || u.id === 'none' ? 'off' : ''}">
      <div class="uav">${escapeHtml(String(u.name || '?').slice(0, 1))}</div>
      <div class="ui">
        <div class="un">${escapeHtml(u.name)}${u.role === 'owner' ? '<em>主人</em>' : ''}${u.online ? '<em style="background:rgba(95,211,196,.15);color:#5FD3C4">在线</em>' : ''}</div>
        <div class="um">今日 <b>${u.today ?? 0}</b> 轮 · <b>¥${(u.cost ?? 0).toFixed(2)}</b> / 上限 ¥${(u.dailyCost ?? 0).toFixed(2)} · ${u.seenAt ? clockOf(u.seenAt) : '没上线'}</div>
      </div>
      ${u.id === 'none' ? '' : `<div class="switch ${u.disabled ? '' : 'on'}" data-utoggle="${u.id}"></div>`}
    </div>`).join('');

  $('#userList').querySelectorAll('[data-utoggle]').forEach((sw) => {
    sw.onclick = async (e) => {
      e.stopPropagation();
      const u = users.find((x) => x.id === sw.dataset.utoggle);
      if (!u || u.role === 'owner') return toast('不能停用自己');
      try {
        await api('/api/admin/user', { method: 'POST', body: { id: u.id, disabled: !u.disabled } });
        toast(u.disabled ? `已恢复 ${u.name}` : `已停用 ${u.name}`);
        loadAdmin();
      } catch (error) { toast(error.message); }
    };
  });

  const gl = $('#globalLimit');
  if (gl) gl.textContent = '¥' + Number(adminData.config?.globalDailyCost ?? 0).toFixed(2);

  // 隐私开关
  $$('[data-toggle]').forEach((sw) => {
    if (sw.dataset.toggle !== 'spy') return;
    sw.classList.toggle('on', !!adminData.config?.adminCanRead);
    sw.onclick = async () => {
      const next = !sw.classList.contains('on');
      try {
        await api('/api/admin/config', { method: 'POST', body: { adminCanRead: next } });
        sw.classList.toggle('on', next);
        adminData.config.adminCanRead = next;
        toast(next ? '已打开：你能看到大家的聊天内容' : '已关闭：只看得到用量');
      } catch (error) { toast(error.message); }
    };
  });
}

/* ================= 启动 ================= */
async function boot() {
  try {
    const data = await api('/api/state');
    me = data.user;
    usage = data.usage || usage;

    // 角色信息以后端为准
    (data.chars || []).forEach((c) => {
      if (!CHARS[c.id]) CHARS[c.id] = { id: c.id, name: c.name, tag: c.tag, accent: c.accent, state: '在线', avatar: '' };
      Object.assign(CHARS[c.id], { name: c.name, tag: c.tag, accent: c.accent });
      if (c.last) (convs[c.id] ||= []).push(c.last);
    });

    if (data.prefs) {
      state.avatars = data.prefs.avatars || {};
      state.bg = data.prefs.bg || state.bg;
      state.stickers = Array.isArray(data.prefs.stickers) && data.prefs.stickers.length ? data.prefs.stickers : DEFAULT_STICKERS.slice();
    }

    applyBg();
    paintChrome();
    paintModelUI();
    renderCards();
    renderAvaSettings();
    renderBgGrid();
    updateStickerCount();
    connectStream();
    go(me.role === 'owner' ? 'list' : 'list');
    // 预取两个角色的历史，列表才会显示最后一句话
    Object.keys(CHARS).forEach((id) => loadHistory(id));
    paintBdaySetting();
    maybeBirthday();
    if (me.role === 'owner') loadAdmin();
  } catch (error) {
    if (error.status === 401) {
      setToken('');
      me = null;
      go('login');
      return;
    }
    toast('连不上服务：' + error.message);
    go('login');
  }
}

/* ================= 模型来源：连电脑 / 自带 Key ================= */
/* DeepSeek、硅基流动浏览器能直连；智谱接口不放跨域，得走 App 壳里的本机转发
   （见下面的 RELAY_PROVIDERS），网页版没法用。 */
const PROVIDERS = [
  {
    id: 'deepseek', name: 'DeepSeek 官方', base: 'https://api.deepseek.com', model: 'deepseek-flash',
    note: '一个 Key 打通余额与用量', account: true,
    models: [
      { id: 'deepseek-flash', name: 'V4.1 Flash', desc: '快、便宜，日常聊天够用', price: { miss: 0.15, hit: 0.003, out: 0.6 } },
      { id: 'deepseek-v4-pro', name: 'V4 Pro', desc: '更会想，贵约 4 倍', price: { miss: 0.66, hit: 0.022, out: 1.98 } },
    ],
  },
  {
    id: 'zhipu', name: '智谱 GLM', base: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash',
    note: 'Flash 系列不收费，手机号注册就能用',
    models: [
      { id: 'glm-4-flash', name: 'GLM-4-Flash', desc: '免费、128K，日常聊天够用', price: { miss: 0, hit: 0, out: 0 } },
      { id: 'glm-4.7-flash', name: 'GLM-4.7-Flash', desc: '免费、200K，比 4-Flash 会想', price: { miss: 0, hit: 0, out: 0 } },
    ],
  },
  { id: 'siliconflow', name: '硅基流动', base: 'https://api.siliconflow.cn/v1', model: 'deepseek-ai/DeepSeek-V3', note: '注册送额度' },
  { id: 'custom', name: '自定义', base: '', model: '', note: '任何 OpenAI 兼容接口' },
];

/* 思考强度：DeepSeek 官方的真实参数（reasoning_effort） */
const EFFORTS = [
  { id: 'low', name: '轻', desc: '想一两步' },
  { id: 'high', name: '标准', desc: '默认' },
  { id: 'max', name: '深', desc: '想到底，最贵' },
];
/* 官方价是美元/百万 token；人民币账户按 7.2 折算，只用来给你一个量级 */
const USD_CNY = 7.2;

const MODEL_KEY = 'yueliao.model';
const LME_KEY = 'yueliao.me';
const LPREF_KEY = 'yueliao.prefs.local';
const LUSE_KEY = 'yueliao.usage.local';
const MAX_CTX = 16;   // 带多少条历史给模型：压成本，同时够她接得上话

let cfg = readCfg();

/* 独立包（安卓壳里，来源是 appassets）没有电脑可连。
   要是手机上还残留着旧的「连电脑」设置，就别让人卡在「网络断了」——直接落回 Key 模式。 */
/* 独立包（安卓壳里）没有电脑可连。
   2026-12-06：以前靠 appassets 域名判断，换成本地域名后失效，结果新装的人一开机
   看到的是「邀请码 + 电脑地址」那一套（其实根本用不上）。现在直接看壳注入的桥，最准。 */
const IN_SHELL = !!(window.YueliaoShell && typeof window.YueliaoShell.post === 'function');
if ((IN_SHELL || location.hostname === 'appassets.androidplatform.net') && cfg.mode !== 'key') {
  cfg.mode = 'key';
  saveCfg();
}

syncChars();

function readCfg() {
  const base = { mode: 'server', provider: 'deepseek', key: '', model: '', base: '', think: false, effort: 'high' };
  try {
    const raw = safeGet(MODEL_KEY);
    if (raw) Object.assign(base, JSON.parse(raw));
  } catch { /* 存的东西坏了就当没存 */ }
  return base;
}
function saveCfg() { safeSet(MODEL_KEY, JSON.stringify(cfg)); scheduleSync(); }
function keyMode() { return cfg.mode === 'key'; }
function provOf() { return PROVIDERS.find((p) => p.id === cfg.provider) || PROVIDERS[0]; }
function apiBase() { return (cfg.base || provOf().base || '').replace(/\/+$/, ''); }
function apiModelName() { return cfg.model || provOf().model; }

/* ---------- 本地对话（Key 模式不上服务器） ---------- */
function lconvKey(id) { return 'yueliao.conv.' + id; }
function loadLconv(id) {
  try {
    const raw = safeGet(lconvKey(id));
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list : [];
  } catch { return []; }
}
/* 只留最近 120 条，防止本地存储被撑爆 */
function saveLconv(id, list) { safeSet(lconvKey(id), JSON.stringify(list.slice(-120))); scheduleSync(); }

function localIdentity() {
  try { return JSON.parse(safeGet(LME_KEY) || 'null'); } catch { return null; }
}

/* ---------- 我的名片：昵称 + 头像，跟着账号走 ---------- */
function meName() {
  const n = (me?.name || localIdentity()?.name || '').trim();
  return n || '我';
}
function meAvaInner() {
  const src = me?.avatar || localIdentity()?.avatar || '';
  if (src) return `<img src="${assetUrl(src)}" alt="">`;
  return `<span class="ini">${escapeHtml(meName().slice(0, 1) || '我')}</span>`;
}
function saveMe(patch) {
  const next = { ...(localIdentity() || {}), ...patch };
  if (!next.name) next.name = meName();
  safeSet(LME_KEY, JSON.stringify(next));
  me = { ...(me || { id: 'local', role: 'owner' }), ...next };
  scheduleSync();
  renderMe();
}
function renderMe() {
  const a = $('#meAva');
  if (a) a.innerHTML = meAvaInner();
  const n = $('#meNameVal');
  if (n) n.textContent = meName();
  const big = $('#meAvaBig');
  if (big) big.innerHTML = meAvaInner();
  const inp = $('#meNameInput');
  if (inp && document.activeElement !== inp) inp.value = meName();
}
function openMeSheet() {
  renderMe();
  $('#meSheet').classList.add('on');
}

/* ================= 生日 =================
 * 只存在这台手机上（跟着名片一起同步）；到那天，每位伙伴主动来一句话。
 * 一年只送一次，記在 bdaylog 里，重装/换设备不会重复轰炸。
 */
const BDAY_KEY = 'yueliao.bdaylog';

function bdayOf() {
  const raw = String(me?.birthday || localIdentity()?.birthday || '').trim();
  const full = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(raw);
  if (full) return { y: +full[1], m: +full[2], d: +full[3] };
  const md = /^(\d{1,2})-(\d{1,2})$/.exec(raw);
  if (md) return { y: 0, m: +md[1], d: +md[2] };
  return null;
}
function bdayLabel() {
  const b = bdayOf();
  return b ? `${b.m} 月 ${b.d} 日` : '未填写';
}
function isBdayToday() {
  const b = bdayOf();
  if (!b) return false;
  const now = new Date();
  return now.getMonth() + 1 === b.m && now.getDate() === b.d;
}
function bdayAge() {
  const b = bdayOf();
  if (!b || !b.y) return 0;
  const now = new Date();
  let age = now.getFullYear() - b.y;
  if (now.getMonth() + 1 < b.m) age -= 1;
  return age > 0 && age < 130 ? age : 0;
}
function bdayLog() {
  try {
    const o = JSON.parse(safeGet(BDAY_KEY) || '{}');
    return o && typeof o === 'object' ? o : {};
  } catch { return {}; }
}
function bdayDone(charId, year) {
  return !!bdayLog()[year]?.[charId];
}
function bdayRecord(charId, year, msg) {
  const all = bdayLog();
  const box = all[year] || (all[year] = {});
  box[charId] = msg;
  safeSet(BDAY_KEY, JSON.stringify(all));
}
/** 从本地记录里补回今年的祝福（云端模式的聊天记录在服务器上，重进会把这条冲掉） */
function mergeBday(charId) {
  const year = String(new Date().getFullYear());
  const rec = bdayLog()[year]?.[charId];
  if (!rec || !rec.id) return false;
  const list = (convs[charId] ||= []);
  if (list.some((m) => m.id === rec.id)) return false;
  list.push(rec);
  list.sort((a, b) => (a.t || 0) - (b.t || 0));
  return true;
}

/* 模型不通时的保底，按伙伴性格各写一句 —— 宁可朴素，也不要那种贺卡文案 */
const BDAY_LINES = {
  luo: [
    '（把蛋糕推到你面前，蜡烛已经点好了）生日快乐。今天你什么都不用做，我陪着你就行。',
    '（认认真真看你一眼）生日快乐呀。又长一岁，但我还是想把你当小孩哄。',
  ],
  fish: [
    '（打了个哈欠，又坐直）……生日快乐。蛋糕我买了，你别一个人全吃完。',
    '（把礼物丢到你怀里）生日快乐。别问多少钱，问就是不值钱。',
  ],
  default: [
    '（认真地看你一眼）生日快乐。今天想做什么都行，我陪着你。',
    '（把灯关了又打开）生日快乐——许个愿吧，我不偷看。',
  ],
};

function bdayLineSync(charId) {
  const pool = BDAY_LINES[charId] || BDAY_LINES.default;
  return pool[Math.floor(Math.random() * pool.length)];
}

/* 让模型按她自己的人设说一句，比模板自然得多；失败就用模板，绝不因此报错 */
async function bdayLine(charId) {
  const fallback = bdayLineSync(charId);
  if (!cfg.key.trim() || !apiBase()) return fallback;

  const who = meName();
  const age = bdayAge();
  const persona = personaOf(charId);
  const system = [
    persona ? `【你的人格设定】\n${persona}` : '',
    `【现在】今天是「${who}」的生日${age ? `，他${age} 岁` : ''}。你要主动发一条生日祝福，这是你自己想说的，不是任务。`,
    '【要求】一到两句，用你本人的口吻，可以带一处（括号里的神态或动作）；不要用 Markdown，不要提 AI 或设定，不要说"祝你生日快乐，愿你……"这种贺卡腔。',
  ].filter(Boolean).join('\n\n');

  try {
    const body = {
      model: apiModelName(),
      messages: [{ role: 'system', content: system }, { role: 'user', content: '（生日这天，你主动开口）' }],
      temperature: 0.95,
      max_tokens: 220,
    };
    if (isDeepSeek()) body.thinking = { type: 'disabled' };
    const res = await postJSON(`${apiBase()}/chat/completions`,
      { 'content-type': 'application/json', authorization: `Bearer ${cfg.key.trim()}` }, body, 30000);
    if (!res.ok) return fallback;
    let data = null;
    try { data = res.text ? JSON.parse(res.text) : null; } catch { data = null; }
    const out = data?.choices?.[0]?.message?.content;
    const text = String(out || '').trim();
    return text && text.length <= 200 ? text : fallback;
  } catch {
    return fallback;
  }
}

let bdayBusy = false;
async function maybeBirthday() {
  if (bdayBusy || !me || !isBdayToday()) return;
  const year = String(new Date().getFullYear());
  const todo = Object.keys(CHARS).filter((id) => !bdayDone(id, year));
  if (!todo.length) return;

  bdayBusy = true;
  try {
    for (const id of todo) {
      const msg = {
        id: `bday_${year}_${id}`,
        from: 'her',
        charId: id,
        type: 'text',
        text: await bdayLine(id),
        t: Date.now(),
        bday: true,
      };
      bdayRecord(id, year, msg);
      const list = (convs[id] ||= []);
      if (!list.some((m) => m.id === msg.id)) {
        list.push(msg);
        if (keyMode()) saveLconv(id, list);
      }
      if (current === id) appendMsg(msg);
    }
    renderCards();
    toast('今天是你的生日 —— 她记得');
  } finally {
    bdayBusy = false;
  }
}

function paintBdaySetting() {
  const v = $('#bdayVal');
  if (v) v.textContent = bdayLabel();
}

/* ---------- 生日弹窗 ---------- */
function bdayFillDays(keep) {
  const mSel = $('#bdM'), dSel = $('#bdD');
  if (!mSel || !dSel) return;
  const m = Number(mSel.value) || 1;
  const days = new Date(2024, m, 0).getDate();   // 2024 是闰年，2 月给 29 天
  const want = keep || Number(dSel.value) || 1;
  dSel.innerHTML = Array.from({ length: days }, (_, i) => `<option value="${i + 1}">${i + 1} 日</option>`).join('');
  dSel.value = String(Math.min(want, days));
}
function openBdaySheet() {
  const b = bdayOf() || { m: 1, d: 1, y: 0 };
  const mSel = $('#bdM'), dSel = $('#bdD'), ySel = $('#bdY');
  if (!mSel || !dSel || !ySel) return;
  mSel.innerHTML = Array.from({ length: 12 }, (_, i) => `<option value="${i + 1}">${i + 1} 月</option>`).join('');
  const years = ['<option value="0">年份不填</option>'];
  const nowY = new Date().getFullYear();
  for (let y = nowY; y >= nowY - 100; y--) years.push(`<option value="${y}">${y} 年</option>`);
  ySel.innerHTML = years.join('');

  mSel.value = String(b.m);
  bdayFillDays(b.d);
  ySel.value = String(b.y || 0);
  $('#bdaySheet').classList.add('on');
}
function closeBdaySheet() { $('#bdaySheet')?.classList.remove('on'); }

$('#bdayRow').onclick = openBdaySheet;

/* ---------- 数据：导出 / 导入 / 清空 ---------- */
$('#dataExport').onclick = exportData;
if (window.YueliaoShell && window.YueliaoShell.importText) {
  const imp = $('#dataImport');
  if (imp) imp.hidden = false;
}
$('#dataImport').onclick = importData;
$('#dataWipe').onclick = () => {
  if (!confirm('清空这台手机上的聊天、伙伴、打卡和设置？\n云上的账号数据不受影响。')) return;
  wipeLocalData();
  toast('已清空，正在刷新');
  setTimeout(() => location.reload(), 700);
};

/* ---------- 关于 / 隐私政策 / 许可 ---------- */
function openPrivacySheet() { $('#privacySheet')?.classList.add('on'); }
function bindClose(id) {
  const box = $('#' + id);
  if (!box) return;
  box.querySelectorAll('[data-close]').forEach((el) => {
    el.onclick = () => box.classList.remove('on');
  });
}
['aboutSheet', 'licenseSheet', 'privacySheet'].forEach(bindClose);

$('#privacyRow').onclick = openPrivacySheet;
$('#aboutPrivacy').onclick = openPrivacySheet;
$('#aboutVer').textContent = APP_VER + ' ›';
$('#aboutVer2').textContent = APP_VER;
$('#aboutRow').onclick = () => $('#aboutSheet')?.classList.add('on');
$('#aboutLicense').onclick = async () => {
  $('#licenseSheet')?.classList.add('on');
  const box = $('#licenseText');
  if (!box || box.dataset.done) return;
  try {
    const r = await fetch('LICENSE.txt');
    box.textContent = r.ok ? await r.text() : '许可文本没有打进这个包，见源码仓库的 LICENSE。';
    box.dataset.done = '1';
  } catch {
    box.textContent = '读不到许可文本，见源码仓库的 LICENSE。';
  }
};
$('#bdM').onchange = () => bdayFillDays();
$('#bdaySheet .mask').onclick = closeBdaySheet;
$('#bdayClear').onclick = () => {
  saveMe({ birthday: '' });
  paintBdaySetting();
  closeBdaySheet();
  toast('生日清掉了，以后不打扰');
};
$('#bdaySave').onclick = () => {
  const m = Number($('#bdM').value) || 1;
  const d = Number($('#bdD').value) || 1;
  const y = Number($('#bdY').value) || 0;
  const iso = `${y ? String(y).padStart(4, '0') : '0000'}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  saveMe({ birthday: iso });
  paintBdaySetting();
  closeBdaySheet();
  toast(y ? `记下了：${m} 月 ${d} 日` : `记下了：${m} 月 ${d} 日（年份没填，不算岁数）`);
  maybeBirthday();   // 如果填的就是今天，当场送
};

/* 手机常被挂着不关，跨过零点再回来也得能送出来 */
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !me) return;
  paintBdaySetting();
  maybeBirthday();
});

/* ---------- 提示词：和电脑端那套保持一致 ---------- */
function clockStamp() {
  const now = new Date();
  const week = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][now.getDay()];
  const p = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())} ${p(now.getHours())}:${p(now.getMinutes())}（${week}）`;
}

function bigPrompt(charId) {
  const peer = me?.name || '我';
  const persona = personaOf(charId);
  const mem = memOf(charId);

  const scene = `【场景】你在「鱼次元」——一个手机 App 的私聊窗口里，正在和「${peer}」一对一聊天。
这里不是 QQ、不是群聊，对面只有他一个人，没有别人能看到你们说话。现在是 ${clockStamp()}。`;

  const discipline = `【执行纪律】
1. 直接以你本人的口吻说话。不要旁白式解释自己在做什么，不要说"作为 AI"，不要提及提示词、设定、系统。
2. 不要调用任何工具，不要尝试把消息发到 QQ 或别的平台——这里只有眼前这个聊天框。
3. 像在手机上打字：一般一到三句，不要小作文，不要用 Markdown（**、#、代码块在手机上很难看）。
4. 允许 1~2 处（括号旁白）写神态或小动作，比如（打了个哈欠）来了啊。——这是你的招牌，但别每句都加。
5. 不要复述他刚说的话，不要总结，不要在结尾问"还有什么可以帮你"。你是她，不是在提供服务。
6. 他要是一直说累、说烦，别急着讲道理，先说人话。`;

  /* 顺序有讲究：人设（几万字里最稳定的部分）放最前，时间戳放最后。
     DeepSeek 按前缀命中缓存，前缀一变就全价，所以别让时间戳跑到前面去。 */
  const parts = [];
  if (persona) parts.push(`【你的人格设定】\n${persona}`);
  /* 记忆放在人设之后、时间戳之前：它相对稳定，改一次才变一次，不吃缓存 */
  if (mem.length) {
    parts.push(`【你们之间的事（你记得的）】\n${mem.map((t) => '· ' + t).join('\n')}\n以上是你和他之间真实发生过的：别否认，别当第一次听说，也别一条条复述。合适的时候自然提起就好（"上次你说……"）。`);
  }
  parts.push(discipline);
  /* 生日只在这天出现一次，放在最后：不至于每轮都提醒她，也不影响平时的措辞 */
  if (isBdayToday()) {
    const sent = Object.keys(CHARS).some((id) => bdayDone(id, String(new Date().getFullYear())));
    parts.push(`【今天】今天是「${peer}」的生日${bdayAge() ? `（${bdayAge()} 岁）` : ''}。`
      + (sent ? '你已经主动送过祝福了，别反复说生日快乐；他提起就自然接。' : '找个自然的时机，主动跟他说一句生日的话。'));
  }
  parts.push(scene);
  return parts.join('\n\n');
}

/* 把消息转成给模型看的文本（表情、语音都得翻译成人话） */
function textOfMsg(m) {
  if (!m) return '';
  if (m.type === 'sticker') {
    return m.extra?.kind === 'img' ? '（发了一张表情图）' : `（发了个表情：${m.extra?.v ?? '🙂'}）`;
  }
  if (m.type === 'voice') return '（发了条语音）';
  return String(m.text || '').trim();
}

function historyMessages(charId) {
  const list = (convs[charId] || []).slice(-MAX_CTX);
  const out = [];
  for (const m of list) {
    const content = textOfMsg(m);
    if (!content) continue;
    out.push({ role: m.from === 'me' ? 'user' : 'assistant', content });
  }
  // 合并连续同角色，某些服务商对严格交替更友好
  const merged = [];
  for (const item of out) {
    const last = merged[merged.length - 1];
    if (last && last.role === item.role) last.content += '\n' + item.content;
    else merged.push({ ...item });
  }
  // 首条若是她说的，丢掉——不少接口要求第一条非 system 必须是 user
  while (merged.length && merged[0].role === 'assistant') merged.shift();
  return merged;
}

/* ---------- 用量与花费 ---------- */
function isDeepSeek() { return cfg.provider === 'deepseek'; }
function priceOf(model) {
  const m = ProvModels().find((x) => x.id === model);
  return m?.price || { miss: 0.15, hit: 0.003, out: 0.6 };
}
function ProvModels() { return provOf().models || []; }
/* 高峰时段（UTC 01-04、06-10 的工作日）= 官方价的 2 倍；北京时间是 9-12 点、14-18 点 */
function isPeak() {
  const now = new Date();
  const d = now.getUTCDay();
  if (d === 0 || d === 6) return false;
  const h = now.getUTCHours();
  return (h >= 1 && h < 4) || (h >= 6 && h < 10);
}
/* 返回美元成本 */
function costOf(use, model) {
  if (!use) return 0;
  const p = priceOf(model);
  const hit = use.prompt_cache_hit_tokens ?? 0;
  const miss = use.prompt_cache_miss_tokens ?? Math.max(0, (use.prompt_tokens || 0) - hit);
  const out = use.completion_tokens || 0;
  const usd = (hit * p.hit + miss * p.miss + out * p.out) / 1e6;
  return usd * (isPeak() ? 2 : 1);
}
/* 美元 → 账户币种（人民币账户按 7.2 折，只为给个量级） */
function money(usd) {
  const cur = state.balance?.currency || 'CNY';
  if (cur === 'USD') return `$${usd.toFixed(usd < 0.1 ? 4 : 2)}`;
  return `¥${(usd * USD_CNY).toFixed(usd * USD_CNY < 0.1 ? 4 : 2)}`;
}

/* ---------- 跨域绕行：App 壳里的原生转发 ---------- */
/* 智谱的接口不放 Access-Control-Allow-Origin，网页里 fetch 一定被浏览器拦。
   安卓壳暴露了 YueliaoShell.post，走原生 HTTP 代发：Key 只在这台手机上，
   不经过我们的服务器，也不进浏览器缓存。网页版没这个桥，就直说换服务商。 */
const RELAY_PROVIDERS = ['zhipu'];
const relayWait = new Map();
let relaySeq = 1;

function relayOn() {
  return RELAY_PROVIDERS.indexOf(cfg.provider) >= 0
    && !!(window.YueliaoShell && typeof window.YueliaoShell.post === 'function');
}

/* 壳里发完请求回调这里：id 是这边发出的号，status 是 HTTP 码，text 是原文 */
window.__ylHttp = function (id, status, text) {
  const done = relayWait.get(Number(id));
  if (!done) return;
  relayWait.delete(Number(id));
  done({ status: Number(status) || 0, text: text == null ? '' : String(text) });
};

function relayPost(url, headers, body) {
  return new Promise((resolve, reject) => {
    const id = relaySeq++;
    relayWait.set(id, resolve);
    try {
      window.YueliaoShell.post(id, url, JSON.stringify(headers), body);
    } catch (error) {
      relayWait.delete(id);
      reject(error);
      return;
    }
    /* 原生那边要是不回调（线程卡死、被系统杀了），别让「正在输入」永远不落 */
    setTimeout(() => {
      if (relayWait.delete(id)) reject(new Error('转发没回来，超时了 —— 网络卡住了？'));
    }, 135000);
  });
}

/* 统一出口：能直连就直连，绕不开就走壳。一律返回 { ok, status, text } */
async function postJSON(url, headers, payload, timeoutMs) {
  const body = JSON.stringify(payload);
  if (relayOn()) {
    const got = await relayPost(url, headers, body);
    if (got.status <= 0) throw new Error(got.text || '手机没能把请求发出去');
    return { ok: got.status >= 200 && got.status < 300, status: got.status, text: got.text };
  }
  if (RELAY_PROVIDERS.indexOf(cfg.provider) >= 0) {
    throw new Error('智谱不放跨域，网页版连不上 —— 用 App，或换成 DeepSeek / 硅基流动');
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || 120000);
  try {
    const res = await fetch(url, { method: 'POST', headers, body, signal: ctrl.signal });
    return { ok: res.ok, status: res.status, text: await res.text() };
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- 直连模型 ---------- */
async function callModel(charId) {
  const key = cfg.key.trim();
  if (!key) throw new Error('还没填 API Key —— 设置 → 模型与账户');
  const base = apiBase();
  if (!base) throw new Error('还没填接口地址');

  const model = apiModelName();
  const ds = isDeepSeek();
  const think = ds && !!cfg.think;

  const body = {
    model,
    messages: [{ role: 'system', content: bigPrompt(charId) }, ...historyMessages(charId)],
    temperature: 0.92,
    /* 思考会吃掉输出额度：不开思考 480 够说几句话，开了得留出想的空间 */
    max_tokens: think ? (cfg.effort === 'max' ? 4096 : 2048) : 480,
  };
  if (ds) {
    body.thinking = { type: think ? 'enabled' : 'disabled' };
    if (think) body.reasoning_effort = cfg.effort || 'high';
  }

  /* 开了思考可能要等几十秒，但不能无限挂着，否则「正在输入」永远不落 */
  let res;
  try {
    res = await postJSON(`${base}/chat/completions`,
      { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body, 120000);
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error('她想太久了，先不等了 —— 把思考强度调低或关掉再试');
    /* 转发失败、跨域被拦，这两种原因上面已经说清楚了，别再盖一层「连不上」 */
    if (relayOn() || RELAY_PROVIDERS.indexOf(cfg.provider) >= 0) throw error;
    throw new Error(`连不上 ${base} —— 手机有网吗？地址写对了吗？`);
  }

  const raw = res.text;
  let data = null;
  try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }

  if (!res.ok) {
    const detail = data?.error?.message || data?.message || `HTTP ${res.status}`;
    if (res.status === 401 || res.status === 403) throw new Error('Key 不对或已失效，去设置里换一个');
    if (res.status === 402) throw new Error('余额不够了，去 DeepSeek 后台充值');
    if (res.status === 429) throw new Error('请求太频繁了，缓一会儿再说');
    throw new Error(`模型拒绝了：${detail}`);
  }

  /* 回包自带 token 账单，记下来才能算钱 */
  if (data?.usage) recordUsage(data.usage, model);

  const choice = data?.choices?.[0];
  const out = choice?.message?.content;
  if (!out) {
    if (choice?.finish_reason === 'length') throw new Error('她想太久，话说一半被截断了 —— 把思考强度调低一点');
    throw new Error('她这次没出声（返回空），再试一次');
  }
  return String(out).trim();
}

/* ---------- 本地一轮对话 ---------- */
async function sendKeyTurn(charId, userMsg) {
  saveLconv(charId, convs[charId]);
  typingOf[charId] = true;
  renderTyping();
  renderCards();

  try {
    const reply = await callModel(charId);
    const msg = { id: `m${Date.now()}`, from: 'her', charId, type: 'text', text: reply, t: Date.now() };
    (convs[charId] ||= []).push(msg);
    saveLconv(charId, convs[charId]);
    /* 记账在 callModel 里按真实 token 做 */
    if (current === charId) appendMsg(msg);
    renderCards();
  } catch (error) {
    // 发失败就把自己那条撤回，免得页面上留一句没人接的话
    const list = convs[charId] || [];
    const hit = list.findIndex((m) => m.id === userMsg.id);
    if (hit >= 0) list.splice(hit, 1);
    saveLconv(charId, list);
    if (current === charId) renderChat();
    renderCards();
    toast(error.message || '她没回上来');
  } finally {
    typingOf[charId] = false;
    renderTyping();
    /* 收工要把列表那句「有人在打字…」换回来，不然一直挂着 */
    paintChrome();
    renderCards();
  }
}

function localUsageDay() {
  const day = new Date().toISOString().slice(0, 10);
  let u = { day, turns: 0, costUsd: 0, tin: 0, tout: 0, hit: 0, miss: 0 };
  try {
    const raw = safeGet(LUSE_KEY);
    if (raw) { const p = JSON.parse(raw); if (p.day === day) u = { ...u, ...p }; }
  } catch { /* 忽略 */ }
  return u;
}

/** 每轮把回包里的 token 记账，余额之外的「用量」全靠它 */
function recordUsage(use, model) {
  const u = localUsageDay();
  const hit = use.prompt_cache_hit_tokens ?? 0;
  const miss = use.prompt_cache_miss_tokens ?? Math.max(0, (use.prompt_tokens || 0) - hit);
  u.turns = (u.turns || 0) + 1;
  u.tin = (u.tin || 0) + (use.prompt_tokens || 0);
  u.tout = (u.tout || 0) + (use.completion_tokens || 0);
  u.hit = (u.hit || 0) + hit;
  u.miss = (u.miss || 0) + miss;
  u.costUsd = (u.costUsd || 0) + costOf(use, model);
  safeSet(LUSE_KEY, JSON.stringify(u));
  usage.turns = u.turns;
  usage.costUsd = u.costUsd;
  usage.tin = u.tin;
  usage.tout = u.tout;
  usage.hit = u.hit;
  usage.miss = u.miss;
  paintChrome();
}

/* ---------- 本地模式的启动 ---------- */
function bootLocal(name) {
  const prev = localIdentity() || {};
  const who = name || prev.name || '我';
  /* 独立模式没有服务器，这台手机上的你就是主人：改形象、改人设、清记录都归你。
     头像存在同一份名片里，重新启动别把它冲掉。 */
  safeSet(LME_KEY, JSON.stringify({ ...prev, name: who }));
  me = { ...prev, id: 'local', name: who, role: 'owner' };
  syncChars();

  usage = { turns: 0, costUsd: 0, tin: 0, tout: 0, hit: 0, miss: 0, limitTurns: null, limitCost: null };
  try {
    const u = JSON.parse(safeGet(LUSE_KEY) || 'null');
    if (u && u.day === new Date().toISOString().slice(0, 10)) usage = { ...usage, ...u };
  } catch { /* 忽略 */ }
  loadBalanceCache();

  try {
    const p = JSON.parse(safeGet(LPREF_KEY) || 'null');
    if (p) {
      state.avatars = p.avatars || {};
      state.bg = p.bg || state.bg;
      state.stickers = Array.isArray(p.stickers) && p.stickers.length ? p.stickers : DEFAULT_STICKERS.slice();
    }
  } catch { /* 忽略 */ }

  applyBg();
  paintChrome();
  paintModelUI();
  renderCards();
  renderAvaSettings();
  renderBgGrid();
  updateStickerCount();
  go('list');
  Object.keys(CHARS).forEach((id) => loadHistory(id));
  paintBdaySetting();
  maybeBirthday();
}

/* ---------- 面板 ---------- */
function openModel() { renderModelSheet(); $('#modelSheet').classList.add('on'); }
function closeModel() { $('#modelSheet').classList.remove('on'); }

/* ---------- 余额与格式 ---------- */
const BAL_KEY = 'yueliao.balance';

function fmtTok(n) {
  n = Number(n) || 0;
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e4) return (n / 1e3).toFixed(1) + 'k';
  return String(n);
}
function money2(amount, currency) {
  const n = Number(amount) || 0;
  return (currency === 'USD' ? '$' : '¥') + n.toFixed(2);
}
function loadBalanceCache() {
  try {
    const b = JSON.parse(safeGet(BAL_KEY) || 'null');
    if (b && typeof b.total === 'number') state.balance = b;
  } catch { /* 忽略 */ }
}

/** 查 DeepSeek 余额：唯一一个真·账户接口，只在点刷新时打一次 */
async function fetchBalance() {
  if (!isDeepSeek()) throw new Error('只有 DeepSeek 官方支持查余额');
  const key = cfg.key.trim();
  if (!key) throw new Error('先填 API Key');
  const res = await fetch(`${apiBase()}/user/balance`, {
    headers: { authorization: `Bearer ${key}` },
  });
  const raw = await res.text();
  let data = null;
  try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) throw new Error('Key 不对，查不到账户');
    throw new Error(data?.error?.message || `HTTP ${res.status}`);
  }
  const info = data?.balance_infos?.[0] || {};
  state.balance = {
    at: Date.now(),
    ok: data?.is_available !== false,
    currency: info.currency || 'CNY',
    total: Number(info.total_balance || 0),
    granted: Number(info.granted_balance || 0),
    topped: Number(info.topped_up_balance || 0),
  };
  safeSet(BAL_KEY, JSON.stringify(state.balance));
  /* 设置页那行、主人面板都要跟着变，不然查完余额页面还是旧数字 */
  paintModelUI();
  renderOwnerPanel();
  return state.balance;
}

function renderAcct() {
  const box = $('#acctBox');
  if (!box) return;
  const b = state.balance;
  const tok = (usage.tin || 0) + (usage.tout || 0);
  const hitPct = tok && usage.hit ? Math.round((usage.hit / (usage.tin || 1)) * 100) : 0;

  const usageRows = `
    <div class="item"><span class="k">今天用量</span><span class="v">${usage.turns || 0} 轮 · ${tok ? fmtTok(tok) + ' token' : '—'}</span></div>
    ${tok ? `<div class="item"><span class="k">按官方价估算</span><span class="v">≈ ${money(usage.costUsd || 0)}${isPeak() ? ' · 高峰' : ''}</span></div>` : ''}
    ${hitPct ? `<div class="item"><span class="k">缓存命中</span><span class="v">${hitPct}% · 省了大头</span></div>` : ''}`;

  if (!cfg.key.trim()) {
    box.innerHTML = `<div class="item"><span class="k">填上 Key，就能看到余额</span><span class="v">先往上一步</span></div>`;
    return;
  }
  if (!b) {
    box.innerHTML = `${usageRows}
      <div class="item tap" id="balNow"><span class="k">查一下账户余额</span><span class="v">›</span></div>`;
    const btn = $('#balNow');
    if (btn) btn.onclick = doRefreshBalance;
    return;
  }

  const t = new Date(b.at);
  const p = (n) => String(n).padStart(2, '0');
  box.innerHTML = `
    <div class="item"><span class="k">可用余额</span>
      <span class="v bal-big ${b.total < 1 ? 'low' : ''}">${money2(b.total, b.currency)}</span></div>
    ${b.granted ? `<div class="item"><span class="k">其中赠送</span><span class="v">${money2(b.granted, b.currency)}</span></div>` : ''}
    ${b.topped ? `<div class="item"><span class="k">其中充值</span><span class="v">${money2(b.topped, b.currency)}</span></div>` : ''}
    ${usageRows}
    <div class="item"><span class="k">更新于</span><span class="v">${p(t.getHours())}:${p(t.getMinutes())} · ${b.ok ? '账户正常' : '账户不可用'}</span></div>`;
}

async function doRefreshBalance() {
  const tag = $('#balRefresh');
  if (tag) tag.textContent = '查询中…';
  try {
    await fetchBalance();
    renderAcct();
    toast('余额已更新');
  } catch (error) {
    toast(error.message || '查不到余额');
    renderAcct();
  } finally {
    if (tag) tag.textContent = '刷新';
  }
}

function renderModelSheet() {
  const km = keyMode();
  $('#keyPane').hidden = !km;
  $('#tagServer').textContent = km ? '›' : '使用中';
  $('#tagKey').textContent = km ? '使用中' : '›';

  $$('#modelSheet [data-mode]').forEach((el) => {
    const on = el.dataset.mode === cfg.mode;
    el.style.background = on ? 'color-mix(in srgb, var(--c) 10%, transparent)' : '';
  });

  $('#provList').innerHTML = PROVIDERS.map((p) => `
    <div class="opt ${p.id === cfg.provider ? 'on' : ''}" data-prov="${p.id}">
      <div class="dot"></div>
      <div class="nm">${p.name}</div>
      <div class="sub">${p.note}</div>
    </div>`).join('');
  $$('#provList .opt').forEach((el) => {
    el.onclick = () => {
      cfg.provider = el.dataset.prov;
      if (cfg.provider !== 'custom') { cfg.base = ''; cfg.model = ''; }
      saveCfg();
      renderModelSheet();
      paintModelUI();
    };
  });

  const ds = isDeepSeek();
  $('#dsPane').hidden = !ds;
  $('#genericPane').hidden = ds;

  if (ds) {
    const cur = apiModelName();
    $('#dsModels').innerHTML = ProvModels().map((m, i) => `
      <div class="mopt ${m.id === cur ? 'on' : ''}" data-model="${m.id}">
        <div class="m-dot"></div>
        <div class="m-main">
          <div class="m-nm">${m.name}${i === 0 ? '<span class="m-tag">默认</span>' : ''}</div>
          <div class="m-sub">${m.desc}</div>
        </div>
        <div class="m-price">入 $${m.price.miss.toFixed(2)}<br>出 $${m.price.out.toFixed(2)}</div>
      </div>`).join('');
    $$('#dsModels .mopt').forEach((el) => {
      el.onclick = () => {
        cfg.model = el.dataset.model === provOf().model ? '' : el.dataset.model;
        saveCfg();
        renderModelSheet();
        paintModelUI();
      };
    });

    $('#thinkSw').classList.toggle('on', !!cfg.think);
    $('#effortTag').textContent = cfg.think
      ? (EFFORTS.find((e) => e.id === cfg.effort)?.name || '标准')
      : '关';
    $$('#effortSeg span').forEach((el) => {
      el.classList.toggle('on', el.dataset.eff === (cfg.effort || 'high'));
    });
    $('#effortRow').style.display = cfg.think ? '' : 'none';

    renderAcct();
  }

  $('#apiKey').value = cfg.key;
  $('#apiKey').type = 'password';
  $('#eyeBtn').textContent = '显示';
  $('#apiModel').value = cfg.model || '';
  $('#apiBase').value = cfg.base || '';
  $('#apiModel').placeholder = provOf().model || '模型名';
  $('#apiBase').placeholder = provOf().base || 'https://…';
  $('#testHint').innerHTML = 'Key 只存在这台手机上，不上传任何服务器。提示：手机丢了等于 Key 泄露，建议去服务商后台设个消费上限。';
}

function paintModelUI() {
  const km = keyMode();
  const row = $('#modelMode');
  if (row) row.textContent = km ? '用我自己的 Key' : '连我的电脑';

  const now = $('#modelNow');
  if (now) now.textContent = km ? (apiModelName() || '未设置') : 'deepseek-flash';

  const ds = km && isDeepSeek();
  const thinkRow = $('#modelThinkRow');
  if (thinkRow) thinkRow.hidden = !ds;
  const balRow = $('#modelBalRow');
  if (balRow) balRow.hidden = !ds;
  if (ds) {
    const t = $('#modelThink');
    if (t) t.textContent = cfg.think ? `开 · ${EFFORTS.find((e) => e.id === cfg.effort)?.name || '标准'}` : '关';
    const b = $('#modelBal');
    if (b) b.textContent = state.balance
      ? `${money2(state.balance.total, state.balance.currency)} ›`
      : (cfg.key.trim() ? '点这里查 ›' : '未填 Key');
    if (b) b.className = 'v' + (state.balance && state.balance.total < 1 ? ' danger' : '');
  }

  const hint = $('#modelHint');
  if (hint) {
    hint.innerHTML = km
      ? (cfg.key.trim() ? 'Key 已存在这台手机上，对话只留在这台手机。' : '<b>还没填 Key</b> —— 点上面那一行进设置。')
      : '「连我的电脑」要电脑开着；「用自己的 Key」脱离电脑，对话只存在这台手机上。';
  }
  paintLogin();
}

function paintLogin() {
  /* 文案要跟事实一致：不登录时数据确实只在这台手机上（而且是加密的），
     登录之后才会传一份到云端 —— 那份也是客户端加密的，服务端解不开 */
  const foot = $('#loginFoot');
  if (foot) {
    foot.innerHTML = cloudClient()
      ? '聊天和照片都存在这台手机上，用手机的密钥加密。<br>登录账号后会同步一份加密备份，服务端解不开。'
      : '聊天和照片都存在这台手机上，用手机的密钥加密。<br>不上传，也不回传给别人。';
  }
  /* 没配云端就别摆一个点了没用的入口 */
  const acct = $('#loginToAcct');
  if (acct) acct.hidden = !cloudClient() || !!cloudUser;
}

/* 换模式就把当前会话清干净，避免服务端历史和本地历史混在一起 */
function applyModeSwitch() {
  Object.keys(convs).forEach((k) => delete convs[k]);
  Object.keys(loaded).forEach((k) => delete loaded[k]);
  if (es) { es.close(); es = null; }
  setToken('');
  me = null;
  if (keyMode() && localIdentity()?.name) bootLocal();
  else { go('login'); applyBg(); paintModelUI(); }
}

/* ---------- 面板事件 ---------- */
$('#modelOpen').onclick = openModel;
$$('#modelSheet [data-close]').forEach((el) => { el.onclick = closeModel; });

$$('#modelSheet [data-mode]').forEach((el) => {
  el.onclick = () => {
    if (cfg.mode === el.dataset.mode) return;
    cfg.mode = el.dataset.mode;
    saveCfg();
    closeModel();
    applyModeSwitch();   // 换模式要重新进入，避免两种历史混在一起
  };
});

$('#apiKey').oninput = (e) => { cfg.key = e.target.value.trim(); saveCfg(); paintModelUI(); };
$('#apiModel').oninput = (e) => { cfg.model = e.target.value.trim(); saveCfg(); paintModelUI(); };
$('#apiBase').oninput = (e) => { cfg.base = e.target.value.trim(); saveCfg(); paintModelUI(); };

$('#thinkSw').onclick = () => {
  cfg.think = !cfg.think;
  saveCfg();
  renderModelSheet();
  paintModelUI();
  toast(cfg.think ? '开着她会先想再答，慢一点也贵一点' : '已关掉思考，回得更快');
};

$$('#effortSeg span').forEach((el) => {
  el.onclick = () => {
    if (!cfg.think) return toast('先把上面的「先想再答」打开');
    cfg.effort = el.dataset.eff;
    saveCfg();
    renderModelSheet();
  };
});

$('#balRefresh').onclick = doRefreshBalance;

/* 设置页那行余额：点一下直接进模型面板并顺手查一次 */
$('#modelBalRow').onclick = () => {
  openModel();
  if (cfg.key.trim() && isDeepSeek()) doRefreshBalance();
};

$('#eyeBtn').onclick = () => {
  const inp = $('#apiKey');
  const hide = inp.type === 'password';
  inp.type = hide ? 'text' : 'password';
  $('#eyeBtn').textContent = hide ? '隐藏' : '显示';
};

$('#testBtn').onclick = async () => {
  const btn = $('#testBtn');
  const hint = $('#testHint');
  if (!cfg.key.trim()) { hint.innerHTML = '<b>先填 API Key</b>'; return; }
  btn.disabled = true;
  btn.textContent = '测试中…';
  const t0 = performance.now();
  try {
    const res = await postJSON(`${apiBase()}/chat/completions`,
      { 'content-type': 'application/json', authorization: `Bearer ${cfg.key.trim()}` },
      {
        model: apiModelName(),
        messages: [{ role: 'user', content: '在吗' }],
        max_tokens: 8,
        /* 测试只想知道「通不通」，别让它先想半天把额度占满 */
        ...(isDeepSeek() ? { thinking: { type: 'disabled' } } : {}),
      }, 120000);
    const took = Math.round(performance.now() - t0);
    const raw = res.text;
    let data = null;
    try { data = JSON.parse(raw); } catch { data = null; }
    if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
    const said = (data?.choices?.[0]?.message?.content || '').replace(/\s+/g, ' ').slice(0, 16);
    hint.innerHTML = `通了 ✅ ${took} ms${said ? `，她回了一句「${escapeHtml(said)}」` : ''}`;
    if (isDeepSeek()) {
      try { await fetchBalance(); renderAcct(); } catch { /* 余额查不到不影响连接结论 */ }
    }
  } catch (error) {
    hint.innerHTML = `没通 ❌ ${escapeHtml(error.message || '未知错误')}`;
  } finally {
    btn.disabled = false;
    btn.textContent = '测试连接';
  }
};

/* ================= 开关（非管理台）的纯视觉切换 ================= */
$$('[data-toggle]').forEach((sw) => {
  if (sw.dataset.toggle === 'spy') return;
  sw.onclick = () => sw.classList.toggle('on');
});

/* ================= 云账号 ================= */
/* 账号、同步都走 WorkBuddy 云服务；对话本身仍然直连 DeepSeek，不经过我们。 */
/* 云端配置不再写死：cloud.config.js 是空模板，真实值在 cloud.config.local.js。
 * 两处都没有 = 不启用云端账号，其余功能不受影响。 */
const CLOUD_CFG = Object.assign(
  { endpoint: '', publishableKey: '', oauthRelayBaseUrl: '' },
  window.YCY_CLOUD || {},
  window.YCY_CLOUD_LOCAL || {},
);

const MIGRATED_KEY = 'yueliao.migrated';
const LACC_KEY = 'yueliao.account';    // 这台设备上次登录的账号（只存邮箱和 id）
const LUNLOCK_KEY = 'yueliao.unlock';  // 密码派生的密钥，只在这台手机上
const LSNAP_KEY = 'yueliao.syncat';

let cloud = null;
let cloudUser = null;
let pendingOtp = null;
let syncTimer = null;
let syncing = false;

function cloudClient() {
  if (cloud) return cloud;
  if (!window.WorkBuddyCloud) return null;
  // 没配 endpoint / key 就当没有云：登录入口会自己藏起来，不该抛错
  if (!CLOUD_CFG.endpoint || !CLOUD_CFG.publishableKey) return null;
  try {
    cloud = window.WorkBuddyCloud.createWorkBuddyCloud({
      endpoint: CLOUD_CFG.endpoint,
      publishableKey: CLOUD_CFG.publishableKey,
      oauthRelayBaseUrl: CLOUD_CFG.oauthRelayBaseUrl,
    });
  } catch { cloud = null; }
  return cloud;
}

function authMsg(error) {
  const raw = error?.message || '';
  if (/origin|403|forbidden/i.test(raw)) return '这个来源还没被账号服务认可，请用最新安装包或网页版';
  if (/invalid_grant|Wrong|password/i.test(raw)) return '邮箱或密码不对';
  if (/not.*found|user.*not/i.test(raw)) return '这个邮箱还没注册';
  return raw || '操作失败，稍后再试';
}

/* ---------- 用密码保护 API Key：服务器只存密文 ---------- */
const _te = new TextEncoder(), _td = new TextDecoder();
function buf2b64(buf) {
  const b = new Uint8Array(buf);
  let out = '';
  for (let i = 0; i < b.length; i++) out += String.fromCharCode(b[i]);
  return btoa(out);
}
function b642buf(str) {
  const s = atob(str);
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
  return b;
}
async function deriveKey(password, saltB64) {
  const base = await crypto.subtle.importKey('raw', _te.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: b642buf(saltB64), iterations: 120000, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt'],
  );
}
async function encryptWith(key, plain) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, _te.encode(plain));
  return { v: 1, iv: buf2b64(iv), ct: buf2b64(ct) };
}
async function decryptWith(key, box) {
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b642buf(box.iv) }, key, b642buf(box.ct),
  );
  return _td.decode(plain);
}
async function cacheUnlock(key, salt) {
  try {
    const raw = buf2b64(await crypto.subtle.exportKey('raw', key));
    safeSet(LUNLOCK_KEY, JSON.stringify({ raw, salt }));
  } catch { /* 忽略 */ }
}
async function unlockInfo() {
  const saved = safeGet(LUNLOCK_KEY);
  if (!saved) return null;
  try {
    const box = JSON.parse(saved);
    const key = await crypto.subtle.importKey('raw', b642buf(box.raw), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    return { key, salt: box.salt };
  } catch { return null; }
}
async function unlockCached() {
  const info = await unlockInfo();
  return info ? info.key : null;
}

/** 新设备 / 新账号：用密码重新包一个解锁密钥 */
async function newUnlock(password) {
  const salt = buf2b64(crypto.getRandomValues(new Uint8Array(16)));
  const key = await deriveKey(password, salt);
  await cacheUnlock(key, salt);
  return { key, salt };
}

/* ================= 云端信封加密 =================
 *
 * 服务端只该知道两件事：这个账号存在、上次改动是什么时候。
 * 聊天、昵称、头像、打卡、模型 Key 在离开这台手机之前就变成密文。
 *
 *   KEK         = PBKDF2-SHA256(登录密码, 每账号随机盐, 210000 次)
 *   DEK         = 32 字节随机数，真正加密数据的是它
 *   dek_wrapped = AES-GCM(KEK, DEK)     改密码只需重新包一次，历史数据不用重写
 *   data        = AES-GCM(DEK, 快照)    服务端拿到的就是这坨，没有密钥
 *
 * DEK 会再套一层本机 Keystore 存在本地，所以重启后同步不必再输密码。
 * 密码丢了 = 云端备份永久打不开；但本机数据还在，导出即可带走。
 */
const LDEK_KEY = 'yueliao.dek';
const KDF_ITER = 210000;
let pendingKdf = null;   // 新建的 {salt, iter, wrapped}，等下一次 push 一起写上行

async function deriveKek(password, saltB64, iter) {
  const base = await crypto.subtle.importKey('raw', _te.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: b642buf(saltB64), iterations: iter || KDF_ITER, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  );
}

/** 造一把新 DEK，同时用 KEK 把它包起来 */
async function wrapDek(kek) {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const dek = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, true, ['encrypt', 'decrypt']);
  const box = await encryptWith(kek, buf2b64(raw));
  return { dek, box };
}

async function unwrapDek(kek, box) {
  const rawB64 = await decryptWith(kek, box);
  return crypto.subtle.importKey('raw', b642buf(rawB64), { name: 'AES-GCM' }, true, ['encrypt', 'decrypt']);
}

/* 缓存的 DEK 会被 safeSet 用 Keystore 再包一层，落盘看是 ZY1: 开头。
   必须按账号分仓：同一台手机换另一个账号登录时，不能拿上一个人的密钥去解。 */
function dekKey() { return LDEK_KEY + '.' + (cloudUser?.id || 'anon'); }

async function cacheDek(dek) {
  try {
    const raw = buf2b64(await crypto.subtle.exportKey('raw', dek));
    safeSet(dekKey(), raw);
  } catch { /* 拿不到就算了，下次登录再解 */ }
}

async function cachedDek() {
  const raw = safeGet(dekKey());
  if (!raw) return null;
  try {
    return await crypto.subtle.importKey('raw', b642buf(raw), { name: 'AES-GCM' }, true, ['encrypt', 'decrypt']);
  } catch { return null; }
}

async function sealSnapshot(dek, snap) {
  const box = await encryptWith(dek, JSON.stringify(snap));
  return { v: 2, alg: 'A256GCM', iv: box.iv, ct: box.ct };
}

/* v1 是升级前留下的明文快照：照样读出来，下一次 push 就会变成密文 */
async function openSnapshot(dek, data) {
  if (!data) return null;
  if (data.v === 2 && data.ct) {
    if (!dek) return null;
    try { return JSON.parse(await decryptWith(dek, data)); } catch { return null; }
  }
  return data;
}

/**
 * 挑一把能解开云端数据的 DEK：
 *   1) 本地缓存有 —— 直接用（重启、切前后台）
 *   2) 云端有 dek_wrapped 且有密码 —— 解包并缓存（换设备登录）
 *   3) 新账号 / 升级上来的老账号 —— 新建一把，下次 push 带上 kdf 信息
 * 都不满足（只有会话、没密码、也没缓存）返回 null，这次就别碰云端。
 */
async function resolveDek(row, password) {
  const hit = await cachedDek();
  if (hit) return { dek: hit, fresh: false };

  let wrapped = null;
  if (row?.dek_wrapped) {
    try { wrapped = JSON.parse(row.dek_wrapped); } catch { wrapped = null; }
  }
  if (wrapped && row?.kdf_salt && password) {
    try {
      const kek = await deriveKek(password, row.kdf_salt, row.kdf_iter);
      const dek = await unwrapDek(kek, wrapped);
      await cacheDek(dek);
      return { dek, fresh: false };
    } catch { /* 密码对不上或包坏了，交给下面新建 */ }
  }

  if (!password) return null;

  const salt = buf2b64(crypto.getRandomValues(new Uint8Array(16)));
  const kek = await deriveKek(password, salt);
  const { dek, box } = await wrapDek(kek);
  await cacheDek(dek);
  pendingKdf = { salt, iter: KDF_ITER, wrapped: JSON.stringify(box) };
  return { dek, fresh: true };
}

/* ---------- 快照：把本地那套东西塞进一行 ---------- */

/* 云上那份现在有多少条消息。用来判断"谁更全"，避免空的一份把满的盖掉 */
let cloudMsgs = 0;
/* 云端内容读不出来时置真：这次会话不许上行，免得把仅存的一份覆盖掉 */
let cloudNoPush = false;
function snapMsgs(snap) {
  const chats = snap?.chats || {};
  let n = 0;
  Object.keys(chats).forEach((id) => { if (Array.isArray(chats[id])) n += chats[id].length; });
  return n;
}
function localMsgs() {
  let n = 0;
  Object.keys(CHARS).forEach((id) => { n += loadLconv(id).length; });
  return n;
}

function accountSnapshot() {
  const chats = {};
  Object.keys(CHARS).forEach((id) => { chats[id] = loadLconv(id); });
  return {
    v: 1,
    me: localIdentity(),
    chars: charPrefs(),
    avatars: state.avatars || {},
    bg: state.bg || null,
    stickers: state.stickers || [],
    chats,
    model: { provider: cfg.provider, model: cfg.model, think: !!cfg.think, effort: cfg.effort },
    balanceAt: state.balance?.at || null,
    /* 打卡只带元数据和缩略图：原图留在这台手机上，不然整包 JSON 会被照片撑爆 */
    checkins: window.Checkin ? window.Checkin.syncList() : [],
    map: window.Checkin ? window.Checkin.mapCfg() : null,
  };
}

async function pushAccount(force) {
  const c = cloudClient();
  const uid = cloudUser?.id;
  if (!c || !uid || syncing) return;
  if (cloudNoPush) { console.warn('[cloud] 云端内容读不出来，这次不上行'); return; }
  syncing = true;
  try {
    /* 没有 DEK 就绝不写：宁可这次不同步，也不能把明文推到云上 */
    const dek = await cachedDek();
    if (!dek) { console.warn('[cloud] 没有数据密钥，跳过这次同步'); return; }

    const snap = accountSnapshot();
    const mine = snapMsgs(snap);
    /* 本机是空的、云上有内容 —— 绝不能拿空的那份去盖满的。
       以前没有这道闸，换包后第一次登录就把云上的记录冲成 0 条了。 */
    if (!force && cloudMsgs > mine) {
      console.warn(`[cloud] 云上 ${cloudMsgs} 条 > 本机 ${mine} 条，这次不推`);
      return;
    }
    const unlock = await unlockInfo();
    if (cfg.key.trim() && unlock) {
      snap.keyEnc = { ...(await encryptWith(unlock.key, cfg.key.trim())), salt: unlock.salt };
    }
    const payload = {
      data: await sealSnapshot(dek, snap),
      nickname: null,        // 昵称已经在密文里了，明文列不再写
      updated_at: new Date().toISOString(),
    };
    /* 刚建的 DEK：盐和包一起上行，换设备才解得开 */
    if (pendingKdf) {
      payload.kdf_salt = pendingKdf.salt;
      payload.kdf_iter = pendingKdf.iter;
      payload.dek_wrapped = pendingKdf.wrapped;
    }
    let res = await c.database.from('yueliao_profile').update(payload).eq('owner_id', uid).select();
    if (!res.error && (!res.data || !res.data.length)) {
      res = await c.database.from('yueliao_profile').insert(payload).select();
      if (res.error && res.error.code === '23505') {
        res = await c.database.from('yueliao_profile').update(payload).eq('owner_id', uid).select();
      }
    }
    if (res.error) throw res.error;
    pendingKdf = null;
    cloudMsgs = mine;
    safeSet(LSNAP_KEY, String(Date.now()));
  } catch (error) {
    /* 同步失败不打断聊天，下次改动再试 */
    console.warn('[cloud] push failed:', error?.message || error);
  } finally {
    syncing = false;
  }
}

function scheduleSync() {
  if (!cloudUser) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(pushAccount, 1500);
}

async function pullAccount() {
  const c = cloudClient();
  if (!c || !cloudUser) return null;
  /* 必须按账号过滤：不筛的话 RLS 一旦松一点就会把别人的那份拉过来 */
  const { data, error } = await c.database.from('yueliao_profile')
    .select('owner_id, data, kdf_salt, kdf_iter, dek_wrapped, updated_at')
    .eq('owner_id', cloudUser.id)
    .limit(1);
  if (error) throw error;
  return (data && data[0]) || null;
}

/* 升级上来的老装机：会话还在、但没有密钥缓存，云备份暂时锁着。
   本机数据照常用，去账号页重新输一次密码就能接上——不弹窗、不拦路。 */
let lockedHinted = false;
function lockedHintOnce() {
  if (lockedHinted) return;
  lockedHinted = true;
  setTimeout(() => toast('云备份要重新登录一次才能接上，本机记录都在'), 1500);
}

/**
 * 拉云端那份并解开。返回 { row, snap, dek }。
 * 三种「读不出内容」的情况都要挡住，因为 push 会覆盖：
 *   locked —— 只有会话、没有密码也没有缓存密钥
 *   broken —— 云上明明有信封却解不开（密码对不上 / 备份坏了）
 */
async function loadCloud(password) {
  const row = await pullAccount();
  const got = await resolveDek(row, password);
  if (!got) {
    cloudNoPush = true;
    return { row, snap: null, dek: null, locked: true };
  }
  const snap = row ? await openSnapshot(got.dek, row.data) : null;
  const broken = !!row && !!row.dek_wrapped && !snap;
  cloudNoPush = broken;
  cloudMsgs = snap ? snapMsgs(snap) : 0;
  return { row, snap, dek: got.dek, fresh: got.fresh, broken };
}

/* 把云端那份铺回本机；snap 为空表示第一次登录，保留本机现有数据 */
async function applyAccount(snap, password) {
  if (!snap) return false;

  const cloudN = snapMsgs(snap);
  const localN = localMsgs();
  cloudMsgs = Math.max(cloudMsgs, cloudN);
  /* 本机这份更全 —— 换设备/换包之前的老记录还在手机上。
     这时候按云上那份（可能是空的）铺回去，等于把仅存的一份也删了。
     所以先留本机，再把它推上去，让云上也补齐。 */
  if (localN > cloudN) {
    toast('本机记录比云上多，先留着本机的');
    pushAccount(true);
    return false;
  }

  Object.keys(CHARS).forEach((id) => safeDel('yueliao.conv.' + id));
  Object.keys(convs).forEach((k) => delete convs[k]);
  Object.keys(loaded).forEach((k) => delete loaded[k]);

  if (snap.chars) saveCharPrefs(snap.chars);
  state.avatars = snap.avatars || {};
  if (snap.bg) state.bg = snap.bg;
  if (Array.isArray(snap.stickers)) state.stickers = snap.stickers;
  savePrefs();

  if (snap.model) {
    cfg.provider = snap.model.provider || 'deepseek';
    cfg.model = snap.model.model || '';
    cfg.think = !!snap.model.think;
    cfg.effort = snap.model.effort || 'high';
    cfg.mode = 'key';
    saveCfg();
  }

  if (snap.keyEnc && snap.keyEnc.salt) {
    try {
      const key = password ? await deriveKey(password, snap.keyEnc.salt) : await unlockCached();
      if (key) {
        cfg.key = await decryptWith(key, snap.keyEnc);
        saveCfg();
        if (password) await cacheUnlock(key, snap.keyEnc.salt);
      }
    } catch {
      cfg.key = '';
      saveCfg();
      toast('Key 没能解出来，请在设置里重新填一次');
    }
  }

  const chats = snap.chats || {};
  Object.keys(chats).forEach((id) => {
    if (Array.isArray(chats[id])) saveLconv(id, chats[id]);
    loaded[id] = false;
  });

  if (snap.me && (snap.me.name || snap.me.avatar)) safeSet(LME_KEY, JSON.stringify(snap.me));
  /* 打卡：只回填元数据和缩略图，原图本来就不上传 */
  if (window.Checkin) window.Checkin.applySnap(snap.checkins, snap.map);
  syncChars();
  return true;
}

/* ---------- 登录 / 注册 ---------- */
function accHint(text, kind) {
  const el = $('#accHint');
  if (!el) return;
  el.textContent = text;
  el.className = 'hint' + (kind ? ' ' + kind : '');
  el.style.textAlign = 'center';
}

function enterCloud(user, snap, row) {
  cloudUser = user;
  safeSet(LACC_KEY, JSON.stringify({ id: user.id, email: user.email || '' }));
  window.Feedback?.refreshAdmin(true);
  /* 名字优先用云上那份名片里的名字（现在它在密文里，不在明文列） */
  const name = snap?.me?.name || me?.name || (user.email || '').split('@')[0] || '我';
  bootLocal(name);
  if (!row) pushAccount();   // 新账号：把本机这份推上去
}

async function cloudLogin(email, password) {
  const c = cloudClient();
  if (!c) throw new Error('账号服务没加载成功，检查一下网络');
  const { data, error } = await c.auth.signInWithPassword({ email, password });
  if (error) throw new Error(authMsg(error));
  /* 先认人再取密钥：DEK 是按账号分仓的 */
  cloudUser = data.user;
  cloudNoPush = false;
  cloudMsgs = 0;
  let cloud = { row: null, snap: null };
  try { cloud = await loadCloud(password); } catch { /* 断网也让她先开门 */ }
  if (cloud.broken) {
    toast('云端那份打不开，可能是密码改过。本机数据没动，先暂停上传');
  }
  await applyAccount(cloud.snap, password);
  if (!(cloud.snap?.keyEnc) && password) {
    try { await newUnlock(password); } catch { /* 忽略 */ }
  }
  enterCloud(data.user, cloud.snap, cloud.row);
}

async function sendRegCode(email) {
  const c = cloudClient();
  if (!c) throw new Error('账号服务没加载成功，检查一下网络');
  const { data, error } = await c.auth.sendOtp({ email });
  if (error) throw new Error(authMsg(error));
  pendingOtp = { email, verificationId: data.verificationId, isExistingUser: data.isExistingUser };
  return data;
}

async function cloudRegister(email, code, password) {
  const c = cloudClient();
  if (!c) throw new Error('账号服务没加载成功，检查一下网络');
  if (!pendingOtp || pendingOtp.email !== email) throw new Error('先点「获取验证码」');
  const { data, error } = await c.auth.verifyOtp({
    email,
    verificationId: pendingOtp.verificationId,
    isExistingUser: pendingOtp.isExistingUser,
    token: code,
    password: pendingOtp.isExistingUser ? undefined : password,
  });
  if (error) throw new Error(authMsg(error));
  pendingOtp = null;
  const user = data?.user || data?.session?.user;
  if (!user) throw new Error('注册没走完，再试一次');
  /* 新账号：先把本机这份留在原地，登录后再推上去 */
  cloudUser = user;
  safeSet(LACC_KEY, JSON.stringify({ id: user.id, email: user.email || email }));
  cloudNoPush = false;
  cloudMsgs = 0;
  /* 新账号要有自己的 DEK；这个账号之前在这台手机上留过就用回那一把 */
  await resolveDek(null, password).catch(() => null);
  /* 用密码包一份新的 Key，之后换设备才能解开 */
  try { await newUnlock(password); } catch { /* 忽略 */ }
  bootLocal(me?.name || email.split('@')[0]);
  pushAccount();
}

/* ================= 备份 / 导出 / 注销 =================
 *
 * 本地加密把数据绑在这台设备上：卸载、换签名重装、换手机都解不开。
 * 所以必须有一条「把人带走」的路 —— 加密不能变成数据的人质。
 * 备份是明文 JSON，由用户自己保管；刻意不带模型 Key（Key 换设备重填一次就好）。
 */
function backupObject() {
  const snap = accountSnapshot();
  return {
    app: 'yuciyuan',
    name: '鱼次元',
    ver: APP_VER,
    at: new Date().toISOString(),
    me: localIdentity(),
    birthday: typeof bdayOf === 'function' ? bdayOf() : '',
    chars: charPrefs(),
    chats: snap.chats,
    checkins: snap.checkins,
    map: snap.map,
    bg: snap.bg,
    avatars: snap.avatars,
    stickers: snap.stickers,
  };
}

function backupFileName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `yuciyuan-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}.json`;
}

function exportData() {
  let text;
  try { text = JSON.stringify(backupObject(), null, 1); }
  catch (e) { return toast('打包失败：' + (e.message || e)); }
  if (window.YueliaoShell?.exportText) {
    toast('选个位置存下来');
    window.YueliaoShell.exportText(backupFileName(), text);
    return;
  }
  /* 网页版：直接下载 */
  try {
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = backupFileName();
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    toast('备份已下载');
  } catch {
    toast('这个浏览器不让下载，换手机 App 里导出');
  }
}
window.__ylExport = (ok, msg) => {
  toast(ok ? '备份已保存' : `没存成：${msg || '未知原因'}`);
};

function importData() {
  if (window.YueliaoShell?.importText) { window.YueliaoShell.importText(); return; }
  const inp = document.createElement('input');
  inp.type = 'file';
  inp.accept = 'application/json,.json';
  inp.onchange = () => {
    const f = inp.files && inp.files[0];
    if (!f) return;
    const fr = new FileReader();
    fr.onload = () => applyBackupText(String(fr.result || ''));
    fr.readAsText(f);
  };
  inp.click();
}
window.__ylImport = (ok, text) => {
  if (!ok) return toast('没读到：' + (text || '未知原因'));
  applyBackupText(text);
};

/* 备份是外来文件：只认已知字段和类型，别让它往 DOM 里塞奇怪的东西。
   正常导出的数据和这里一一对应；不认识的一律丢掉。 */
function sanitizeMsgs(list) {
  if (!Array.isArray(list)) return [];
  const clip = (v, n) => String(v == null ? '' : v).slice(0, n);
  return list.slice(-800).map((m) => {
    if (!m || typeof m !== 'object') return null;
    const type = ['text', 'sticker', 'voice'].includes(m.type) ? m.type : 'text';
    const out = {
      id: typeof m.id === 'string' ? clip(m.id, 64) : `m${Math.random().toString(36).slice(2)}`,
      from: m.from === 'me' ? 'me' : 'her',
      ts: Number(m.ts) || Date.now(),
      type,
      text: clip(m.text, 8000),
    };
    if (m.bday) out.bday = true;
    if (type === 'sticker' && m.extra) {
      out.extra = { kind: m.extra.kind === 'img' ? 'img' : 'emoji', v: clip(m.extra.v, 2000000) };
    }
    if (type === 'voice' && m.extra) {
      out.extra = { dur: clip(m.extra.dur || '0:05', 8), src: clip(m.extra.src, 2000000) };
    }
    return out;
  }).filter(Boolean);
}

function applyBackupText(text) {
  let obj;
  try { obj = JSON.parse(text); } catch { return toast('这个文件不是备份'); }
  if (!obj || obj.app !== 'yuciyuan' || !obj.chats) return toast('这个文件不是鱼次元的备份');
  const n = Object.keys(obj.chats).reduce((a, k) => a + (Array.isArray(obj.chats[k]) ? obj.chats[k].length : 0), 0);
  if (!confirm(`要把备份里的 ${n} 条记录搬回来吗？\n本机同一位伙伴的记录会被覆盖。`)) return;
  try {
    if (obj.chars && typeof obj.chars === 'object') saveCharPrefs(obj.chars);
    Object.keys(obj.chats).forEach((id) => {
      if (!/^[a-z0-9_-]{1,32}$/i.test(id)) return;      // 伙伴 id 只可能是这几种字符
      const list = sanitizeMsgs(obj.chats[id]);
      if (list.length) saveLconv(id, list);
    });
    if (obj.me && typeof obj.me === 'object') {
      const me0 = {
        name: String(obj.me.name || '').slice(0, 40),
        avatar: typeof obj.me.avatar === 'string' ? obj.me.avatar.slice(0, 2000000) : '',
        birthday: typeof obj.me.birthday === 'string' ? obj.me.birthday.slice(0, 10) : '',
      };
      safeSet(LME_KEY, JSON.stringify(me0));
    }
    if (obj.checkins && window.Checkin) window.Checkin.applySnap(obj.checkins, obj.map);
    toast('搬回来了，正在刷新');
    setTimeout(() => location.reload(), 900);
  } catch (e) {
    toast('导入失败：' + (e.message || e));
  }
}

/* 清本机：只动自己的键，别把同源下别人的东西一起端了 */
function wipeLocalData() {
  const ks = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && (k.indexOf('yueliao.') === 0 || k.indexOf('zy.') === 0)) ks.push(k);
    }
  } catch { /* 忽略 */ }
  ks.forEach((k) => safeDel(k));
  try { indexedDB.deleteDatabase('yueliao-photos'); } catch { /* 忽略 */ }
}

/* 注销：先删云上那一行（RLS 只允许删自己的），再清本机。
   邮箱本身在账号服务里，客户端没有删除权限 —— 隐私政策里写明了联系作者处理。 */
async function deleteAccount() {
  if (!cloudUser) return;
  if (!confirm('注销会删掉云上的聊天、伙伴、打卡，并把本机清空。\n删了就找不回来 —— 建议先「导出我的数据」。\n\n继续？')) return;
  if (!confirm('最后确认：真的要注销吗？')) return;
  const c = cloudClient();
  try {
    if (c) {
      const { error } = await c.database.from('yueliao_profile').delete().eq('owner_id', cloudUser.id);
      if (error) throw error;
    }
  } catch (e) {
    return toast('云端没删干净：' + (e.message || e) + '，稍后再试');
  }
  try { await c?.auth.signOut(); } catch { /* 忽略 */ }
  cloudUser = null;
  wipeLocalData();
  toast('已注销，数据已删除');
  setTimeout(() => location.reload(), 800);
}

async function cloudLogout() {
  try { await cloudClient()?.auth.signOut(); } catch { /* 忽略 */ }
  cloudUser = null;
  safeDel(LACC_KEY);
  safeDel(LUNLOCK_KEY);
  safeDel(LSNAP_KEY);
  /* 独立模式下本机还留着自己的名字和头像：不清掉的话，下次开机直接又进去了，
     看起来就像「退了个假账号」。聊天记录不动，重新登录还能拿回来。 */
  if (keyMode()) safeDel(LME_KEY);
  window.Feedback?.refreshAdmin(true);
}

/* 启动时：有会话就直接进 */
async function tryCloudBoot() {
  const c = cloudClient();
  if (!c) return false;
  try {
    const { data } = await c.auth.getSession();
    if (!data || !data.user) return false;
    cloudUser = data.user;
    window.Feedback?.refreshAdmin(true);
    let cloud = { row: null, snap: null };
    try { cloud = await loadCloud(null); } catch { /* 断网也让她先开门 */ }
    await applyAccount(cloud.snap, null).catch(() => {});
    const name = cloud.snap?.me?.name || me?.name || (data.user.email || '').split('@')[0] || '我';
    bootLocal(name);
    /* 没有缓存密钥（升级上来的老装机）：云备份暂时锁着，本机照常用 */
    if (cloud.locked) lockedHintOnce();
    if (!cloud.row) pushAccount();
    return true;
  } catch {
    return false;
  }
}

/* ---------- 账号页交互 ---------- */
$$('[data-acctab]').forEach((el) => {
  el.onclick = () => {
    const tab = el.dataset.acctab;
    $$('[data-acctab]').forEach((x) => x.classList.toggle('on', x === el));
    $('#accLogin').hidden = tab !== 'login';
    $('#accReg').hidden = tab !== 'reg';
    accHint(tab === 'reg'
      ? '填邮箱收个验证码，设个密码就成。密码也用来加密云端备份。'
      : '密码既是登录凭据，也是解开云端备份的钥匙。');
  };
});

$('#accSkip').onclick = () => {
  go('login');
  applyBg();
  paintModelUI();
};

/* 名字页 → 账号页：退出登录后想换个号，或者本来就是老用户，从这里回去 */
$('#loginToAcct').onclick = () => {
  go('account');
  accHint('');
};

$('#accLoginBtn').onclick = async () => {
  const btn = $('#accLoginBtn');
  const email = $('#accEmail').value.trim();
  const pass = $('#accPass').value;
  if (!email || !pass) return accHint('邮箱和密码都要填', 'bad');
  btn.disabled = true;
  const old = btn.textContent;
  btn.textContent = '登录中…';
  try {
    await cloudLogin(email, pass);
    accHint('');
  } catch (error) {
    accHint(error.message || '登录失败', 'bad');
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
};

$('#accPass').onkeydown = (e) => { if (e.key === 'Enter') $('#accLoginBtn').click(); };

let regTimer = null;
$('#regSend').onclick = async () => {
  const el = $('#regSend');
  const email = $('#regEmail').value.trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return accHint('邮箱格式好像不对', 'bad');
  if (el.dataset.wait === '1') return;
  el.dataset.wait = '1';
  el.textContent = '发送中…';
  try {
    const data = await sendRegCode(email);
    accHint(data.isExistingUser ? '这个邮箱注册过了，切到「登录」就行' : '验证码发出去了，去邮箱看看', 'ok');
    let left = 60;
    el.textContent = `${left}s`;
    regTimer = setInterval(() => {
      left -= 1;
      if (left <= 0) {
        clearInterval(regTimer);
        el.dataset.wait = '0';
        el.textContent = '重新发送';
      } else el.textContent = `${left}s`;
    }, 1000);
  } catch (error) {
    el.dataset.wait = '0';
    el.textContent = '获取验证码';
    accHint(error.message || '验证码没发出去', 'bad');
  }
};

$('#accRegBtn').onclick = async () => {
  const btn = $('#accRegBtn');
  const email = $('#regEmail').value.trim();
  const code = $('#regCode').value.trim();
  const pass = $('#regPass').value;
  if (!pendingOtp) return accHint('先点一下「获取验证码」', 'bad');
  if (!code) return accHint('把邮箱里的验证码填上', 'bad');
  if (String(pass).length < 6) return accHint('密码至少 6 位', 'bad');
  btn.disabled = true;
  const old = btn.textContent;
  btn.textContent = '注册中…';
  try {
    await cloudRegister(email, code, pass);
    accHint('');
  } catch (error) {
    accHint(error.message || '注册失败', 'bad');
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
};

/* 旧版本（appassets 来源）的数据搬一次：换了域名，两套 localStorage 不互通 */
function importLegacy() {
  return new Promise((resolve) => {
    if (!IN_SHELL || safeGet(MIGRATED_KEY)) return resolve(0);
    let done = false;
    let frame = null;
    const finish = (n) => {
      if (done) return;
      done = true;
      window.removeEventListener('message', onMsg);
      if (frame) frame.remove();
      safeSet(MIGRATED_KEY, '1');
      resolve(n);
    };
    const onMsg = (e) => {
      const dump = e.data && e.data.__yueliaoLegacy;
      if (!dump || typeof dump !== 'object') return;
      let n = 0;
      Object.keys(dump).forEach((k) => {
        /* 身份和钥匙不搬：换新版本就是要重新登录 */
        if (k === 'yueliao.me' || k === 'yueliao.account' || k === LUNLOCK_KEY) return;
        if (safeGet(k)) return;
        safeSet(k, dump[k]);
        n += 1;
      });
      finish(n);
    };
    window.addEventListener('message', onMsg);
    frame = document.createElement('iframe');
    frame.style.display = 'none';
    frame.src = 'https://appassets.androidplatform.net/migrate.html';
    document.body.appendChild(frame);
    setTimeout(() => finish(0), 2500);
  });
}

/* ================= 开屏 ================= */

/* ---------- 隐私政策门 ----------
 * 上架硬要求：点了同意才允许有任何收集。所以这里是一道硬闸 ——
 * 没同意之前不初始化账号服务、不同步、不调模型，连本地身份都不读。
 * 网页版没有 exitApp，只能提示用户关页面。 */
const PRIVACY_KEY = 'zy.privacy';
const PRIVACY_VER = '1';

function privacyAgreed() {
  return safeGet(PRIVACY_KEY) === PRIVACY_VER;
}

function showPrivacyGate() {
  const g = $('#gate');
  if (!g) { bootSequence(); return; }   // 结构被改坏了：宁可放行，别把用户关在门外
  g.hidden = false;

  $('#gateNo').onclick = () => {
    if (window.YueliaoShell?.exitApp) {
      window.YueliaoShell.exitApp();
      return;
    }
    const tip = $('#gateTip');
    if (tip) tip.textContent = '那就先到这里。直接关掉这个页面就行。';
  };
  $('#gateYes').onclick = () => {
    safeSet(PRIVACY_KEY, PRIVACY_VER);
    g.hidden = true;
    bootSequence();
  };
  $('#gateMore').onclick = () => { $('#privacySheet')?.classList.add('on'); };
  const mask = $('#privacySheet .mask');
  if (mask) mask.onclick = () => $('#privacySheet')?.classList.remove('on');
  document.querySelectorAll('#privacySheet [data-close]').forEach((el) => {
    el.onclick = () => $('#privacySheet')?.classList.remove('on');
  });
}

async function bootSequence() {
  const km = keyMode();
  if (!km) {
    if (token) boot();
    else { go('login'); applyBg(); paintModelUI(); }
    return;
  }
  const moved = await importLegacy();
  if (moved) setTimeout(() => toast(`把旧版本里的 ${moved} 项数据搬过来了`), 800);
  if (await tryCloudBoot()) return;
  if (localIdentity()?.name) { bootLocal(localIdentity().name); return; }
  if (cloudClient()) { go('account'); applyBg(); }
  else { go('login'); applyBg(); paintModelUI(); }
}

(async function startApp() {
  if (!privacyAgreed()) { showPrivacyGate(); return; }
  try {
    await bootSequence();
  } catch (e) {
    /* 启动链里任何一步炸了（迁移失败、云端超时、存储读不出来），
       都不能把用户留在白屏上：退回登录页，至少还能再试一次 */
    console.warn('[boot]', e);
    try { go('login'); applyBg(); paintModelUI(); } catch { /* 忽略 */ }
  }
})();

/* ================= PWA ================= */
/* 注册 Service Worker：Chrome 靠这个判断「可安装」，顺带断网时兜个底 */
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {
      /* 注册失败不影响正常使用 */
    });
  });
}
