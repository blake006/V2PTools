# 更新日志

版本号规则见 README「版本号」：patch 位只到 9，`.9` 之后进位到下一个 minor 的 `.0`，不产生 `.10`。

> `1.7.x` 是桌面（main 分支）；`1.2.x` 是安卓（android 分支）的独立版本线，两者功能对齐但版本号各自演进。
> 安卓的详细更新记录同时维护在 `android/README.md`。

## Android 1.3.4

修 1.3.3 之后仍然报「内核未能就绪（配置应用失败）」。

- **AAR 从来没编进 gvisor（真因）**：CI 的 `gomobile bind` 少了 `-tags with_gvisor`，mihomo 的 gvisor 栈根本不在包里。1.3.3 把 `tun.stack` 改成 `gvisor` 之后，TUN 初始化必然失败，于是内核起不来、15 秒后判超时。两条工作流都补上 `-tags with_gvisor`，AAR 缓存 key 换成 `arm64-gvisor-v2` 强制重建。
- **就绪判据放宽**：原来只认 9090 控制器的 `/version`，控制器没起来就判失败并把 VPN 停掉。现在控制口与混合代理口（7890）**任一可用**即认为内核在跑——观测口挂了不该让整个 VPN 背锅。
- **Go 侧 panic 兜底**：`Start` 加 `recover`，内核内部 panic 会转成界面上的错误文本，不会再出现「返回成功但什么都没发生」。
- 报错文案带上具体端口号，下次能直接看出是哪个口的问题。
- **测试**：25 + 29 + 53，合计 107 项保持全绿。

## Android 1.3.3

修「开启 VPN 后自己弹回去、代理也不生效」。

- **TUN 栈 system → gvisor（主因）**：AAR 是按 `with_gvisor` 标签编的。非 root 的 Android 设备上 system 栈走原始 socket，UDP 转发常常不工作；而 external-controller 是独立的 HTTP 监听，照样能连上、照样「就绪」。表现就是 VPN 看似起来了、一点流量都不通。改成 gvisor 后数据面走纯用户态栈。
- **失败原因不再被吞**：原来 `vpnError` 只写进 `statusJson`，界面从不展示，用户看到的就是「点一下自己弹回去」。现在标红显示在「更多」面板并只 toast 一次；错误同时写 `vpn-error.txt`，服务被回收后重开 App 仍能看到上次原因（超 24 小时不再提示）。
- **端口释放**：独立进程内核 `stop()` 后 socket 可能还在 TIME_WAIT，紧接着 `ApplyConfig` 会因 7890/9090 被占而部分失败。现在等 600ms 再启进程内内核。
- **控制器就绪超时 8s → 15s**：首次加载 11 万条规则集，低端机上 8 秒不够，会被误判为「内核未能就绪」而停掉。
- **测试**：configgen 25、web-bundle 29、web-boot 53，合计 107 项全绿。新增断言锁住 gvisor 栈，以及「失败原因必须显示在界面上」。

## Android 1.3.2

A3 + A4：把列表操作补成「不用点进详情也能管」。

- **长按菜单**：长按节点卡片弹出操作面板——复制分享链接 / 显示二维码 / 仅测这一条 / 置顶 / 重命名 / 删除。原来长按只弹二维码，编辑和删除必须进详情页，而详情页其实没有删除入口。
- **删除的确认方式**：不用 `confirm`。WebView 原生对话框在部分厂商 ROM 上不显示或行为不一致，改成「点一次变红色确认文案，再点一次才删」，同时清掉 `activeNodeId`（否则详情页和配置生成还会引用已删除的节点）。
- **置顶**：`pinned` 节点不参与自动排序，视图和物理顺序都保持在最前。
- **测完自动排序（默认开）**：`runTest` 结束后把 `state.nodes` 真正重排，而不是只在渲染时排序。之前视图按健康度显示、导出文件和默认出口却还是旧顺序，是割裂的。按当前排序键（健康度 / 延迟）重排，置顶节点跳过。设置项在「更多 → 列表」，可关。
- **单测逻辑去重**：详情页「单测」和长按菜单「仅测这一条」共用 `runOneNode()`，避免两处走偏。
- **测试**：`test-web-boot` 41 → 50 项，新增置顶写回、删除二次确认、自动排序两种排序键；三套合计 103 项全绿。

