# V2PTools 开发记录：核心链路、TUN 与发布（1.6.4 → 1.7.1）

> 用途：把最近几个版本动过的「功能面」按区域记下来，作为后续开发的落地笔记。
> 记录原则：只写**代码里真实存在的结构与约束**；数值都是本机实测，不是估计。
> 更新方式：新版本发布后在本文件末尾追加，不覆盖历史段落。

---

## 一、版本时间线

| 版本 | 主题 | 发布物 / 备注 |
|---|---|---|
| 1.6.4 | 早期修正：MiniMax 全球站被 `cn-domain` 抢先判直连、单实例/托盘/窗口跑屏外、图标、性能、多选只允许单选、排序空值沉底、右键定位跳转 | Release 470402458 之前的系列 |
| 1.6.5 | 组件更新：内核 v1.19.33→v1.19.34、规则 2026-12-05、新增 `scripts/update-components.js` | Release 470019522 |
| 1.6.6 | 只加守卫与文档（`--verify`、README 自定义站点章节），运行时代码不变 | Release 470242328 |
| 1.6.7 | 性能与内存：列表窗口化、表格一次拼串、死节点检测预算 | Release 470402458 |
| 1.6.8 | 开机自启改计划任务、提权失败不退出、TUN 网卡启用（初版自检） | Release 470884439 |
| 1.6.9 | 单实例锁交接修复、TUN 生效校验 + 三级自愈、TUN 固定全局、关闭自启删任务、组件脚本回滚 | Release 470914386，tag `v1.6.9`，commit `181d4fbc`，asset 839580258 |
| 1.7.0 | 构建链：`package.json` 补 `build` 段（此前缺失 → 干净克隆 `npm run dist` 预检即失败）、打包排除项白名单化、桌面 CI；修正类型列降序不反转 | Release 471069806，tag `v1.7.0`，commit `703b3b7`，asset 840367752 |
| 1.7.1 | 自定义站点规则 UI（不再手改 `settings.json`）、三处日志轮转、Android `fetch-core` 注释版本、新增 2 条回归用例 | 见 CHANGELOG |

版本号规则：patch 位只到 9，`.9` 之后进位到下一 minor 的 `.0`，不产生 `.10`。

---

## 二、按功能区域

### 1. 内核启动与就绪（`electron/lib/gateway.js`，897 行）

`start()`（L501）的顺序是刻意设计过的，改动时不要重排：

1. `cleanupStale(pidFile)`：只杀 pid 对得上且进程名匹配的残留内核。
2. `pickPort()`：先用期望端口，被占用就向后扫（最多 200 个）。
3. TUN 模式下 `reviveTunAdapter()`（L161）：**在 spawn 之前**处理被禁用的网卡。
4. `buildConfig()` + `ensureLocalRules()`：把随包规则复制到 `<dataDir>/rules`，并做一次 `payload` 格式自检（历史版本出现过「payload 里塞 payload」的脏规则，能被内核静默接受但一条都不匹配）。
5. `validateConfig()`：让内核自己 `--test` 一次配置，格式错误立刻报，不等 15 秒超时。
6. `spawn` + `waitReady(15000)`：控制器 `/version` 200 且 mixed 端口可连。
7. `waitRulesLoaded(8000)`：等 11 万条域名规则解析完，否则刚开代理会落到 `MATCH,PROXY`。
8. `running = true`，TUN 模式再走 `ensureTunEffective()`（L619）。

**约束**：`running = true` 之前不允许对外宣告「已开启」；系统代理只在 `gateway.alive()` 通过后才写注册表（`enableSystemProxy` L856）。

### 2. TUN 接管（1.6.9 的重点）

三件事必须区分清楚，混在一起就会误判：

| 层 | 事实 | 判据 |
|---|---|---|
| 内核层 | mihomo 打印 `[TUN] Tun adapter listening at: V2PTools([198.18.0.1/30])` | **不代表生效** |
| 系统层 | 网卡 `Up` + `198.18.0.1/30` 在网卡上 + 有覆盖 `0.0.0.0/0` 的路由 | `inspectTun()`（L196） |
| 业务层 | 直连出口 = 节点出口 | `curl icanhazip` / `gateway.probe()` |

**典型坏状态（本机实测复现）**：强杀内核/掉电后，wintun 设备停在 `CM_PROB_DISABLED`。此时内核照常打印 listening，但网卡 `Disabled`、无 IPv4、无路由、DNS 不劫持 → 界面显示「TUN 已接管」，实际全走直连。

