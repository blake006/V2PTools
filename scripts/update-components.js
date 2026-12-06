'use strict';

/**
 * 组件更新：内核（mihomo）+ 分流规则（clash-rules）
 *
 * 用法：
 *   node scripts/update-components.js --check            # 只检查，不下载
 *   node scripts/update-components.js --core v1.19.34    # 下载并校验指定内核
 *   node scripts/update-components.js --rules            # 重新拉取分流规则（自动校验自定义站点）
 *   node scripts/update-components.js --all              # 内核（最新稳定版）+ 规则
 *   node scripts/update-components.js --verify           # 只校验自定义站点规则是否仍然优先生效
 *
 * 约定（与 README「组件更新规则」一致）：
 *   - 内核只跟上游正式 release，不跟 alpha/预发布
 *   - 内核升级必须过两步：`mihomo -v` 版本对得上、`mihomo -t` 能通过现有 gateway.yaml
 *   - 规则条目数环比变化超过 30% 视为异常，需要人工确认后再打包
 *   - 组件更新只占 patch 位（如 1.6.4 → 1.6.5），不因换内核而升 minor
 *   - 自定义站点规则只存在 settings.json（forceProxyDomains / overseasDnsDomains），
 *     不写进 cn-domain / cn-cidr / gfw-domain，所以规则怎么更新都不会覆盖它们；
 *     拉完规则必须跑校验，确认它们仍然排在 RULE-SET 之前
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CORE = path.join(ROOT, 'vendor', 'mihomo.exe');
const RULES_DIR = path.join(ROOT, 'assets', 'rules');
const RULE_FILES = ['cn-domain.yaml', 'cn-cidr.yaml', 'gfw-domain.yaml'];
const GATEWAY_YAML = path.join(process.env.APPDATA || '', 'V2PTools', 'gateway', 'gateway.yaml');

const args = process.argv.slice(2);
const has = (f) => args.includes(f);

function sh(cmd, argv, opts = {}) {
  const r = spawnSync(cmd, argv, { cwd: ROOT, encoding: 'utf8', ...opts });
  return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}`.trim() };
}

async function api(url) {
  const res = await fetch(url, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'V2PTools-update' },
  });
  if (!res.ok) throw new Error(`GET ${url} → ${res.status}`);
  return res.json();
}

/** 本机 vendor 内核版本 */
function localCoreVersion() {
  if (!fs.existsSync(CORE)) return null;
  const { out } = sh(CORE, ['-v']);
  const m = out.match(/v(\d+\.\d+\.\d+)/);
  return m ? m[1] : null;
}

/** 上游最新正式版 */
async function latestCore() {
  const rel = await api('https://api.github.com/repos/MetaCubeX/mihomo/releases/latest');
  return { version: String(rel.tag_name || '').replace(/^v/, ''), published: rel.published_at };
}

/** 规则生成时间（取文件头注释） */
function localRulesTime() {
  const f = path.join(RULES_DIR, RULE_FILES[0]);
  if (!fs.existsSync(f)) return null;
  const head = fs.readFileSync(f, 'utf8').split('\n').slice(0, 3).join('\n');
  const m = head.match(/生成时间\s+([0-9T:\-.Z]+)/);
  return m ? { time: m[1], entries: countEntries(f) } : null;
}

function countEntries(file) {
  const t = fs.readFileSync(file, 'utf8').split('\n');
  let n = 0;
  for (const line of t) if (/^\s+-\s/.test(line)) n += 1;
  return n;
}

async function upstreamRulesCommit() {
  const list = await api('https://api.github.com/repos/Loyalsoldier/clash-rules/commits?sha=release&per_page=1');
  const c = list[0];
  return { date: c.commit.committer.date, message: c.commit.message.split('\n')[0] };
}

function daysBetween(a, b) {
  return Math.round((new Date(b) - new Date(a)) / 86400000);
}

async function check() {
  console.log('组件现状 / 上游最新');
  const lv = localCoreVersion();
  const lc = await latestCore().catch((e) => ({ err: e.message }));
  const lr = localRulesTime();
  const uc = await upstreamRulesCommit().catch((e) => ({ err: e.message }));

  if (lc.err) console.log(`  内核上游查询失败：${lc.err}`);
  else {
    const lag = lv ? daysBetween(new Date(), lc.published) : null;
    console.log(`  内核：本机 ${lv ? 'v' + lv : '缺失'} / 上游 v${lc.version}（${(lc.published || '').slice(0, 10)} 发布）` +
      (lv && lv !== lc.version ? '  ← 可更新' : lv ? '  已是最新' : '  需先 fetch-core'));
    if (lag !== null && lag > 60) console.log(`  注意：上游稳定版已 ${lag} 天未更新，检查项目是否还活跃`);
  }

  if (lr) console.log(`  规则：本机生成于 ${lr.time}，${lr.entries} 条（${RULE_FILES[0]}）`);
  else console.log('  规则：缺失，需 --rules');
  if (uc.err) console.log(`  规则上游查询失败：${uc.err}`);
  else console.log(`  规则上游：release 分支最新提交 ${uc.date}「${uc.message}」` +
    (lr ? `，落后 ${daysBetween(lr.time, uc.date)} 天` : ''));
}