## Android 1.3.1

A1：VPN 从「代码在包里但没跑过」推进到可验证的全局接管。

- **DNS 改为 fake-ip（VPN 能通的前提）**：原来 `enhanced-mode: redir-host`。VPN 下内核收到的是「目的 IP」而不是域名，`redir-host` 会先本地解析并把真 IP 交给应用——而实测这台机器上 `www.google.com` 被解析成 `104.244.42.197`（Twitter 段），`www.youtube.com` 被解析成 `174.132.167.252`，于是应用拿着假 IP 连接时内核已经还原不出域名，节点只能去连那个假 IP，必然失败。改用 `fake-ip` 后内核自己记账（域名 ↔ 198.18.x.x），连接时反查回域名交给节点解析，绕开污染。代理模式本来就是 HTTP CONNECT 带域名，不受影响。
- **实测记录**：mihomo v1.19.34 + 真实机场节点，`/dns/query` 返回污染 IP；改用 `fake-ip` 并走 DNS 服务端口查询，`www.google.com → 198.18.0.4`、`github.com → 198.18.0.6`；同一配置经代理访问 `https://www.google.com/` 返回 `302`，出口 `154.12.252.136`。
- **分应用代理**：新增 `VpnApps.kt` 与应用列表桥 `vpn.apps`，原生按 include / exclude 双模式装 `addAllowedApplication` / `addDisallowedApplication`。系统层这两个方法互斥，同时调用会在 `establish()` 抛 `UnsupportedOperationException`，代码里已按二选一处理；include 模式下勾选的应用全失效时退回全量，避免得到一个「谁都走不了」的 TUN。
- **VPN 参数**：MTU 可调（1280–9000，默认 1500）、IPv6 开关（关闭时不分配 v6 地址，避免「拿得到 v6 却不通」的半通状态）。
- **局域网直连**：VPN 全量接管时，`192.168/16`、`10/8`、`172.16/12`、`169.254/16`、`100.64/10` 及 `fc00::/7`、`fe80::/10` 走 DIRECT 规则，打印机、NAS、路由器管理页不被塞进节点。用规则而不是拆 TUN 路由，因为 `VpnService` 只能加路由不能减。
- **两个按钮合并成一个开关**：原来「开启代理」和「开启 VPN」并列，容易点错（本轮排障的起因）。现在先选「接管方式（VPN 全局 / 本地代理）」，再用一个开关启停。
- **VPN 设置页**：分应用多选（可搜索、可显示系统应用）、MTU、IPv6、局域网直连，全部随 settings 持久化。
- **测试**：`test-configgen` 23 项、`test-web-bundle` 29 项、`test-web-boot` 41 项全绿；新增断言锁住 fake-ip 与私网直连顺序。
- 仍未验证：真机上 TUN 授权、接管、与手动 Wi-Fi 代理共存。需要装机点一次「开启」看日志。

## Android 1.3.0

把同类客户端里验证过的「看得见」能力搬进来，全部只读，不动分流逻辑。

- **内核运行监控**：原生新增 `CoreApi.kt`，连内核控制口 `127.0.0.1:9090` 的 `/logs`、`/traffic`、`/connections`，把原帧推给 WebView。页面源是 `https`（`appassets.androidplatform.net`），前端直连 `ws://` 会被混合内容策略拦，只能原生代连；放开 `MIXED_CONTENT_ALWAYS_ALLOW` 不划算。
- **内核日志页**：级别切换、关键字过滤、清空。之前只能靠 `adb` 拉 `core.log` 排障，1.2.2 那次定位 502 就吃了这个亏。
- **实时连接面板**：目标主机 / 命中规则 / 出口链 / 上下行，按流量降序，点一条可断开；顶部实时速率与累计流量。
- **订阅流量与到期**：解析 `subscription-userinfo`、`profile-update-interval`、`content-disposition` 三个响应头，订阅卡片显示已用/总量进度条与到期日；机场不给就整块不显示。
- **订阅更新差异**：更新后报「新增 N，订阅里少了 M」。减少的节点不自动删除，避免误删正在用的出口。
- **节流**：日志 DOM 上限 300 行、连接列表 150 条，`traffic` 帧只刷摘要不重建列表。
- **测试**：`test-web-boot.js` 31 项全绿，新增 9 条覆盖监控与订阅头解析，关键逻辑已做反向验证。

