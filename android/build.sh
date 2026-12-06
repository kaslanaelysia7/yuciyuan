#!/usr/bin/env bash
# 不用 Gradle，直接 aapt2 + javac + d8 + apksigner 走一遍。
# 好处：没有依赖地狱，几十秒出包；坏处：加第三方库要手动塞 jar。
#
# 需要：
#   JDK 17+、Android SDK（build-tools 34、platform android-34）
#   签名材料（keystore + 口令），见 android/signing.env.example
#
# 路径都能用环境变量指定，不指定就按下面几个常见位置去找：
#   ANDROID_TOOLCHAIN   含 jdk/ 和 sdk/ 的目录
#   SIGNING_ENV         指向 KS / KS_PASS / KS_ALIAS 三行的文件
#   OUT                 产出的 apk 路径
set -e

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
A="$ROOT/android"
B="$A/build"
OUT="${OUT:-$ROOT/鱼次元.apk}"

# 找一套能用的 JDK + SDK
if [ -z "${ANDROID_TOOLCHAIN:-}" ]; then
  for c in "$HOME/android-toolchain" /d/dafeiyu/android-toolchain "$ROOT/.toolchain"; do
    if [ -x "$c/jdk/bin/java" ] && [ -d "$c/sdk/build-tools" ]; then ANDROID_TOOLCHAIN="$c"; break; fi
  done
fi
if [ -z "${ANDROID_TOOLCHAIN:-}" ]; then
  echo "找不到 Android 工具链。设一下 ANDROID_TOOLCHAIN，或装到 \$HOME/android-toolchain" >&2
  exit 1
fi

TC="$ANDROID_TOOLCHAIN"
export JAVA_HOME="${JAVA_HOME:-$TC/jdk}"
export PATH="$JAVA_HOME/bin:$PATH"
SDK="$TC/sdk"
BT="$SDK/build-tools/34.0.0"
AJ="$SDK/platforms/android-34/android.jar"

# Windows 上是 .exe，Linux/macOS 上没有后缀；两边都能跑
exe() {
  if [ -f "$1" ]; then printf '%s' "$1"
  elif [ -f "$1.exe" ]; then printf '%s' "$1.exe"
  elif [ -f "$1.bat" ]; then printf '%s' "$1.bat"
  else printf '%s' "$1"; fi
}

cd "$A"
rm -rf "$B"
mkdir -p "$B/gen" "$B/classes" "$B/dex"

echo "[1/7] 生成页面并加密（明文不进包）"
node ../build-single.mjs --apk | sed 's/^/  /'
node ../pack-enc.mjs --gen "$B/gen"

echo "[2/7] 编译资源"
"$(exe "$BT/aapt2")" compile --dir res -o "$B/res.zip"

echo "[3/7] 链接资源 + 打包 assets"
"$(exe "$BT/aapt2")" link \
  -o "$B/app-unsigned.apk" \
  -I "$AJ" \
  --manifest AndroidManifest.xml \
  -R "$B/res.zip" \
  -A assets \
  --java "$B/gen" \
  --min-sdk-version 23 \
  --target-sdk-version 34 \
  --replace-version \
  --version-code 16 \
  --version-name 2.8.1 \
  --auto-add-overlay

echo "[4/7] 编译 Java"
# JDK17 里 -source 11 不允许配 -bootclasspath，安卓这里用 1.8 最稳
javac -encoding UTF-8 -source 1.8 -target 1.8 -nowarn \
  -bootclasspath "$AJ" -classpath "$AJ" \
  -d "$B/classes" \
  $(find src -name "*.java") $(find "$B/gen" -name "*.java")

echo "[5/7] 转 dex"
"$(exe "$BT/d8")" --lib "$AJ" --min-api 23 --output "$B/dex" \
  $(find "$B/classes" -name "*.class")

echo "[6/7] 塞 dex 并对齐"
python - "$B" << 'PY'
import zipfile, shutil, sys, os
b = sys.argv[1]
src = os.path.join(b, 'app-unsigned.apk')
dst = os.path.join(b, 'app-withdex.apk')
shutil.copy(src, dst)
with zipfile.ZipFile(dst, 'a', zipfile.ZIP_DEFLATED) as z:
    z.write(os.path.join(b, 'dex', 'classes.dex'), 'classes.dex')
print('  dex 已并入')
PY
"$(exe "$BT/zipalign")" -f 4 "$B/app-withdex.apk" "$B/app-aligned.apk"

echo "[7/7] 签名"
# 签名材料一律放在工程外：keystore、别名、口令都由 SIGNING_ENV 指向的文件提供。
# 绝不在工程里自动生成密钥 —— 那会让每次打包换一把证书，老用户永远升不上来。
if [ -z "${SIGNING_ENV:-}" ]; then
  for c in "$HOME/.signing/signing.env" /d/dafeiyu/.signing/signing.env "$ROOT/.signing/signing.env"; do
    if [ -f "$c" ]; then SIGNING_ENV="$c"; break; fi
  done
fi
if [ ! -f "${SIGNING_ENV:-}" ]; then
  echo "  找不到签名配置。设 SIGNING_ENV 指向它，格式见 android/signing.env.example" >&2
  exit 1
fi
. "$SIGNING_ENV"
if [ ! -f "$KS" ]; then
  echo "  keystore 不存在：$KS" >&2
  exit 1
fi

"$(exe "$BT/apksigner")" sign \
  --ks "$KS" --ks-pass "pass:$KS_PASS" --key-pass "pass:$KS_PASS" \
  --ks-key-alias "$KS_ALIAS" \
  --out "$OUT" \
  "$B/app-aligned.apk"

"$(exe "$BT/apksigner")" verify --print-certs "$OUT" | head -4
ls -lh "$OUT" | awk '{print "产出:", $5, $9}'
