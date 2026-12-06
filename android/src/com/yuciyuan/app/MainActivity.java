package com.yuciyuan.app;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.DialogInterface;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.content.pm.SigningInfo;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.util.Log;
import android.view.View;
import android.view.Window;
import android.webkit.GeolocationPermissions;
import android.webkit.JavascriptInterface;
import android.webkit.JsResult;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.security.KeyStore;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;
import java.util.zip.GZIPInputStream;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

import org.json.JSONObject;

/**
 * 一个极简的壳：把打包好的页面装进 WebView，全屏显示。
 * 没有地址栏、没有浏览器菜单，图标点开就是她。
 *
 * 关键：不直接用 file:// 加载。
 * file:// 的页面在 WebView 里是「不透明来源」，localStorage 可能存不住（Key 和聊天记录会丢），
 * 所以这里接管 https://yueliao.app.workbuddy.host —— 这是应用在云端的正式域名，
 * 把页面自己的请求映射到 assets 里的文件，/.cloud/** 则放行给真服务器。
 * 这样页面来源和云端记录一致（账号接口按 Origin 校验），存储也稳定。
 */
public class MainActivity extends Activity {
    /* 页面来源。它不是服务器，只是个「虚拟域名」：WebView 拿它当 origin，
     * 本地存储（账号、聊天记录）就按这个来源落盘。
     *
     * ⚠️ 改这一行 = 老用户的本地数据全部读不到（等于换了个 App）。
     *    要换成自己的域名，必须在还没发过版本时改，或另做导出/导入。 */
    private static final String HOST = "yueliao.app.workbuddy.host";
    private static final String START = "https://" + HOST + "/";
    private static final String BG = "#060A0E";
    private static final int REQ_PICK = 1001;
    private static final int REQ_LOC = 1002;
    private static final int REQ_CAM = 1003;
    private static final int REQ_EXPORT = 1004;
    private static final int REQ_IMPORT = 1005;

