package com.v2ptools.android

import android.app.Notification
import android.app.PendingIntent
import android.content.Intent
import android.net.VpnService
import android.os.Build
import android.os.PowerManager
import org.json.JSONObject

/**
 * 前台服务：持有 mihomo 进程，保证切后台/锁屏不被系统回收。
 *
 * 同时继承 VpnService —— Android 要求 VPN 权限声明在带 BIND_VPN_SERVICE 的
 * Service 上。VPN 的实际转发由 LibcoreBridge 负责（可选依赖）。
 *
 * 没有 libcore 时：服务仍正常工作，只提供 mixed-port 代理；
 * 有 libcore 时：额外可以把 TUN 流量交给 mihomo，实现全局代理。
 */
class ProxyService : VpnService() {

    private var wakeLock: PowerManager.WakeLock? = null
    private var tunFd: Int = -1

    /**
     * 内核启停专用线程。
     * MihomoCore.start() 内部会轮询 external-controller 直到就绪（最长 15s），
     * 以前直接在 onStartCommand 里调用 = 阻塞主线程 → ANR → 系统杀进程，
     * 用户看到的就是「点全面体检卡住，然后闪退」。
     */
    private val worker = java.util.concurrent.Executors.newSingleThreadExecutor()

    override fun onCreate() {
        super.onCreate()
        instance = this
        val pm = getSystemService(POWER_SERVICE) as PowerManager
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "v2p:core").apply {
            setReferenceCounted(false)
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action ?: ACTION_START_CORE
        when (action) {
            ACTION_STOP -> {
                worker.execute {
                    shutdown()
                    stopSelf()
                }
                return START_NOT_STICKY
            }
            ACTION_START_VPN -> startVpn(intent)
            else -> startCore(intent)
        }
        return START_STICKY
    }

    /* ---------------- 普通代理模式 ---------------- */

    /**
     * 取配置内容。
     *
     * 配置**不能**走 Intent extra：Binder 单次事务上限约 1MB，节点多时 YAML 轻松超过，
     * 会抛 TransactionTooLargeException 直接把 App 干掉（「点全面体检就闪退」就是这么来的）。
     * 现在约定传文件路径，路径字符串几十字节，服务重建时再从 Store 里取回路径。
     */
    private fun configFrom(intent: Intent?): String? {
        val path = intent?.getStringExtra(EXTRA_CONFIG_PATH)
            ?: Store(this).get(KEY_PENDING_CONFIG_PATH)
        if (!path.isNullOrEmpty()) {
            val text = try {
                java.io.File(path).readText(Charsets.UTF_8)
            } catch (e: Exception) {
                null
            }
            if (!text.isNullOrEmpty()) return text
        }
        // 兼容旧版本：直接塞在 extra / 存储里的配置
        val inline = intent?.getStringExtra(EXTRA_CONFIG)
        if (!inline.isNullOrEmpty()) return inline
        return Store(this).get(KEY_PENDING_CONFIG)
    }

    private fun startCore(intent: Intent?) {
        val cfg = configFrom(intent)
        if (cfg.isNullOrEmpty()) {
            stopSelf()
            return
        }
        // 只持久化路径（很小），服务被系统重建时还能找回配置
        intent?.getStringExtra(EXTRA_CONFIG_PATH)?.let { Store(this).set(KEY_PENDING_CONFIG_PATH, it) }
        val mixed = intent?.getIntExtra(EXTRA_MIXED_PORT, 7890) ?: 7890
        val ctl = intent?.getIntExtra(EXTRA_CTL_PORT, 9090) ?: 9090
        val mode = intent?.getStringExtra(EXTRA_ROUTE_MODE) ?: "global"
        val count = intent?.getIntExtra(EXTRA_NODE_COUNT, 0) ?: 0

        startForegroundCompat(getString(R.string.notif_running), "127.0.0.1:$mixed")

        // 启动内核（含最长 15s 的就绪轮询）放到 worker，主线程必须立刻返回
        worker.execute {
            val r = MihomoCore.start(this, cfg, mixed, ctl, mode, count, false)
            if (r.optBoolean("ok")) {
                acquireWake()
            } else {
                shutdown()
                stopSelf()
            }
            notifyState()
        }
    }

    /* ---------------- VPN 模式 ---------------- */

