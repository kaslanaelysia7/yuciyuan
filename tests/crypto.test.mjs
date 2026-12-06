/* 从 app.js 里抽出真实的加密函数，在 Node 里跑往返测试。
   抽的是源码本身，不是复写的副本 —— 这样测出来才算数。 */
import fs from 'node:fs';
import { webcrypto } from 'node:crypto';

const src = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');

/** 按名字抽一个函数（含 async），用花括号计数找结尾，跳过字符串和注释里的括号 */
function pick(name) {
  const re = new RegExp(`(?:^|\\n)(async\\s+)?function\\s+${name}\\s*\\(`, 'm');
  const m = re.exec(src);
  if (!m) throw new Error('找不到函数 ' + name);
  let i = src.indexOf('{', m.index + m[0].length - 1);
  let depth = 0, j = i, inS = null, inC = null, inLine = false;
  for (; j < src.length; j++) {
    const c = src[j], p = src[j - 1], n = src[j + 1];
    if (inLine) { if (c === '\n') inLine = false; continue; }
    if (inC) { if (c === '*' && n === '/') { inC = null; j++; } continue; }
    if (inS) {
      if (c === '\\') { j++; continue; }
      if (c === inS) inS = null;
      continue;
    }
    if (c === '/' && n === '/') { inLine = true; continue; }
    if (c === '/' && n === '*') { inC = true; continue; }
    if (c === '"' || c === "'" || c === '`') { inS = c; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) { j++; break; } }
  }
  return src.slice(m.index, j);
}

function pickConst(name) {
  const re = new RegExp(`^(?:const|let)\\s+${name}\\s*=.*$`, 'm');
  const m = re.exec(src);
  if (!m) throw new Error('找不到常量 ' + name);
  return m[0];
}

const names = ['b642buf', 'buf2b64', 'encryptWith', 'decryptWith', 'deriveKek',
  'wrapDek', 'unwrapDek', 'sealSnapshot', 'openSnapshot', 'cacheDek', 'cachedDek',
  'dekKey', 'resolveDek', 'safeGet', 'safeSet'];

const consts = ['LDEK_KEY', 'KDF_ITER'].map(pickConst).join('\n');

const prelude = `
const crypto = globalThis.__crypto;
const _te = new TextEncoder(), _td = new TextDecoder();
let cloudUser = { id: 'acct-A' };
let pendingKdf = null;
const __ls = new Map();
function safeGet(k) { return __ls.get(k) || ''; }
function safeSet(k, v) { __ls.set(k, String(v)); return true; }
function safeDel(k) { __ls.delete(k); }
`;

const body = names.filter((n) => n !== 'safeGet' && n !== 'safeSet').map(pick).join('\n\n');
const code = `${prelude}\n${consts}\n${body}\nreturn { ${names.filter((n) => n !== 'safeGet' && n !== 'safeSet').join(', ')}, setPwd:(p)=>{}, __ls, get cloudUser(){return cloudUser}, set cloudUser(v){cloudUser=v}, get pendingKdf(){return pendingKdf} };`;

globalThis.__crypto = webcrypto;
const M = new Function(code)();

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${extra ? '  ' + extra : ''}`); }
  else { fail++; console.log(`  ✗ ${name}  ${extra}`); }
};

const salt = M.buf2b64(webcrypto.getRandomValues(new Uint8Array(16)));
const PWD = 'correct-horse-battery';
const t0 = Date.now();
const kek = await M.deriveKek(PWD, salt);
const tDerive = Date.now() - t0;

console.log('\n[1] 密钥包裹');
const { dek, box } = await M.wrapDek(kek);
const wrapped = JSON.stringify(box);
ok('DEK 造得出来', !!dek);
ok('包裹后不带明文 DEK', !wrapped.includes('"raw"'));

const kek2 = await M.deriveKek(PWD, salt);
const dek2 = await M.unwrapDek(kek2, JSON.parse(wrapped));
ok('同密码 + 同盐 能解开包裹', !!dek2);
console.log(`      PBKDF2 210k 单次耗时 ${tDerive}ms`);

console.log('\n[2] 数据往返');
const snap = {
  v: 1,
  me: { name: '小明', birthday: '2000-05-06' },
  chats: { luo: [{ t: '你好呀，今天怎么样', ts: 1 }] },
};
const sealed = await M.sealSnapshot(dek, snap);
ok('密文带 v=2', sealed.v === 2);
ok('密文里有 ct', !!sealed.ct);
ok('密文里搜不到昵称', !JSON.stringify(sealed).includes('小明'));
ok('密文里搜不到聊天', !JSON.stringify(sealed).includes('你好呀'));
const back = await M.openSnapshot(dek2, sealed);
ok('换设备解出昵称', back?.me?.name === '小明');
ok('换设备解出聊天', back?.chats?.luo?.[0]?.t === '你好呀，今天怎么样');

console.log('\n[3] 该失败的一定要失败');
const bad = await M.deriveKek('wrong-password', salt);
let badOk = false;
try { await M.unwrapDek(bad, JSON.parse(wrapped)); badOk = true; } catch { }
ok('错密码解不开 DEK', !badOk);

const salt3 = M.buf2b64(webcrypto.getRandomValues(new Uint8Array(16)));
const kek3 = await M.deriveKek(PWD, salt3);
let saltOk = false;
try { await M.unwrapDek(kek3, JSON.parse(wrapped)); saltOk = true; } catch { }
ok('换盐后同密码也解不开', !saltOk);

const tampered = { v: 2, alg: 'A256GCM', iv: sealed.iv, ct: (sealed.ct[0] === 'A' ? 'B' : 'A') + sealed.ct.slice(1) };
/* openSnapshot 内部吞掉异常返回 null，所以断言「结果为空」而不是「抛错」 */
const tamperOut = await M.openSnapshot(dek2, tampered);
ok('改一个字节就解不出来', tamperOut === null);

console.log('\n[4] 老数据与账号隔离');
const legacy = await M.openSnapshot(null, { v: 1, me: { name: '老明文' } });
ok('v1 明文照读（迁移用）', legacy?.me?.name === '老明文');
ok('没有 DEK 时密文读不出', (await M.openSnapshot(null, sealed)) === null);

const d = await M.resolveDek(null, PWD);
ok('resolveDek 新账号返回 fresh', d?.fresh === true);
ok('新账号写了 pendingKdf', !!M.pendingKdf?.salt && !!M.pendingKdf?.wrapped);
const cachedA = M.__ls.get('yueliao.dek.acct-A');
ok('DEK 缓存在 acct-A 名下', !!cachedA);

M.cloudUser = { id: 'acct-B' };
const d2 = await M.resolveDek(null, PWD);
ok('换账号不拿上一个人的 DEK', d2?.fresh === true);
ok('acct-B 是另一把 DEK', M.__ls.get('yueliao.dek.acct-B') !== cachedA);

console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`);
process.exit(fail ? 1 : 0);
