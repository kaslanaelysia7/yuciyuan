/* 把网页版打包成一个自包含的 HTML 文件
 * 用途：微信发到手机，点开就能用（不需要装任何东西）
 * 跑法：node build-single.mjs [电脑地址]
 * 注意：replace 的替换串里 $$ 会被当成转义，所以一律用函数形式
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const read = (f) => fs.readFileSync(path.join(DIR, f), 'utf8');
const b64 = (f) => fs.readFileSync(path.join(DIR, f)).toString('base64');

/* --apk：给安卓壳用。不写死服务器地址（页面从 assets 读，路径就该是相对的），
   并且默认进 Key 模式 —— 装到手机上就该能独立说话，不靠电脑。 */
const apkMode = process.argv.includes('--apk');
/* 分发包默认带账号（注册 / 登录 / 多设备同步）。
   带的是什么：endpoint + publishableKey —— 这两个本来就是「客户端识别哪个应用」的公开标识，
   不是密钥；真正的边界在数据库的 RLS 上（一人一行、owner_id = auth.uid()），
   以及上传前的端到端加密（服务端只有密文）。别人拿到它，最多能给自己注册账号、
   往你自己的反馈表写东西 —— 不能读任何人的备份。
   --local-only：打一个不带云端配置的纯净包（纯本机模式，账号入口整个不渲染）。
   注意：local-only 包不适合给自己用，覆盖安装会让原有账号登出且无法再登录。 */
const apkModeLocalOnly = process.argv.includes('--local-only');
const withCloud = apkMode && !apkModeLocalOnly;
/* 默认不预置任何服务器地址：公开分发的包里不该带作者的内网 IP。
   想给网页版预置一个，就显式传参：node build-single.mjs http://192.168.1.20:3400 */
const serverAddr = apkMode ? '' : String(process.argv[2] || '').replace(/\/+$/, '');

let html = read('index.html');
let js = read('app.js');

/* 1. 去掉「file:// 自动跳转」，单文件版本来就是要留在本地的 */
html = html.replace(/<script>\s*\/\* 直接双击打开[\s\S]*?<\/script>\s*/, '');

/* 2. manifest 在 file:// 下没有意义，去掉 */
html = html.replace(/<link rel="manifest"[^>]*>\s*/i, '');

/* 3. 图片内嵌成 base64，这样断网也有头像 */
const imgs = {
  '/char-luo.png': b64('char-luo.png'),
  '/char-fish.png': b64('char-fish.png'),
  '/icon-192.png': b64('icon-192.png'),   // 登录页顶部的应用图标
};
for (const [src, data] of Object.entries(imgs)) {
  const uri = `"data:image/png;base64,${data}"`;
  js = js.split(`"${src}"`).join(uri);
  html = html.split(`"${src}"`).join(uri);   // 页面骨架里的 <img> 也要内嵌
}
html = html.replace(/href="icon-192\.png"/g, () => `href="data:image/png;base64,${b64('icon-192.png')}"`);

/* 4. 填入默认服务器地址 */
js = js.replace(/const DEFAULT_SERVER = '[^']*';/, () => `const DEFAULT_SERVER = '${serverAddr}';`);

/* 5. 视频地址交给 JS 拼，静态 src 留空，免得 file:// 下先报一次 404 */
html = html.replace(/\s+src="pet-idle\.webm"/, '');

/* 6. 人设也要跟着走：Key 模式不连电脑，人设必须内嵌。
   personas.local.js 是作者本机的私有角色卡（不进 git），有就追加在后面覆盖同名的。 */
let personaCode = read('personas.js');
const personaLocal = path.join(DIR, 'personas.local.js');
if (fs.existsSync(personaLocal)) {
  personaCode += '\n' + fs.readFileSync(personaLocal, 'utf8');
}
if (!html.includes('<script src="personas.js"></script>')) {
  throw new Error('没找到 <script src="personas.js">，页面结构可能改过了');
}
html = html.replace('<script src="personas.js"></script>', () => `<script>\n${personaCode}\n</script>`);