    private fun startVpn(intent: Intent?) {
        val cfg = configFrom(intent) ?: return
        val mixed = intent?.getIntExtra(EXTRA_MIXED_PORT, 7890) ?: 7890
        val ctl = intent?.getIntExtra(EXTRA_CTL_PORT, 9090) ?: 9090
        val mode = intent?.getStringExtra(EXTRA_ROUTE_MODE) ?: "global"
        val count = intent?.getIntExtra(EXTRA_NODE_COUNT, 0) ?: 0
        // A1：VPN 参数与分应用策略由前端下发；没传时保持旧行为（全量接管、1500 MTU、无 IPv6）
        val mtu = intent?.getIntExtra(EXTRA_MTU, 1500) ?: 1500
        val ipv6 = intent?.getBooleanExtra(EXTRA_IPV6, false) ?: false
        val pkgMode = intent?.getStringExtra(EXTRA_PKG_MODE) ?: "all"
        val pkgs = intent?.getStringArrayListExtra(EXTRA_PKGS) ?: arrayListOf<String>()

        if (!(MihomoAar.available() || LibcoreBridge.available())) {
            saveVpnError("未集成 mihomo.aar，无法启用 VPN。请改用 Wi-Fi 代理模式，或按 README 编译 AAR。")
            notifyState()
            stopSelf()
            return
        }

        startForegroundCompat(getString(R.string.notif_vpn_running), "VPN 模式")

        // 建立 TUN / 启动 libcore 都可能阻塞，同样放到 worker
        worker.execute { doStartVpn(cfg, ctl, mixed, mtu, ipv6, pkgMode, pkgs) }
    }

    private fun doStartVpn(
        cfg: String,
        ctl: Int,
        mixed: Int,
        mtu: Int = 1500,
        ipv6: Boolean = false,
        pkgMode: String = "all",
        pkgs: List<String> = emptyList()
    ) {
        // 1) 先停掉独立进程内核：VPN 模式内核跑在应用进程内，占用同样的
        //    mixed-port / external-controller，不先停会因端口被占而启动失败。
        MihomoCore.stop()
        // 独立进程退出后端口不会立刻释放（socket 可能还在 TIME_WAIT），
        // 紧接着 ApplyConfig 会因 7890/9090 被占而部分失败，表现出来就是
        // 「控制器起不来、VPN 几秒后自己弹回」。给内核 600ms 收尾。
        try { Thread.sleep(600) } catch (e: InterruptedException) {}
        // 2) 规则文件必须先落到 dataDir：configgen 生成的 rule-providers 指向
        //    ./rules/*.yaml，只有走过「手动代理模式」才会复制。直接开 VPN 时缺文件，
        //    内核会报 initial rule provider error，默认 bypass-cn 直接失效（全量走代理）。
        MihomoCore.ensureRules(this)

        // A1：MTU 可调；IPv6 默认关，避免半通状态
        val safeMtu = mtu.coerceIn(1280, 9000)
        val builder = Builder()
            .setSession("V2PTools")
            .setMtu(safeMtu)
            .addAddress("172.19.0.1", 30)
            .addRoute("0.0.0.0", 0)
            .addDnsServer("172.19.0.2")
            .setBlocking(true)

        // 不分配 v6 地址，系统就不会把 IPv6 流量送进 TUN（宁可不通，也不要绕过代理直连）
        if (ipv6) {
            try {
                builder.addAddress("fd00::1", 64)
                builder.addRoute("::", 0)
                builder.addDnsServer("fd00::2")
            } catch (e: Exception) {
            }
        }

        // 分应用：addAllowedApplication 与 addDisallowedApplication 在系统层互斥，
        // 同时调用会在 establish() 抛 UnsupportedOperationException，必须二选一。
        // include 模式下内核自己靠 protect(fd) 绕开 TUN，不需要再排除包名。
        var appliedPkgs = 0
        var pkgModeV = pkgMode
        if (pkgModeV == "include" && pkgs.isNotEmpty()) {
            for (p in pkgs) {
                if (p == packageName) continue
                try {
                    builder.addAllowedApplication(p)
                    appliedPkgs++
                } catch (e: Exception) {
                }
            }
            if (appliedPkgs == 0) {
                // 勾选的应用全被卸载/包名失效时退回全量，否则会得到一个「谁都走不了」的 TUN
                try { builder.addDisallowedApplication(packageName) } catch (e: Exception) {}
                pkgModeV = "all"
            }
        } else {
            // 把自己排除掉，否则内核自己的出站流量会被绕回 TUN
            try {
                builder.addDisallowedApplication(packageName)
            } catch (e: Exception) {
            }
            if (pkgModeV == "exclude") {
                for (p in pkgs) {
                    if (p == packageName) continue
                    try {
                        builder.addDisallowedApplication(p)
                        appliedPkgs++
                    } catch (e: Exception) {
                    }
                }
            }
        }
        vpnPkgMode = pkgModeV
        vpnPkgCount = appliedPkgs

        val pfd = try {
            builder.establish()
        } catch (e: Exception) {
            null
        }
        if (pfd == null) {
            saveVpnError("建立 TUN 失败：可能被其它 VPN 占用，或系统拒绝了该参数组合")
            notifyState()
            stopSelf()
            return
        }

        tunFd = pfd.fd
        val home = MihomoCore.dataDir(this).absolutePath

        // 优先用 gomobile 编出来的 mihomo.aar（同进程 + socket 保护，不会回环）；
        // 没有 AAR 时退回旧的 libcore.aar 方案
        var err: String? = null
        if (MihomoAar.available()) {
            MihomoAar.setHomeDir(home)
            err = MihomoAar.start(cfg, tunFd) { fd ->
                try {
                    protect(fd)
                } catch (e: Exception) {
                    false
                }
            }
        } else if (LibcoreBridge.available()) {
            val ok = LibcoreBridge.startTun(tunFd, home, cfg, ctl)
            if (!ok) err = LibcoreBridge.lastError.ifEmpty { "libcore 启动失败" }
        } else {
            err = "未集成 mihomo.aar，无法启用 VPN。请用 Wi-Fi 代理模式，或按 README 编译 AAR。"
        }

        // 3) MihomoAar.start() 只在解析异常时返回错误；配置应用失败（规则文件缺失、
        //    tun 建不起来等）内核只打日志，界面会误报「VPN 已启动」。用 external-controller
        //    是否就绪来判定内核真的跑起来了，失败要说清楚而不是假装成功。
        if (err == null && !waitAnyReady(ctl, mixed, 15000)) {
            if (MihomoAar.available()) MihomoAar.stop() else LibcoreBridge.stopTun()
            err = "内核没有就绪：控制口 $ctl 与代理口 $mixed 都无响应（端口被占或 TUN 初始化失败）"
        }

        if (err != null) {
            saveVpnError(err ?: "未知错误")
            try { pfd.close() } catch (e: Exception) {}
            tunFd = -1
            notifyState()
            stopSelf()
            return
        }

        // VPN 模式下内核托管在进程内，这里只记录状态
        clearVpnError()
        vpnRunning = true
        acquireWake()
        notifyState()
    }