## Android 1.2.2

把「订阅导入报错」和「节点探针 502」两个假故障修掉，并补上扫码导入。

- **导入订阅误报 `Cannot set properties of null (setting 'hidden')`**（真 bug，节点其实已入库）：`renderList()` 有节点时用 `box.innerHTML` 整体重写列表，把同在一个容器里的空态占位 `#empty` 一起销毁；下一次渲染 `$('#empty')` 得到 `null`，`empty.hidden = true` 抛 TypeError。这个异常在 `renderAll()` 内部，被 `importSubscription()` 的 catch 吞掉，界面提示成「订阅解析失败」——用户以为订阅坏了，反复重导。现在每次渲染先把 `#empty` 摘下、渲染完放回，真丢了动态重建（含 tips 文案）。
- **逐节点探针开局假 502**：真机实测内核就绪顺序是 `9090 控制器 → mixed/listener → 2MB 规则集`，而 `waitCoreReady()` 只看进程存活。探针抢在窗口内会被内核回 `HTTP 502`，单节点只采一次就直接判「节点失效 / 被墙 / 参数不符」。同一份配置在手机上稳定运行后 `20000` 端口连续 10/10 返回 `204`，证明节点本身没问题。现在新起内核后 `warmListeners()` 用第一个节点端口打真实请求焐热（4 秒硬上限），`testOne()` 对 `502/504` 额外重试一次（连接超时/拒绝不重试）。
- **新增扫码导入**：导入面板多一个「扫码」页签，原生用 `zxing-android-embedded` 的 `CaptureActivity` 取景识别。扫到 `ss:// vmess:// vless:// trojan://` 直接加入；扫到 `http(s)://` 订阅地址则填入「订阅地址」页签等用户点拉取（不替用户花流量）；扫到整段订阅内容放进「批量链接」。
- **错误口径修正**：`importSubscription()` 把「内容解析失败」和「导入成功后界面刷新失败」分开提示，不再用一句话盖住两种原因。
- **测试**：`test-web-boot.js` 9 条新增回归，两处关键修复都做过反向验证（还原后必红，报错文案与用户截图逐字一致）。
- **文档校正**：`android/README.md` 的「已验证/未验证」按真机实测重写；「VPN 需自行编译 libcore.aar」的过时说法改为「已接入 mihomo.aar，但真机接管全机流量未实测」；补记「App 被杀后孤儿内核占端口导致新配置静默不生效」这一已知限制。

## Android 1.2.1

修 1.2.0 发出去的界面故障：`fillSettings()` 里被写坏的 `var btn = $('#btnTheme')` 在 boot 阶段抛 `ReferenceError`，导致状态轮询从未启动、「更多」面板永远打不开；补 `MihomoCore.status()` 的 `vpnAvailable` 字段（缺字段会让 VPN 按钮永远置灰）；新增 jsdom 冒烟 `test-web-boot.js`。详见 `android/README.md`。

## Android 1.2.0

安卓侧对齐桌面 1.7.x 的第一批：自定义站点（`DOMAIN-SUFFIX,…,PROXY` + 境外 DoH 策略）、保存后自动重建内核、20 项配置生成回归。详见 `android/README.md`。

## 1.7.1

把 1.7.0 记下来的三条 P2 清掉，其中一条（自定义站点）真影响使用。

- **自定义站点规则有界面了**：以前只能在 `settings.json` 里手改 `forceProxyDomains` / `overseasDnsDomains`，界面上既看不见也改不了。现在「设置 → 系统代理 → 自定义站点规则」是一个文本框：一行一个域名，`*.x.com` 自动归一化成 `x.com`（mihomo 只认 `DOMAIN-SUFFIX`），保存时顺带把境外 DNS 策略补成 `+.x.com`，不用填两遍；代理开着时保存会重建内核配置立刻生效，不用再手动关开。
- **三处日志加了轮转**：`gateway.log`（内核输出，一次长跑能到几十 MB）、`boot.log`（每次启动追加）、`tun-diag.log`（每轮 TUN 自愈追加）此前只增不减。现在分别按 8MB / 1MB / 512KB 滚一份 `.1`，只留一代；写失败静默，日志问题不影响代理本身。
- **Android `scripts/fetch-core.js` 注释里的内核版本** `1.19.33` → `1.19.34`，与桌面一致。
- **新增两条回归用例**：`test-logrotate.js`（够大才滚、滚完不丢数据、文件不存在不抛错）、`test-custom-rules.js`（自定义站点必须排在 `cn-domain` 直连之前、通配被归一化、全局模式不掺站点规则）。桌面 CI 现在跑 8 个纯逻辑用例。
## 1.7.0