function updateCore(version) {
  if (!version) {
    console.error('--core 需要版本号，如 --core v1.19.34');
    process.exit(1);
  }
  const tag = version.startsWith('v') ? version : `v${version}`;
  const backup = `${CORE}.bak`;
  if (fs.existsSync(CORE)) fs.copyFileSync(CORE, backup);
  console.log(`下载内核 ${tag} …`);
  const r = sh(process.execPath, [path.join(__dirname, 'fetch-core.js'), '--force'], {
    env: { ...process.env, MIHOMO_VERSION: tag },
    stdio: 'inherit',
  });
  if (r.code !== 0) {
    console.error('下载失败；旧内核已备份在 vendor/mihomo.exe.bak');
    process.exit(1);
  }
  const got = localCoreVersion();
  if (got !== tag.replace(/^v/, '')) {
    console.error(`版本不符：期望 ${tag}，实际 v${got}；已回滚`);
    if (fs.existsSync(backup)) fs.copyFileSync(backup, CORE);
    process.exit(1);
  }
  if (fs.existsSync(GATEWAY_YAML)) {
    const t = sh(CORE, ['-t', '-d', path.dirname(GATEWAY_YAML), '-f', GATEWAY_YAML]);
    const ok = /test is successful|successful/i.test(t.out);
    console.log(`配置校验（现有 gateway.yaml）：${ok ? '通过' : '失败'}`);
    if (!ok) {
      console.log(t.out.split('\n').slice(-6).join('\n'));
      console.error('校验失败，保留新内核但请勿打包；必要时用 vendor/mihomo.exe.bak 回滚');
      process.exit(1);
    }
  } else {
    console.log('未找到 %APPDATA%\\V2PTools\\gateway\\gateway.yaml，跳过配置校验');
  }
  console.log(`内核已更新：v${got}（备份 vendor/mihomo.exe.bak）`);
}

function updateRules() {
  const before = RULE_FILES.map((f) => ({ f, n: fs.existsSync(path.join(RULES_DIR, f)) ? countEntries(path.join(RULES_DIR, f)) : 0 }));
  // 先留底再覆盖：fetch-rules 是直接写文件的，校验不通过时要能原样退回去，
  // 否则用户会拿到一份「已替换但没通过守卫」的规则跑打包。
  const backups = [];
  for (const f of RULE_FILES) {
    const src = path.join(RULES_DIR, f);
    if (!fs.existsSync(src)) continue;
    const bak = `${src}.bak`;
    fs.copyFileSync(src, bak);
    backups.push({ src, bak });
  }
  const rollback = (why) => {
    for (const b of backups) {
      try {
        fs.copyFileSync(b.bak, b.src);
      } catch (e) {}
    }
    console.error('已回滚规则文件：' + why);
  };
  const r = sh(process.execPath, [path.join(__dirname, 'fetch-rules.js')], { stdio: 'inherit' });
  if (r.code !== 0) {
    rollback('规则拉取失败');
    process.exit(1);
  }
  console.log('条目数变化：');
  let warn = false;
  for (const b of before) {
    const n = countEntries(path.join(RULES_DIR, b.f));
    const delta = b.n ? ((n - b.n) / b.n) * 100 : 0;
    const flag = b.n && Math.abs(delta) > 30 ? '  ⚠ 变化超过 30%，确认上游是否改动聚合方式' : '';
    if (flag) warn = true;
    console.log(`  ${b.f}: ${b.n} → ${n} (${delta >= 0 ? '+' : ''}${delta.toFixed(1)}%)${flag}`);
  }
  if (warn) console.log('提示：确认后再打包；规则格式已由 fetch-rules 内部 validatePayload 自检。');
  if (!verifyCustomRules()) {
    rollback('自定义站点规则守卫未通过');
    process.exit(1);
  }
  for (const b of backups) {
    try {
      fs.unlinkSync(b.bak);
    } catch (e) {}
  }
  console.log('规则已更新：assets/rules/*.yaml（打包时进 resources/rules）');
}

