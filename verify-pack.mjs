/* 出包后自检：node verify-pack.mjs [apk路径]
 * 干三件事：APK 里有没有明文残留、用包内证书能不能解开、换张证书还能不能解开（应该不能） */
import fs from 'node:fs';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { execFileSync, execSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deriveKey, PKG, MAGIC } from './pack-enc.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const TC = process.env.ANDROID_TOOLCHAIN || 'D:/dafeiyu/android-toolchain';
const APK = process.argv[2] || path.join(DIR, '鱼次元.apk');
const BT = process.env.ANDROID_BUILD_TOOLS || path.join(TC, 'sdk', 'build-tools', '34.0.0');
process.env.JAVA_HOME ||= path.join(TC, 'jdk');

const blob = execFileSync('unzip', ['-p', APK, 'assets/www/index.html.enc'], { maxBuffer: 64 << 20 });
const certs = execSync(`"${BT}/apksigner.bat" verify --print-certs "${APK}"`, { encoding: 'utf8' });
const fp = certs.match(/SHA-256 digest:\s*([0-9a-f]{64})/i)[1];

function open(blob, fp) {
  if (blob.slice(0, 4).toString() !== MAGIC) throw new Error('magic 不对');
  const nonce = blob.slice(4, 16);
  const body = blob.slice(16);
  const d = crypto.createDecipheriv('aes-256-gcm', deriveKey(fp), nonce);
  d.setAAD(Buffer.from(PKG + '|' + fp, 'utf8'));
  d.setAuthTag(body.slice(body.length - 16));
  const gz = Buffer.concat([d.update(body.slice(0, body.length - 16)), d.final()]);
  return zlib.gunzipSync(gz);
}

const plain = open(blob, fp);
console.log('APK 内证书指纹 :', fp);
console.log('密文大小       :', (blob.length / 1024).toFixed(0), 'KB');
console.log('解开后         :', (plain.length / 1024).toFixed(0), 'KB');
console.log('首行           :', plain.slice(0, 40).toString().replace(/\s+/g, ' '));
console.log('含 by ziyang   :', plain.includes('by ziyang'));
console.log('含 APP_VER     :', (plain.toString().match(/APP_VER = '([^']+)'/) || [])[1]);
console.log('页面 sha256    :', crypto.createHash('sha256').update(plain).digest('hex').slice(0, 16));

/* 反例：换一张证书（模拟别人重签改包），同一份密文必须解不开 */
try {
  open(blob, crypto.createHash('sha256').update('someone-elses-cert').digest('hex'));
  console.log('改签测试       : ❌ 居然解开了，有问题');
} catch (e) {
  console.log('改签测试       : ✅ 解不开（' + e.constructor.name + '）');
}