**自愈阶梯**（`ensureTunEffective()` L619，每级都重新实测）：

0. `inspectTun()` 直接体检；
1. `reviveTunAdapter()` 启用网卡——实测只能到 `Disconnected`（无 IP、无路由），**不够**；
2. 重启内核，让它在已启用的网卡上重新下发地址与路由——实测这一级恢复（`Up + 198.18.0.1/30 + 2 条默认路由`）；
3. 仍不行：`resetTunDevice()`（L223）用 `pnputil /remove-device` 删掉 `Meta Tunnel`（**只删 mihomo 自己的 wintun 设备**）再重启内核；
4. 全失败：`tunHealth.ok=false`，由 `enableSystemProxy` 停内核并回错，绝不谎报。

**落地细节**

- 诊断日志：`<dataDir>\tun-diag.log`（`diag()` L668），每级都写一条，出问题先看它。
- 路由判据用正则 `^(0\.0\.0\.0|128\.0\.0\.0)/`，因为 mihomo 的 auto-route 会拆成 /1 /2 /5 /6 /7 等多条，只认 `0.0.0.0/1` 会漏判。
- `stop()`（L800）在杀进程前先 `PATCH /configs {"tun":{"enable":false}}`（`httpRequest` L110）让 wintun 体面退场，再 150ms 后 SIGKILL。目的就是减少设备停在 `Disabled` 的概率。
- `gateway.status()` 暴露 `tunHealth`，界面据此判断要不要提示，不再只看 `tunMode`。

### 3. 单实例与提权交接（`electron/main.js` L147–L166、L1880–L1928）

- 模块级 `requestSingleInstanceLock()`；失败时：**若 argv 带 `--relaunch-takeover`，则每 150ms 重试一次，最多 6 秒**（`Atomics.wait` 同步小睡，此刻还没有窗口，不会卡界面）。
- `app:relaunch-elevated`：`Start-Process -Verb RunAs` 包在 `try/catch` 里，非 0 退出码就**不退出自身**、把错误回给渲染层（UAC 取消不再「程序消失」）。
- 成功后：`releaseSingleInstanceLock()` → `setTimeout(app.quit, 250)`。
- 两侧配合的原因：新进程冷启动约 300~600ms 才跑到抢锁，旧进程 250ms 才退，只靠单边必然有窗口期。

**约束**：不要删掉 `--relaunch-takeover` 这条传递路径（`passArgs` L1897），也不要改成「失败即 exit」。

### 4. 开机自启（`electron/lib/autostart.js`，213 行）

- 任务名 `V2PTools-AutoStart`，XML 模板（`buildTaskXml` L63）：`LogonTrigger` + `<Delay>PT20S</Delay>`、`RunLevel=HighestAvailable`、`MultipleInstancesPolicy=IgnoreNew`、`ExecutionTimeLimit=PT0S`。
- 写法：UTF-16LE + BOM 写临时 XML，再 `schtasks /Create /TN ... /XML ... /F`；不引第三方依赖、不装服务。
- `ensure()`（L141）幂等：比对 command / RunLevel / Delay，一致就不动；非提权返回 `{skipped:true}`。
- `remove()`（L195）在 `settings.autoStart === false` 时被调用（1.6.9 修）；`store:set` 保存设置后立即 `ensureAutoStart()`，开关即时生效。
- 触发点：`whenReady` 后 1.5s、`proxy:enable` 且 `mode==='tun'` 成功后（顺带对齐版本目录）、保存设置后。

**约束**：唯一自启入口是计划任务；不要再往 `HKCU\...\Run` 写东西，标准用户权限拉不起 TUN。

### 5. 分流与自定义站点规则

- 三种模式在 `ROUTE_MODES`（gateway.js L85）：`global` 全局、`bypass-cn` 绕过大陆、`proxy-list` 仅名单。
- **TUN 固定全局**（1.6.9）：`enableSystemProxy` 里 `routeMode = wantTun ? 'global' : s.routeMode`，生成的 `gateway.yaml` 只有 `mode: rule` + 单条 `MATCH,PROXY`，不含 `RULE-SET,cn-domain` / `cn-cidr`。想要国内直连请用「系统代理 + 绕过大陆」。
- 自定义站点（`settings.json` 的 `forceProxyDomains` / `overseasDnsDomains`）**只存 settings，永不写进三份规则文件**，由 `buildRouting()` 在第一个 `RULE-SET` 之前插入；`overseasDnsDomains` 写进 `dns.nameserver-policy`。规则更新不会动它们——这是硬约束。
- 规则文件：`assets/rules/{cn-domain,cn-cidr,gfw-domain}.yaml`（来源 Loyalsoldier/clash-rules 的 direct / cncidr / gfw），打包进 `resources/rules`，运行时复制到 `<dataDir>/rules`。

