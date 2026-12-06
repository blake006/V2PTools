# V2PTools · Android

桌面版 [V2PTools](../V2PTools) 的安卓实现。**导入代理 → 批量体检 → 挑好线路 → 一键走代理。**

界面用 WebView 承载（复用桌面端已验证的解析 / 筛选 / 导出逻辑），
原生层负责 mihomo 内核进程、真实网络请求与 VPN。

---

## 功能对照

| 桌面版 | 安卓版 | 说明 |
|---|---|---|
| 批量链接 / 订阅 / 单条 / 文件导入 | ✅ | 复用 `parser.js`，格式自动识别 |
| 延迟 / 抖动 | ✅ | 每节点独立端口并发测 |
| 下载测速 | ✅ | 可配字节数 |
| 出口 IP + 归属地 | ✅ | ip-api，走被测节点 |
| DNSBL 黑名单 | ✅ | DoH 查询 zen.spamhaus.org |
| 健康度评分 | ✅ | 延迟 40 + 抖动 20 + 速度 25 + 干净 15 |
| 分组 / 筛选 / 搜索 | ✅ | 复用 `filter.js` |
| 全局 / 绕过大陆 / 仅名单 | ✅ | 同一套规则文件（11 万条 CN 域名） |
| 导出 CSV / JSON / TXT / Clash | ✅ | Clash 配置可直接给内核用 |
| 接管方式 | ✅ VPN / 本地代理 | 一个开关，先选方式，见下方「两种接管方式」 |
| VPN 分应用 | ✅ 代码就绪，待真机确认 | include / exclude 双模式，可搜索、可按系统应用过滤 |
| VPN 参数 | ✅ 代码就绪 | MTU 1280–9000、IPv6 开关、局域网直连 |
| 6 态代理状态显示 | ✅ 简化版 | 顶部状态徽标 |
| 自定义站点（强制走节点） | ✅ | 设置页填写域名，规则排在 CN 直连之前 |
| 长按节点菜单 | ✅ | 复制链接 / 二维码 / 单测 / 置顶 / 重命名 / 删除 |
| 测完自动排序 | ✅ | 重排节点数组本身，导出与默认出口同步；置顶不参与 |
| 内核日志 / 实时连接 | ✅ | 读内核控制口，看每条流量命中哪条规则、走了哪条链 |
| 订阅流量与到期 | ✅ | 解析 `subscription-userinfo`，机场不返回则整块隐藏 |

---

## 自定义站点

有些站点（典型是 AI 服务、海外 SaaS）即便走「绕过大陆」，也会因为国内 DNS 返回了被污染的地址而连不上，
或者被 CN 规则集里的 `DIRECT` 条目直连出去。

设置 → **自定义站点（强制走节点）** 里一行填一个域名（`minimax.io`、`*.hailuo.ai` 都行，会自动归一化去重），
保存后会写两条东西进内核配置：

1. `DOMAIN-SUFFIX,<域名>,PROXY` —— 排在 `RULE-SET,cn-domain,DIRECT` **之前**，否则永远命中直连
2. `dns.nameserver-policy` 的 `+.域名` —— 这些域名改用境外 DoH 解析，绕开污染

改完会自动重建内核配置（关掉再开一次代理），不用手动重启 App。

---
## 两种接管方式

App 里先选「接管方式」，再用同一个开关启停。两种方式跑的是同一个内核、同一份配置、同一条节点，区别只在「流量怎么送进内核」。

### 1. VPN 全局（推荐，默认）

`VpnService` 建 TUN，fd 交给**进程内**的 mihomo（`mihomo.aar`，CI 里用 `gomobile bind` 编译），
系统把**所有 App** 的流量整体送进来，不需要任何额外设置。

- 首次开启会弹系统授权，同一时间只能有一个 VPN。
- 内核自己的出站 socket 逐个 `VpnService.protect(fd)`，不会回环进 TUN。
- 分应用：`addAllowedApplication`（仅选中）与 `addDisallowedApplication`（排除选中）二选一——
  系统层这两个方法**互斥**，同时调用会在 `establish()` 抛 `UnsupportedOperationException`。
- 局域网：`192.168/16`、`10/8`、`172.16/12` 等私网段在内核规则里走 DIRECT，
  打印机 / NAS / 路由器管理页不会被送进节点。

### 2. 本地代理（兼容模式）

mihomo 起一个 mixed 端口（默认 7890），只有**主动读系统代理**的 App 才会走。
微信、银行类 App 和多数自带网络栈的浏览器都不读，所以它覆盖不到全机——
用它的场景是：已经挂着别的 VPN、或只想让个别 App 走。

---

## VPN 依赖是怎么进包的

CI 在 `android/native/` 里用 gomobile 编译 AAR：

