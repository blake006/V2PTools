# 更新日志

版本号规则见 README「版本号」：patch 位只到 9，`.9` 之后进位到下一个 minor 的 `.0`，不产生 `.10`。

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
