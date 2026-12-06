/* 把角色卡抽成前端能直接用的 personas.js
 * 用途：Key 模式下 App 不连电脑，人设必须跟着页面走
 * 跑法：node gen-personas.mjs
 * 人设改了（改 roles/*.md）就重跑一次，再重打包单文件
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { selectRoleText } from '../qq-bridge-main/src/role-card.js';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const ROLE_DIR = 'D:\\dafeiyu\\qq-bridge-main\\roles';

const MAP = [
  { id: 'luo', file: '小鲸鱼.md' },
  { id: 'fish', file: '爱莉小鲸鱼.md' },
];

const out = {};
for (const { id, file } of MAP) {
  const full = path.join(ROLE_DIR, file);
  const raw = fs.readFileSync(full, 'utf8');
  // 和电脑端保持一致：过滤只服务 QQ 一代机制（[SILENT]、空格分句）的段落
  const picked = selectRoleText(raw, 'v2') || raw;
  const text = picked.length > 6000 ? picked.slice(0, 6000) + '…' : picked;
  out[id] = { file, chars: text.length, roleText: text };
  console.log(`${id.padEnd(5)} ${file}  ${text.length} 字`);
}

const body = `/* 自动生成，请勿手改 —— node gen-personas.mjs
 * 来源：D:\\dafeiyu\\qq-bridge-main\\roles\\
 * 生成时间：${new Date().toISOString()}
 */
window.PERSONAS = ${JSON.stringify(out, null, 2)};
`;
fs.writeFileSync(path.join(DIR, 'personas.js'), body, 'utf8');
console.log(`已写出 personas.js（${(body.length / 1024).toFixed(1)} KB）`);