```bash
cd android/native
go install golang.org/x/mobile/cmd/gomobile@latest
go get -tool golang.org/x/mobile/cmd/gobind
gomobile bind -target=android/arm64 -androidapi 26 -o ../app/libs/mihomo.aar .
```

`native/mihomo.go` 是 `package mihomo`，导出 `SetHomeDir / SetProtector / Start(config, fd) / Stop`
四个函数；gomobile 会生成 `mihomo.Mihomo` 静态类，`MihomoAar.kt` 用反射调用它。
反射是为了让「本地没有 AAR」也能编译 APK——没有 AAR 时 VPN 按钮禁用，其余功能照常。

> AAR 有 CI 缓存（key 里带 `go.mod` 的 hash），改 Go 侧代码才会重编。

---

## 构建

```bash
cd android

# 1. 下载 mihomo 安卓内核（约 15-20MB）
node scripts/fetch-core.js
#   或手动：https://github.com/MetaCubeX/mihomo/releases
#   解压后放到 app/src/main/jniLibs/arm64-v8a/libmihomo.so

# 2. 同步桌面端的共享逻辑与规则文件
node scripts/sync-web.js

# 3. 构建
./gradlew assembleDebug
# 产物：app/build/outputs/apk/debug/app-debug.apk
```

要求：JDK 17、Android SDK 34、NDK 不需要（除非自己编 libcore）。

> 仓库里只带了 `gradle-wrapper.properties`，没有 `gradle-wrapper.jar`（二进制）。
> 用 Android Studio「Open」打开本目录，它会自动补全 wrapper；
> 或者本地执行一次 `gradle wrapper --gradle-version 8.7` 生成。

---

## 用 GitHub Actions 构建（推荐，不用本地装工具链）

仓库带了 `.github/workflows/android.yml`：推到 `main` 或手动触发，
云端会自动装 JDK 17 + Android SDK 34、下内核、编 APK，产物在
Actions 页面的 Artifacts 里下载（保留 30 天）。

手动触发：Actions → **Build Android APK** → Run workflow。

好处是不用本地装 JDK/SDK；编译错误也会直接出现在日志里。
默认只编 `arm64-v8a`（绝大多数手机），需要 32 位可选 `all`。

---

## 目录

```
app/src/main/
├── java/com/v2ptools/android/
│   ├── App.kt              Application + 通知渠道
│   ├── MainActivity.kt     WebView 宿主 + JS 桥（文件选择/保存/异步回调）
│   ├── ProxyService.kt     前台服务：持有内核进程，继承 VpnService
│   ├── MihomoCore.kt       内核二进制解析、配置落盘、启停、状态
│   ├── Probe.kt            延迟/抖动/速度/出口IP/DNSBL（走指定端口）
│   ├── CoreApi.kt          内核控制接口：日志/流量/连接快照（原生代连 WS）
│   ├── LibcoreBridge.kt    VPN 适配（反射，可选依赖）
│   └── Store.kt            SharedPreferences KV
├── assets/
│   ├── rules/              三份分流规则（11 万条 CN 域名等）
│   └── web/
│       ├── index.html      移动端界面
│       ├── app.js          导入/体检调度/代理/导出
│       ├── style.css
│       └── vendor/         parser / filter / merge / clash / configgen / js-yaml
└── res/
```

`assets/web/vendor/` 里除了 `configgen.js` 和 `loader.js` 是安卓独有，
其余都是 `scripts/sync-web.js` 从桌面项目复制并包装的，**不要手改**。

---

## 关键设计：每节点一个监听端口

mihomo 配置里给每个节点开一个 listener：

```yaml
listeners:
  - name: probe-0
    type: mixed
    port: 20000
    listen: 127.0.0.1
    proxy: HK-01        # 绑死到该节点，绕过分流规则
```

好处是测速可以**并发**，不用反复切换 selector（切换只能串行，慢且易错）。

这个字段是否真的生效**必须验证** —— 如果内核忽略 `proxy`，所有节点都会测出
主出口的结果，看起来全绿实际全错。`scripts/verify-listeners.js` 就是干这个的：
绑一个 `direct` 节点（应通）和一个死节点（应不通），两者行为不同才说明字段生效。

---

## 测试

```bash
# 配置生成 + mihomo -t 语法校验（15 项）
node scripts/test-config.js

# listeners[].proxy 是否真的生效（3 项，决定性验证）
node scripts/verify-listeners.js

# 浏览器包冒烟：模拟 WebView 加载顺序，验证解析/筛选/导出/配置生成（22 项）
node scripts/test-web-bundle.js
```

`test-web-bundle` 在 Node 的 `vm` 沙箱里模拟 `window`/`atob`/`URL`，
按 `index.html` 的顺序加载 vendor 脚本，跑真实的解析与配置生成。
安卓端 WebView 里跑的就是这套代码，所以这个测试很有意义。

---

