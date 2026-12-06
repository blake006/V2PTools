'use strict';

/**
 * 浏览器包冒烟测试
 *
 * 在 Node 的 vm 沙箱里模拟 window/self，按 index.html 的顺序加载 vendor 脚本，
 * 验证包装后的 parser / filter / merge / ruleFormat / clash / configgen
 * 在**没有 Node 环境**的情况下也能正常工作。
 *
 * 这是安卓端 WebView 里实际运行的代码路径 —— 不测就等于没写。
 *
 * 用法: node scripts/test-web-bundle.js
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const VENDOR = path.join(__dirname, '..', 'app', 'src', 'main', 'assets', 'web', 'vendor');

let pass = 0;
let fail = 0;
const failures = [];

function ok(l, d) {
  pass += 1;
  console.log(`  ✔ ${l}${d ? '  ' + d : ''}`);
}
function bad(l, d) {
  fail += 1;
  failures.push(l);
  console.log(`  ✘ ${l}${d ? '  ' + d : ''}`);
}
function eq(l, actual, wanted) {
  const a = JSON.stringify(actual);
  const w = JSON.stringify(wanted);
  if (a === w) ok(l, a);
  else bad(l, `${w} ← 实际 ${a}`);
}

/** 建一个尽量贴近浏览器的沙箱 */
function makeSandbox() {
  const sandbox = {};
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.console = console;
  sandbox.setTimeout = setTimeout;
  sandbox.clearTimeout = clearTimeout;
  sandbox.setInterval = setInterval;
  sandbox.clearInterval = clearInterval;
  sandbox.navigator = { userAgent: 'Android' };
  // WebView 里有、vm 沙箱里没有的 Web/Node 全局
  sandbox.URL = URL;
  sandbox.URLSearchParams = URLSearchParams;
  sandbox.TextDecoder = TextDecoder;
  sandbox.TextEncoder = TextEncoder;
  sandbox.atob = (s) => Buffer.from(String(s), 'base64').toString('binary');
  sandbox.btoa = (s) => Buffer.from(String(s), 'binary').toString('base64');
  sandbox.queueMicrotask = queueMicrotask;
  return vm.createContext(sandbox);
}

function load(ctx, file) {
  const code = fs.readFileSync(path.join(VENDOR, file), 'utf8');
  vm.runInContext(code, ctx, { filename: file });
}

const ORDER = ['js-yaml.min.js', 'loader.js', 'filter.js', 'merge.js', 'parser.js', 'ruleFormat.js', 'clash.js', 'configgen.js'];

console.log('浏览器包冒烟测试（模拟 WebView 加载顺序）');

const ctx = makeSandbox();
try {
  for (const f of ORDER) load(ctx, f);
  ok('全部脚本加载无异常', ORDER.length + ' 个文件');
} catch (e) {
  bad('脚本加载抛错', e.message);
  console.log(`\n通过 ${pass} 项，失败 ${fail} 项`);
  process.exit(1);
}

const W = ctx;

/* ---------- 全局是否就位 ---------- */
if (W.jsyaml && typeof W.jsyaml.load === 'function') ok('js-yaml 就位');
else bad('js-yaml 未挂载');

if (W.V2P && W.V2P.parser) ok('V2P.parser 就位');
else bad('V2P.parser 缺失');

if (W.IPHFilter) ok('IPHFilter 就位');
else bad('IPHFilter 缺失');

if (W.IPHMerge) ok('IPHMerge 就位');
else bad('IPHMerge 缺失');

if (W.V2PConfigGen) ok('V2PConfigGen 就位');
else bad('V2PConfigGen 缺失');

/* ---------- parser ---------- */
const SAMPLE = [
  'ss://YWVzLTEyOC1nY206cGFzcw@1.2.3.4:8388#HK-01',
  'trojan://pw@5.6.7.8:443?sni=a.com#JP-02',
  'socks5://9.9.9.9:1080#SG-03',
].join('\n');

let parsed = null;
try {
  parsed = W.V2P.parser.parseText(SAMPLE, { plainType: 'socks5' });
  eq('解析出 3 个节点', parsed.nodes.length, 3);
  eq('首个节点名称', parsed.nodes[0].name, 'HK-01');
  eq('首个节点协议', parsed.nodes[0].type, 'ss');
} catch (e) {
  bad('parser.parseText 抛错', e.message);
}