### 6. 系统代理安全兜底（1.6.4 之前就有，改动时别碰坏）

五层：改前备份快照 → 关闭时先还原再停内核 → `before-quit` 强制还原 → 内核异常退出自动还原 → 崩溃残留恢复（地址被用户改过就丢弃备份、绝不覆盖）。

`proxyStatus()` 里的 `observed` 用「国内出口 IP」反推真实模式（等于本机 IP = 直连；等于节点 IP = 全局），比读设置更可靠。

### 7. 性能（1.6.7）

- 列表窗口化：只渲染视口附近行，占位行撑滚动高度（行高固定 37px）；列表 ≤200 行仍全量渲染。DOM 25.9 万 → 6.4 千，渲染进程内存 475MB → 170MB。
- 表格重建：一次拼串，240ms → 36ms。
- 检测：预热只试 2 个 URL、失败只留 1 个备选，单节点加总预算。40 个死节点 80s → 55s。
- 启动到窗口可见 1.38s → 0.99s；空载 CPU 20 秒采样无增长。

**约束**：任何新增轮询都要有上限和退避，否则会重新把空载 CPU 拉起来。

### 8. 发布链路（手工流程 + 桌面 CI 只做校验）

源码现状：`_src168` 只是**打包内文件**（asan 反解 + 修改），仓库里还有 `scripts/`、`android/`、`.github/` 等不在包内的部分。

打包：

```powershell
node _tools\asar-pack.js <源码目录> _build\app-1.6.9.asar   # 自写工具，无依赖
node --check electron\main.js                               # 逐文件语法校验
```

发布（git clone/push 直连会被 reset，必须走 Git Data API）：

1. `POST /git/blobs`（base64）逐个文件 → `POST /git/trees`（带 `base_tree`）→ `POST /git/commits` → `PATCH /git/refs/heads/main`。
2. `POST /git/refs` 建 tag `refs/tags/vX.Y.Z`；用 `curl --data-binary @file.json` 提交，`Invoke-RestMethod` 传嵌套对象会报 422。
3. `POST /releases` 建 Release；`POST uploads.github.com/.../assets?name=...` 上传 zip（127MB 约 90~120 秒）。
4. 资产替换：`DELETE /releases/assets/<id>` 再重传，不要在 Release 里留两个同名资产。

部署（本机）：

- 目录：`D:\Tools\V2PTools-<版本>-win-x64`，复制上一版目录 + 换 `resources\app.asar` + `rcedit` 改 `FileVersion/ProductVersion`。
- 提权：本机 UAC 策略 `ConsentPromptBehaviorAdmin=0`（静默），`Start-Process -Verb RunAs` 不弹窗。
- **脚本三坑**：① `$env:TEMP` 会解析成 8.3 短名（`JACKHU~1`），路径失效，必须写绝对路径；② PowerShell 5.1 读无 BOM 的 UTF-8 脚本会解析失败，写脚本要 `UTF8Encoding($true)`；③ `Start-Process -Verb RunAs -Wait` 会等整个进程树，脚本里启动了 V2PTools 就永不返回，改用轮询。
- 桌面快捷方式：`C:\Users\Jack Hu\Desktop\V2PTools.lnk`，指向当前版本目录。

---

### 9. 构建链的坑（1.7.0/1.7.1 实测）