/* 6.4 云配置：公开模板 + 私有覆盖。都没有就内联一个空对象，账号功能自动关闭 */
const cloudParts = [];
for (const f of ['cloud.config.js', 'cloud.config.local.js']) {
  /* 只有 --local-only 才跳过私有配置：那是刻意打一个纯本机包 */
  if (f === 'cloud.config.local.js' && apkModeLocalOnly) continue;
  if (fs.existsSync(path.join(DIR, f))) cloudParts.push(read(f));
}
/* 分发包要带账号，却找不到本机配置 —— 早点喊，别等装到手机上才发现账号入口没了 */
if (apkMode && withCloud && !fs.existsSync(path.join(DIR, 'cloud.config.local.js'))) {
  console.warn('⚠ 没有 cloud.config.local.js：这个包会退化成纯本机模式（账号入口不显示）');
}
if (!cloudParts.length) cloudParts.push('window.YCY_CLOUD = {};');
{
  const openTag = '<script src="cloud.config.js"></script>';
  const localTag = '<script src="cloud.config.local.js"></script>';
  const a = html.indexOf(openTag);
  const b = html.indexOf(localTag);
  if (a >= 0 && b > a) {
    html = html.slice(0, a)
      + `<script>\n${cloudParts.join('\n')}\n</script>`
      + html.slice(b + localTag.length);
  }
}

/* 6.5 云 SDK 也内联，别让手机去 CDN 拉（国内经常拉不到） */
const sdk = read('wbcloud.js');
if (!html.includes('<script src="wbcloud.js"></script>')) {
  throw new Error('没找到 <script src="wbcloud.js">，页面结构可能改过了');
}
html = html.replace('<script src="wbcloud.js"></script>', () => `<script>\n${sdk}\n</script>`);

/* 7. 把脚本整个塞进去 */
if (!html.includes('<script src="app.js"></script>')) {
  throw new Error('没找到 <script src="app.js">，页面结构可能改过了');
}
html = html.replace('<script src="app.js"></script>', () => `<script>\n${js}\n</script>`);

/* 7.5 打卡脚本也内联（拍照、地图、卡册） */
const ckjs = read('checkin.js');
if (html.includes('<script src="checkin.js"></script>')) {
  html = html.replace('<script src="checkin.js"></script>', () => `<script>\n${ckjs}\n</script>`);
}

/* 7.6 建议信箱（写信 + 只给主人的收件箱） */
const fbjs = read('feedback.js');
if (html.includes('<script src="feedback.js"></script>')) {
  html = html.replace('<script src="feedback.js"></script>', () => `<script>\n${fbjs}\n</script>`);
}

/* APK 模式：默认就用「我自己的 Key」，装好点开就能聊 */
if (apkMode) {
  html = html.replace(/mode: 'server'/, () => "mode: 'key'");
  /* 壳里资源都是本地的，别让 Service Worker 再缓存一层，免得版本对不上 */
  html = html.replace("if ('serviceWorker' in navigator", "if (false && 'serviceWorker' in navigator");
  /* APK 里没有地方填电脑地址（页面来源是 https://yueliao.local），先把这档藏起来 */
  html = html.replace('<div class="item tap" data-mode="server">',
    () => '<div class="item tap" data-mode="server" style="display:none">');
  /* 同理，登录页那个「改回连电脑」的入口也藏掉，免得点了进死路 */
  html = html.replace('<div class="keyin" id="loginKeyMode">',
    () => '<div class="keyin" id="loginKeyMode" style="display:none">');
  const assetsDir = path.join(DIR, 'android', 'assets', 'www');
  fs.mkdirSync(assetsDir, { recursive: true });
  const out = path.join(assetsDir, 'index.html');
  /* local-only 包必须是干净的：出现云端标识就说明配置漏进来了，直接失败 */
  if (apkModeLocalOnly && /wbpk_[A-Za-z0-9_]{20,}/.test(html)) {
    throw new Error('--local-only 包里出现了云端 publishableKey —— cloud.config.local.js 被误打包了');
  }
  fs.writeFileSync(out, html, 'utf8');
  for (const f of ['pet-idle.webm', 'pet-happy.webm']) {
    fs.copyFileSync(path.join(DIR, f), path.join(assetsDir, f));
  }
  /* 许可文本随包走：Apache-2.0 要求分发时附带，关于页里也能直接看 */
  if (fs.existsSync(path.join(DIR, 'LICENSE'))) {
    fs.copyFileSync(path.join(DIR, 'LICENSE'), path.join(assetsDir, 'LICENSE.txt'));
  }
  if (fs.existsSync(path.join(DIR, 'NOTICE'))) {
    fs.copyFileSync(path.join(DIR, 'NOTICE'), path.join(assetsDir, 'NOTICE.txt'));
  }
  const size = (fs.statSync(out).size / 1024).toFixed(0);
  console.log(`已生成 APK 资源: ${out}`);
  console.log(`大小: ${size} KB，默认模式: Key（独立运行）`);
  process.exit(0);
}

const out = path.join(DIR, '鱼次元-手机版.html');
fs.writeFileSync(out, html, 'utf8');

const size = (fs.statSync(out).size / 1024).toFixed(0);
console.log(`已生成: ${out}`);
console.log(`大小: ${size} KB，默认地址: ${serverAddr}`);