## 已验证 / 未验证

**已验证（本机可跑）**

- 配置生成正确性，`mihomo -t` 通过（含 `listeners[].proxy`）
- `listeners[].proxy` 真实生效（决定性对比实验）
- 浏览器包：订阅解析、筛选、合并去重、Clash 导出、配置生成
- 三种分流模式生成的规则顺序与 provider 正确

**已由 GitHub Actions 验证**

- Kotlin 能编译通过（`assembleDebug` 成功，classes.dex 6.8MB）
- 产物 APK 约 50MB（1.2.1 实测 49,709,297 字节），含 ARM64 内核、三份规则、Web 资源，v2 签名可安装
- `libmihomo.so` 经校验是真正的 AArch64 ELF（`e_machine=183`），不是下错的 Windows 版

**已真机验证（vivo V2463A / Android 15，1.2.2 排查时实测）**

- 代理链路：主端口 `127.0.0.1:7890` 经节点出口 `154.12.252.136`（美国圣路易斯），直连仍为国内 IP
- 逐节点监听端口：同一份 `config.yaml` 在手机上稳定运行后，`20000` 打 `http://cp.cloudflare.com/generate_204` 连续 10/10 返回 `204`
- 内核就绪顺序实测为 `9090 控制器 → mixed/listener → 规则集`，开局 2~3 秒内会出现瞬时 `502`（1.2.2 已用预热+重试消化）
- App 内置 `libmihomo.so` 为 mihomo **v1.19.34**，与桌面 1.7.1 同版本

**仍未验证**

- VPN 模式：`vpnAvailable` 已为 true（`mihomo.Mihomo` 类在 APK dex 内），
  Go 侧 `package mihomo` 的 `Start(config, fd)` 与 `MihomoAar` 的反射签名已逐项对齐，
  DNS 也已改成 `fake-ip`——但**授权后 TUN 能否真正接管全机流量，仍需真机点一次确认**
- 分应用策略在真机上的实际生效情况（`addAllowedApplication` 是否被厂商 ROM 额外拦截）
- 94 节点订阅的真实可用率（受节点本身质量影响，非 App 侧结论）

**1.3.1 已实测（云主机 + 真实节点）**

- `redir-host` 下 `www.google.com → 104.244.42.197`（Twitter 段）、`www.youtube.com → 174.132.167.252`，均为污染地址
- 换境内 DoH（腾讯 / 阿里）仍返回同一个假 IP；加境外 `fallback` 在无外网时直接返回空，会拖死解析
- 改 `fake-ip` 后经 DNS 服务端口查询：`www.google.com → 198.18.0.4`、`youtube → 198.18.0.5`、`github → 198.18.0.6`
- 同一份配置经代理访问 `https://www.google.com/` → `302`，耗时 1.3–1.9 秒，出口 `154.12.252.136`
- 结论：节点、内核、端口都正常；之前浏览器报 `ERR_CONNECTION_RESET` 是因为流量没进代理（本地代理模式覆盖不到浏览器）

---

## 已知限制

- 代理模式依赖用户手动设置 Wi-Fi 代理，不是真正「一键全局」
- VPN 模式已接入 `mihomo.aar`（进程内 Go），但真机接管全机流量尚未实测；旧文档里「需自行编译 libcore.aar」的说法已过时
- App 被系统杀掉后，`libmihomo.so` 子进程可能变孤儿并继续占用 `7890/9090/20000`，此时新内核会 `bind: address already in use`、新配置静默不生效（1.2.2 未处理，下一版清理）
- 自定义站点走 DoH 解析，若当前网络封 DoH，这些域名会解析失败（换网络或改用「全局代理」）
- 测速端口从 20000 起，最多 200 个节点（超过的部分不参与体检）
- DNSBL 用 DoH，部分网络环境下可能查不通，此时该节点记为「未查」而非「干净」

## 更新记录

### 1.3.0

开始把同类客户端里被验证过的「观测能力」搬进来，全部只读，不改分流逻辑。

- **内核运行监控**：原生侧新增 `CoreApi.kt`，用 OkHttp 连内核控制口（`127.0.0.1:9090`）的
  `/logs`、`/traffic`、`/connections`，再把原帧推给 WebView。
  为什么不让前端直连：页面源是 `https://appassets.androidplatform.net`，属于安全上下文，
  前端连 `ws://127.0.0.1:9090` 会被混合内容策略拦掉；放开
  `MIXED_CONTENT_ALWAYS_ALLOW` 等于给整个界面松绑，不划算。
- **内核日志页**：级别切换（info/warning/error/debug）、关键字过滤、一键清空。
  这是本轮排查最有用的东西——之前只能 `adb shell run-as ... cat core.log`。
- **实时连接面板**：每条连接显示目标主机、**命中的规则**、出口链、上下行流量，按流量降序；
  点某一条会 `DELETE /connections/{id}` 断开它。顶部显示实时速率与累计流量。