构建链与一处排序语义修正。功能与网络行为不变，装上就看得出差别的是「类型列再点一次会真的反转」。

- **类型列降序不反转（真 bug）**：IP 类型列把 `unknown` 当成「没有结论」和字段缺失一起沉底，于是升序降序都是「住宅在最上、unknown 在最下」，第二次点击看起来像没生效。现在只有「未检测 / 字段缺失」沉底，`unknown` 作为检测出的有效结论跟随升降序反转。回归用例 `scripts/test-sort.js` 由 5 通过 / 1 失败变为 6 全过。
- **`package.json` 补齐 electron-builder 配置**：仓库里 `build` 段整段缺失（只剩 `productName` 在顶层），而 `scripts/build-win.js` 读 `pkg.build.productName`、`scripts/preflight.js` 读 `pkg.build.extraResources` —— 干净克隆上 `npm run dist` 会在预检就失败。现在显式声明 `files`（只打 `electron/` `renderer/` 与三份说明）与 `extraResources`（`vendor/mihomo.exe` `vendor/wintun.dll` → `resources/core/`，`assets/rules` → `resources/rules/`，图标 → `resources/build/`），与运行时 `resolveCorePath()` / `resolveRulesDir()` / `wintunPath()` 的查找路径一一对应。
- **打包目录白名单化 + 夹带检查**：`scripts/build-win.js` 在压缩前按黑名单剔除 `*.log` / `*.bak` / `v2ptools-backup-*.json`，剔除后再扫一遍，仍有残留直接中断构建；同时校验 `resources/core/{mihomo.exe,wintun.dll}` 与 `resources/rules/cn-domain.yaml` 已落地。历史事故：曾在跑过的目录上重打包，把 Electron 的 `debug.log` 和含 1451 个节点 UUID 的备份 JSON 一起发进了 Release。
- **桌面端 CI**：新增 `.github/workflows/desktop.yml`。每次改动 `electron/` `renderer/` `scripts/` `assets/` 或依赖清单都会跑：`npm ci --omit=dev` → `node scripts/fetch-core.js`（拿内核供预检）→ `node scripts/preflight.js`（32 项）→ 全量 `node --check` → 6 个不依赖内核与网络的单元测试（parser / merge / ruleformat / config / share-link / sort）。出包任务只在手动 `workflow_dispatch` 且勾选时才跑，正式发布仍走本地 `build-win.js`。

## 1.6.9

把「TUN 能开、重启后开不起来」拆到底：上一版只做到「启用网卡」，这一版加上了「不认内核日志、只认系统事实」的校验与自愈，并修掉提权重启时新旧实例互相顶掉的问题。

