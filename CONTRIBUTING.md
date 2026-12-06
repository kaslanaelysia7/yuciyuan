# 参与开发

## 先聊，再写

改动超过 30 行，先开一个 issue 说清三件事：

1. 现在哪里不好用（最好是具体的场景，不是「不够优雅」）
2. 你打算怎么改
3. 会不会动到已有数据的结构

第 3 点最重要。这个项目丢过一次数据，代价很大 —— 任何涉及
`localStorage` 键名、云端 `data` 结构、包名/来源域的改动，
都必须写清「老用户升级后还能不能读到自己以前的东西」。

## 绝对不要提交

```
cloud.config.local.js     你的云端 endpoint 和 key
signing.env               keystore 口令
*.keystore / *.jks        签名文件
_probe/                   本地调试产物
data/ workspace/          运行时数据
```

`.gitignore` 已经挡了，但 `git add -f` 能绕过。提交前跑一次：

```bash
git diff --cached --name-only | grep -E 'keystore|signing\.env|cloud\.config\.local'
```

有输出就停下来。

## 代码风格

- 单文件前端，没有构建期的转译。**不要引入需要编译的语法**（TypeScript、JSX）。
- 现代语法可以用（`?.`、`??`、`async`），但要考虑 Android 5 的老 WebView：
  关键路径上有 `catch` 兜底。
- 注释写「为什么」，不写「是什么」。
  `// 这里必须按账号过滤，RLS 松一点就会拉到别人的` 比 `// 查询` 有用得多。
- 中文文案直接用中文写，不用 i18n 层。这个应用只有一个语言。

## 提交前自查

```bash
node --check app.js
node --check checkin.js
node build-single.mjs --apk && node pack-enc.mjs --gen android/build/gen
node verify-pack.mjs
```

如果改了 Java：

```bash
bash android/build.sh     # 需要签名材料
```

## 提交信息

```
一句话说清改了什么

- 为什么改（用户遇到的具体问题）
- 有没有数据兼容性影响
```

不要写 `update`、`fix bug`、`优化`。

## 分支与 PR

- `main` 永远是能出包的状态
- 功能分支：`feat/xxx`，修 bug：`fix/xxx`
- PR 描述里贴一张改动前后的截图（UI 改动必须）
