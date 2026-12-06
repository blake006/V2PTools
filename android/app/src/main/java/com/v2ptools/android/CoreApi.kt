package com.v2ptools.android

import android.os.Handler
import android.os.Looper
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/**
 * 内核控制接口（mihomo 的 external-controller，默认 127.0.0.1:9090）。
 *
 * 为什么必须走原生、不能让前端直连：
 * 页面源是 https://appassets.androidplatform.net，属于安全上下文，
 * 前端连 ws://127.0.0.1:9090 会被混合内容策略拦掉。放开 WebView 的
 * MIXED_CONTENT_ALWAYS_ALLOW 等于给整个界面松绑，不划算。
 *
 * 三个端点都已在 mihomo v1.19.34（与 App 内置内核同版本）实测：
 *   /logs         每帧 {"type":"info","payload":"[TCP] 1.2.3.4:5 --> a.com:80 match Domains using PROXY"}
 *   /traffic      每秒 {"up":91,"down":942,"upTotal":184,"downTotal":942}
 *   /connections  每秒 {"downloadTotal":..,"uploadTotal":..,"memory":..,"connections":[
 *                   {"id":"...","upload":95,"download":100084,"start":"...","chains":["DIRECT"],
 *                    "rule":"Match","rulePayload":"","metadata":{"host":"a.com","network":"tcp",
 *                    "destinationIP":"1.2.3.4","destinationPort":"443","process":"..."}}]}
 *
 * 推送原样转发服务端帧，不在原生侧重新组装，避免多一次编码。
 */
object CoreApi {

    const val TYPE_LOGS = "logs"
    const val TYPE_TRAFFIC = "traffic"
    const val TYPE_CONNS = "conns"

    private val TYPES = setOf(TYPE_LOGS, TYPE_TRAFFIC, TYPE_CONNS)

    /** 只对本机回环，握手很快；readTimeout 必须为 0，否则长连接会被当空闲掐掉 */
    private val client: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(5, TimeUnit.SECONDS)
            .readTimeout(0, TimeUnit.MILLISECONDS)
            .pingInterval(20, TimeUnit.SECONDS)
            .build()
    }

    private val main = Handler(Looper.getMainLooper())
    private val sockets = HashMap<String, WebSocket>()
    private val active = HashSet<String>()
    private val retries = HashMap<String, Int>()

    private var ctlPort = 9090
    @Volatile
    private var logLevel = "info"

    /** 单个类型最多重连几次；内核真的没起来时别无限刷 */
    private const val MAX_RETRY = 20

    @Synchronized
    fun watch(type: String, port: Int, level: String? = null) {
        if (type !in TYPES) return
        if (port > 0) ctlPort = port
        if (!level.isNullOrEmpty()) logLevel = level
        active.add(type)
        retries.remove(type)
        open(type)
    }

    @Synchronized
    fun unwatch(type: String) {
        active.remove(type)
        retries.remove(type)
        sockets.remove(type)?.cancel()
    }

    /** 内核停止 / 页面退出时整体收掉，否则重连逻辑会在内核已死时一直空转 */
    @Synchronized
    fun stop() {
        active.clear()
        retries.clear()
        sockets.values.forEach { runCatching { it.cancel() } }
        sockets.clear()
    }

    /** 关掉单条连接（界面上「断开这条」用）。REST，不是 WS */
    fun closeConn(port: Int, id: String): JSONObject {
        if (id.isEmpty()) return JSONObject().put("ok", false).put("error", "连接 id 为空")
        return try {
            val req = Request.Builder()
                .url("http://127.0.0.1:$port/connections/$id")
                .delete()
                .build()
            client.newCall(req).execute().use { resp ->
                if (resp.isSuccessful) JSONObject().put("ok", true)
                else JSONObject().put("ok", false).put("error", "HTTP ${resp.code}")
            }
        } catch (e: Exception) {
            JSONObject().put("ok", false).put("error", e.message ?: "断开失败")
        }
    }

    private fun pathOf(type: String): String = when (type) {
        TYPE_LOGS -> "/logs?level=$logLevel"
        TYPE_TRAFFIC -> "/traffic"
        else -> "/connections"
    }

    @Synchronized
    private fun open(type: String) {
        sockets.remove(type)?.cancel()
        val req = Request.Builder().url("ws://127.0.0.1:$ctlPort" + pathOf(type)).build()
        val ws = client.newWebSocket(req, object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, text: String) {
                MainActivity.emitCore(type, text)
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                retry(type)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                retry(type)
            }
        })
        sockets[type] = ws
    }

    @Synchronized
    private fun retry(type: String) {
        // active 里的才重连：用户主动 unwatch/stop 之后不该再冒出来
        if (type !in active) return
        val n = (retries[type] ?: 0) + 1
        retries[type] = n
        if (n > MAX_RETRY) {
            MainActivity.emitCore(
                type,
                JSONObject().put("__down", true).put("tries", n).toString()
            )
            return
        }
        // 内核启动是秒级的，2 秒一次足够；不指数退避是为了重启后能尽快接上
        main.postDelayed({ if (type in active) open(type) }, 2000)
    }
}