    private WebView web;
    /* 网页里的 <input type="file"> 要靠这个回调才能拉起相册；不实现的话，点头像毫无反应 */
    private ValueCallback<Uri[]> filePathCallback;
    /* 定位授权：WebView 会先问壳，壳再问系统。攒着回调，等用户点完弹窗再回答它 */
    private GeolocationPermissions.Callback geoCb;
    private String geoOrigin;
    /* 相机授权：getUserMedia 的授权请求要等 CAMERA 权限批下来才能 grant */
    private PermissionRequest camReq;
    /* 加密页面解出来存这儿：只在第一次请求时算一次，后面直接给 */
    private byte[] pageCache;
    /* 导出时先攒在内存里，等用户在系统窗口里选完保存位置再写 */
    private String exportName;
    private String exportBody;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);

        /* 正式包不需要远程调试。开着等于给 adb 一条直通页面和 JS 接口的路 */
        if (Build.VERSION.SDK_INT >= 19) {
            WebView.setWebContentsDebuggingEnabled(false);
        }

        Window w = getWindow();
        w.setStatusBarColor(Color.parseColor(BG));
        w.setNavigationBarColor(Color.parseColor(BG));
        w.getDecorView().setSystemUiVisibility(0);   // 深色底，浅色状态栏文字

        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor(BG));

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);       // 聊天记录、Key、偏好全在 localStorage
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(false);        // 不给文件系统权限，资源走拦截器
        s.setAllowContentAccess(false);     // content:// 也不给，页面不需要读别的应用
        s.setAllowFileAccessFromFileURLs(false);
        s.setAllowUniversalAccessFromFileURLs(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setMediaPlaybackRequiresUserGesture(false);  // 形象动画自动播
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(false);
        s.setTextZoom(100);

        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest req) {
                Uri u = req.getUrl();
                if (u == null) return null;
                String path0 = u.getPath();
                /* 旧版本用的是 appassets 来源，只放一个读旧数据的口子 */
                boolean legacy = "appassets.androidplatform.net".equals(u.getHost())
                        && path0 != null && path0.startsWith("/migrate");
                if (!HOST.equals(u.getHost()) && !legacy) return null;

                String path = path0;
                /* 账号、同步走真网络，别拦 */
                if (path != null && path.startsWith("/.cloud/")) return null;
                if (path == null || path.isEmpty() || "/".equals(path)) path = "/index.html";

                try {
                    byte[] data = "/index.html".equals(path) ? loadPage() : readAsset("www" + path);
                    String mime = mimeOf(path);
                    Map<String, String> headers = new HashMap<>();
                    headers.put("Access-Control-Allow-Origin", "*");
                    headers.put("Cache-Control", "no-store");

                    String range = req.getRequestHeaders() != null
                            ? req.getRequestHeaders().get("Range") : null;
                    if (range != null && range.startsWith("bytes=") && data.length > 0) {
                        // 视频要能拖动/循环，得自己处理分段请求
                        String spec = range.substring(6).split(",")[0].trim();
                        long start = 0, end = data.length - 1;
                        int dash = spec.indexOf('-');
                        if (dash > 0) start = Long.parseLong(spec.substring(0, dash));
                        if (dash >= 0 && dash < spec.length() - 1) end = Long.parseLong(spec.substring(dash + 1));
                        if (start < 0) start = 0;
                        if (end >= data.length) end = data.length - 1;
                        int len = (int) (end - start + 1);
                        byte[] slice = new byte[len];
                        System.arraycopy(data, (int) start, slice, 0, len);
                        headers.put("Content-Range", "bytes " + start + "-" + end + "/" + data.length);
                        headers.put("Accept-Ranges", "bytes");
                        return new WebResourceResponse(mime, "utf-8", 206, "Partial Content",
                                headers, new ByteArrayInputStream(slice));
                    }
                    headers.put("Accept-Ranges", "bytes");
                    return new WebResourceResponse(mime, "utf-8", 200, "OK",
                            headers, new ByteArrayInputStream(data));
                } catch (IOException e) {
                    return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found",
                            null, new ByteArrayInputStream(new byte[0]));
                }
            }

            private boolean retried = false;

            @Override
            public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError err) {
                /* 页面全在本地，理论上不会失败；真失败了再拉一次，别退回 file://
                   —— file:// 的来源跟账号对不上，退回去反而更难查 */
                if (req != null && req.isForMainFrame() && !retried) {
                    retried = true;
                    view.postDelayed(new Runnable() { public void run() { view.loadUrl(START); } }, 400);
                }
            }
        });
        /* 页面靠这个判断自己是不是在 App 壳里（网页版没有它，就不做旧数据迁移） */
        web.addJavascriptInterface(new Object() {
            @JavascriptInterface
            public String shell() { return "android"; }

            /* 隐私政策点「不同意」：按上架要求直接退出，不能挂着后台继续跑 */
            @JavascriptInterface
            public void exitApp() {
                runOnUiThread(new Runnable() {
                    public void run() { finish(); }
                });
            }

            /* 导出：交给系统的「保存到…」窗口，不申请存储权限，用户自己选位置。
               写好了回调 window.__ylExport(ok, 说明)。 */
            @JavascriptInterface
            public void exportText(String name, String content) {
                exportName = (name == null || name.isEmpty()) ? "yuciyuan-backup.json" : name;
                exportBody = content == null ? "" : content;
                try {
                    Intent i = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                    i.addCategory(Intent.CATEGORY_OPENABLE);
                    i.setType("application/json");
                    i.putExtra(Intent.EXTRA_TITLE, exportName);
                    startActivityForResult(i, REQ_EXPORT);
                } catch (Throwable t) {
                    exportBody = null;
                    callJs("window.__ylExport&&window.__ylExport(false," + JSONObject.quote("打不开保存窗口") + ")");
                }
            }

            /* 导入：同理，让系统挑文件。读到的原文回调 window.__ylImport(ok, 文本) */
            @JavascriptInterface
            public void importText() {
                try {
                    Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                    i.addCategory(Intent.CATEGORY_OPENABLE);
                    i.setType("*/*");
                    startActivityForResult(i, REQ_IMPORT);
                } catch (Throwable t) {
                    callJs("window.__ylImport&&window.__ylImport(false," + JSONObject.quote("打不开文件选择器") + ")");
                }
            }

            /* 有些模型接口（比如智谱）不放 CORS，网页里 fetch 会被浏览器拦死。
               这里用原生 HTTP 代发：Key 只在这台手机上，不经过我们的服务器。
               发完回调 window.__ylHttp(id, 状态码, 原文)，id 由 JS 那边给。 */
            @JavascriptInterface
            public void post(final int id, final String url, final String headersJson, final String body) {
                new Thread(new Runnable() {
                    public void run() {
                        int status = 0;
                        String text = "";
                        HttpURLConnection conn = null;
                        try {
                            conn = (HttpURLConnection) new URL(url).openConnection();
                            conn.setRequestMethod("POST");
                            conn.setConnectTimeout(15000);
                            conn.setReadTimeout(130000);
                            conn.setDoOutput(true);
                            conn.setRequestProperty("content-type", "application/json");
                            if (headersJson != null && headersJson.length() > 2) {
                                JSONObject hs = new JSONObject(headersJson);
                                Iterator<String> it = hs.keys();
                                while (it.hasNext()) {
                                    String k = it.next();
                                    conn.setRequestProperty(k, hs.optString(k));
                                }
                            }
                            byte[] payload = body == null ? new byte[0] : body.getBytes("UTF-8");
                            conn.setFixedLengthStreamingMode(payload.length);
                            OutputStream os = conn.getOutputStream();
                            os.write(payload);
                            os.flush();
                            os.close();
                            status = conn.getResponseCode();
                            InputStream in = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
                            text = readAll(in);
                        } catch (Throwable e) {
                            status = -1;
                            text = e.getMessage() == null ? e.toString() : e.getMessage();
                        } finally {
                            if (conn != null) conn.disconnect();
                        }
                        final int code = status;
                        final String out = text == null ? "" : text;
                        /* 回主线程把结果交回网页；quote 负责转义，别让引号把脚本弄断 */
                        web.post(new Runnable() {
                            public void run() {
                                web.evaluateJavascript(
                                        "window.__ylHttp&&window.__ylHttp(" + id + "," + code + ","
                                                + JSONObject.quote(out) + ")", null);
                            }
                        });
                    }
                }).start();
            }
        }, "YueliaoShell");

        /* 本地数据加密通道。密钥由 Android Keystore 生成，只活在这台设备的安全区里：
         * 不能导出、不随备份走。页面侧所有 localStorage 读写都经过这里，落盘的永远是密文。
         * 拿不到密钥时（换签名重装、从备份恢复、root 抹了 keystore）返回 null，
         * 页面按「没有这份数据」处理 —— 宁可少读，也不能把密文当明文渲染。 */
        web.addJavascriptInterface(new StoreSeal(), "ZyStore");

        web.setWebChromeClient(new WebChromeClient() {
            /* 网页里的 alert / confirm 默认不一定弹得出来，删伙伴、清记录都靠它，自己接管 */
            @Override
            public boolean onJsAlert(WebView view, String url, String message, final JsResult result) {
                new AlertDialog.Builder(MainActivity.this)
                        .setMessage(message)
                        .setPositiveButton("好", new DialogInterface.OnClickListener() {
                            public void onClick(DialogInterface d, int w) { result.confirm(); }
                        })
                        .setOnCancelListener(new DialogInterface.OnCancelListener() {
                            public void onCancel(DialogInterface d) { result.cancel(); }
                        })
                        .show();
                return true;
            }

            @Override
            public boolean onJsConfirm(WebView view, String url, String message, final JsResult result) {
                new AlertDialog.Builder(MainActivity.this)
                        .setMessage(message)
                        .setPositiveButton("确定", new DialogInterface.OnClickListener() {
                            public void onClick(DialogInterface d, int w) { result.confirm(); }
                        })
                        .setNegativeButton("取消", new DialogInterface.OnClickListener() {
                            public void onClick(DialogInterface d, int w) { result.cancel(); }
                        })
                        .setOnCancelListener(new DialogInterface.OnCancelListener() {
                            public void onCancel(DialogInterface d) { result.cancel(); }
                        })
                        .show();
                return true;
            }

            @Override
            public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback cb) {
                /* 打卡要读手机定位。系统权限没给过就先弹窗，批了再放行网页 */
                if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED) {
                    cb.invoke(origin, true, false);
                    return;
                }
                geoCb = cb;
                geoOrigin = origin;
                requestPermissions(new String[]{
                        Manifest.permission.ACCESS_FINE_LOCATION,
                        Manifest.permission.ACCESS_COARSE_LOCATION
                }, REQ_LOC);
            }

            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                /* 网页要调前置/后置摄像头（打卡时的取景框）。只认摄像头，别的一律拒绝 */
                boolean wantCam = false;
                String[] res = request.getResources();
                for (int i = 0; i < res.length; i++) {
                    if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(res[i])) wantCam = true;
                }
                if (!wantCam) {
                    request.deny();
                    return;
                }
                if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                    request.grant(res);
                    return;
                }
                camReq = request;
                requestPermissions(new String[]{Manifest.permission.CAMERA}, REQ_CAM);
            }

            @Override
            public void onPermissionRequestCanceled(PermissionRequest request) {
                if (camReq == request) camReq = null;
            }

            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> cb, FileChooserParams params) {
                if (filePathCallback != null) {
                    filePathCallback.onReceiveValue(null);
                    filePathCallback = null;
                }
                filePathCallback = cb;
                try {
                    Intent pick = new Intent(Intent.ACTION_GET_CONTENT);
                    pick.addCategory(Intent.CATEGORY_OPENABLE);
                    pick.setType("image/*");
                    startActivityForResult(Intent.createChooser(pick, "选一张图"), REQ_PICK);
                    return true;
                } catch (Exception e) {
                    filePathCallback = null;
                    return false;
                }
            }
        });
        web.setOverScrollMode(View.OVER_SCROLL_NEVER);

        setContentView(web);
        web.loadUrl(START);
    }

    /* ============ 本地存储加密 ============
     *
     * 明文聊天记录、模型 Key 都躺在 WebView 的 localStorage 里，那是 App 私有目录 ——
     * 普通应用读不到，但 root、取证工具、adb backup 都能整份拖走。
     * 这里用 Android Keystore 里一把不可导出的 AES-256 密钥做信封加密：
     * 密文落盘、密钥留在安全区，拷走文件也只是一堆 base64。
     *
     * 代价：密钥跟设备绑定。卸载、换签名重装、从备份恢复都会解不开旧数据 ——
     * 所以「导出我的数据」是配套能力，不能省。
     */
    private static final String STORE_ALIAS = "zy.local.v1";

    public static class StoreSeal {
        /* Keystore 取 key 要读文件，缓存一份在进程里，别每次读写都走一遍 */
        private static SecretKey cached;

        private static synchronized SecretKey key() throws Exception {
            if (cached != null) return cached;
            KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
            ks.load(null);
            if (ks.containsAlias(STORE_ALIAS)) {
                KeyStore.Entry e = ks.getEntry(STORE_ALIAS, null);
                if (e instanceof KeyStore.SecretKeyEntry) {
                    cached = ((KeyStore.SecretKeyEntry) e).getSecretKey();
                    return cached;
                }
            }
            KeyGenerator kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
            kg.init(new KeyGenParameterSpec.Builder(STORE_ALIAS,
                    KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setKeySize(256)
                    .setRandomizedEncryptionRequired(true)
                    .build());
            cached = kg.generateKey();
            return cached;
        }

        /** 明文进，base64(iv||密文) 出。失败返回空串，页面会退回不加密——绝不丢数据。 */
        @JavascriptInterface
        public String seal(String plain) {
            if (plain == null) return "";
            try {
                Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
                c.init(Cipher.ENCRYPT_MODE, key());
                byte[] iv = c.getIV();
                byte[] body = c.doFinal(plain.getBytes("UTF-8"));
                byte[] out = new byte[iv.length + body.length];
                System.arraycopy(iv, 0, out, 0, iv.length);
                System.arraycopy(body, 0, out, iv.length, body.length);
                return Base64.encodeToString(out, Base64.NO_WRAP);
            } catch (Throwable t) {
                Log.w("Yuciyuan", "本地加密失败: " + t);
                return "";
            }
        }

        /** 反方向。解不开返回 null（页面据此判定这份数据不属于这台设备）。 */
        @JavascriptInterface
        public String unseal(String b64) {
            if (b64 == null || b64.length() < 20) return null;
            try {
                byte[] blob = Base64.decode(b64, Base64.NO_WRAP);
                if (blob.length < 12 + 16) return null;
                byte[] iv = new byte[12];
                System.arraycopy(blob, 0, iv, 0, 12);
                Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
                c.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, iv));
                byte[] body = new byte[blob.length - 12];
                System.arraycopy(blob, 12, body, 0, body.length);
                return new String(c.doFinal(body), "UTF-8");
            } catch (Throwable t) {
                Log.w("Yuciyuan", "本地解密失败: " + t);
                return null;
            }
        }
    }

    /* ============ 页面解密 / 来源校验 ============
     *
     * 页面在 assets 里是密文（index.html.enc），密钥由「这台设备上真实签名证书的 SHA-256
     * + 包名 + 盐」推出来，必须跟出包时算的那份一致才解得开。于是：
     *   1. 别人 unzip 出来只有一坨密文，看不到一行 JS、一个人设；
     *   2. 改包必然重签，证书一变，推出来的密钥就变了，解出来直接抛异常。
     *      哪怕他把下面那个指纹比对整段删掉也没用 —— 密钥是从真实证书算的，
     *      删校验不会让错的密钥变对。
     */
    private byte[] loadPage() {
        if (pageCache != null) return pageCache;

        byte[] sealed = null;
        try {
            sealed = readAssetBytes("www/index.html.enc");
        } catch (IOException ignored) {
            /* 没有密文 = 开发构建，明文还在，照旧读 */
        }
        if (sealed == null) {
            try {
                pageCache = readAsset("www/index.html");
            } catch (IOException e) {
                pageCache = tamperPage();
            }
            return pageCache;
        }

        try {
            String fp = certFingerprint();
            if (fp == null || !ZySeal.FP.equalsIgnoreCase(fp)) {
                Log.w("Yuciyuan", "来源校验失败：证书指纹不匹配");
                pageCache = tamperPage();
                return pageCache;
            }
            pageCache = openSeal(sealed, fp);
            return pageCache;
        } catch (Throwable t) {
            Log.w("Yuciyuan", "页面解密失败: " + t);
            pageCache = tamperPage();
            return pageCache;
        }
    }

    private static byte[] openSeal(byte[] blob, String fp) throws Exception {
        if (blob.length < 4 + 12 + 16) throw new IOException("密文太短");
        if (!ZySeal.MAGIC.equals(new String(blob, 0, 4, "US-ASCII"))) throw new IOException("文件头不对");

        byte[] nonce = new byte[12];
        System.arraycopy(blob, 4, nonce, 0, 12);
        int bodyLen = blob.length - 16;
        byte[] body = new byte[bodyLen];
        System.arraycopy(blob, 16, body, 0, bodyLen);

        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.DECRYPT_MODE, new SecretKeySpec(sealKey(fp), "AES"),
                new GCMParameterSpec(128, nonce));
        c.updateAAD((ZySeal.PKG + "|" + fp).getBytes("UTF-8"));
        /* 校验不过在这里抛 AEADBadTagException，正是要的效果；过了再解 gzip */
        return inflate(c.doFinal(body));
    }

    private static byte[] inflate(byte[] gz) throws IOException {
        GZIPInputStream in = new GZIPInputStream(new ByteArrayInputStream(gz));
        try {
            ByteArrayOutputStream bos = new ByteArrayOutputStream(gz.length * 4);
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
            return bos.toByteArray();
        } finally {
            in.close();
        }
    }

    /* 与 pack-enc.mjs 的 deriveKey 逐字对应：
       sha256(指纹|包名|盐) → 再 sha256(h||盐)，重复 ZySeal.ITER 次 */
    private static byte[] sealKey(String fp) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        byte[] salt = hexBytes(ZySeal.SALT);
        md.update((fp + "|" + ZySeal.PKG + "|" + ZySeal.SALT).getBytes("UTF-8"));
        byte[] h = md.digest();
        for (int i = 0; i < ZySeal.ITER; i++) {
            md.reset();
            md.update(h);
            md.update(salt);
            h = md.digest();
        }
        return h;
    }

    /* 本机真实签名证书的 SHA-256（小写十六进制），与 apksigner --print-certs 一致 */
    private String certFingerprint() {
        try {
            PackageManager pm = getPackageManager();
            byte[] cert = null;
            if (Build.VERSION.SDK_INT >= 28) {
                PackageInfo pi = pm.getPackageInfo(getPackageName(), PackageManager.GET_SIGNING_CERTIFICATES);
                SigningInfo si = pi.signingInfo;
                if (si != null) {
                    Signature[] arr = si.hasMultipleSigners()
                            ? si.getApkContentsSigners() : si.getSigningCertificateHistory();
                    if (arr != null && arr.length > 0) cert = arr[0].toByteArray();
                }
            }
            if (cert == null) {
                PackageInfo pi = pm.getPackageInfo(getPackageName(), PackageManager.GET_SIGNATURES);
                if (pi.signatures != null && pi.signatures.length > 0) cert = pi.signatures[0].toByteArray();
            }
            if (cert == null) return null;

            byte[] d = MessageDigest.getInstance("SHA-256").digest(cert);
            StringBuilder sb = new StringBuilder(64);
            for (byte b : d) {
                sb.append(Character.forDigit((b >> 4) & 0xF, 16));
                sb.append(Character.forDigit(b & 0xF, 16));
            }
            return sb.toString();
        } catch (Throwable t) {
            Log.w("Yuciyuan", "读签名证书失败: " + t);
            return null;
        }
    }

    private static byte[] hexBytes(String hex) {
        int n = hex.length() / 2;
        byte[] out = new byte[n];
        for (int i = 0; i < n; i++) {
            out[i] = (byte) Integer.parseInt(hex.substring(i * 2, i * 2 + 2), 16);
        }
        return out;
    }

    /* 解不开时给一页说明，别闪退：普通用户看得懂，改包的人也白忙一场 */
    private static byte[] tamperPage() {
        String css = "margin:0;height:100%;display:flex;align-items:center;justify-content:center;"
                + "background:#060A0E;color:#8FA6B2;font:14px/1.9 system-ui,sans-serif;text-align:center";
        String html = "<!doctype html><meta charset=\"utf-8\">"
                + "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
                + "<body style=\"" + css + "\"><div>"
                + "<p style=\"color:#E6F0F5;font-size:16px;margin:0 0 10px\">这个安装包没有通过来源校验</p>"
                + "<p style=\"margin:0\">请从原作者处重新获取正式版本</p>"
                + "<p style=\"margin:22px 0 0;font-size:11px;color:#4A5D68\">鱼次元 · by ziyang</p>"
                + "</div></body>";
        try {
            return html.getBytes("UTF-8");
        } catch (Exception e) {
            return new byte[0];
        }
    }

    /* assets 里的文件整块读出来：available() 在压缩资源上不一定靠谱，别信它的初值 */
    private byte[] readAssetBytes(String name) throws IOException {
        InputStream in = null;
        try {
            in = getAssets().open(name);
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
            return bos.toByteArray();
        } finally {
            if (in != null) try { in.close(); } catch (IOException ignored) { }
        }
    }

    private byte[] readAsset(String name) throws IOException {
        InputStream in = null;
        try {
            in = getAssets().open(name);
            byte[] buf = new byte[in.available()];
            int off = 0, n;
            while (off < buf.length && (n = in.read(buf, off, buf.length - off)) > 0) off += n;
            if (off == buf.length) return buf;
            byte[] exact = new byte[off];
            System.arraycopy(buf, 0, exact, 0, off);
            return exact;
        } finally {
            if (in != null) try { in.close(); } catch (IOException ignored) { }
        }
    }

    private static String readAll(InputStream in) throws IOException {
        if (in == null) return "";
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        int n;
        while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
        in.close();
        return new String(bos.toByteArray(), "UTF-8");
    }

    private static String mimeOf(String path) {
        String p = path.toLowerCase();
        if (p.endsWith(".html") || p.endsWith(".htm")) return "text/html";
        if (p.endsWith(".js")) return "application/javascript";
        if (p.endsWith(".css")) return "text/css";
        if (p.endsWith(".png")) return "image/png";
        if (p.endsWith(".jpg") || p.endsWith(".jpeg")) return "image/jpeg";
        if (p.endsWith(".webp")) return "image/webp";
        if (p.endsWith(".svg")) return "image/svg+xml";
        if (p.endsWith(".webm")) return "video/webm";
        if (p.endsWith(".mp4")) return "video/mp4";
        if (p.endsWith(".mp3")) return "audio/mpeg";
        if (p.endsWith(".json") || p.endsWith(".webmanifest")) return "application/json";
        return "application/octet-stream";
    }

    @Override
    public void onRequestPermissionsResult(int req, String[] perms, int[] res) {
        boolean ok = res != null && res.length > 0 && res[0] == PackageManager.PERMISSION_GRANTED;

        if (req == REQ_LOC) {
            /* 不管批没批都要回答网页，否则定位会一直挂着等 */
            if (geoCb != null) {
                geoCb.invoke(geoOrigin, ok, false);
                geoCb = null;
                geoOrigin = null;
            }
            return;
        }

        if (req == REQ_CAM) {
            if (camReq != null) {
                if (ok) camReq.grant(camReq.getResources());
                else camReq.deny();
                camReq = null;
            }
            return;
        }

        super.onRequestPermissionsResult(req, perms, res);
    }

    @Override
    protected void onActivityResult(int req, int res, Intent data) {
        if (req == REQ_PICK) {
            Uri[] out = null;
            if (res == RESULT_OK && data != null && data.getData() != null) {
                out = new Uri[]{ data.getData() };
            }
            if (filePathCallback != null) {
                filePathCallback.onReceiveValue(out);
                filePathCallback = null;
            }
            return;
        }

        if (req == REQ_EXPORT) {
            String body = exportBody;
            exportBody = null;
            if (res != RESULT_OK || data == null || data.getData() == null) {
                callJs("window.__ylExport&&window.__ylExport(false,'已取消')");
                return;
            }
            String msg = "";
            boolean ok = false;
            OutputStream os = null;
            try {
                os = getContentResolver().openOutputStream(data.getData());
                os.write(body == null ? new byte[0] : body.getBytes("UTF-8"));
                os.flush();
                ok = true;
            } catch (Throwable t) {
                msg = t.getMessage() == null ? "写不进去" : t.getMessage();
            } finally {
                if (os != null) try { os.close(); } catch (IOException ignored) { }
            }
            callJs("window.__ylExport&&window.__ylExport(" + ok + ","
                    + JSONObject.quote(ok ? "已保存" : msg) + ")");
            return;
        }

        if (req == REQ_IMPORT) {
            if (res != RESULT_OK || data == null || data.getData() == null) {
                callJs("window.__ylImport&&window.__ylImport(false,'已取消')");
                return;
            }
            String text = null;
            String msg = "";
            InputStream in = null;
            try {
                in = getContentResolver().openInputStream(data.getData());
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                byte[] buf = new byte[8192];
                long total = 0;
                int n;
                while ((n = in.read(buf)) > 0) {
                    total += n;
                    /* 备份文件不该有这么大，超过就拒，别让一次误选把内存吃穿 */
                    if (total > 32L * 1024 * 1024) throw new IOException("文件太大（超过 32MB）");
                    bos.write(buf, 0, n);
                }
                text = new String(bos.toByteArray(), "UTF-8");
            } catch (Throwable t) {
                msg = t.getMessage() == null ? "读不出来" : t.getMessage();
            } finally {
                if (in != null) try { in.close(); } catch (IOException ignored) { }
            }
            if (text == null) {
                callJs("window.__ylImport&&window.__ylImport(false," + JSONObject.quote(msg) + ")");
            } else {
                callJsWithText("__ylImport", text);
            }
            return;
        }

        super.onActivityResult(req, res, data);
    }

    /* 在页面里跑一段 JS。post 到 UI 线程执行，顺序由队列保证 */
    private void callJs(final String js) {
        if (web == null) return;
        web.post(new Runnable() {
            public void run() {
                if (web != null) web.evaluateJavascript(js, null);
            }
        });
    }

    /* 大段文本（备份 JSON 可能几 MB）别塞进一个 evaluateJavascript：
       切成 200KB 一段拼到 window.__ylBuf，最后一次性交给页面。 */
    private void callJsWithText(final String fn, final String text) {
        final int CH = 200 * 1024;
        callJs("window.__ylBuf='';");
        for (int i = 0; i < text.length(); i += CH) {
            String part = text.substring(i, Math.min(text.length(), i + CH));
            callJs("window.__ylBuf+=" + JSONObject.quote(part) + ";");
        }
        callJs("window." + fn + "&&window." + fn + "(true,window.__ylBuf);window.__ylBuf='';");
    }

    @Override
    public void onBackPressed() {
        if (web != null && web.canGoBack()) {
            web.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onDestroy() {
        if (web != null) {
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }
}
