/* 页面加密：把 android/assets/www/index.html 变成 index.html.enc
 *
 * 思路：
 *   密钥不写死在代码里，而是由「签名证书 SHA-256 + 包名 + 盐」推出来。
 *   别人解包只拿到一团密文；拿自己的证书重签、把包名一改，推出来的密钥就不同，
 *   解出来是乱码 —— 校验可以删，密钥删不掉。
 *
 * 跑法：node pack-enc.mjs [--gen <目录>]
 *   --gen 指定生成 ZySeal.java 的目录（build.sh 会传 android/build/gen）
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const A = path.join(HERE, 'android');
const WWW = path.join(A, 'assets', 'www');
const PLAIN = path.join(WWW, 'index.html');
const ENC = path.join(WWW, 'index.html.enc');

export const PKG = 'com.yuciyuan.app';
/* 盐：随便定的固定串，改了就得重新出包（Java 里那份是同一个值） */
export const SALT = '9d3ac71f5be2408fa6d15c73e0b84a29f7c6d15b2e9084af31c7d65e0b9a24f8';
export const ITER = 20000;
/* ZYE2 = 先 gzip 再加密。密文压不动，先压一下省四百多 KB 下载量 */
export const MAGIC = 'ZYE2';

/* 和 Java 那边一字不差地算同一个密钥 */
export function deriveKey(fpHex) {
  const saltBytes = Buffer.from(SALT, 'hex');
  let h = crypto.createHash('sha256').update(fpHex + '|' + PKG + '|' + SALT).digest();
  for (let i = 0; i < ITER; i++) {
    h = crypto.createHash('sha256').update(h).update(saltBytes).digest();
  }
  return h;
}

/* 签名材料在工程外，与 build.sh 共用一份 signing.env。
 * /d/xxx 这种 MSYS 路径要转成 D:\xxx，因为这里直接 spawn keytool，不经过 shell。 */
function winPath(p) {
  const m = /^\/([A-Za-z])\/(.*)$/.exec(p);
  return m ? `${m[1].toUpperCase()}:\\${m[2].replace(/\//g, '\\')}` : p;
}

/* 签名配置的位置：显式 SIGNING_ENV 优先，否则按几个常见位置找 */
function signingEnvPath() {
  if (process.env.SIGNING_ENV) return process.env.SIGNING_ENV;
  const home = process.env.HOME || process.env.USERPROFILE || '';
  const cands = [
    path.join(HERE, '.signing', 'signing.env'),
    home && path.join(home, '.signing', 'signing.env'),
    'D:/dafeiyu/.signing/signing.env',
  ].filter(Boolean);
  return cands.find((f) => fs.existsSync(f)) || cands[0];
}

function signingCfg() {
  const cfg = { ks: winPath(path.join(A, 'yueliao.keystore')), pass: '', alias: 'yueliao' };
  const envPath = signingEnvPath();
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*(KS|KS_PASS|KS_ALIAS)\s*=\s*(.*)$/);
      if (!m) continue;
      const v = m[2].trim().replace(/^["']|["']$/g, '');
      if (m[1] === 'KS') cfg.ks = winPath(v);
      if (m[1] === 'KS_PASS') cfg.pass = v;
      if (m[1] === 'KS_ALIAS') cfg.alias = v;
    }
  }
  cfg.pass = process.env.ZY_KS_PASS || cfg.pass;
  return cfg;
}

/* 从 keystore 读签名证书指纹（不依赖已经签好的包，避免先有鸡还是先有蛋） */
function keystoreFingerprint() {
  if (process.env.ZY_FP) return process.env.ZY_FP.replace(/:/g, '').toLowerCase();
  const cfg = signingCfg();
  if (!fs.existsSync(cfg.ks)) {
    throw new Error(`找不到 keystore：${cfg.ks}（用 SIGNING_ENV 指向签名配置，或设 ZY_FP 直接给指纹）`);
  }
  const jdk = process.env.JAVA_HOME
    || process.env.ANDROID_TOOLCHAIN && path.join(process.env.ANDROID_TOOLCHAIN, 'jdk')
    || 'D:/dafeiyu/android-toolchain/jdk';
  const exe = path.join(jdk, 'bin', process.platform === 'win32' ? 'keytool.exe' : 'keytool');
  const args = ['-list', '-v', '-keystore', cfg.ks, '-alias', cfg.alias];
  if (cfg.pass) args.splice(4, 0, '-storepass', cfg.pass);
  const out = execFileSync(exe, args, { encoding: 'utf8' });
  const m = out.match(/SHA256:\s*([0-9A-F]{2}(?::[0-9A-F]{2}){31})/i);
  if (!m) throw new Error('读不到证书指纹，用 ZY_FP=xx:xx… 手动指定');
  return m[1].replace(/:/g, '').toLowerCase();
}

function seal(plain, key, fpHex) {
  const nonce = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, nonce);
  c.setAAD(Buffer.from(PKG + '|' + fpHex, 'utf8'));
  const gz = zlib.gzipSync(plain, { level: 9 });
  const body = Buffer.concat([c.update(gz), c.final(), c.getAuthTag()]);
  return Buffer.concat([Buffer.from(MAGIC, 'ascii'), nonce, body]);
}

function javaSeal(fpHex) {
  return `package ${PKG};

/* 由 pack-enc.mjs 在出包时生成，不要手改。
 * 证书换了、包名换了，这里的值会跟着变，旧密文就解不开了 —— 这是故意的。 */
final class ZySeal {
    static final String PKG = "${PKG}";
    static final String FP = "${fpHex}";
    static final String SALT = "${SALT}";
    static final int ITER = ${ITER};
    static final String MAGIC = "${MAGIC}";

    private ZySeal() {}
}
`;
}

function main() {
  const gi = process.argv.indexOf('--gen');
  const genDir = gi > 0 ? process.argv[gi + 1] : path.join(A, 'build', 'gen');

  if (!fs.existsSync(PLAIN)) {
    throw new Error(`没有找到 ${PLAIN}\n先跑：node build-single.mjs --apk`);
  }

  const fp = keystoreFingerprint();
  const key = deriveKey(fp);
  const plain = fs.readFileSync(PLAIN);
  const blob = seal(plain, key, fp);

  fs.writeFileSync(ENC, blob);
  fs.rmSync(PLAIN);   // 明文绝不能进包

  const out = path.join(genDir, ...PKG.split('.'), 'ZySeal.java');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, javaSeal(fp), 'utf8');

  console.log(`  证书指纹: ${fp}`);
  console.log(`  明文 ${(plain.length / 1024).toFixed(0)} KB → gzip ${(zlib.gzipSync(plain, { level: 9 }).length / 1024).toFixed(0)} KB → 密文 ${(blob.length / 1024).toFixed(0)} KB`);
  console.log(`  已加密: ${path.relative(HERE, ENC)}（明文已删除）`);
  console.log(`  已生成: ${path.relative(HERE, out)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (e) { console.error('加密失败：' + e.message); process.exit(1); }
}