- **`package.json` 的 `build` 段不能删**：`scripts/build-win.js` 读 `pkg.build.productName`、`scripts/preflight.js` 读 `pkg.build.extraResources`（还要 `vendor/mihomo.exe` / `vendor/wintun.dll` / `assets/rules` 存在）。1.7.0 之前这一段整段缺失，干净克隆 `npm run dist` 在预检第一步就死 —— 之所以没暴露，是因为每版都手工打包。
- **`extraResources` 的目标路径必须对上运行时查找**：内核与驱动去 `resources/core/`，规则去 `resources/rules/`，图标去 `resources/build/`（对应 `resolveCorePath()` / `resolveRulesDir()` / `wintunPath()`）。三处任一对不上，包能生成、程序能开，但 TUN 或分流必然坏。
- **`scripts/fetch-core.js` 的解压不能用 `Expand-Archive`**：GitHub Actions 的 PowerShell 7.6 + 新版 .NET 会报 `Cannot find an overload for "ExtractToDirectory" and the argument count: "3"`（下载 100% 成功、解压必挂）。现在主路径是系统自带 `tar -xf`（bsdtar），`Expand-Archive` 只当兜底。
- **打包目录要先清残留**：`build-win.js` 压缩前剔除 `*.log` / `*.bak` / `v2ptools-backup-*.json`，残留即中断。历史事故：在跑过的目录上重打包，把 Electron 的 `debug.log` 与含 1451 个节点 UUID 的备份 JSON 一起发进了 Release。
## 三、不可破坏的约束（Invariants）

1. TUN 生效只有一个判据来源：系统事实（网卡 Up + 198.18.0.1 + 覆盖默认流量的路由），不看内核日志。
2. 系统代理绝不在「内核存活未验证」时写入；写失败必须回滚。
3. 自定义站点规则只存 `settings.json`，任何规则更新流程都不得写进 `assets/rules/*.yaml`。
4. 唯一自启入口是计划任务 `V2PTools-AutoStart`；关闭自启必须删任务。
5. 提权重启失败不得退出当前实例。
6. 发布资产不得包含 `v2ptools-backup-*.json`（曾泄露 1451 节点 UUID + 8 条订阅）及运行期产物（`debug.log`、`gateway.log`、`tun-diag.log`）。
7. 版本号 patch 位只到 9；发版必须同步 CHANGELOG + README。
8. TUN 下强制全局；分流只在系统代理模式生效。

---

## 四、排障手册（症状 → 判据 → 命令）

| 症状 | 先看什么 | 命令 |
|---|---|---|
| 界面显示 TUN 已开但上不了外网 | `tun-diag.log` 最近几条 + 网卡状态 | `Get-NetAdapter -Name V2PTools`；`Get-NetRoute -InterfaceAlias V2PTools` |
| 网卡 `Disabled` / 设备 `Error` | 设备问题代码 | `Get-PnpDevice -Class Net \| ? {$_.FriendlyName -eq 'Meta Tunnel'} \| fl Status,Problem,InstanceId` |
| 代理内核起来了但端口没监听 | `gateway.log` 头部 + `diagnoseStart` 输出 | `Get-Content $env:APPDATA\V2PTools\gateway\gateway.log -TotalCount 20` |
| 双击图标没反应 / 两个实例 | 是否带接管标记、锁是否放开 | `Get-Process V2PTools \| ft Id,StartTime`；`boot.log` 里找 `second-instance` |
| 重启后没自启 | 任务是否存在、指向哪个 exe | `schtasks /Query /TN V2PTools-AutoStart /XML` |
| 分流不生效（系统代理模式） | 生成的 yaml 是否含 `RULE-SET` | `Get-Content $env:APPDATA\V2PTools\gateway\gateway.yaml` |
| 想知道真实模式 | 国内出口 vs 节点出口 | 应用内「链路自检」看 `observed` 字段 |

开启调试日志：进程环境变量 `V2P_DEBUG=1` → 写 `<userData>\boot.log`。

---

## 五、待办（按优先级，均为复核过的真实差距）

**P1（1.7.0 已全部完成）**

1. ~~Android 端规则滞后~~ → 已按桌面同版覆盖 `android/app/src/main/assets/rules/`（三份均 `2026-12-05T04:14:5x`，commit `d19e6a8c`）。
2. ~~桌面端零 CI~~ → `.github/workflows/desktop.yml`：`npm ci --omit=dev` → `fetch-core` → `preflight`（32 项）→ 全量 `node --check` → 6 个纯逻辑测试；出包任务仅手动触发。
3. ~~打包排除项未固化~~ → `scripts/build-win.js` 压缩前按黑名单剔除 `*.log` / `*.bak` / `v2ptools-backup-*.json`，残留即中断，并校验 `resources/core` 与 `resources/rules` 已落地。
4. 包内 `package.json` 计划在打包时替换为精简版 —— 见 P2-9。

