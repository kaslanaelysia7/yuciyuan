/* 把私有的角色卡抽成 personas.local.js
 *
 * 为什么要多这一层：personas.js 是随仓库公开的示例人设，
 * 你自己的角色卡属于个人内容，不该进 git。
 *
 * 用法：
 *   1) 在 roles.local/ 里放 Markdown，文件名就是角色 id：
 *        roles.local/luo.md   → id = luo
 *        roles.local/momo.md  → id = momo
 *      想覆盖内置那张，文件名跟内置 id 一样即可。
 *   2) node gen-personas.mjs
 *   3) 重新打包：node build-single.mjs --apk
 *
 * 生成物 personas.local.js 已在 .gitignore 里，不会被提交。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(DIR, 'roles.local');
const OUT = path.join(DIR, 'personas.local.js');
const MAX = 6000;

if (!fs.existsSync(SRC)) {
  console.error('没有 roles.local/ 目录。');
  console.error('新建它，把角色卡 Markdown 放进去（文件名 = 角色 id），再跑一次。');
  process.exit(1);
}

const files = fs.readdirSync(SRC).filter((f) => f.toLowerCase().endsWith('.md'));
if (!files.length) {
  console.error('roles.local/ 里没有 .md 文件。');
  process.exit(1);
}

const out = {};
for (const file of files) {
  const id = path.basename(file, path.extname(file)).replace(/[^a-z0-9_-]/gi, '');
  if (!id) { console.warn(`跳过 ${file}：文件名不能当 id`); continue; }
  const raw = fs.readFileSync(path.join(SRC, file), 'utf8');
  const text = raw.length > MAX ? raw.slice(0, MAX) + '…' : raw;
  out[id] = { file, chars: text.length, roleText: text };
  console.log(`${id.padEnd(8)} ${file}  ${text.length} 字`);
}

/* 用合并而不是覆盖：内置那几张在 personas.js 里已经就位，这里只补自己的 */
const body = `/* 自动生成，请勿手改 —— node gen-personas.mjs
 * 来源：roles.local/（私有，不进 git）
 * 生成时间：${new Date().toISOString()}
 */
window.PERSONAS = Object.assign(window.PERSONAS || {}, ${JSON.stringify(out, null, 2)});
`;
fs.writeFileSync(OUT, body, 'utf8');
console.log(`\n已写出 personas.local.js（${(body.length / 1024).toFixed(1)} KB）`);
console.log('接着跑 node build-single.mjs --apk 才会进包。');
