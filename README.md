# 鱼次元 · Yuciyuan

一个装在手机里的私人对话空间。她记得你说过的话，也记得你哪天生日。

不是又一个「AI 聊天壳」：整个 App 没有一行远程页面，页面本身加密锁在安装包里，
本机数据用 Android Keystore 的设备密钥加密，云端一人一行、行级隔离。
你可以随时把全部数据导出，也可以一句话把它删干净。

> 单文件前端（零运行时依赖）+ 一个极简 Android WebView 壳 + 可选的云端账号同步。

---

## 目录

- [它长什么样](#它长什么样)
- [技术架构](#技术架构)
- [安全设计](#安全设计)
- [快速开始](#快速开始)
- [自建云端](#自建云端)
- [目录结构](#目录结构)
- [上架清单](#上架清单)
- [贡献](#贡献)
- [许可](#许可)

---

## 它长什么样

一个 430×932 的竖屏应用，深色底：

- **首页**：伙伴卡片 + 对话流。默认只放一位伙伴「小鲸鱼」。
- **对话**：流式回复、思考过程可折叠、表情包、语音条、长按复制/重说。
- **伙伴**：可以改名字、标签、人设，也可以自己加新的；人设就是一段自然语言。
- **记忆**：她该记住的事单独一栏，最多 60 条，跟着人设走。
- **打卡**：选一个地点，拍照，写下当时的心情；她会回应。
- **设置**：模型、生日、聊天背景、数据导出/删除、账号。

模型有两种接法：

| 模式 | 说明 |
| --- | --- |
| 自己的 Key | 填 DeepSeek / 智谱 等兼容 OpenAI 协议的 Key，对话直接从手机发出 |
| 连我的电脑 | 局域网里跑一个兼容 `/v1/chat/completions` 的服务，手机连过去 |

---

## 技术架构

```
┌──────────────────────────────────────────┐
│ Android 壳（MainActivity.java，约 700 行）│
│  · 接管 https://<host>/，把请求映射到 assets│
│  · 解密 index.html.enc（密钥绑签名证书）   │
│  · Keystore：给页面提供 seal/unseal        │
│  · 原生 HTTP 代发（绕开 CORS）             │
│  · 文件选择 / 定位 / 相机 / 导出导入        │
└───────────────┬──────────────────────────┘
                │ WebView
┌───────────────▼──────────────────────────┐
│ 单文件页面（index.html，内联全部 JS/CSS）  │
│  app.js        对话、伙伴、记忆、同步      │
│  checkin.js    打卡、地图、照片            │
│  feedback.js   建议信箱                    │
│  wbcloud.js    云端 SDK（构建时内联）      │
└───────────────┬──────────────────────────┘
                │ HTTPS（可选）
┌───────────────▼──────────────────────────┐
│ 云端（Supabase / WorkBuddy Cloud）         │
│  yueliao_profile  一人一行，RLS 隔离       │
│  yueliao_feedback 反馈，仅管理员可读       │
│  yueliao_admin    管理员名单               │
└──────────────────────────────────────────┘
```

**为什么页面要跑在一个假域名上？**
WebView 用 `file://` 加载时是「不透明来源」，localStorage 可能存不住，账号接口也没法按 Origin 校验。
所以壳接管一个 https 域名，把请求映射到 `assets`，页面就拿到了稳定来源。
**这个域名决定了本地数据的归属，发版后不可更改** —— 改了等于换了一个 App，老用户的记录会读不到。

---

## 安全设计

### 1. 页面加密：改包就打不开

`index.html` 在打包时按下面的流程封起来：

```
明文 HTML → gzip → AES-256-GCM → assets/www/index.html.enc（magic "ZYE2"）
```

密钥不是硬编码的，而是**从这台设备的签名证书指纹推出来**：

```
key = sha256(证书SHA256 | 包名 | 盐)，再迭代 20000 次
AAD = 包名 | 证书指纹
```

于是：

- 别人 `unzip` 安装包，只得到一坨密文；
- 想改代码必须重签，一重签证书指纹就变，推出来的密钥就错，GCM 校验直接抛 `AEADBadTagException`；
- 就算把「指纹比对」那段代码删掉也没用 —— 密钥是从**真实证书**算的，删校验不会让错的密钥变对。

解不开时给一页「这个安装包没有通过来源校验」，不闪退。

### 2. 本地存储加密：拷走文件也读不出

聊天记录、模型 Key、打卡元数据都存在 WebView 的 localStorage 里。那是 App 私有目录，
普通应用读不到，但 root、取证工具、`adb backup` 能整份拖走。

所以所有写入都过一层信封加密：

```
localStorage 值 = "ZY1:" + base64( IV(12B) || AES-256-GCM(明文) )
```

密钥由 **Android Keystore** 生成，`setRandomizedEncryptionRequired(true)`，
不可导出、不随备份走。页面通过 `ZyStore.seal/unseal` 同步调用，失败自动退回明文（宁可明文，不丢记录）。

打卡原图存在 IndexedDB，同样加密（`ZYB1` 头 + 独立的 AES-GCM 密钥，
这把密钥的 raw 值又存在已被 Keystore 加密的 localStorage 里，等于套两层）。

**代价**：密钥与设备绑定。卸载、换签名重装、从备份恢复都会解不开旧数据。
所以配套必须有「导出我的数据」（设置 → 数据），且 `allowBackup=false`。

### 3. 云端：服务端只看到一坨密文

一行 = 一个人：`owner_id` / `data` / `kdf_salt` / `kdf_iter` / `dek_wrapped` / `updated_at`。
昵称、聊天、头像、打卡、模型 Key 全在 `data` 里 —— 而 `data` 是客户端加密后的结果。

用的是信封加密，两层钥匙：

| 东西 | 是什么 | 谁能解开 |
| --- | --- | --- |
| DEK | 32 字节随机数，真正加密数据的钥匙 | 拿到包裹的人 |
| KEK | `PBKDF2-SHA256(登录密码, 账号随机盐, 210000 次)` | 知道密码的人 |
| `dek_wrapped` | `AES-GCM(KEK, DEK)` | 知道密码的人 |
| `data` | `AES-GCM(DEK, 快照 JSON)` | 拥有 DEK 的人 |

- **换设备**：输密码 → 派生 KEK → 解开 `dek_wrapped` → 拿到 DEK → 解数据。
- **改密码**：只用新 KEK 重新包一次 DEK，历史数据不用重写。
- **服务端能看到的**：账号 id、上次更新时间、两个随机字符串。就这些。

DEK 在本机还会被 Keystore 再包一层，所以重启后同步不用重新输密码。

代价说清楚：**密码忘了 = 云端备份永久打不开**。本机数据还在，导出就能带走 ——
这条在隐私政策里也写了，不藏着。

RLS 照样保留（四条策略全部限定 `owner_id = auth.uid()`），但它是第二道锁：
就算哪条策略写错、或者 publishableKey 泄露，别人拿到的也只是一堆密文。

另外显式 `revoke truncate / references / trigger` —— RLS 拦不住 `TRUNCATE`，
真把这条权限留给 `authenticated`，等于任何一个注册用户都能清空整张表。

### 4. 水印

页面里嵌了一段零宽字符编码的署名（`ziyang | 鱼次元 | 版本 | 构建日期 | 包名`），
正常阅读看不见，但搜 `U+200B` 能定位。另外 `assets/www/zy.sig` 存了一份同样的声明。

水印防不了决心要抄的人，但它能证明「这一份是我先做的」。

### 威胁模型（说清楚边界）

| 场景 | 是否防住 |
| --- | --- |
| 别人拿到 APK，解包读源码 | ✅ 只有密文 |
| 改包后重新签名分发 | ✅ 密钥推导失败，打不开 |
| 手机丢失、被取证工具拖走文件 | ✅ 密文，密钥在 Keystore |
| **手机 root 且攻击者能在你的 App 进程里执行代码** | ❌ 能调用 seal/unseal |
| **你自己把备份文件发给别人** | ❌ 备份是明文 JSON |
| 服务端被拖库 | ✅ 只有密文，DBA 和运维都解不开 |
| **服务端主动伪造/注入数据** | ⚠️ AES-GCM 能挡住篡改，但挡不住「干脆不给你」 |

没有系统是绝对安全的。这里的目标是「提高抄和偷的成本」，不是「数学上不可破」。

---

## 快速开始

### 环境

- Node.js ≥ 18（只用了内建模块，没有 npm 依赖）
- JDK 17（打 APK 时才需要）
- Android SDK：`build-tools;34.0.0`、`platforms;android-34`
- Python 3（构建脚本里塞 dex 用）

### 网页版（单文件，发给谁都能打开）

```bash
node build-single.mjs          # 产出 鱼次元-手机版.html
```

### Android

```bash
# 1. 生成页面并加密（会生成 android/build/gen/.../ZySeal.java）
node build-single.mjs --apk
node pack-enc.mjs --gen android/build/gen

# 2. 签名材料放在工程外
cp android/signing.env.example /path/to/signing.env
#    编辑：KS=keystore路径  KS_PASS=口令  KS_ALIAS=别名

# 3. 出包（aapt2 → javac → d8 → zipalign → apksigner）
SIGNING_ENV=/path/to/signing.env bash android/build.sh
```

工具链不用改脚本，用环境变量指：

```bash
export ANDROID_TOOLCHAIN=/path/to/sdk-root   # 含 jdk/ 和 sdk/ 的目录
export SIGNING_ENV=/path/to/signing.env
bash android/build.sh
```

不设也会按 `~/android-toolchain`、`~/signing/signing.env` 这几个常见位置去找。

自检：

```bash
node verify-pack.mjs           # 明文残留、密文可解、换证书必失败
```

---

## 自建云端

不配云端也能用：本机模式、聊天、记忆、生日、打卡全部不依赖网络，
只是「登录 / 注册」那一行入口不显示。

想启用：

1. 建一个 Supabase 项目（或 WorkBuddy Cloud Service 应用）；
2. 在 SQL 控制台执行 [`db/schema.sql`](db/schema.sql)；
3. 复制配置：

```bash
cp cloud.config.js cloud.config.local.js
```

```js
window.YCY_CLOUD_LOCAL = {
  endpoint: 'https://你的项目.supabase.co',
  publishableKey: '你的 anon key',
  oauthRelayBaseUrl: '',
};
```

`cloud.config.local.js` 已在 `.gitignore` 里。**别把它提交上去** ——
`publishableKey` 虽然是「可公开的客户端 key」，但它绑的是你的项目，
泄露了别人能往你的库里写数据、花你的额度。

---

## 目录结构

```
yueliao/
├── index.html              页面骨架 + 全部样式
├── app.js                  主逻辑：对话、伙伴、记忆、云同步、备份
├── checkin.js              打卡、地图、照片（含照片加密）
├── feedback.js             建议信箱
├── personas.js             内置示例人设（公开，任何人可改）
├── personas.local.js       你自己的角色卡（不入库，构建时并进去）
├── gen-personas.mjs        把 roles.local/*.md 抽成 personas.local.js
├── wbcloud.js              云端 SDK（构建时内联）
├── cloud.config.js         云端配置的空模板（入库）
├── cloud.config.local.js   你的真实配置（不入库）
├── build-single.mjs        单文件打包
├── pack-enc.mjs            页面加密 + 生成 ZySeal.java
├── verify-pack.mjs         出包自检
├── sw.js                   PWA Service Worker（仅网页版）
├── db/schema.sql           表结构 + RLS + 信封加密相关的列
├── tests/crypto.test.mjs   加密往返测试（node tests/crypto.test.mjs）
├── android/
│   ├── AndroidManifest.xml
│   ├── build.sh            不用 Gradle 的构建脚本
│   ├── res/xml/            网络安全配置、备份规则
│   └── src/.../MainActivity.java
└── docs/PRIVACY.md         隐私政策（上架用）
```

---

## 换成你自己的角色

内置的 `personas.js` 是两张示例卡，随仓库公开，谁都可以改。
你自己的角色卡属于个人内容，不该进 git —— 放在 `roles.local/` 里：

```bash
mkdir -p roles.local
# 文件名就是角色 id：luo.md → id=luo（覆盖内置那张）
#                    momo.md → id=momo（新增一位）
vim roles.local/momo.md
node gen-personas.mjs        # 生成 personas.local.js（已在 .gitignore）
node build-single.mjs --apk  # 打包时自动并进去
```

不想碰文件也行：App 里设置 → 伙伴 → 编辑，留空就是内置那份。

> 角色卡里别写具体的人名、群名、设备路径、某个平台的工具名。
> 换了设备就失效不说，这些东西本身也不该跟着代码发出去。

## 上架清单

代码侧已经做完的：

- [x] 隐私政策：首启弹窗，同意前不初始化任何网络能力
- [x] 权限最小化：定位/相机都是运行时申请，拒绝不影响主流程
- [x] `allowBackup=false` + 备份规则排除全部应用数据
- [x] 默认禁止明文流量，只对 `127.0.0.1` 开口子
- [x] 账号注销（删除云端数据 + 清空本机）
- [x] 数据导出 / 导入
- [x] 本机数据加密
- [x] `targetSdk 34`

还需要你自己办的（代码解决不了）：

- [ ] **软件著作权**：国内商店基本都要，版权中心 30 个工作日左右
- [ ] **App 备案**：工信部要求，需要主体资质和已备案域名
- [ ] **隐私政策公网链接**：把 `docs/PRIVACY.md` 发布成网页，填到商店后台
- [ ] **应用截图 / 描述 / 分类**：各商店格式不同，建议准备 3 套尺寸
- [ ] **实名与资质**：个人开发者可选商店有限，企业主体更顺
- [ ] **内容合规**：涉及 AI 生成内容，部分商店要求额外说明或备案

---

## 贡献

见 [CONTRIBUTING.md](CONTRIBUTING.md)。简单说：

- 改动前先开 issue，说清「要解决什么」；
- 不要提交 `cloud.config.local.js`、`signing.env`、任何 `*.keystore`；
- 提交前跑 `node verify-pack.mjs`；
- 涉及数据的改动，必须考虑「老用户升级后数据还在不在」。

安全问题和数据事故走 [SECURITY.md](SECURITY.md)，别开公开 issue。

---

## 许可

[Apache License 2.0](LICENSE)，保留 [NOTICE](NOTICE) 里的署名。

你可以自由使用、修改、商用、闭源分发，但要保留版权声明和 NOTICE。
页面里的水印是技术性署名，请不要移除 —— 它不是限制，是「谁先做的」的凭证。