- **提权重启的交接竞态**：旧实例还握着单实例锁时新实例冷启动抢锁失败 → `app.exit(0)`，旧实例随后也退，最后「一个都不剩」（实测进程数 0 持续 15 秒，就是用户说的「点了 TUN 程序没了」）。现在新实例带 `--relaunch-takeover` 启动并分段重试抢锁（最多 6 秒），旧实例在拉起成功后先 `releaseSingleInstanceLock()` 再退出。复测：返回 `{ok:true}` 后新实例接管、进程数稳定 4 个。
- **TUN 生效校验（不再相信内核日志）**：内核打印 `[TUN] Tun adapter listening at ...` 并不等于生效——网卡被系统禁用时，IP 和路由根本不会落到系统上，流量照样走物理网卡。现在启动后按三条系统事实校验：网卡 `Up`、`198.18.0.1/30` 在网卡上、存在覆盖默认流量的路由；任一条不满足即判定未生效。
- **三级自愈阶梯**：① 启用被禁用的网卡 → ② 重启内核（在已启用的网卡上重新下发 IP / 路由）→ ③ 删除停在 `CM_PROB_DISABLED` 的 wintun 设备再重启内核。实测：人为 `Disable-NetAdapter V2PTools` 后启动，第 ① 级只到 `Disconnected`（无 IP、无路由，不够），第 ② 级恢复成 `Up + 198.18.0.1/30 + 2 条默认路由`，出口回到节点 IP。全过程写在 `<userData>\gateway\tun-diag.log`。
- **假成功不再谎报**：三级都失败时停内核并回错给界面，不再出现「界面显示 TUN 已接管、实际全走直连」。
- **TUN 固定全局**：TUN 语义就是整机全走代理，TUN 下强制 `mode: rule` + 单条 `MATCH,PROXY`（实测生成的 `gateway.yaml` 已无 `cn-domain` / `cn-cidr` 引用）；系统代理模式仍按用户选的分流模式，自定义站点规则（`forceProxyDomains` / `overseasDnsDomains`）两种模式都保留。
- **停内核先关 TUN**：`stop()` 先 `PATCH /configs {"tun":{"enable":false}}` 让 wintun 体面退场再杀进程，降低网卡停在 `Disabled` 的概率。
- **关闭「开机自启」真的会删任务**：以前设 `autoStart=false` 只是跳过创建，已注册的计划任务照样存在，重启仍然自启。现在关闭时删除 `V2PTools-AutoStart`，并且改设置后立刻生效（不必等下次启动）。
- **仓库维护**：`scripts/fetch-core.js` 默认内核版本对齐 `v1.19.34`；`package.json` 补回 `devDependencies`（与 `package-lock.json` 一致，干净克隆可 `npm ci`）；`.gitignore` 补 `vendor/*.bak`。

## 1.6.8

「TUN 能开、重启后开不起来」修掉了，顺带补掉两处会把用户晾在那里的交互。

- **开机自启改为最高权限计划任务**：以前自启只写 `HKCU\...\Run`，只能以标准用户启动，而 TUN 建虚拟网卡必须管理员 —— 重启后 TUN 必然退化。现在改为计划任务 `V2PTools-AutoStart`（`RunLevel=HighestAvailable`，登录延迟 20 秒），提权实例启动时自动注册/更新，换版本目录后指向也会跟着改；非提权实例改不了任务，只在启动日志里说明原因，不阻塞启动。
- **提权失败不再「程序直接消失」**：`app:relaunch-elevated` 原本把 `Start-Process -Verb RunAs` 的错误整个吞掉，随后无条件 `app.quit()`；UAC 一取消，程序退出且没有任何提示。现在区分成败：失败保留当前实例（系统代理仍在，不会断网）并把原因回给界面，可一键改用系统代理。
- **TUN 网卡自检**：内核被强杀/掉电后，wintun 适配器可能停在 `Disabled`，此时内核只会 attach 失败，表现成「界面显示 TUN 已开、实际全走直连」。现在以 TUN 启动前先检查并尝试 `Enable-NetAdapter`，非提权时只记录不抛错。
- **实测**：本机用 `schtasks /Run V2PTools-AutoStart` 模拟登录自启，杀掉全部进程后 6~7 秒 TUN 接管、直连出口变成节点 IP；桌面快捷方式已指向 1.6.8。
## 1.6.7

性能与内存。下表都是本机同机实测（1402 个节点，三轮取中位），对比对象是 1.6.6：

- **列表窗口化**：只渲染视口附近的行，上下用占位行撑出真实滚动高度（行高固定 37px，所以占位高度是精确值）。DOM 节点 25.9 万 → 6.4 千，渲染进程内存 475MB → 170MB，四进程合计 700MB → 470MB。列表 ≤200 行时仍走原来的一次性全量渲染，行为与旧版一致。
- **表格重建**：由「每行 createElement + innerHTML」改为一次拼串，重建耗时 240ms → 36ms。
- **检测提速**：此前一个死节点会为 5 个备用 URL 各等满一轮超时（25s 以上）。现在预热只试两个 URL、失败后只留一个备选，并给单节点加总预算。40 个节点（多为死节点）实测 80s → 55s。
- **启动与恢复**：启动到窗口可见 1.38s → 0.99s；关窗收托盘 3ms 不变；二次唤起 409ms → 316ms。
- **空载 CPU**：20 秒采样 CPU 时间无增长（≈0%），未引入新的轮询。
- **回归**：筛选、排序、定位跳转、勾选、单行增量更新均按窗口化重写并逐项测试通过；排序结果与 1.6.6 逐条比对完全一致。
## 1.6.6