- **订阅流量与到期**：`SubFetch` 现在把 `subscription-userinfo`、
  `profile-update-interval`、`content-disposition` 三个响应头一起带回来，
  订阅卡片显示已用/总量进度条与到期日；机场不返回时整块不显示，不造假数据。
- **订阅更新差异**：更新后报「新增 N 个，订阅里少了 M 个」。减少的**不自动删除**——
  旧节点可能已被测过、甚至正在当出口，静默删掉风险更大。
- 渲染节流：日志最多保留 300 行 DOM（内存里 800 条），连接列表最多 150 条，
  `traffic` 帧只刷新顶部摘要行，不重建列表。
- 测试：`test-web-boot.js` 增至 31 项，新增监控订阅/退订、日志帧、连接帧、流量帧、
  `subscription-userinfo` 解析共 9 条；两处关键逻辑做过反向验证（去掉必红）。

### 1.2.2

- 修「导入订阅」误报 `订阅解析失败：Cannot set properties of null (setting 'hidden')`：
  `renderList()` 用 `box.innerHTML` 整体重写列表时会连空态占位 `#empty` 一起销毁，
  下一次渲染 `$('#empty')` 拿到 `null`，`empty.hidden = true` 抛异常，
  该异常在 `renderAll()` 里被 `importSubscription()` 的 catch 吞掉 ——
  **节点其实已经导入成功，只是提示成了订阅解析失败**。
  现在每次渲染先把 `#empty` 摘出来、渲染完放回去，真丢了就重建（含 tips 文案）
- 修节点探针「开局假 502」：内核就绪顺序是 `9090 控制器 → mixed/listener → 2MB 规则集加载`，
  `waitCoreReady()` 只看进程存活，探针抢在窗口内会被内核回 `HTTP 502`，单节点一次采样直接判死。
  现在新起内核后先 `warmListeners()` 用第一个节点端口打真实请求焐热（最多 10 次 × 250ms），
  且 `testOne()` 对 `502/504` 额外重试一次（连接超时/拒绝不重试，避免节点多时耗时翻倍）
- 新增**扫码导入**：导入面板多一个「扫码」页签，原生用 `zxing-android-embedded` 的 `CaptureActivity`
  取景识别，扫到 `ss:// vmess:// vless:// trojan://` 链接直接加入；扫到整段订阅内容则放进
  「批量链接」等用户确认。新增 `CAMERA` 权限声明，`test-web-boot.js` 覆盖入口
- `test-web-boot.js` 增加 9 条回归：连续两次导入不抛 null、`#empty` 仍在 DOM、卡片已渲染、扫码页签可切换、
  扫码识别到**订阅地址**时填入「订阅地址」页签而不是当节点链接去解析
  （两处均做反向验证：还原 `takeEmpty` / 去掉订阅地址分支，测试必红）
- 复核收口：`warmListeners()` 加 4 秒硬上限（节点本身不通时不会把开局拖成几十秒）、
  `latencyUrls` 为空时的兜底地址、`importSubscription()` 把「解析失败」与「界面刷新失败」分开报
  —— 1.2.1 就是因为两者混在一起，把 DOM 异常伪装成了「订阅解析失败」

### 1.2.1（修 1.2.0 发出去的界面故障）

- 修 `fillSettings()` 里被写坏的 `var btn = $('#btnTheme')`：它在 boot 阶段抛 `ReferenceError`，
  导致 `refreshStatus` / `setInterval` 全部没跑 —— 表现为**「更多」点不开、节点一直「检测中」、可用数不涨、进度条卡在「正在启动内核…」**
- `fillSettings` / `renderSources` 加独立 try-catch，单个面板回填出错不再拖死状态轮询
- `MihomoCore.status()` 补 `vpnAvailable` 字段：ProxyService 未起来时由它兜底，
  缺字段会让前端误判「未集成 mihomo.aar」，**VPN 按钮永远是灰的**
- 测试 502/504 的失败文案区分开：`HTTP 502（内核连不到该节点：节点失效 / 被墙 / 参数不符）`
- 新增 `scripts/test-web-boot.js`（jsdom 真跑一遍界面，点「更多」「导入」「保存设置」），CI 里跑

### 1.2.0

- 新增「自定义站点（强制走节点）」：设置页填写域名，生成 `DOMAIN-SUFFIX,<域名>,PROXY` 并排在 CN 直连规则之前
- 同一批域名写入 `dns.nameserver-policy`（`+.域名` → 境外 DoH），修掉「加了站点仍然不通」的污染问题
- 改设置后自动重建内核配置（stop → start），不需要手动关开代理
- `test-configgen.js` 增加 8 条针对自定义站点的回归用例（20 通过 / 0 失败）