**P2**

5. ~~`tun-diag.log` 无轮转~~ → 1.7.1 已加轮转：`gateway.log` 8MB / `boot.log` 1MB / `tun-diag.log` 512KB，各留一代（`electron/lib/logRotate.js`）。
6. ~~`android/scripts/fetch-core.js` 注释里的内核版本仍旧~~ → 1.7.1 已改成 1.19.34。
7. ~~自定义站点规则无 UI 入口~~ → 1.7.1 已加「设置 → 系统代理 → 自定义站点规则」文本框；保存时自动派生 `overseasDnsDomains`（`+.域`），代理开着也会重建配置。
8. 自启任务删除时机：仅在「启动时 / 改设置时」检查，若用户手动删了任务不会被自动重建（可接受，但要知道）。
9. 包内 `package.json` 仍带 20 条指向未打包 `scripts/` 的 scripts（不影响运行：Electron 只读 name/version/main）。彻底瘦身需在打包时重写 asar，收益低于风险，暂缓。
10. `build.files` 白名单已生效，但 `node_modules` 里的运行期依赖仍会进包（预期行为，别当漏包处理）。

**安全（非代码）**

11. 建议轮换 8 条订阅链接与泄露包中的节点 UUID。
12. 仓库 PAT 曾以明文出现在对话与脚本里，建议轮换。

---

## 六、常用命令速查

```powershell
# 当前状态
Get-Process V2PTools,mihomo | ft Name,Id,@{n='MB';e={[math]::Round($_.WorkingSet64/1MB)}}
Get-NetAdapter -Name V2PTools
(Get-NetIPAddress -InterfaceAlias V2PTools -AddressFamily IPv4).IPAddress
curl.exe -s https://icanhazip.com                       # 出口 IP（= 节点 IP 才算接管）
curl.exe -s http://127.0.0.1:7891/configs | ConvertFrom-Json | select mode,tun

# 内核配置与规则
Get-Content $env:APPDATA\V2PTools\gateway\gateway.yaml
Get-Content $env:APPDATA\V2PTools\gateway\tun-diag.log -Tail 20
Get-Content $env:APPDATA\V2PTools\boot.log -Tail 20

# 组件更新（在含 scripts/ 的完整仓库里跑）
npm run update:check        # 只查上游内核/规则是否有新版
npm run update -- --rules   # 拉规则：失败或守卫不通过会自动回滚
npm run verify-custom-rules # 校验自定义站点是否仍优先生效（全局模式自动跳过）

# 打包 / 发布
node _tools\asar-pack.js _src168 _build\app-X.Y.Z.asar
& "C:\Program Files\7-Zip\7z.exe" a -tzip -mx=5 out.zip ".\*"   # 在安装目录下执行
```

---

## 七、核心文件职责

| 文件 | 行数 | 职责 |
|---|---|---|
| `electron/main.js` | 2091 | 单实例与交接、IPC、系统代理开关、自启编排、窗口与托盘 |
| `electron/lib/gateway.js` | 897 | 配置生成、内核生命周期、TUN 校验与自愈、连通性探测 |
| `electron/lib/autostart.js` | 213 | 计划任务 XML、创建/查询/删除、提权判定 |
| `electron/lib/sysproxy.js` | — | 注册表备份/还原、WinHTTP、残留恢复 |
| `electron/lib/netGuard.js` | — | 断网残留体检（`netguard` 自检） |
| `renderer/app.js` | 3682 | 界面状态机、节点表（窗口化）、TUN 入口与提示 |
| `scripts/update-components.js` | — | 内核/规则更新、`--verify` 守卫、失败回滚 |
---

## 六之二、安卓 1.3.0：把内核的「眼睛」接上

前几版排查 502、孤儿内核、订阅导入失败，全靠 `adb` 拉 `core.log`、`curl` 打端口。
问题不在不会看，而在**手机上根本没有观察入口**。

关键事实：mihomo 自带 RESTful 控制口，配置里一直写着 `external-controller: 127.0.0.1:9090`，
但我们从 1.2.0 到 1.2.2 只用过它起内核，从没读过它的数据接口。同类客户端
（v2rayNG / sing-box for Android / FlClash）的「实时连接 / 流量曲线 / 内核日志」全部来自这里。