/* ---------- configgen ---------- */
if (parsed && parsed.nodes.length) {
  try {
    const built = W.V2PConfigGen.buildMihomoConfig({
      nodes: parsed.nodes,
      routeMode: 'bypass-cn',
      mixedPort: 7890,
      ctlPort: 9090,
      listenerBase: 20000,
      lanBypass: true,
    });
    eq('生成 listeners', built.config.listeners.length, 3);
    eq('listener 绑定节点', built.config.listeners[0].proxy, 'HK-01');
    // 私网直连规则固定在最前（VPN 全量接管时局域网不被代理），之后才是 CN 直连
    eq('规则首位是私网直连', built.config.rules[0], 'IP-CIDR,127.0.0.0/8,DIRECT,no-resolve');
    eq('规则顺序', built.config.rules[8], 'RULE-SET,cn-domain,DIRECT');
    if (built.yaml.includes('proxies:') && built.yaml.includes('listeners:')) ok('YAML 文本包含关键段');
    else bad('YAML 文本缺少关键段');
  } catch (e) {
    bad('configgen 抛错', e.message);
  }
}

/* ---------- clash 导出 ---------- */
if (parsed && parsed.nodes.length) {
  try {
    const built = W.V2P.clash.buildClashYaml(parsed.nodes, {});
    if (built.text.includes('proxy-groups:') && built.text.includes('proxies:')) ok('clash 导出可用');
    else bad('clash 导出内容异常');
    eq('导出节点数', built.count, 3);
  } catch (e) {
    bad('clash 导出抛错', e.message);
  }
}

/* ---------- filter / merge ---------- */
if (parsed && W.IPHFilter) {
  try {
    const fake = parsed.nodes.map((n, i) => Object.assign({}, n, {
      status: 'ok', latency: 100 + i * 10, health: 80, country: '中国香港', countryCode: 'HK',
    }));
    // 签名：matches(node, filter, query, skip)
    const kept = fake.filter((n) => W.IPHFilter.matches(n, W.IPHFilter.EMPTY, ''));
    eq('filter.matches 全通过', kept.length, fake.length);

    const filtered = fake.filter((n) => W.IPHFilter.matches(n, { minHealth: 90 }, ''));
    eq('filter 按健康度过滤生效', filtered.length, 0);

    const facets = W.IPHFilter.facetCounts(fake, W.IPHFilter.EMPTY, '', 'country', W.IPHFilter.countryKey);
    if (facets && typeof facets.get === 'function') ok('filter.facetCounts 可用', `${facets.size} 个分组`);
    else bad('filter.facetCounts 返回值异常');
  } catch (e) {
    bad('filter 抛错', e.message);
  }
}

if (parsed && W.IPHMerge) {
  try {
    // 签名：mergeFromSource(state, src, incoming, removeGone)
    const state = { nodes: [], selected: new Set() };
    const src = { url: 'https://sub.example.com/x' };
    const incoming = parsed.nodes.map((n) => Object.assign({}, n, { source: src.url }));
    const r1 = W.IPHMerge.mergeFromSource(state, src, incoming, false);
    eq('merge 首次导入', r1.added, incoming.length);

    const r2 = W.IPHMerge.mergeFromSource(state, src, incoming, false);
    eq('merge 重复导入不新增', r2.added, 0);
    eq('merge 后节点总数', state.nodes.length, incoming.length);

    const key = W.IPHMerge.keyOf(parsed.nodes[0]);
    if (typeof key === 'string' && key.length) ok('merge.keyOf 可用', key);
    else bad('merge.keyOf 返回值异常');
  } catch (e) {
    bad('merge 抛错', e.message);
  }
}

