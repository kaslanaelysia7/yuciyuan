/* 鱼次元 · 建议信箱
 *
 * 前端只做两件事：把话寄出去；如果你是管理员，把大家的话收回来。
 * 数据在 public.yueliao_feedback，读权限由 RLS 限死在 yueliao_admin 白名单上，
 * 所以普通用户就算拿到接口也读不到别人的反馈。
 */
(function () {
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));
  const AKEY = 'yueliao.admin';
  const KIND = { idea: '想要的功能', bug: '哪里不对', other: '随便说说' };

  let admin = false;
  let kind = 'idea';
  let cache = [];
  let lastAt = 0;

  function client() {
    try { return typeof cloudClient === 'function' ? cloudClient() : null; } catch { return null; }
  }
  function user() {
    try { return typeof cloudUser !== 'undefined' ? cloudUser : null; } catch { return null; }
  }
  function esc(s) {
    return typeof escapeHtml === 'function' ? escapeHtml(s) : String(s == null ? '' : s);
  }
  function say(s) { if (typeof toast === 'function') toast(s); }

  function whenOf(iso) {
    const d = new Date(iso || Date.now());
    if (isNaN(d.getTime())) return '';
    const now = new Date();
    const hm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    if (d.toDateString() === now.toDateString()) return '今天 ' + hm;
    if (d.getFullYear() === now.getFullYear()) return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hm;
    return d.getFullYear() + '/' + (d.getMonth() + 1) + '/' + d.getDate();
  }

  /* ---------------- 我是管理员吗 ---------------- */
  async function refreshAdmin(force) {
    if (!force && Date.now() - lastAt < 60000) return admin;
    lastAt = Date.now();
    const c = client();
    const u = user();
    if (!c || !u) {
      admin = false;
      paint();
      return false;
    }
    try {
      const { data, error } = await c.database.from('yueliao_admin').select('uid').limit(1);
      admin = !error && Array.isArray(data) && data.length > 0;
    } catch {
      admin = false;
    }
    try { localStorage.setItem(AKEY, admin ? '1' : ''); } catch { }
    paint();
    /* 身份变了，右上角版本号旁边要挂上「主人」 */
    if (typeof paintChrome === 'function') { try { paintChrome(); } catch { } }
    if (admin) loadBox().catch(() => { });
    return admin;
  }
  function isAdmin() { return admin; }

  function paint() {
    const row = $('#fbBoxRow');
    if (row) row.hidden = !admin;
    const n = $('#fbNew');
    if (n) {
      const unread = cache.filter((x) => x.status === 'new').length;
      n.textContent = unread ? String(unread) : '';
    }
  }

  /* ---------------- 写信 ---------------- */
  function openWrite() {
    const sheet = $('#fbSheet');
    if (!sheet) return;
    $('#fbBody').value = '';
    $('#fbContact').value = user()?.email || '';
    kind = 'idea';
    paintKinds();
    countBody();
    sheet.classList.add('on');
    setTimeout(() => { try { $('#fbBody').focus(); } catch { } }, 260);
  }
  function closeWrite() { $('#fbSheet')?.classList.remove('on'); }

  function paintKinds() {
    $$('#fbKinds .fb-k').forEach((el) => el.classList.toggle('on', el.dataset.kind === kind));
  }
  function countBody() {
    const n = $('#fbCount');
    const v = $('#fbBody')?.value || '';
    if (n) n.textContent = v.length + ' / 1000';
  }

  async function submit() {
    const body = ($('#fbBody')?.value || '').trim();
    if (body.length < 4) { say('再多写几个字，不然我看不懂'); return; }
    const btn = $('#fbSend');
    if (btn) { btn.textContent = '寄出中…'; btn.style.opacity = '.6'; }
    const payload = {
      uid: user()?.id || null,
      email: user()?.email || null,
      nickname: (typeof me !== 'undefined' && me?.name) ? String(me.name).slice(0, 24) : null,
      kind,
      body: body.slice(0, 1000),
      contact: ($('#fbContact')?.value || '').trim().slice(0, 60) || null,
      app_ver: window.APP_VER || null,
    };
    try {
      const c = client();
      if (!c) throw new Error('账号服务没加载成功，检查一下网络');
      const { error } = await c.database.from('yueliao_feedback').insert(payload);
      if (error) throw error;
      closeWrite();
      say('寄出去了，谢谢你');
      lastAt = 0;
      refreshAdmin(true).catch(() => { });
    } catch (e) {
      say('没寄出去：' + (e?.message || '网络不通'));
    } finally {
      if (btn) { btn.textContent = '寄出'; btn.style.opacity = ''; }
    }
  }

  /* ---------------- 收信（仅管理员） ---------------- */
  async function loadBox() {
    const c = client();
    if (!c || !admin) return cache;
    const { data, error } = await c.database
      .from('yueliao_feedback')
      .select('id,uid,email,nickname,kind,body,contact,app_ver,status,created_at')
      .limit(200);
    if (error) throw error;
    cache = (Array.isArray(data) ? data : []).slice().sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
    paint();
    if ($('#fbBox')?.classList.contains('on')) renderBox();
    return cache;
  }

  function renderBox() {
    const box = $('#fbList');
    if (!box) return;
    const sub = $('#fbBoxSub');
    if (sub) sub.textContent = cache.length ? cache.length + ' 封' : '';
    if (!cache.length) {
      box.innerHTML = '<div class="fb-empty">信箱是空的。<br>等有人写信过来，这里就会亮。</div>';
      return;
    }
    box.innerHTML = cache.map((x) => {
      const k = KIND[x.kind] || x.kind || '其它';
      const who = x.nickname || (x.email || '').split('@')[0] || (x.uid ? '用户' : '未登录访客');
      const tag = `<span class="fb-tag ${x.kind === 'bug' ? 'bug' : ''}">${esc(k)}</span>`;
      const dot = x.status === 'new' ? '<span class="fb-dot"></span>' : '';
      return `<div class="fb-item${x.status === 'new' ? ' new' : ''}" data-fb="${esc(String(x.id))}">
        <div class="fb-h">${dot}${tag}<span>${esc(whenOf(x.created_at))}</span></div>
        <p class="fb-t">${esc(x.body)}</p>
        <div class="fb-who">${esc(who)}${x.contact ? ' · 想被回复：' + esc(x.contact) : ''}${x.app_ver ? ' · ' + esc(x.app_ver) : ''}</div>
      </div>`;
    }).join('');
    $$('#fbList .fb-item').forEach((el) => {
      el.onclick = () => markRead(el.dataset.fb);
    });
  }

  async function markRead(id) {
    const one = cache.find((x) => String(x.id) === String(id));
    if (!one || one.status !== 'new') return;
    const c = client();
    if (!c) return;
    one.status = 'read';
    paint();
    renderBox();
    try {
      await c.database.from('yueliao_feedback').update({ status: 'read' }).eq('id', id);
    } catch { /* 标记失败不影响看信 */ }
  }

  function openBox() {
    if (!admin) return say('这信箱只有主人能开');
    const sheet = $('#fbBox');
    if (!sheet) return;
    sheet.classList.add('on');
    renderBox();
    loadBox().catch((e) => {
      const box = $('#fbList');
      if (box) box.innerHTML = '<div class="fb-empty">打不开：' + esc(e?.message || '网络不通') + '</div>';
    });
  }
  function closeBox() { $('#fbBox')?.classList.remove('on'); }

  /* ---------------- 绑定 ---------------- */
  function bind() {
    $('#fbOpen') && ($('#fbOpen').onclick = openWrite);
    $('#fbClose') && ($('#fbClose').onclick = closeWrite);
    $('#fbSend') && ($('#fbSend').onclick = submit);
    $('#fbBoxRow') && ($('#fbBoxRow').onclick = openBox);
    $('#fbBoxClose') && ($('#fbBoxClose').onclick = closeBox);
    $('#fbBody') && ($('#fbBody').oninput = countBody);
    $$('#fbKinds .fb-k').forEach((el) => {
      el.onclick = () => { kind = el.dataset.kind || 'idea'; paintKinds(); };
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();

  /* 启动时若已有会话，等恢复流程走完再确认一次身份 */
  setTimeout(() => { if (user()) refreshAdmin(true); }, 1500);

  window.Feedback = { refreshAdmin, isAdmin, paint, loadBox, openBox };
})();
