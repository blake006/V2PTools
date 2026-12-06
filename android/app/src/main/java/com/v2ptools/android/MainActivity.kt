package com.v2ptools.android

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.net.VpnService
import android.os.Build
import android.os.Bundle
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewClientCompat
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import org.json.JSONObject
import java.io.File
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.Executors
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

class MainActivity : AppCompatActivity() {

    private lateinit var web: WebView
    private lateinit var store: Store

    /**
     * 任务线程池：必须有界。
     * 之前是无界队列，测速任务（单节点 15s）把 6 个线程占满时，每 5 秒一次的状态轮询
     * 会一直往队列里堆，越堆越慢，最后点一下就崩。现在队列满了丢最老的任务。
     */
    private val pool = ThreadPoolExecutor(
        6, 6, 0L, TimeUnit.MILLISECONDS,
        ArrayBlockingQueue<Runnable>(128),
        ThreadPoolExecutor.DiscardOldestPolicy()
    )

    /** 状态查询单独一条线程：永远排不到测速任务后面 */
    private val statusPool = Executors.newSingleThreadExecutor()

    private var pendingImportCb: String? = null
    private var pendingScanCb: String? = null
    private var pendingVpn: JSONObject? = null

    /**
     * 扫码导入：zxing 的 CaptureActivity 自带取景/对焦/权限申请，识别到内容回传原文。
     * 相机在 CaptureActivity 内部申请，这里不需要再走 CAMERA 权限 launcher。
     */
    private val scanLauncher = registerForActivityResult(ScanContract()) { result ->
        val cb = pendingScanCb
        pendingScanCb = null
        if (cb == null) return@registerForActivityResult
        val contents = result.contents
        if (contents.isNullOrEmpty()) {
            reply(cb, JSONObject().put("ok", false).put("canceled", true))
        } else {
            reply(cb, JSONObject().put("ok", true).put("text", contents))
        }
    }