**一个绕不过去的坑**：页面源是 `https://appassets.androidplatform.net`（WebViewAssetLoader），
属于安全上下文，前端直连 `ws://127.0.0.1:9090` 会被混合内容策略拦。两条路：
放开 `MIXED_CONTENT_ALWAYS_ALLOW`（等于给整个界面松绑，不做），或原生代连（采用）。
所以有 `CoreApi.kt`：OkHttp 建三个 WebSocket，把服务端原帧直接推给 `window.__coreEvent`。

三个端点的真实报文（v1.19.34 实测）：

```
/logs          {"type":"info","payload":"[TCP] 127.0.0.1:55650 --> cp.cloudflare.com:80 match Match using DIRECT"}
/traffic       {"up":91,"down":942,"upTotal":184,"downTotal":942}      每秒一帧
/connections   {"downloadTotal":..,"uploadTotal":..,"memory":0,
                "connections":[{"id":"44a2b467-...","upload":95,"download":100084,
                  "start":"2026-12-06T22:45:09.37912006+08:00","chains":["DIRECT"],
                  "providerChains":[""],"rule":"Match","rulePayload":"",
                  "metadata":{"network":"tcp","type":"HTTP","host":"a.com",
                    "destinationIP":"1.2.3.4","destinationPort":"443","process":"..."}}]}
```

注意 `connections` 在没活动连接时是 `null` 而不是 `[]`，直接 `.length` 会炸；
前端统一 `(d.connections || [])` 兜底。

**渲染节流**：`/connections` 每秒推一次全量快照，上千连接时 JSON 有几百 KB。
日志限制 DOM 300 行（内存 800 条），连接列表只渲染前 150 条，`traffic` 帧只改顶部摘要那一行，
绝不重建列表——`renderLimit` 那个卡死问题就是这么来的。

**订阅流量**：机场在响应头里回 `subscription-userinfo: upload=..; download=..; total=..; expire=..`，
`expire` 是秒级时间戳（个别给毫秒，按 1e12 分界判断）。不返回时整块隐藏，不显示 0/0。

## 六、安卓侧：android 分支（1.2.x）

**分支策略**：桌面改动继续走 `main` + tag + Release；安卓长期在 `android` 分支迭代。
`.github/workflows/android-dev.yml` 在每次推送时出 debug APK，产物只进 Actions artifact 与滚动
prerelease（tag `android-dev`），**不碰正式 Release**；不读签名 secrets，所以 debug 包不能覆盖安装现网正式版。

**两套 UI 是分开的**：安卓前端在 `android/app/src/main/assets/web/{app.js,index.html,style.css}`，
独立实现（单页 + 底部面板），与桌面 `renderer/` 不共享代码。`android/scripts/sync-web.js` 只同步纯逻辑：
`filter.js`、`merge.js`、`parser.js`、`ruleFormat.js`、`clash.js`、`js-yaml.min.js` 与三份规则文件。
改桌面界面不会影响安卓，反之亦然——**别指望拷文件同步**。

**自定义站点（1.2.0 补齐，此前安卓完全没有这个能力）**

- 生成点：`assets/web/vendor/configgen.js` → `buildRouting(routeMode, forceProxyDomains)`
- 规则顺序：`DOMAIN-SUFFIX,<域名>,PROXY` 必须排在 `RULE-SET,cn-domain,DIRECT` **之前**；
  顺序反了等于没加，因为 `cn-domain` 里本身就有 `minimax.io` 之类的 DIRECT 条目（桌面 1.0.6 踩过）
- DNS：同一批域名写进 `dns.nameserver-policy` 的 `+.<域名>` → 境外 DoH；
  全局模式下不加 force 规则（全量已走 PROXY），但**仍保留 DNS 策略**——redir-host 下域名是本地解析，被污染照样不通
- 生效路径：`#btnSaveSettings` → 归一化去重（去 `*.`、前导点）→ `state.coreSig = ''` → `restartCoreSoon()`
  → `core.stop` 后按 `core.status().vpnRunning` 决定 `startProxy(true/false)`
- `coreSignature()` 已把域名列表拼进签名，漏了这步会出现「设置保存了但内核没重建」

**测试入口**：`node android/scripts/test-configgen.js`（20 项，含 8 条自定义站点）、
`node android/scripts/test-web-bundle.js`（28 项，模拟 WebView 加载顺序）

**1.2.0 的事故（务必保留这条教训）**