/* ---------- 分享链接：WebView 没有真 Buffer，必须仍是标准格式 ---------- */
// 现场表现：复制出来的 vmess 变成 vmess://{JSON}、ss 变成明文 cipher:pass，
// 贴进 v2rayN / Clash 都导入不了。根因是 loader.js 的 MiniBuffer 不支持 base64 编码。
const WEB_DIR = path.join(__dirname, '..', 'app', 'src', 'main', 'assets', 'web');
try {
  vm.runInContext(fs.readFileSync(path.join(WEB_DIR, 'share.js'), 'utf8'), ctx, { filename: 'share.js' });
  const SHARE = W.IPHShare;
  if (SHARE && typeof SHARE.toShareLink === 'function') ok('share.js 就位');
  else bad('share.js 未挂载');

  const nodesFile = path.join(process.env.APPDATA || '', 'V2PTools', 'nodes.json');
  const all = fs.existsSync(nodesFile)
    ? (() => { const r = JSON.parse(fs.readFileSync(nodesFile, 'utf8')); return Array.isArray(r) ? r : (r.nodes || []); })()
    : [];
  if (all.length < 100) {
    // CI 上没有任何本机节点库（仓库不存用户订阅），用构造样本覆盖同一个回归点：
    // MiniBuffer 不支持 base64 编码 → vmess 会导出成 vmess://{JSON}、ss 会变成明文
    all.push(
      { name: 'syn-vmess', type: 'vmess', server: '1.1.1.1', port: 443, conf: { uuid: '11111111-2222-3333-4444-555555555555', alterId: 0, cipher: 'auto', tls: true, network: 'ws', wsPath: '/ws' } },
      { name: 'syn-ss', type: 'ss', server: '1.1.1.2', port: 8388, conf: { cipher: 'aes-256-gcm', password: 'pass123' } },
      { name: 'syn-vless', type: 'vless', server: '1.1.1.3', port: 443, conf: { uuid: '11111111-2222-3333-4444-555555555555', tls: true, network: 'ws' } },
      { name: 'syn-trojan', type: 'trojan', server: '1.1.1.4', port: 443, conf: { password: 'p@ss', sni: 'a.example.com' } }
    );
    console.log('  ℹ 未找到本机节点库，改用构造样本验证分享链接格式（' + all.length + ' 个）');
  }
  if (all.length < 4) {
    bad('样本不足，无法验证分享链接');
  } else {
    let exported = 0, badShape = 0, badUrl = 0;
    const samples = [];
    for (const n of all) {
      const link = SHARE.toShareLink(n);
      if (!link) continue;
      exported += 1;
      if (/^vmess:\/\//.test(link)) {
        const body = link.slice(8);
        if (!/^[A-Za-z0-9+/=]+$/.test(body)) { badShape += 1; if (samples.length < 3) samples.push('vmess 非 base64: ' + body.slice(0, 30)); continue; }
        let obj = null;
        try { obj = JSON.parse(Buffer.from(body, 'base64').toString('utf8')); } catch (e) { obj = null; }
        if (!obj || !obj.add) { badShape += 1; if (samples.length < 3) samples.push('vmess 解码失败'); }
        continue;
      }
      if (/^ss:\/\//.test(link)) {
        const ui = link.slice(5).split('@')[0].split('#')[0];
        // SIP002 允许 base64url（-_）且可以不补 =，两种都算合规
        if (!/^[A-Za-z0-9+/_-]+(=*)$/.test(ui)) {
          badShape += 1;
          if (samples.length < 3) samples.push('ss 用户信息非 Base64: ' + ui.slice(0, 30));
          continue;
        }
        const dec = Buffer.from(ui.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
        if (!/^[^:]+:.+$/.test(dec)) { badShape += 1; if (samples.length < 3) samples.push('ss 解码异常: ' + dec.slice(0, 30)); }
        continue;
      }
      try {
        const u = new URL(link);
        if (!u.hostname) badUrl += 1;
      } catch (e) { badUrl += 1; if (samples.length < 3) samples.push('URL 解析失败: ' + link.slice(0, 40)); }
    }
    if (badShape) bad('vmess/ss 编码不是标准 Base64', badShape + ' 个，例: ' + samples[0]);
    else ok('vmess/ss 编码为标准 Base64');
    if (badUrl) bad('存在客户端无法解析的链接', badUrl + ' 个，例: ' + samples[0]);
    else ok('非 vmess 链接均可被标准 URL 解析', exported + ' 条');
  }
} catch (e) {
  bad('分享链接检查抛错', e.message);
}

/* ---------- 二维码弹窗 / VPN 启动的静态回归 ---------- */
// 这两个是「用户拿到手才发现」的问题：链接显示被截断 → 长按复制得到断链；
// VPN 首启没复制规则 → bypass-cn 失效。放在这里防止再退化。
const WEB = path.join(__dirname, '..', 'app', 'src', 'main', 'assets', 'web');
const APPJS = fs.readFileSync(path.join(WEB, 'app.js'), 'utf8');
if (/\.slice\(0,\s*120\)|link\.length\s*>\s*120/.test(APPJS)) {
  bad('二维码链接仍被截断到 120 字');
} else {
  ok('二维码链接不截断');
}
if (APPJS.includes('textContent = link;')) ok('qrLink 写入完整链接');
else bad('qrLink 未写入完整链接');

const PROXY_KT = fs.readFileSync(
  path.join(__dirname, '..', 'app', 'src', 'main', 'java', 'com', 'v2ptools', 'android', 'ProxyService.kt'),
  'utf8'
);
if (PROXY_KT.includes('MihomoCore.ensureRules')) ok('VPN 启动前复制规则文件');
else bad('VPN 启动路径缺少 ensureRules');

console.log(`\n通过 ${pass} 项，失败 ${fail} 项`);
if (fail) console.log('失败项: ' + failures.join(' / '));
process.exit(fail ? 1 : 0);

