#!/usr/bin/env bash
# 不用 Gradle，直接 aapt2 + javac + d8 + apksigner 走一遍。
# 好处：没有依赖地狱，几十秒出包；坏处：加第三方库要手动塞 jar。
set -e

TC=/d/dafeiyu/android-toolchain
export JAVA_HOME="$TC/jdk"
export PATH="$JAVA_HOME/bin:$PATH"

SDK=$TC/sdk
BT=$SDK/build-tools/34.0.0
AJ=$SDK/platforms/android-34/android.jar
A=/d/dafeiyu/yueliao/android
B=$A/build

cd "$A"
rm -rf "$B"
mkdir -p "$B/gen" "$B/classes" "$B/dex"

echo "[1/7] 生成页面并加密（明文不进包）"
node ../build-single.mjs --apk | sed 's/^/  /'
node ../pack-enc.mjs --gen "$B/gen"

echo "[2/7] 编译资源"
"$BT/aapt2.exe" compile --dir res -o "$B/res.zip"

echo "[3/7] 链接资源 + 打包 assets"
"$BT/aapt2.exe" link \
  -o "$B/app-unsigned.apk" \
  -I "$AJ" \
  --manifest AndroidManifest.xml \
  -R "$B/res.zip" \
  -A assets \
  --java "$B/gen" \
  --min-sdk-version 23 \
  --target-sdk-version 34 \
  --version-code 14 \
  --version-name 2.7.1 \
  --auto-add-overlay

echo "[4/7] 编译 Java"
# JDK17 里 -source 11 不允许配 -bootclasspath，安卓这里用 1.8 最稳
javac -encoding UTF-8 -source 1.8 -target 1.8 -nowarn \
  -bootclasspath "$AJ" -classpath "$AJ" \
  -d "$B/classes" \
  $(find src -name "*.java") $(find "$B/gen" -name "*.java")

echo "[5/7] 转 dex"
"$BT/d8.bat" --lib "$AJ" --min-api 23 --output "$B/dex" \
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
"$BT/zipalign.exe" -f 4 "$B/app-withdex.apk" "$B/app-aligned.apk"

echo "[7/7] 签名"
# 签名材料一律放在工程外：keystore、别名、口令都由 SIGNING_ENV 指向的文件提供。
# 绝不在工程里自动生成密钥 —— 那会让每次打包换一把证书，老用户永远升不上来。
SIGNING_ENV="${SIGNING_ENV:-/d/dafeiyu/.signing/signing.env}"
if [ ! -f "$SIGNING_ENV" ]; then
  echo "  找不到签名配置：$SIGNING_ENV" >&2
  echo "  需要该文件里有 KS / KS_PASS / KS_ALIAS 三项，格式见 android/signing.env.example" >&2
  exit 1
fi
. "$SIGNING_ENV"
if [ ! -f "$KS" ]; then
  echo "  keystore 不存在：$KS" >&2
  exit 1
fi

"$BT/apksigner.bat" sign \
  --ks "$KS" --ks-pass "pass:$KS_PASS" --key-pass "pass:$KS_PASS" \
  --ks-key-alias "$KS_ALIAS" \
  --out "/d/dafeiyu/yueliao/鱼次元.apk" \
  "$B/app-aligned.apk"

"$BT/apksigner.bat" verify --print-certs "/d/dafeiyu/yueliao/鱼次元.apk" | head -4
ls -lh /d/dafeiyu/yueliao/鱼次元.apk | awk '{print "产出:", $5, $9}'