用字符串替换改 `app.js` 时把 `var btn = $('#btnTheme')` 写成了 `var fdEl = $('#btnTheme')`，
而 `if (btn)` 没改 → `fillSettings()` 抛 `ReferenceError`。`node --check` 只查语法，这种错语法合法；
`test-web-bundle` 只跑 vendor 逻辑，不跑 app.js。于是 CI 全绿、包装出去后：

- `boot()` 在 `fillSettings()` 处中断 → `refreshStatus` 与 5s 轮询从未启动 → 「可用 0」「检测中…」卡死
- `#btnMore` 的 handler 里第一句就是 `fillSettings()` → 面板永远打不开（用户看到的就是「更多点不了」）

修法与防线：`fillSettings/renderSources` 各自 try-catch、boot 里先起状态轮询再回填 UI、
新增 `scripts/test-web-boot.js` 用 jsdom 真跑界面（已做过反向验证：把 bug 还回去，测试必须红）。
**结论：改前端 JS 之后，必须跑 test-web-boot，不能只看 node --check。**


---

## 七、安卓 1.2.2：两个"看起来像节点挂了"的假故障

**① 导入订阅报 `Cannot set properties of null (setting 'hidden')`**

`renderList()` 有节点时走 `box.innerHTML = parts.join('')`，而空态占位 `#empty` 也在这块
`#list` 里，一起被销毁。下一次 `renderAll()` 再 `$('#empty')` 得到 `null`，
`empty.hidden = true` 抛 TypeError；这个异常发生在 `renderAll()` 内部，
被 `importSubscription()` 的 try/catch 捕获，于是提示成「订阅解析失败：…」——
**节点其实已经成功入库**，用户以为订阅坏了、反复重试。

修法：`takeEmpty()` 每次渲染先把 `#empty` 从父节点摘下、渲染完 `appendChild` 放回；
真丢了（比如旧版本遗留状态）就动态重建，tips 文案一并补回。
反向验证：还原成 `var empty = $('#empty')` 后，`test-web-boot` 立刻红，
报错文案与用户截图逐字一致 —— 这条回归用例是有效的。

**② 逐节点探针 502，但主代理 7890 正常**

真机实测（节点 `fontaine.ajeyam.org:8100`，vless + xhttp）：

| 场景 | 结果 |
|---|---|
| 手机上手工起同一内核 + 同一 config，打 20000 | 204 ×10/10 |
| 内核稳定后由 adb forward 打 20000 | 204 ×10/10 |
| 点「全面体检」瞬间开始每 0.9s 采样 | 0.9s=502、1.8s=204、2.7s=502、3.6s 起全 204 |

内核日志给出的就绪顺序：

```
RESTful API listening at: 127.0.0.1:9090        ← waitCoreReady 看的是这个
Mixed(http+socks)[probe-0] proxy listening at: 127.0.0.1:20000   ← 晚一步
Start initial provider cn-domain                 ← 2MB 规则集最后加载
```

所以 502 不是节点问题，是**探针抢在内核启动窗口里**：`waitCoreReady()` 只判 `core.status().running`
（进程存活），而 listener 与规则集还在加载，此时请求进来内核自己拨号失败 → 返回 502 →
单节点只采一次 → 直接判「节点失效 / 被墙 / 参数不符」。

修法：`ensureCore()` 新起内核后 `warmListeners()`（用第一个节点端口打真实请求，最多 10×250ms）；
`testOne()` 对 `502/504` 重试一次（连接超时/拒绝不重试）。复用的内核（sig 未变）不预热，不影响二次体检速度。

**③ 顺带发现的孤儿内核坑**

App 被杀后 `libmihomo.so` 子进程会变孤儿继续占 `7890/9090/20000`，
`MihomoCore.stop()` 此时 `process == null` 什么也不做，新内核三个端口全部
`bind: address already in use`（真机日志实测到两组），新配置静默不生效、一直在跑旧实例。
1.2.2 尚未处理（当前靠 `warmListeners` 之后的状态判断兜底），下一版应在
`start()` 前按 `/proc` 扫本 uid 残留并清理，再用端口归属校验确认是新 pid 绑上的。

**扫码导入**：`zxing-android-embedded:4.3.0`，`MainActivity` 用 `registerForActivityResult(ScanContract())`，
桥接方法 `scan.qr`（返回 `{ok,text}` 或 `{ok:false,canceled:true}`），前端「导入 → 扫码」页签直接复用 `parseAndAdd`。
