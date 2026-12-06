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

### 3. 云端：一人一行 + 行级安全

`yueliao_profile` 的主键就是 `auth.uid()`，四条策略（select / insert / update / delete）
全部限定 `owner_id = auth.uid()`。开着 RLS 但没有策略时谁都进不来 —— 这是默认安全值。

模型 API Key **不以明文上云**：客户端用你的登录密码经 PBKDF2（120k 次）派生密钥，
在本地加密成 `keyEnc` 才写进快照。服务端只有密文，也没有你的密码。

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
| 服务端被拖库 | ⚠️ 聊天内容是明文存储（有 RLS，但 DBA 能看） |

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
node gen-personas.mjs          # 改过 personas 才需要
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

工具链路径在 `android/build.sh` 顶部（`TC=`），按自己的 SDK 位置改。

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
├── personas.js             内置人设（由 gen-personas.mjs 生成）
├── wbcloud.js              云端 SDK（构建时内联）
├── cloud.config.js         云端配置的空模板（入库）
├── cloud.config.local.js   你的真实配置（不入库）
├── build-single.mjs        单文件打包
├── pack-enc.mjs            页面加密 + 生成 ZySeal.java
├── verify-pack.mjs         出包自检
├── sw.js                   PWA Service Worker（仅网页版）
├── db/schema.sql           表结构 + RLS
├── android/
│   ├── AndroidManifest.xml
│   ├── build.sh            不用 Gradle 的构建脚本
│   ├── res/xml/            网络安全配置、备份规则
│   └── src/.../MainActivity.java
└── docs/PRIVACY.md         隐私政策（上架用）
```

---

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