    /** 轮询 external-controller，确认进程内内核已经把配置应用起来了 */
    /** 单次探测：控制器 /version 是否返回 200 */
    private fun ctlAlive(port: Int): Boolean {
        if (port <= 0) return false
        return try {
            val c = java.net.URL("http://127.0.0.1:$port/version").openConnection() as java.net.HttpURLConnection
            c.connectTimeout = 500
            c.readTimeout = 500
            c.requestMethod = "GET"
            val code = c.responseCode
            c.disconnect()
            code == 200
        } catch (e: Exception) {
            false
        }
    }

    /** 单次探测：混合代理口能否建立 TCP（能连上说明 listener 已经在跑） */
    private fun tcpAlive(port: Int): Boolean {
        if (port <= 0) return false
        return try {
            java.net.Socket().use { sock ->
                sock.connect(java.net.InetSocketAddress("127.0.0.1", port), 500)
                true
            }
        } catch (e: Exception) {
            false
        }
    }

    /**
     * 就绪判定：控制器能应答，或者混合代理口能建立 TCP，任一满足即认为内核起来了。
     * 只盯控制器会把「内核在跑、只是观测口没起来」误判成失败，然后把还能用的 VPN 杀掉。
     */
    private fun waitAnyReady(ctl: Int, mixed: Int, timeoutMs: Long): Boolean {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (ctlAlive(ctl) || tcpAlive(mixed)) return true
            try {
                Thread.sleep(400)
            } catch (e: InterruptedException) {
                return false
            }
        }
        return false
    }

    /* ---------------- 生命周期 ---------------- */

    private fun shutdown() {
        releaseWake()
        if (vpnRunning) {
            if (MihomoAar.available()) MihomoAar.stop() else LibcoreBridge.stopTun()
            vpnRunning = false
        }
        if (tunFd >= 0) {
            try { android.os.ParcelFileDescriptor.adoptFd(tunFd).close() } catch (e: Exception) {}
            tunFd = -1
        }
        MihomoCore.stop()
        notifyState()
    }

    override fun onRevoke() {
        shutdown()
        stopSelf()
        super.onRevoke()
    }

    override fun onDestroy() {
        instance = null
        // shutdown() 里 stop() 最多等 1.2s，别压在主线程上
        try {
            worker.execute { shutdown() }
        } catch (e: Exception) {
            shutdown()
        }
        worker.shutdown()
        super.onDestroy()
    }

    private fun startForegroundCompat(title: String, text: String) {
        val intent = Intent(this, MainActivity::class.java)
        val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        } else {
            PendingIntent.FLAG_UPDATE_CURRENT
        }
        val pi = PendingIntent.getActivity(this, 0, intent, flags)
        // 通知栏直接关代理：以前点通知只能回前台，还得自己再点一次开关
        val stopPi = PendingIntent.getService(
            this, 1,
            Intent(this, ProxyService::class.java).apply { action = ACTION_STOP },
            flags
        )
        val n: Notification = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, App.CHANNEL_CORE)
                .setContentTitle(title)
                .setContentText(text)
                .setSmallIcon(android.R.drawable.stat_sys_download_done)
                .setContentIntent(pi)
                .addAction(android.R.drawable.ic_menu_close_clear_cancel, "关闭代理", stopPi)
                .setOngoing(true)
                .build()
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(this)
                .setContentTitle(title)
                .setContentText(text)
                .setSmallIcon(android.R.drawable.stat_sys_download_done)
                .setContentIntent(pi)
                .addAction(android.R.drawable.ic_menu_close_clear_cancel, "关闭代理", stopPi)
                .setOngoing(true)
                .build()
        }
        startForeground(NOTIF_ID, n)
    }

    private fun acquireWake() {
        try {
            wakeLock?.acquire(6 * 60 * 60 * 1000L)
        } catch (e: Exception) {
        }
    }

    private fun releaseWake() {
        try {
            if (wakeLock?.isHeld == true) wakeLock?.release()
        } catch (e: Exception) {
        }
    }

    private fun notifyState() {
        val st = statusJson()
        MainActivity.emitStatus(st)
    }

    fun statusJson(): JSONObject {
        val o = MihomoCore.status(this)
        o.put("vpnRunning", vpnRunning)
        o.put("vpnAvailable", (MihomoAar.available() || LibcoreBridge.available()))
        o.put("vpnError", if (lastVpnError.isNotEmpty()) lastVpnError else persistedVpnError())
        o.put("vpnPkgMode", vpnPkgMode)
        o.put("vpnPkgCount", vpnPkgCount)
        return o
    }

    companion object {
        const val ACTION_START_CORE = "com.v2ptools.android.START_CORE"
        const val ACTION_START_VPN = "com.v2ptools.android.START_VPN"
        const val ACTION_STOP = "com.v2ptools.android.STOP"

        const val EXTRA_CONFIG = "config"
        const val EXTRA_CONFIG_PATH = "configPath"
        const val EXTRA_MIXED_PORT = "mixedPort"
        const val EXTRA_CTL_PORT = "ctlPort"
        const val EXTRA_ROUTE_MODE = "routeMode"
        const val EXTRA_NODE_COUNT = "nodeCount"
        const val EXTRA_MTU = "mtu"
        const val EXTRA_IPV6 = "ipv6"
        const val EXTRA_PKG_MODE = "pkgMode"
        const val EXTRA_PKGS = "pkgs"

        const val KEY_PENDING_CONFIG = "pendingConfig"
        const val KEY_PENDING_CONFIG_PATH = "pendingConfigPath"
        const val NOTIF_ID = 1001

        /** 配置落盘位置：避免大字符串走 Binder */
        fun pendingConfigFile(ctx: android.content.Context, name: String = "pending-config.yaml"): java.io.File {
            return java.io.File(ctx.filesDir, name)
        }

        @Volatile
        var instance: ProxyService? = null
            private set

        @Volatile
        var vpnRunning: Boolean = false

        @Volatile
        var lastVpnError: String = ""
        // A1：本次 VPN 实际生效的分应用策略，供界面回显
        var vpnPkgMode: String = "all"
        var vpnPkgCount: Int = 0
    }

    /* ---------------- VPN 错误持久化 ---------------- */

    // 服务 stopSelf 之后进程可能被回收，lastVpnError 会丢；写盘一份，
    // 下次打开 App 仍能看到「上次为什么没起来」，而不是界面一片正常。
    private fun saveVpnError(msg: String) {
        lastVpnError = msg
        try {
            java.io.File(filesDir, "vpn-error.txt").writeText(
                System.currentTimeMillis().toString() + "\n" + msg, Charsets.UTF_8
            )
        } catch (e: Exception) {
        }
    }

    private fun clearVpnError() {
        lastVpnError = ""
        try {
            java.io.File(filesDir, "vpn-error.txt").delete()
        } catch (e: Exception) {
        }
    }

    /** 读上次的错误；超过一天的不再提示，避免旧故障一直挂着 */
    private fun persistedVpnError(): String {
        return try {
            val f = java.io.File(filesDir, "vpn-error.txt")
            if (!f.exists()) return ""
            val parts = f.readText(Charsets.UTF_8).split("\n", limit = 2)
            val ts = parts.getOrNull(0)?.trim()?.toLongOrNull() ?: 0L
            val age = System.currentTimeMillis() - ts
            if (age in 0..(24L * 3600 * 1000)) parts.getOrNull(1) ?: "" else ""
        } catch (e: Exception) {
            ""
        }
    }
}
