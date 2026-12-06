package com.v2ptools.android

import android.content.Context
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import org.json.JSONArray
import org.json.JSONObject

/**
 * A1：分应用代理的候选列表。
 *
 * 只做「列出来」一件事，策略（选中哪些、包含还是排除）由设置存前端、开 VPN 时下发。
 * Android 11 起不声明 QUERY_ALL_PACKAGES 只能看到一个子集，所以 manifest 里有这条权限。
 */
object VpnApps {

    fun list(ctx: Context, includeSystem: Boolean): JSONObject {
        val pm = ctx.packageManager
        val rows = ArrayList<Triple<String, String, Boolean>>()
        val seen = HashSet<String>()

        try {
            val apps = pm.getInstalledApplications(PackageManager.GET_META_DATA)
            for (ai in apps) {
                val pkg = ai.packageName ?: continue
                if (!seen.add(pkg)) continue
                val system = (ai.flags and ApplicationInfo.FLAG_SYSTEM) != 0
                if (system && !includeSystem) continue
                // 没有启动入口又没联网权限的，勾了也没意义，直接跳过
                if (pm.getLaunchIntentForPackage(pkg) == null &&
                    pm.checkPermission(android.Manifest.permission.INTERNET, pkg) !=
                    PackageManager.PERMISSION_GRANTED
                ) continue
                val label = try {
                    pm.getApplicationLabel(ai).toString()
                } catch (e: Exception) {
                    pkg
                }
                rows.add(Triple(pkg, label, system))
            }
        } catch (e: Exception) {
            return JSONObject().put("ok", false)
                .put("error", e.message ?: "读取应用列表失败")
        }

        // 中文名用默认序排不直观，统一按 label 不区分大小写排序，同名的按包名
        rows.sortWith(compareBy({ it.second.lowercase() }, { it.first }))

        val arr = JSONArray()
        for ((pkg, label, system) in rows) {
            arr.put(
                JSONObject()
                    .put("p", pkg)
                    .put("n", label)
                    .put("s", if (system) 1 else 0)
            )
        }
        return JSONObject().put("ok", true).put("apps", arr).put("count", arr.length())
    }
}