运行时行为与 1.6.5 完全一致（内核 v1.19.34、规则 2026-12-05），本版只是把上一轮的规则守卫与文档正式打进发布包。

- `update-components.js` 新增 `--verify`：按运行时真实生成路径校验 `forceProxyDomains` / `overseasDnsDomains` 是否仍排在首个 `RULE-SET` 之前；`--rules` / `--all` 拉完规则自动执行，不通过即退出。
- README 新增「自定义站点规则（规则更新永远不会覆盖）」：说明自定义站点只存 `settings.json`、不写进三份规则文件，以及 `npm run verify-custom-rules` 的用法。

## 1.6.5

组件更新（不改界面逻辑，patch 位）：

- 内核 mihomo `v1.19.33`（go1.26.10，2026-10-21）→ **`v1.19.34`**（go1.26.11，2026-11-11）。上游相关修正：HTTP 代理 CONNECT 响应中捎带的字节此前会被丢弃、读取上游前先 drain 缓存；`tfo-go` 在 go1.26.9+/1.27.2+ 下失效（本包未开 `tfo`，暂无影响）。升级前已用 `mihomo -t` 对现有 `gateway.yaml` 校验通过，无需改配置模板。
- 分流规则重新生成：`cn-domain` 110186 → 110165 条、`cn-cidr` 10012 → **5402** 条（上游改为聚合后的 CIDR，已核对上游 `cncidr.txt` 原始 5402 条）、`gfw-domain` 4451 → 4487 条。生成时间 2026-12-05。
- 新增 `scripts/update-components.js`：一条命令检查/升级内核与规则（`npm run update:check` / `update --core vX.Y.Z` / `update --rules` / `update --all`），带版本核对、`-t` 校验、失败回滚与规则条目数 ±30% 异常提示。
- 补回 `package.json` 的 `scripts` 字段：此前 README 里写的 `npm run fetch-core` / `fetch-rules` / `bump` / `dist` 等在 main 上不可用。
- 新增本 CHANGELOG。

## 1.6.4

- 排序时把空值 / 无效值固定沉底（不再因升序出现在最前）。
- 右键菜单新增「跳转到当前代理 / 已勾选」。

## 1.6.3

- 工具栏新增「定位」按钮：跳到当前代理节点或第一个已勾选节点；被筛选挡住时自动清空筛选、滚动到行并描边提示 1.4s。

## 1.6.2

- 修复多选节点时系统代理静默只取第一个的问题：多选状态下系统代理只接受单选，勾选多个时按钮明确拒绝并提示。

## 1.6.1

性能优化（三种测量通道交叉验证：`V2P_DEBUG=1` 打点、外部 50ms 轮询计时、CDP 探针）：

- 首帧 324~478ms → 198~224ms：窗口在 `did-finish-load` 即 show（此前被 `ready-to-show` 拖到 2.9s）。
- 代理开机恢复 4593~5407ms → 2976~3215ms：体检后置并让位自动恢复、`restoreProxyOnLaunch` 3000→1500ms。
- 退出 ~2500ms → 643~751ms：退出不再 await 完整还原。
- 120 节点最坏检测 434s → 216s：检测并发 8→16。
- 补齐睡眠/解锁唤醒后的代理恢复（`powerMonitor`）。

## 1.6.0

- 新增 `electron/assets/icon.ico|icon.png` 随包分发，托盘图标候选链补全（此前 asar 里没有 `build/`，托盘取不到图标）。
- 版本号按规则从 1.5.10 进位到 1.6.0；exe 资源版本用 rcedit 刷写。

## 1.5.9

- 修复关闭到托盘后窗口停在屏外（`159x27 @ (-25600,-25600)`）无法再显示：新增 `ensureOnScreenBounds` 校正窗口位置。

## 1.5.8

- 修复 asar 内文件比源码旧导致改动不生效。

## 1.5.7

- 单窗口守卫：第二个实例直接退出，避免多开窗口与互相抢锁导致的闪退。


