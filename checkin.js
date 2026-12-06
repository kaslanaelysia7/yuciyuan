/* 鱼次元 · 打卡
 *
 * 分工：
 *   · 照片原图只留这台手机（IndexedDB），换手机不跟走
 *   · 地点、时间、一句话、她的回应 —— 跟着账号同步
 *   · 地图用高德 JS API，Key 由用户在设置里填（没填也能打卡，只是没有地图和地名）
 */
(function () {
  'use strict';

  const CK_KEY = 'yueliao.checkins';
  const MAP_KEY = 'yueliao.map';
  const CK_CHAR = 'yueliao.ckchar';
  const CK_MAX = 120;        // 本机最多留 120 条
  const SYNC_MAX = 60;       // 上云只带 60 条，否则缩略图会把 JSON 撑大
  const NEAR_R = 800;        // 找附近地标的半径（米）

  const $ = (s) => document.querySelector(s);
  const $$ = (s) => document.querySelectorAll(s);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));

  /* ---------------- 存 ---------------- */
  function checkins() {
    try {
      const a = JSON.parse(safeGet(CK_KEY) || '[]');
      return Array.isArray(a) ? a : [];
    } catch { return []; }
  }
  function saveCheckins(list) {
    try { safeSet(CK_KEY, JSON.stringify(list.slice(0, CK_MAX))); } catch { }
    if (typeof scheduleSync === 'function') scheduleSync();
  }
  function mapCfg() {
    try {
      const o = JSON.parse(safeGet(MAP_KEY) || '{}');
      return { key: (o && o.key) || '', sec: (o && o.sec) || '' };
    } catch { return { key: '', sec: '' }; }
  }
  function saveMapCfg(patch) {
    const next = Object.assign(mapCfg(), patch || {});
    try { safeSet(MAP_KEY, JSON.stringify(next)); } catch { }
    if (typeof scheduleSync === 'function') scheduleSync();
  }

  /* 原图库 */
  const DB_NAME = 'yueliao-photos';
  let dbP = null;
  function db() {
    if (dbP) return dbP;
    dbP = new Promise((resolve, reject) => {
      let r;
      try { r = indexedDB.open(DB_NAME, 1); } catch (e) { reject(e); return; }
      r.onupgradeneeded = () => {
        const d = r.result;
        if (!d.objectStoreNames.contains('p')) d.createObjectStore('p');
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    return dbP;
  }
  function idb(op, id, blob) {
    return db().then((d) => new Promise((resolve, reject) => {
      const tx = d.transaction('p', op === 'get' ? 'readonly' : 'readwrite');
      const st = tx.objectStore('p');
      let req;
      if (op === 'get') req = st.get(id);
      else if (op === 'put') req = st.put(blob, id);
      else req = st.delete(id);
      tx.oncomplete = () => resolve(req ? req.result : null);
      tx.onerror = () => reject(tx.error);
    }));
  }
  /* ---------------- 原图：落库前加密 ----------------
   * IndexedDB 和 localStorage 一样躺在 App 私有目录，root / 取证都能整份拖走。
   * 这里用一把 AES-GCM 密钥把照片加密后再写库：密文带 ZYB1 头，取出来才还原。
   * 密钥的 raw 值存在 localStorage 里 —— 那边已经被 Keystore 加密过，等于套了两层。
   */
  const PHOTO_K = 'zy.photo.k';
  const PHOTO_MAGIC = [0x5A, 0x59, 0x42, 0x31];   // "ZYB1"
  let photoKeyP = null;

  function toB64(buf) {
    const u = new Uint8Array(buf);
    let s = '';
    for (let i = 0; i < u.length; i += 8192) {
      s += String.fromCharCode.apply(null, u.subarray(i, i + 8192));
    }
    return btoa(s);
  }
  function fromB64(str) {
    const bin = atob(str);
    const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return u;
  }
  function blobBuf(blob) {
    if (blob.arrayBuffer) return blob.arrayBuffer();
    return new Promise((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => res(fr.result);
      fr.onerror = () => rej(fr.error);
      fr.readAsArrayBuffer(blob);
    });
  }
  function photoKey() {
    if (photoKeyP) return photoKeyP;
    photoKeyP = (async () => {
      if (!window.crypto || !crypto.subtle) return null;
      const saved = safeGet(PHOTO_K);
      if (saved) {
        return crypto.subtle.importKey('raw', fromB64(saved), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
      }
      const k = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
      safeSet(PHOTO_K, toB64(await crypto.subtle.exportKey('raw', k)));
      return k;
    })().catch(() => null);
    return photoKeyP;
  }

  const putRaw = (id, blob) => idb('put', id, blob);
  const getRaw = (id) => idb('get', id).catch(() => null);
  const delPhoto = (id) => idb('del', id).catch(() => null);

  async function putPhoto(id, blob) {
    const k = await photoKey();
    if (!k || !blob) return putRaw(id, blob);
    try {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, k, await blobBuf(blob));
      const out = new Uint8Array(4 + 12 + ct.byteLength);
      out.set(PHOTO_MAGIC, 0);
      out.set(iv, 4);
      out.set(new Uint8Array(ct), 16);
      return putRaw(id, new Blob([out], { type: 'application/octet-stream' }));
    } catch {
      /* 加密失败就照旧存明文：照片不能因为加密坏了就丢 */
      return putRaw(id, blob);
    }
  }

  async function getPhoto(id) {
    const rec = await getRaw(id);
    if (!rec) return null;
    const isSealed = rec.size > 16 && rec.type === 'application/octet-stream';
    if (!isSealed) return rec;                 // 老版本留下的明文照片，直接能看
    const k = await photoKey();
    if (!k) return null;                       // 换了签名重装：旧照片解不开
    try {
      const buf = new Uint8Array(await blobBuf(rec));
      if (buf[0] !== PHOTO_MAGIC[0] || buf[3] !== PHOTO_MAGIC[3]) return rec;
      const iv = buf.slice(4, 16);
      const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, k, buf.slice(16));
      return new Blob([pt], { type: 'image/jpeg' });
    } catch {
      return null;
    }
  }

  /* ---------------- 时间 ---------------- */
  function p2(n) { return String(n).padStart(2, '0'); }
  function dayOf(t) {
    const d = new Date(t), n = new Date();
    const same = d.toDateString() === n.toDateString();
    if (same) return '今天';
    const y = new Date(n.getTime() - 86400000);
    if (d.toDateString() === y.toDateString()) return '昨天';
    return `${d.getMonth() + 1}月${d.getDate()}日`;
  }
  function hm(t) { const d = new Date(t); return `${p2(d.getHours())}:${p2(d.getMinutes())}`; }
  function whenOf(t) { return `${dayOf(t)} ${hm(t)}`; }

  /* ---------------- 地图 ---------------- */
  let amapP = null;
  let map = null, geocoder = null, ps = null, marker = null;
  let pos = null, near = [], chosen = null, lastAddr = '';
  let draft = null;
  const pending = new Set();   // 正在等她回应的打卡 id
  let stream = null, facing = 'environment';
  let bound = false;

  function amapReady() { return !!window.AMap; }

  function loadAmap() {
    const c = mapCfg();
    if (!c.key) return Promise.reject(new Error('没填高德 Key'));
    if (window.AMap) return Promise.resolve(window.AMap);
    if (amapP) return amapP;
    amapP = new Promise((resolve, reject) => {
      if (c.sec) window._AMapSecurityConfig = { securityJsCode: c.sec };
      const s = document.createElement('script');
      s.src = 'https://webapi.amap.com/maps?v=2.0&key=' + encodeURIComponent(c.key)
        + '&plugin=AMap.Geocoder,AMap.PlaceSearch';
      s.onload = () => (window.AMap ? resolve(window.AMap) : reject(new Error('地图脚本没生效')));
      s.onerror = () => reject(new Error('连不上高德'));
      document.head.appendChild(s);
    });
    return amapP;
  }

  function showMask(title, sub, btn) {
    const m = $('#ckMask');
    if (!m) return;
    m.hidden = false;
    $('#ckMaskT').textContent = title;
    $('#ckMaskS').textContent = sub;
    $('#ckMaskBtn').textContent = btn || '去设置';
  }
  function hideMask() { const m = $('#ckMask'); if (m) m.hidden = true; }

  async function ensureMap() {
    const AMap = await loadAmap();
    if (map) return AMap;
    map = new AMap.Map('ckMap', {
      zoom: 16, viewMode: '2D', mapStyle: 'amap://styles/dark', showLabel: true,
      zoomControl: false, resizeEnable: true,
    });
    geocoder = new AMap.Geocoder({ radius: 400, extensions: 'base' });
    ps = new AMap.PlaceSearch({ pageSize: 10, extensions: 'base' });
    return AMap;
  }

  function drawMarker() {
    if (!map || !pos || !window.AMap) return;
    if (!marker) {
      marker = new AMap.Marker({
        position: [pos.lng, pos.lat],
        anchor: 'center',
        content: '<div style="width:14px;height:14px;border-radius:50%;background:#5FD3C4;'
          + 'box-shadow:0 0 0 4px rgba(95,211,196,.22),0 0 14px rgba(95,211,196,.9)"></div>',
      });
      map.add(marker);
    } else {
      marker.setPosition([pos.lng, pos.lat]);
    }
    map.setCenter([pos.lng, pos.lat]);
  }

  function reverse(lat, lng) {
    return new Promise((resolve) => {
      if (!geocoder) return resolve('');
      try {
        geocoder.getAddress([lng, lat], (status, result) => {
          const rc = result && result.regeocode;
          resolve(status === 'complete' && rc ? (rc.formattedAddress || '') : '');
        });
      } catch { resolve(''); }
    });
  }

  function findNear(lat, lng) {
    return new Promise((resolve) => {
      if (!ps) return resolve([]);
      try {
        ps.searchNearBy('', [lng, lat], NEAR_R, (status, result) => {
          const l = result && result.poiList && result.poiList.pois;
          if (status !== 'complete' || !l) return resolve([]);
          resolve(l.slice(0, 8).map((x) => ({
            name: x.name, dist: x.distance, type: x.type || '',
            lat: x.location ? x.location.lat : lat,
            lng: x.location ? x.location.lng : lng,
          })));
        });
      } catch { resolve([]); }
    });
  }

  function chips() {
    const box = $('#ckNear');
    if (!box) return;
    if (!near.length) { box.innerHTML = ''; box.style.display = 'none'; return; }
    box.style.display = '';
    box.innerHTML = near.map((p, i) => {
      const d = p.dist >= 1000 ? (p.dist / 1000).toFixed(1) + 'km' : Math.round(p.dist) + 'm';
      const on = chosen && chosen.name === p.name ? ' on' : '';
      return `<div class="ck-chip${on}" data-near="${i}"><b>${esc(p.name)}</b><span>${d}</span></div>`;
    }).join('');
    $$('#ckNear [data-near]').forEach((el) => {
      el.onclick = () => {
        chosen = near[Number(el.dataset.near)] || null;
        chips();
        if (draft) { draft.place = chosen.name; draft.lat = chosen.lat; draft.lng = chosen.lng; paintSheetPlace(); }
        if (map && chosen) map.setZoomAndCenter(17, [chosen.lng, chosen.lat]);
        const sub = $('#ckGoSub');
        if (sub) sub.textContent = '就定在「' + chosen.name + '」';
      };
    });
  }

  /* "浙江省杭州市西湖区北山街78号" → 取尾部，别把标题撑爆 */
  function shortAddr() {
    if (!lastAddr) return '';
    return lastAddr.length > 18 ? lastAddr.slice(-18) : lastAddr;
  }

  function geoErr(e) {
    const c = e && e.code;
    if (c === 1) return '定位权限被拒了 —— 手机设置 → 应用 → 鱼次元 → 权限，把「位置」改成允许';
    if (c === 2) return '定位没开 —— 下拉通知栏把「位置信息」打开';
    if (c === 3) return '定位超时，走到窗边再试一次';
    return '定位失败，再试一次';
  }

  function getPos() {
    return new Promise((resolve, reject) => {
      if (!navigator.geolocation) return reject(new Error('这个环境不支持定位'));
      navigator.geolocation.getCurrentPosition(
        (p) => resolve({ lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy || 0 }),
        (e) => reject(new Error(geoErr(e))),
        { enableHighAccuracy: true, timeout: 13000, maximumAge: 20000 }
      );
    });
  }

  async function locate(quiet) {
    const txt = $('#ckLocTxt');
    if (txt) txt.textContent = '正在定位…';
    let p;
    try {
      p = await getPos();
    } catch (e) {
      if (txt) txt.textContent = '定位失败';
      if (!quiet) toast(e.message);
      return null;
    }
    pos = p;
    if (txt) txt.textContent = '已定位 · 精度约 ' + Math.round(p.acc) + 'm';
    drawMarker();

    const hasMap = amapReady();
    if (hasMap) {
      const [addr, list] = await Promise.all([reverse(p.lat, p.lng), findNear(p.lat, p.lng)]);
      lastAddr = addr || '';
      near = list.length ? list : [];
      if (near.length) chosen = chosen || near[0];
      chips();
    }

    const sub = $('#ckGoSub');
    if (sub) {
      if (chosen) sub.textContent = '这里最近是「' + chosen.name + '」';
      else if (lastAddr) sub.textContent = lastAddr;
      else sub.textContent = '点一下，拍张照留下这一刻';
    }
    if (draft) paintSheetPlace();
    return p;
  }

  /* ---------------- 拍照 ---------------- */
  function stopCam() {
    if (stream) {
      stream.getTracks().forEach((t) => { try { t.stop(); } catch { } });
      stream = null;
    }
    const v = $('#camVideo');
    if (v) v.srcObject = null;
  }

  async function startCam() {
    stopCam();
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: facing, width: { ideal: 1440 }, height: { ideal: 1920 } },
      audio: false,
    });
    const v = $('#camVideo');
    v.srcObject = stream;
    try { await v.play(); } catch { }
  }

  async function openCam() {
    if (!draft) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      $('#ckFile').click();
      return;
    }
    $('#camSheet').classList.add('on');
    try {
      await startCam();
    } catch (e) {
      $('#camSheet').classList.remove('on');
      stopCam();
      toast('打不开相机，先从相册挑一张');
      $('#ckFile').click();
    }
  }

  function thumbOf(cv) {
    const sc = Math.min(1, 260 / Math.max(cv.width, cv.height));
    const t = document.createElement('canvas');
    t.width = Math.max(1, Math.round(cv.width * sc));
    t.height = Math.max(1, Math.round(cv.height * sc));
    t.getContext('2d').drawImage(cv, 0, 0, t.width, t.height);
    /* 260px / q0.5：一张 5~8KB，同步 60 条也就几百 KB */
    return t.toDataURL('image/jpeg', 0.5);
  }

  function shoot() {
    const v = $('#camVideo');
    const w = v.videoWidth, h = v.videoHeight;
    if (!w || !h) { toast('相机还没准备好，等一下'); return; }
    const sc = Math.min(1, 1600 / Math.max(w, h));
    const cv = document.createElement('canvas');
    cv.width = Math.round(w * sc);
    cv.height = Math.round(h * sc);
    const ctx = cv.getContext('2d');
    if (facing === 'user') { ctx.translate(cv.width, 0); ctx.scale(-1, 1); }
    ctx.drawImage(v, 0, 0, cv.width, cv.height);

    cv.toBlob((b) => {
      stopCam();
      $('#camSheet').classList.remove('on');
      setPhoto(b, thumbOf(cv));
    }, 'image/jpeg', 0.86);
  }

  function setPhoto(blob, thumb) {
    if (!draft) return;
    draft.blob = blob || null;
    draft.thumb = thumb || '';
    const img = $('#ckPhImg');
    const tip = $('#ckPhTip');
    const re = $('#ckPhRetake');
    const box = $('#ckPhoto');
    if (draft.thumb) {
      img.src = draft.thumb;
      img.hidden = false;
      tip.hidden = true;
      re.hidden = false;
      box.classList.add('has');
    }
  }

  async function fromFile(file) {
    const url = URL.createObjectURL(file);
    const im = new Image();
    await new Promise((res, rej) => { im.onload = res; im.onerror = rej; im.src = url; });
    const sc = Math.min(1, 1600 / Math.max(im.width, im.height));
    const cv = document.createElement('canvas');
    cv.width = Math.round(im.width * sc);
    cv.height = Math.round(im.height * sc);
    cv.getContext('2d').drawImage(im, 0, 0, cv.width, cv.height);
    const blob = await new Promise((r) => cv.toBlob(r, 'image/jpeg', 0.86));
    URL.revokeObjectURL(url);
    setPhoto(blob, thumbOf(cv));
  }

  /* ---------------- 编辑弹层 ---------------- */
  function currentChar() {
    const saved = safeGet(CK_CHAR) || '';
    if (saved && CHARS[saved]) return saved;
    return Object.keys(CHARS)[0] || '';
  }

  function charChips() {
    const box = $('#ckChars');
    if (!box) return;
    const cur = (draft && draft.charId) || currentChar();
    box.innerHTML = Object.keys(CHARS).map((id) => {
      const c = CHARS[id];
      const on = id === cur ? ' on' : '';
      const av = (typeof avaInner === 'function') ? avaInner(id) : esc((c.name || '?').slice(0, 1));
      return `<div class="ck-c${on}" data-ck-char="${id}">
        <div class="av">${av}</div>${esc(c.name)}
      </div>`;
    }).join('');
    $$('#ckChars [data-ck-char]').forEach((el) => {
      el.onclick = () => {
        if (draft) draft.charId = el.dataset.ckChar;
        try { safeSet(CK_CHAR, el.dataset.ckChar); } catch { }
        charChips();
      };
    });
  }

  function paintSheetPlace() {
    if (!draft) return;
    const n = $('#ckPlace'), s = $('#ckPlaceSub');
    if (n) n.textContent = draft.place || '位置未知';
    if (s) {
      const bits = [];
      if (draft.addr) bits.push(draft.addr);
      bits.push(whenOf(draft.t));
      s.textContent = bits.join(' · ');
    }
  }

  function openSheet() {
    if (!draft) return;
    const img = $('#ckPhImg'), tip = $('#ckPhTip'), re = $('#ckPhRetake'), box = $('#ckPhoto');
    if (draft.thumb) { img.src = draft.thumb; img.hidden = false; tip.hidden = true; re.hidden = false; box.classList.add('has'); }
    else { img.hidden = true; img.removeAttribute('src'); tip.hidden = false; re.hidden = true; box.classList.remove('has'); }
    $('#ckNote').value = draft.note || '';
    paintSheetPlace();
    charChips();
    $('#ckSheetTitle').textContent = '新的打卡';
    $('#ckSheet').classList.add('on');
  }

  function closeSheet() {
    $('#ckSheet').classList.remove('on');
    stopCam();
    $('#camSheet').classList.remove('on');
  }

  async function startCheckin() {
    if (!draft && !pos) await locate(true);
    chosen = chosen || (near[0] || null);
    draft = {
      id: 'ck' + Date.now().toString(36),
      t: Date.now(),
      lat: pos ? pos.lat : null,
      lng: pos ? pos.lng : null,
      place: (chosen && chosen.name) || shortAddr() || '未命名地点',
      addr: lastAddr || '',
      note: '',
      thumb: '',
      charId: currentChar(),
      reply: '',
    };
    if (chosen) { draft.lat = chosen.lat; draft.lng = chosen.lng; }
    if (chosen && lastAddr) draft.place = chosen.name;
    openSheet();
  }

  /* ---------------- 她回一句 ---------------- */
  async function replyFor(rec) {
    const key = (typeof cfg !== 'undefined' && cfg.key ? cfg.key : '').trim();
    const base = (typeof apiBase === 'function' ? apiBase() : '') || '';
    if (!key || !base) return;

    const cid = rec.charId && CHARS[rec.charId] ? rec.charId : currentChar();
    const persona = (typeof personaOf === 'function' ? personaOf(cid) : '') || '';
    const who = (typeof meName === 'function' ? meName() : '他');

    pending.add(rec.id);
    render();

    const sys = (persona ? '【你的人格设定】\n' + persona + '\n\n' : '')
      + '【现在发生的事】' + who + ' 刚在一个地方打卡，你要回应他。'
      + '用一两句口语，像平时聊天那样，别列清单、别解释、别一次问好几个问题。'
      + '可以带一点点动作描写（放在括号里），但只一句。不要复述他写的字，也不要写"打卡成功"这种话。';

    const user = `地点：${rec.place}${rec.addr ? '（' + rec.addr + '）' : ''}\n`
      + `时间：${whenOf(rec.t)}\n`
      + `他说：${rec.note || '（没说别的）'}`;

    try {
      const body = {
        model: (typeof apiModelName === 'function' ? apiModelName() : 'deepseek-flash'),
        messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
        temperature: 0.95,
        max_tokens: 220,
      };
      if (typeof isDeepSeek === 'function' && isDeepSeek()) body.thinking = { type: 'disabled' };

      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 60000);
      const res = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      const text = (data.choices && data.choices[0] && data.choices[0].message
        && data.choices[0].message.content || '').trim();

      if (text) {
        const list = checkins();
        const hit = list.find((x) => x.id === rec.id);
        if (hit) { hit.reply = text; hit.charId = cid; saveCheckins(list); }
        remember(cid, rec, text);
        render();
      }
    } catch (e) {
      /* 她没说话不影响打卡本身，静默失败 */
      console.warn('[checkin] reply failed:', e && e.message);
    } finally {
      pending.delete(rec.id);
      render();
    }
  }

  /* 打卡也进她的记忆，但只留最近 8 条，别把 60 条额度全占了 */
  function remember(cid, rec, reply) {
    if (typeof memOf !== 'function' || typeof memSave !== 'function') return;
    const tag = '【打卡】';
    const line = tag + whenOf(rec.t) + ' 他在「' + rec.place + '」'
      + (rec.note ? '，说「' + rec.note + '」' : '')
      + (reply ? '，你回了他一句' : '');
    const all = memOf(cid);
    const others = all.filter((x) => !x.startsWith(tag));
    const cks = all.filter((x) => x.startsWith(tag)).concat(line.slice(0, 280)).slice(-8);
    /* memSave 内部还会按 MEM_MAX 截断，这里留 2 条余量 */
    memSave(cid, others.concat(cks).slice(-58));
  }

  /* ---------------- 卡册 ---------------- */
  function render() {
    const list = checkins();
    const num = $('#ckNum'), an = $('#ckAlbumNum'), box = $('#ckList');
    if (num) num.textContent = String(list.length);
    if (an) an.textContent = list.length ? '共 ' + list.length + ' 次 · 点开看大图' : '还没有记录';
    if (!box) return;

    if (!list.length) {
      box.innerHTML = '<div class="ck-empty"><b>还没有足迹</b>去一个地方，拍一张照片，<br>她就会记住你去过哪。</div>';
      return;
    }

    box.innerHTML = list.map((r) => {
      const thumb = r.thumb
        ? `<img src="${r.thumb}" alt="">`
        : '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M12 21s7-6.1 7-11a7 7 0 10-14 0c0 4.9 7 11 7 11z"/><circle cx="12" cy="10" r="2.5"/></svg>';
      const rep = pending.has(r.id)
        ? '<div class="ck-rep pending" data-for="' + r.id + '">她在想…</div>'
        : (r.reply ? '<div class="ck-rep">' + esc(r.reply) + '</div>' : '');
      return `<div class="ck-item" data-ck="${r.id}">
        <div class="ck-thumb">${thumb}</div>
        <div class="ck-info">
          <div class="ck-p"><span class="nm">${esc(r.place || '未命名地点')}</span><em>${whenOf(r.t)}</em></div>
          ${r.note ? '<div class="ck-note">' + esc(r.note) + '</div>' : ''}
          ${rep}
        </div>
      </div>`;
    }).join('');

    $$('#ckList [data-ck]').forEach((el) => {
      el.onclick = () => viewPhoto(el.dataset.ck);
    });
  }

  let viewUrl = '';

  async function viewPhoto(id) {
    const rec = checkins().find((x) => x.id === id);
    if (!rec) return;
    const img = $('#ckvImg');
    if (viewUrl) { try { URL.revokeObjectURL(viewUrl); } catch { } viewUrl = ''; }
    img.removeAttribute('src');
    const blob = await getPhoto(id);
    if (blob) { viewUrl = URL.createObjectURL(blob); img.src = viewUrl; }
    else if (rec.thumb) img.src = rec.thumb;

    $('#ckvMeta').innerHTML = '<b>' + esc(rec.place || '未命名地点') + '</b>'
      + (rec.addr ? esc(rec.addr) + '<br>' : '')
      + whenOf(rec.t)
      + (rec.note ? '<br>「' + esc(rec.note) + '」' : '')
      + (rec.reply ? '<div class="rp">' + esc(rec.reply) + '</div>' : '');

    $('#ckvDel').onclick = async () => {
      if (!confirm('删掉这次打卡？照片也会一起没了')) return;
      const list = checkins().filter((x) => x.id !== id);
      saveCheckins(list);
      delPhoto(id);
      $('#ckView').classList.remove('on');
      render();
      toast('删掉了');
    };
    $('#ckView').classList.add('on');
  }

  /* ---------------- 绑定 ---------------- */
  function bind() {
    if (bound) return;
    bound = true;

    const goBtn = $('#ckGo');
    if (goBtn) goBtn.onclick = () => { startCheckin(); };

    const maskBtn = $('#ckMaskBtn');
    if (maskBtn) maskBtn.onclick = () => { if (typeof go === 'function') go('settings'); };

    const photo = $('#ckPhoto');
    if (photo) photo.onclick = () => { if (draft) openCam(); };

    const save = $('#ckSave');
    if (save) save.onclick = () => { doSave(); };

    const cancel = $('#ckCancel');
    if (cancel) cancel.onclick = closeSheet;

    const shutter = $('#camShutter');
    if (shutter) shutter.onclick = shoot;

    const camClose = $('#camClose');
    if (camClose) camClose.onclick = () => {
      stopCam();
      $('#camSheet').classList.remove('on');
    };

    const camAlbum = $('#camAlbum');
    if (camAlbum) camAlbum.onclick = () => {
      stopCam();
      $('#camSheet').classList.remove('on');
      $('#ckFile').click();
    };

    const camFlip = $('#camFlip');
    if (camFlip) camFlip.onclick = async () => {
      facing = facing === 'environment' ? 'user' : 'environment';
      try { await startCam(); } catch { toast('这个镜头打不开'); }
    };

    const file = $('#ckFile');
    if (file) file.onchange = async (e) => {
      const f = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!f) return;
      try { await fromFile(f); } catch (err) {
        console.warn('[checkin] file failed:', err && (err.message || err));
        toast('这张图读不出来，换一张');
      }
    };

    const back = $('#ckvBack');
    if (back) back.onclick = () => {
      $('#ckView').classList.remove('on');
      if (viewUrl) { try { URL.revokeObjectURL(viewUrl); } catch { } viewUrl = ''; }
      $('#ckvImg').removeAttribute('src');
    };

    /* 设置里的两格 */
    const mk = $('#mapKey'), ms = $('#mapSec');
    if (mk) {
      mk.value = mapCfg().key;
      mk.onchange = () => {
        saveMapCfg({ key: mk.value.trim() });
        resetMap();
        toast(mk.value.trim() ? 'Key 存好了，回打卡页看看' : '已清空 Key');
      };
    }
    if (ms) {
      ms.value = mapCfg().sec;
      ms.onchange = () => { saveMapCfg({ sec: ms.value.trim() }); resetMap(); };
    }
    const help = $('#mapHelp');
    if (help) help.onclick = () => {
      alert('申请高德 Key（免费）：\n\n'
        + '1. 手机浏览器打开 console.amap.com，注册个人开发者\n'
        + '2. 控制台 → 应用管理 → 创建应用\n'
        + '3. 添加 Key，服务平台选「Web端(JS API)」\n'
        + '4. 域名白名单可以留空，或填你打开 App 的那个域名\n'
        + '5. 把「Key」和「安全密钥」分别粘到上面两格\n\n'
        + '没填也能打卡，只是没有地图和地名。');
    };
  }

  function resetMap() {
    amapP = null;
    map = null; marker = null; geocoder = null; ps = null;
    near = []; chosen = null;
    const box = $('#ckMap');
    if (box) box.innerHTML = '';
    const nearBox = $('#ckNear');
    if (nearBox) nearBox.innerHTML = '';
  }

  async function doSave() {
    if (!draft) return;
    if (!draft.thumb) { toast('先拍一张，或从相册选一张'); return; }
    draft.note = ($('#ckNote').value || '').trim().slice(0, 80);

    const rec = {
      id: draft.id, t: draft.t, lat: draft.lat, lng: draft.lng,
      place: draft.place, addr: draft.addr, note: draft.note,
      thumb: draft.thumb, charId: draft.charId, reply: '',
    };
    if (draft.blob) {
      /* 原图存本地失败/卡住都不能拖住「保存」——缩略图已经够看，原图是加分项 */
      try { await Promise.race([putPhoto(rec.id, draft.blob), new Promise((r) => setTimeout(r, 1500))]); }
      catch { }
    }

    const list = checkins();
    list.unshift(rec);
    saveCheckins(list);
    draft = null;
    closeSheet();
    render();
    toast('记下了');
    replyFor(rec);
  }

  /* ---------------- 对外 ---------------- */
  let shown = false;

  async function onShow() {
    bind();
    render();
    if (shown) return;
    shown = true;

    const c = mapCfg();
    if (!c.key) {
      showMask('地图还没打开', '在设置里填一个高德地图 Key，就能看到你在哪。不填也能打卡，只是没有地名。', '去设置');
      locate(true);
      return;
    }

    showMask('正在打开地图…', '第一次要下载一点地图资源', '去设置');
    try {
      await ensureMap();
      hideMask();
      await locate(true);
    } catch (e) {
      showMask('地图没打开', (e && e.message) || '检查网络，或者 Key 填错了', '去设置');
      locate(true);
    }
  }

  /* 云端只带元数据 + 缩略图 */
  function syncList() {
    return checkins().slice(0, SYNC_MAX).map((r) => ({
      id: r.id, t: r.t, lat: r.lat, lng: r.lng, place: r.place, addr: r.addr,
      note: r.note, thumb: r.thumb, charId: r.charId, reply: r.reply,
    }));
  }

  function applySnap(list, mapData) {
    if (mapData && mapData.key && !mapCfg().key) saveMapCfg({ key: mapData.key, sec: mapData.sec || '' });
    if (!Array.isArray(list) || !list.length) return;
    const cur = checkins();
    const ids = new Set(cur.map((x) => x.id));
    const add = list.filter((x) => x && x.id && !ids.has(x.id));
    if (!add.length) return;
    saveCheckins(cur.concat(add).sort((a, b) => (b.t || 0) - (a.t || 0)).slice(0, CK_MAX));
    if (shown) render();
  }

  window.Checkin = { onShow, syncList, mapCfg, applySnap, render };

  /* 页面加载完先把设置里的两格填上，卡册也画出来 */
  function boot() {
    bind();
    render();
    const mk = $('#mapKey'), ms = $('#mapSec');
    if (mk) mk.value = mapCfg().key;
    if (ms) ms.value = mapCfg().sec;
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