    private val importLauncher = registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        val cb = pendingImportCb
        pendingImportCb = null
        if (cb == null) return@registerForActivityResult
        if (uri == null) {
            reply(cb, JSONObject().put("ok", false).put("canceled", true))
            return@registerForActivityResult
        }
        pool.execute {
            val res = try {
                val text = contentResolver.openInputStream(uri)?.use { it.readBytes().toString(Charsets.UTF_8) } ?: ""
                val name = queryName(uri)
                JSONObject().put("ok", true).put("name", name).put("text", text)
            } catch (e: Exception) {
                JSONObject().put("ok", false).put("error", e.message ?: "读取失败")
            }
            reply(cb, res)
        }
    }

    private val saveLauncher = registerForActivityResult(ActivityResultContracts.CreateDocument("text/plain")) { uri ->
        val cb = pendingSaveCb
        pendingSaveCb = null
        val content = pendingSaveContent ?: ""
        if (cb == null) return@registerForActivityResult
        if (uri == null) {
            reply(cb, JSONObject().put("ok", false).put("canceled", true))
            return@registerForActivityResult
        }
        pool.execute {
            val res = try {
                contentResolver.openOutputStream(uri)?.use { it.write(content.toByteArray(Charsets.UTF_8)) }
                JSONObject().put("ok", true).put("path", uri.toString())
            } catch (e: Exception) {
                JSONObject().put("ok", false).put("error", e.message ?: "写入失败")
            }
            reply(cb, res)
        }
    }

    private var pendingSaveCb: String? = null
    private var pendingSaveContent: String? = null

    private val vpnPermLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
        val cfg = pendingVpn
        pendingVpn = null
        if (cfg == null) return@registerForActivityResult
        if (r.resultCode == Activity.RESULT_OK) {
            startVpnService(cfg)
        } else {
            replyToLastVpn(JSONObject().put("ok", false).put("error", "用户拒绝了 VPN 授权"))
        }
    }

    private var lastVpnCb: String? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        current = this
        store = Store(this)

        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        web = WebView(this)
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            loadWithOverviewMode = true
            useWideViewPort = true
            textZoom = 100
        }
        web.setBackgroundColor(0xFF0E1015.toInt())
        web.addJavascriptInterface(Bridge(), "Native")
        web.webViewClient = object : WebViewClientCompat() {
            override fun shouldInterceptRequest(view: WebView, request: android.webkit.WebResourceRequest): android.webkit.WebResourceResponse? {
                return assetLoader.shouldInterceptRequest(request.url)
            }

            /**
             * 渲染进程崩溃（最常见的原因是内存耗尽）。
             * 默认行为是连带整个 App 一起退出，用户看到的就是「点一下就闪退」。
             * 这里接管掉：重建界面，节点数据在 store 里不会丢。
             */
            override fun onRenderProcessGone(view: WebView?, detail: android.webkit.RenderProcessGoneDetail?): Boolean {
                try {
                    view?.destroy()
                } catch (e: Exception) {
                }
                android.widget.Toast.makeText(
                    this@MainActivity,
                    "界面已重启（内存不足），节点数据已保留",
                    android.widget.Toast.LENGTH_LONG
                ).show()
                android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({
                    try {
                        recreate()
                    } catch (e: Exception) {
                    }
                }, 300)
                return true
            }
        }
        // WebView 默认不处理 alert/confirm，不接管的话 JS 里 confirm 永远返回 false
        web.webChromeClient = object : android.webkit.WebChromeClient() {
            override fun onJsAlert(view: WebView?, url: String?, message: String?, result: android.webkit.JsResult?): Boolean {
                android.app.AlertDialog.Builder(this@MainActivity)
                    .setMessage(message)
                    .setPositiveButton("好") { _, _ -> result?.confirm() }
                    .setOnCancelListener { result?.cancel() }
                    .show()
                return true
            }

            override fun onJsConfirm(view: WebView?, url: String?, message: String?, result: android.webkit.JsResult?): Boolean {
                android.app.AlertDialog.Builder(this@MainActivity)
                    .setMessage(message)
                    .setPositiveButton("确定") { _, _ -> result?.confirm() }
                    .setNegativeButton("取消") { _, _ -> result?.cancel() }
                    .setOnCancelListener { result?.cancel() }
                    .show()
                return true
            }
        }
        setContentView(web)
        web.loadUrl("https://appassets.androidplatform.net/assets/web/index.html")

        // Android 13+ 不申请通知权限的话，前台服务通知不会显示（服务仍能跑，但用户看不到状态）
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED
        ) {
            try {
                notifPermLauncher.launch(android.Manifest.permission.POST_NOTIFICATIONS)
            } catch (e: Exception) {
            }
        }
    }

    private val notifPermLauncher = registerForActivityResult(ActivityResultContracts.RequestPermission()) {
        // 拒绝也不影响内核运行，只是没有常驻通知
    }

    /* ---------------- 与 JS 通信 ---------------- */

    private fun reply(cbId: String, obj: JSONObject) {
        runOnUiThread {
            val quoted = JSONObject.quote(obj.toString())
            web.evaluateJavascript("window.__resolve('$cbId', $quoted)", null)
        }
    }

    private fun replyToLastVpn(obj: JSONObject) {
        val cb = lastVpnCb
        lastVpnCb = null
        if (cb != null) reply(cb, obj)
    }

    private fun queryName(uri: Uri): String {
        return try {
            contentResolver.query(uri, null, null, null, null)?.use { c ->
                val idx = c.getColumnIndex(android.provider.OpenableColumns.DISPLAY_NAME)
                if (idx >= 0 && c.moveToFirst()) c.getString(idx) else "import.txt"
            } ?: "import.txt"
        } catch (e: Exception) {
            "import.txt"
        }
    }

    private fun startVpnService(cfg: JSONObject) {
        // 配置写文件，Intent 只带路径：大 YAML 走 extra 会触发 TransactionTooLargeException
        val f = ProxyService.pendingConfigFile(this, "pending-vpn.yaml")
        try {
            f.writeText(cfg.optString("config"), Charsets.UTF_8)
        } catch (e: Exception) {
        }
        val i = Intent(this, ProxyService::class.java).apply {
            action = ProxyService.ACTION_START_VPN
            putExtra(ProxyService.EXTRA_CONFIG_PATH, f.absolutePath)
            putExtra(ProxyService.EXTRA_MIXED_PORT, cfg.optInt("mixedPort", 7890))
            putExtra(ProxyService.EXTRA_CTL_PORT, cfg.optInt("ctlPort", 9090))
            putExtra(ProxyService.EXTRA_ROUTE_MODE, cfg.optString("routeMode", "global"))
            putExtra(ProxyService.EXTRA_NODE_COUNT, cfg.optInt("nodeCount", 0))
            // A1：VPN 参数与分应用策略
            putExtra(ProxyService.EXTRA_MTU, cfg.optInt("mtu", 1500))
            putExtra(ProxyService.EXTRA_IPV6, cfg.optBoolean("ipv6", false))
            putExtra(ProxyService.EXTRA_PKG_MODE, cfg.optString("pkgMode", "all"))
            val pkgArr = cfg.optJSONArray("pkgs")
            val pkgList = ArrayList<String>()
            if (pkgArr != null) {
                for (i in 0 until pkgArr.length()) {
                    val s = pkgArr.optString(i, "")
                    if (s.isNotEmpty()) pkgList.add(s)
                }
            }
            putStringArrayListExtra(ProxyService.EXTRA_PKGS, pkgList)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) startForegroundService(i) else startService(i)
        replyToLastVpn(JSONObject().put("ok", true).put("started", true))
    }

    inner class Bridge {

        @JavascriptInterface
        fun invoke(method: String, argsJson: String, callbackId: String) {
            // 状态查询走独立线程，避免被测速等长任务堵住
            val exec = if (method == "core.status" || method == "app.info") statusPool else pool
            exec.execute {
                val out = try {
                    dispatch(method, JSONObject(argsJson.ifEmpty { "{}" }), callbackId)
                } catch (e: Exception) {
                    JSONObject().put("ok", false).put("error", e.message ?: "内部错误")
                }
                if (out != null) reply(callbackId, out)
            }
        }

        /** 返回 null 表示由异步回调自行回复（文件选择 / VPN 授权） */
        private fun dispatch(method: String, a: JSONObject, cb: String): JSONObject? {
            when (method) {
                "store.get" -> {
                    val v = store.get(a.optString("key"))
                    return JSONObject().put("ok", true).put("value", v ?: JSONObject.NULL)
                }
                "store.set" -> {
                    store.set(a.optString("key"), a.optString("value"))
                    return JSONObject().put("ok", true)
                }
                "core.start" -> {
                    val cfg = a.optString("config")
                    val mixed = a.optInt("mixedPort", 7890)
                    val ctl = a.optInt("ctlPort", 9090)
                    val mode = a.optString("routeMode", "global")
                    val n = a.optInt("nodeCount", 0)
                    // 配置先落盘，Intent 只传路径（几十字节）。
                    // 之前直接把 YAML 塞 extra，节点多时超过 Binder 1MB 上限直接崩。
                    val f = ProxyService.pendingConfigFile(this@MainActivity, "pending-config.yaml")
                    f.writeText(cfg, Charsets.UTF_8)
                    store.set(ProxyService.KEY_PENDING_CONFIG, "")
                    val i = Intent(this@MainActivity, ProxyService::class.java).apply {
                        action = ProxyService.ACTION_START_CORE
                        putExtra(ProxyService.EXTRA_CONFIG_PATH, f.absolutePath)
                        putExtra(ProxyService.EXTRA_MIXED_PORT, mixed)
                        putExtra(ProxyService.EXTRA_CTL_PORT, ctl)
                        putExtra(ProxyService.EXTRA_ROUTE_MODE, mode)
                        putExtra(ProxyService.EXTRA_NODE_COUNT, n)
                    }
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) startForegroundService(i) else startService(i)
                    return JSONObject().put("ok", true)
                }
                "core.stop" -> {
                    val i = Intent(this@MainActivity, ProxyService::class.java).apply {
                        action = ProxyService.ACTION_STOP
                    }
                    startService(i)
                    MihomoCore.stop()
                    // 内核没了，监控 WS 必然断；不主动收掉会一直重连刷日志
                    CoreApi.stop()
                    return JSONObject().put("ok", true)
                }
                // 运行监控：订阅内核的日志 / 流量 / 连接快照（前端按面板按需开关）
                "core.watch" -> {
                    CoreApi.watch(
                        a.optString("type"),
                        a.optInt("port", 9090),
                        a.optString("level", "")
                    )
                    return JSONObject().put("ok", true)
                }
                "core.unwatch" -> {
                    CoreApi.unwatch(a.optString("type"))
                    return JSONObject().put("ok", true)
                }
                "core.close" -> return CoreApi.closeConn(
                    a.optInt("port", 9090),
                    a.optString("id")
                )
                "core.status" -> {
                    val svc = ProxyService.instance
                    return if (svc != null) svc.statusJson() else MihomoCore.status(this@MainActivity)
                }
                "probe" -> return Probe.probe(
                    a.optInt("port"),
                    jsonList(a, "urls"),
                    a.optInt("timeout", 6000),
                    a.optInt("samples", 2)
                )
                "speed" -> return Probe.speed(
                    a.optInt("port"),
                    a.optString("url"),
                    a.optLong("bytes", 5_000_000L),
                    a.optInt("timeout", 15000)
                )
                "exit" -> return Probe.exitInfo(a.optInt("port"), a.optInt("timeout", 8000))
                "sub.fetch" -> {
                    val url = a.optString("url")
                    if (url.isEmpty()) return JSONObject().put("ok", false).put("error", "订阅地址为空")
                    // 没显式给端口就自己判断：内核在跑就用它的 mixed 端口走代理
                    val port = if (a.has("port")) {
                        a.optInt("port", 0)
                    } else {
                        val st = ProxyService.instance?.statusJson() ?: MihomoCore.status(this@MainActivity)
                        if (st.optBoolean("running")) st.optInt("mixedPort", 0) else 0
                    }
                    return SubFetch.fetch(url, port, a.optInt("timeout", 25000))
                }
                "dnsbl" -> return Probe.dnsbl(a.optString("ip"), a.optInt("timeout", 6000))
                "vpn.start" -> {
                    if (!(MihomoAar.available() || LibcoreBridge.available())) {
                        return JSONObject().put("ok", false)
                            .put("error", "未集成 mihomo.aar，无法启用 VPN。请使用 Wi-Fi 代理模式。")
                    }
                    pendingVpn = a
                    lastVpnCb = cb
                    val prep = VpnService.prepare(this@MainActivity)
                    if (prep != null) {
                        runOnUiThread { vpnPermLauncher.launch(prep) }
                        return null
                    }
                    startVpnService(a)
                    return null
                }
                "vpn.stop" -> {
                    val i = Intent(this@MainActivity, ProxyService::class.java).apply {
                        action = ProxyService.ACTION_STOP
                    }
                    startService(i)
                    return JSONObject().put("ok", true)
                }
                // A1：分应用代理的候选列表（系统应用默认一并返回，由前端决定是否显示）
                "vpn.apps" -> return VpnApps.list(this@MainActivity, a.optBoolean("system", true))
                "scan.qr" -> {
                    if (pendingScanCb != null) {
                        return JSONObject().put("ok", false).put("error", "上次扫码还没结束")
                    }
                    pendingScanCb = cb
                    runOnUiThread {
                        val opts = ScanOptions()
                            .setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                            .setPrompt("对准节点二维码")
                            .setBeepEnabled(false)
                            .setOrientationLocked(false)
                        try {
                            scanLauncher.launch(opts)
                        } catch (e: Exception) {
                            pendingScanCb = null
                            reply(cb, JSONObject().put("ok", false).put("error", "无法打开相机：" + (e.message ?: "")))
                        }
                    }
                    return null
                }
                "file.pick" -> {
                    pendingImportCb = cb
                    runOnUiThread {
                        importLauncher.launch(arrayOf("text/*", "application/json", "application/octet-stream", "*/*"))
                    }
                    return null
                }
                "file.save" -> {
                    pendingSaveCb = cb
                    pendingSaveContent = a.optString("content")
                    val name = a.optString("name", "v2ptools-export.txt")
                    runOnUiThread { saveLauncher.launch(name) }
                    return null
                }
                "open.url" -> {
                    val url = a.optString("url")
                    if (url.startsWith("http")) {
                        runOnUiThread {
                            try {
                                startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                            } catch (e: Exception) {
                            }
                        }
                    }
                    return JSONObject().put("ok", true)
                }
                "open.wifi" -> {
                    runOnUiThread {
                        try {
                            startActivity(Intent(android.provider.Settings.ACTION_WIFI_SETTINGS))
                        } catch (e: Exception) {
                        }
                    }
                    return JSONObject().put("ok", true)
                }
                "copy" -> {
                    val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                    cm.setPrimaryClip(ClipData.newPlainText("v2ptools", a.optString("text")))
                    return JSONObject().put("ok", true)
                }
                "app.info" -> {
                    return JSONObject()
                        .put("ok", true)
                        .put("version", BuildConfig.VERSION_NAME)
                        .put("sdk", Build.VERSION.SDK_INT)
                        .put("abi", Build.SUPPORTED_ABIS.firstOrNull() ?: "")
                        .put("vpnAvailable", (MihomoAar.available() || LibcoreBridge.available()))
                }
                else -> return JSONObject().put("ok", false).put("error", "未知方法 $method")
            }
            // 理论上走不到；保留以满足编译器的返回值检查
            @Suppress("UNREACHABLE_CODE")
            return JSONObject().put("ok", false).put("error", "unreachable")
        }

        private fun jsonList(a: JSONObject, key: String): List<String> {
            val arr = a.optJSONArray(key) ?: return emptyList()
            val out = ArrayList<String>(arr.length())
            for (i in 0 until arr.length()) out.add(arr.optString(i))
            return out.ifEmpty {
                listOf("http://cp.cloudflare.com/generate_204", "http://www.gstatic.com/generate_204")
            }
        }
    }

    override fun onBackPressed() {
        if (web.canGoBack()) web.goBack() else super.onBackPressed()
    }

    override fun onDestroy() {
        if (current === this) current = null
        pool.shutdownNow()
        statusPool.shutdownNow()
        super.onDestroy()
    }

    companion object {
        @Volatile
        private var current: MainActivity? = null

        fun emitStatus(st: JSONObject) {
            val act = current ?: return
            act.runOnUiThread {
                act.web.evaluateJavascript("window.__onStatus && window.__onStatus(${JSONObject.quote(st.toString())})", null)
            }
        }

        /**
         * 内核运行数据推给前端。raw 是服务端原帧（JSON 字符串），前端自己 parse。
         * type 只会是 CoreApi 里的三个常量，不存在注入风险。
         */
        fun emitCore(type: String, raw: String) {
            val act = current ?: return
            act.runOnUiThread {
                act.web.evaluateJavascript(
                    "window.__coreEvent && window.__coreEvent('$type', ${JSONObject.quote(raw)})",
                    null
                )
            }
        }
    }
}