/**
 * 自定义站点规则守卫。
 *
 * 用户自己加的站点（settings.json 的 forceProxyDomains / overseasDnsDomains）不能写进
 * 上游规则文件——那样每次 fetch-rules 都会被覆盖。这里按运行时的真实生成路径校验一遍：
 * 自定义规则必须出现在 rules 里、且排在第一个 RULE-SET 之前（否则会被 cn-domain/gfw-domain 抢先命中）。
 */
function verifyCustomRules() {
  const settingsPath = path.join(process.env.APPDATA || '', 'V2PTools', 'settings.json');
  if (!fs.existsSync(settingsPath)) {
    console.log('\n自定义规则校验：跳过（本机没有 settings.json）');
    return true;
  }
  let settings;
  try {
    settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) || {};
  } catch (e) {
    console.log('\n自定义规则校验：跳过（settings.json 读不出来：' + e.message + '）');
    return true;
  }
  const proxyDomains = Array.isArray(settings.forceProxyDomains) ? settings.forceProxyDomains : [];
  const dnsDomains = Array.isArray(settings.overseasDnsDomains) ? settings.overseasDnsDomains : [];
  if (!proxyDomains.length && !dnsDomains.length) {
    console.log('\n自定义规则：无（settings 里没有自定义站点），无需校验');
    return true;
  }

  const dataDir = path.join(path.dirname(settingsPath), 'gateway');
  const { Gateway } = require(path.join(ROOT, 'electron', 'lib', 'gateway.js'));
  const g = new Gateway({ dataDir, rulesDir: RULES_DIR });
  const routeMode = settings.routeMode || 'bypass-cn';
  // 全局模式下所有流量都走节点，自定义站点「要排在 RULE-SET 之前」根本无从谈起，
  // 拿分流的判据去校验全局必然误报，这里直接跳过。
  if (routeMode === 'global') {
    console.log('\n自定义规则校验：跳过（当前分流模式为全局，所有流量都走节点，自定义规则无需单独排序）');
    return true;
  }
  const routing = g.buildRouting(routeMode);
  const firstRuleSet = routing.rules.findIndex((x) => /^RULE-SET,/.test(x));
  let ok = true;

  console.log(`\n自定义规则校验（路由模式 ${routeMode}，必须排在 RULE-SET 之前）：`);
  for (const d of proxyDomains) {
    const want = `DOMAIN-SUFFIX,${d},PROXY`;
    const idx = routing.rules.indexOf(want);
    const good = idx >= 0 && (firstRuleSet < 0 || idx < firstRuleSet);
    if (!good) ok = false;
    console.log(`  强制代理 ${d.padEnd(28)} ${good ? 'OK' : '✗ 失败'}（位置 ${idx}，首个 RULE-SET 在 ${firstRuleSet}）`);
  }

  if (dnsDomains.length) {
    const cfg = g.buildConfig(
      { name: 'CHECK', type: 'socks5', server: '127.0.0.1', port: 1080, conf: { type: 'socks5', server: '127.0.0.1', port: 1080 } },
      1,
      2,
      { routeMode, tun: false }
    );
    const policy = (cfg.dns && cfg.dns['nameserver-policy']) || {};
    for (const d of dnsDomains) {
      const good = Object.keys(policy).some((k) => k === d || k === `+.${d.replace(/^\+\./, '')}`);
      if (!good) ok = false;
      console.log(`  境外 DNS  ${d.padEnd(28)} ${good ? 'OK' : '✗ 失败'}（nameserver-policy: ${Object.keys(policy).join(', ') || '空'}）`);
    }
  }

  console.log(ok ? '自定义规则全部优先生效，可以打包。' : '自定义规则没有生效，先别打包。');
  return ok;
}

(async () => {
  if (has('--check') || args.length === 0) await check();
  if (has('--core')) {
    const i = args.indexOf('--core');
    updateCore(args[i + 1]);
  }
  if (has('--rules')) updateRules();
  if (has('--verify')) {
    if (!verifyCustomRules()) process.exit(1);
  }
  if (has('--all')) {
    const lc = await latestCore();
    updateCore(`v${lc.version}`);
    updateRules();
  }
  if (args.length) {
    console.log('\n下一步：npm run bump（patch 位 +1）→ npm run dist → 更新 CHANGELOG.md → 推送 / 发 Release');
  }
})().catch((e) => {
  console.error('失败:', e.message);
  process.exit(1);
});
