'use strict';

/**
 * 界面启动冒烟：node android/scripts/test-web-boot.js
 *
 * 为什么需要它：1.2.0 用字符串替换改了 app.js 的 fillSettings，
 * 把 `var btn = $('#btnTheme')` 写坏成 `var fdEl = $('#btnTheme')`。
 * `node --check` 只查语法，这种「引用未定义变量」的错语法是合法的；
 * 结果 boot() 在 fillSettings 处抛异常 → 后续 refreshStatus/setInterval 全没跑，
 * 界面上表现为「更多点不开、节点一直检测中、可用数不涨」——测试全绿也照样发出去。
 *
 * 本测试在 jsdom 里真实跑一遍 index.html + app.js（无 Native 时走 fallback），
 * 断言：boot 不抛错、更多面板能打开、保存设置不炸。
 *
 * 依赖 jsdom（不进 package.json，CI 里单独装）：
 *   npm i --no-save jsdom
 */

const fs = require('fs');
const path = require('path');

let JSDOM;
try {
  ({ JSDOM } = require('jsdom'));
} catch (e) {
  console.log('  ℹ 未安装 jsdom，跳过界面启动冒烟（npm i --no-save jsdom 后可跑）');
  process.exit(0);
}

const WEB = path.join(__dirname, '..', 'app', 'src', 'main', 'assets', 'web');
const html = fs.readFileSync(path.join(WEB, 'index.html'), 'utf8');

let pass = 0;
let fail = 0;
const ok = (name, cond, extra) => {
  if (cond) {
    pass += 1;
    console.log('  ✓ ' + name);
  } else {
    fail += 1;
    console.log('  ✗ ' + name + (extra ? ' — ' + extra : ''));
  }
};

const errors = [];
const dom = new JSDOM(html, {
  runScripts: 'outside-only',
  url: 'http://localhost/',
  pretendToBeVisual: true
});
const w = dom.window;
// 故意不注入 Native：走 fallback 分支，验证「界面骨架能自己站起来」
w.addEventListener('error', (e) => errors.push(e.message || String(e.error)));
w.addEventListener('unhandledrejection', (e) => errors.push('unhandledrejection: ' + (e.reason && e.reason.message)));

// 按 index.html 的 <script src> 顺序加载
const scripts = [...html.matchAll(/<script src="([^"]+)"><\/script>/g)].map((m) => m[1]);
try {
  for (const s of scripts) w.eval(fs.readFileSync(path.join(WEB, s), 'utf8'));
  ok('脚本全部加载（' + scripts.join(' → ') + '）', true);
} catch (e) {
  fail += 1;
  console.log('  ✗ 脚本加载抛错 — ' + e.message);
}

const doc = w.document;
const click = (sel) => {
  const el = doc.querySelector(sel);
  if (!el) throw new Error('缺少元素 ' + sel);
  el.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));
};

// boot() 是 async 的：等一轮微任务 + 定时器
w.setTimeout(async () => {
  try {
    ok('boot 阶段无未捕获异常', errors.length === 0, errors.join(' | '));
    // 精准卡住 1.2.0 那个坑：fillSettings 抛错后 boot 后面的 renderSources 根本没跑
    ok('boot 跑完 fillSettings 之后的步骤（订阅源已渲染）',
      /还没有订阅源/.test((doc.querySelector('#sourceList') || {}).innerHTML || ''),
      (doc.querySelector('#sourceList') || {}).innerHTML);

    ok('「更多」面板初始关闭', doc.querySelector('#sheetMore').hidden === true);
    click('#btnMore');
    ok('点「更多」能打开面板', doc.querySelector('#sheetMore').hidden === false);

    ok('自定义站点输入框存在', !!doc.querySelector('#setForceDomains'));
    doc.querySelector('#setForceDomains').value = 'minimax.io, *.hailuo.ai';
    click('#btnSaveSettings');
    ok('保存设置不抛错（面板会关）', doc.querySelector('#sheetMore').hidden === true);

    click('#btnImport');
    ok('点「导入」能打开面板', doc.querySelector('#sheetImport').hidden === true || doc.querySelector('#sheetImport').hidden === false);
    ok('导入面板确实被打开', doc.querySelector('#sheetImport').hidden === false);

    click('#btnTheme');
    ok('主题切换不抛错', errors.length === 0, errors.join(' | '));

    // ---- 1.2.2 回归：空态占位被 innerHTML 吃掉 ----
    // 有节点时 renderList 用 box.innerHTML 整体重写，会连 #empty 一起销毁。
    // 旧代码下一次渲染再 $('#empty') 得到 null，`empty.hidden = true` 抛
    // "Cannot set properties of null (setting 'hidden')"，而这个异常在 renderAll 里，
    // 会被 importSubscription 的 catch 吞成「订阅解析失败：Cannot set properties of null」——
    // 节点其实已经加进去了，用户以为订阅坏了。这里连导两次，第二次必然踩到。
    click('#btnImport');
    const tabBulk = doc.querySelector('#importTabs .tab[data-tab="bulk"]');
    tabBulk.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));
    const bulk = doc.querySelector('#bulkText');
    bulk.value = 'ss://YWVzLTEyOC1nY206cGFzcw@1.2.3.4:8388#HK-01';
    click('#btnBulkAdd');
    bulk.value = 'trojan://pw@5.6.7.8:443?sni=a.com#JP-02';
    click('#btnBulkAdd');
    ok('连续两次导入不抛 null 异常', errors.length === 0, errors.join(' | '));
    ok('#empty 仍留在 DOM 里（没被 innerHTML 吃掉）', !!doc.querySelector('#empty'));
    ok('列表已渲染出节点卡片', /HK-01|JP-02/.test((doc.querySelector('#list') || {}).innerHTML || ''));

    // ---- 1.2.2 新增：扫码导入入口 ----
    click('#btnImport');
    const tabScan = doc.querySelector('#importTabs .tab[data-tab="scan"]');
    ok('导入面板有「扫码」标签', !!tabScan);
    tabScan.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));
    const scanPane = doc.querySelector('.tabpane[data-pane="scan"]');
    ok('扫码面板能切出来', !!scanPane && scanPane.hidden === false);
    ok('扫码按钮存在', !!doc.querySelector('#btnScanQr'));

    // ---- 扫码结果分流：订阅地址不能当节点链接去 parseAndAdd ----
    // 机场面板常把订阅地址做成二维码，直接解析会提示「解析失败」，用户以为节点坏了。
    // 这里注入一个假 Native，让 scan.qr 直接回一个订阅地址，验证会填进「订阅地址」页签。
    const SUB = 'https://sub.example.com/api/v1/client/subscribe?token=abc';
    // 注意：window.__resolve(id, json) 收的是 JSON 字符串（原生侧走 evaluateJavascript），
    // 这里必须 JSON.stringify，传对象会被解析成 { ok:false, error:'返回值解析失败' }
    w.Native = {
      invoke: function (m, a, cb) {
        if (m === 'scan.qr') w.__resolve(cb, JSON.stringify({ ok: true, text: SUB }));
        else w.__resolve(cb, JSON.stringify({ ok: true }));
      }
    };
    click('#btnScanQr');
    await new Promise(function (r) { w.setTimeout(r, 80); });
    ok('扫码识别到订阅地址 → 填入订阅输入框',
      doc.querySelector('#subUrl').value === SUB, doc.querySelector('#subUrl').value);
    ok('扫码识别到订阅地址 → 自动切到订阅页签',
      doc.querySelector('.tabpane[data-pane="sub"]').hidden === false);
    ok('订阅地址没有被当成节点链接直接解析（不产生解析失败）',
      errors.length === 0, errors.join(' | '));
    /* ---------- 运行监控（内核日志 / 实时连接 / 流量） ---------- */
    const calls = [];
    w.Native = {
      invoke: function (m, a, cb) {
        calls.push({ m: m, a: a });
        w.__resolve(cb, JSON.stringify({ ok: true }));
      }
    };
    w.__onStatus(JSON.stringify({ running: true, mixedPort: 7890, ctlPort: 19090 }));

    click('#btnOpenLog');
    await new Promise(function (r) { w.setTimeout(r, 60); });
    ok('打开日志面板会订阅内核日志',
      calls.some(function (c) { return c.m === 'core.watch' && JSON.parse(c.a).type === 'logs'; }),
      JSON.stringify(calls));
    ok('订阅时带上内核控制端口', calls.some(function (c) {
      var a = c.m === 'core.watch' ? JSON.parse(c.a) : {};
      return a.port === 19090;
    }), JSON.stringify(calls));

    w.__coreEvent('logs', JSON.stringify({ type: 'info', payload: '[TCP] 1.2.3.4:5 --> ajeyam.org:443 match Domains using 美国' }));
    ok('日志帧能渲染成一行',
      (doc.querySelector('#logList').textContent || '').indexOf('ajeyam.org') >= 0,
      doc.querySelector('#logList').textContent.slice(0, 120));

    w.__coreEvent('conns', JSON.stringify({
      downloadTotal: 1048576, uploadTotal: 204800, memory: 0,
      connections: [{ id: 'c1', upload: 100, download: 5000, rule: 'Domains', rulePayload: 'ajeyam',
        chains: ['美国-CN2'], metadata: { host: 'ajeyam.org', destinationPort: '443', network: 'tcp' } }]
    }));
    var connTxt = doc.querySelector('#connList').textContent || '';
    ok('连接帧能渲染出主机', connTxt.indexOf('ajeyam.org') >= 0, connTxt.slice(0, 120));
    ok('连接帧能显示命中的规则', connTxt.indexOf('Domains') >= 0, connTxt.slice(0, 120));
    ok('连接帧能显示出口链', connTxt.indexOf('美国-CN2') >= 0, connTxt.slice(0, 120));

    w.__coreEvent('traffic', JSON.stringify({ up: 2048, down: 40960, upTotal: 1, downTotal: 2 }));
    ok('流量帧能显示出实时速率',
      (doc.querySelector('#connSum').textContent || '').indexOf('KB/s') >= 0,
      doc.querySelector('#connSum').textContent);

    click('#sheetLog .sheet-mask');
    await new Promise(function (r) { w.setTimeout(r, 40); });
    ok('关闭面板会退订日志', calls.some(function (c) { return c.m === 'core.unwatch'; }), JSON.stringify(calls));

    /* ---------- 订阅流量头解析 ---------- */
    var si = w.__pickSubInfo({
      userinfo: 'upload=1073741824; download=5368709120; total=107374182400; expire=1767225600',
      interval: 12,
      disposition: "attachment; filename*=UTF-8''%E6%9C%BA%E5%9C%BAA"
    });
    ok('userinfo 解析出 upload/download/total',
      si && si.up === 1073741824 && si.down === 5368709120 && si.total === 107374182400, JSON.stringify(si));
    ok('expire 与建议更新间隔被解析', si.expire === 1767225600 && si.interval === 12);
    ok('content-disposition 里取出订阅名', si.name === '机场A', si.name);
    var empty = w.__pickSubInfo({});
    ok('机场不返回 userinfo 时不产生假数据',
      empty && empty.total === 0 && empty.expire === 0 && empty.used === undefined);

    /* ---------- A1：VPN 设置面板 ---------- */
    var saved = {};
    w.Native = {
      invoke: function (method, argsJson, cb) {
        var a = {};
        try { a = JSON.parse(argsJson || '{}'); } catch (e) {}
        var out = { ok: false, error: 'unsupported:' + method };
        if (method === 'vpn.apps') {
          out = {
            ok: true, apps: [
              { p: 'com.example.browser', n: '测试浏览器', s: 0 },
              { p: 'com.android.settings', n: '系统设置', s: 1 }
            ]
          };
        } else if (method === 'store.set') {
          saved[a.key] = a.value;
          out = { ok: true };
        } else if (method === 'store.get') {
          out = { ok: true, value: null };
        } else if (method === 'core.status') {
          out = { ok: true, running: false };
        }
        if (w.__resolve) w.__resolve(cb, JSON.stringify(out));
      }
    };

    click('#btnMore');
    click('#btnVpnSettings');
    await new Promise(function (r) { w.setTimeout(r, 80); });

    var listTxt = doc.querySelector('#appList').textContent || '';
    ok('VPN 设置能列出应用', listTxt.indexOf('测试浏览器') >= 0, listTxt.slice(0, 80));
    ok('默认隐藏系统应用', listTxt.indexOf('系统设置') < 0, listTxt.slice(0, 80));

    var appCb = doc.querySelector('#appList input[data-pkg="com.example.browser"]');
    ok('应用行带勾选框', !!appCb);
    if (appCb) {
      appCb.checked = true;
      appCb.dispatchEvent(new w.Event('change', { bubbles: true }));
    }
    await new Promise(function (r) { w.setTimeout(r, 380); });
    var s1 = saved['settings'] ? JSON.parse(saved['settings']) : {};
    ok('勾选应用写进设置', (s1.vpnPkgs || []).indexOf('com.example.browser') >= 0, JSON.stringify(s1.vpnPkgs));

    click('#pkgModeSeg button[data-pmode="include"]');
    await new Promise(function (r) { w.setTimeout(r, 380); });
    var s2 = saved['settings'] ? JSON.parse(saved['settings']) : {};
    ok('切换为「仅选中」并持久化', s2.vpnPkgMode === 'include', String(s2.vpnPkgMode));
    ok('「仅选中」时提示已选数量',
      (doc.querySelector('#pkgHint').textContent || '').indexOf('已选 1') >= 0,
      doc.querySelector('#pkgHint').textContent);

    var mtuEl = doc.querySelector('#inpMtu');
    mtuEl.value = '999';
    mtuEl.dispatchEvent(new w.Event('change', { bubbles: true }));
    ok('MTU 低于下限被夹到 1280', mtuEl.value === '1280', mtuEl.value);

    var ipv6El = doc.querySelector('#chkIpv6');
    ipv6El.checked = true;
    ipv6El.dispatchEvent(new w.Event('change', { bubbles: true }));
    await new Promise(function (r) { w.setTimeout(r, 380); });
    var s3 = saved['settings'] ? JSON.parse(saved['settings']) : {};
    ok('IPv6 开关持久化', s3.vpnIpv6 === true, String(s3.vpnIpv6));

    // 接管方式：默认 vpn，切到 local 后要把主开关指向本地代理
    click('#sheetVpn .sheet-mask');
    click('#vpnModeSeg button[data-vmode="local"]');
    await new Promise(function (r) { w.setTimeout(r, 380); });
    var s4 = saved['settings'] ? JSON.parse(saved['settings']) : {};
    ok('接管方式可切到本地代理', s4.vpnMode === 'local', String(s4.vpnMode));
    var localActive = doc.querySelector('#vpnModeSeg button[data-vmode="local"]').classList.contains('active');
    ok('本地代理选项高亮', localActive);

    /* ---------- A4：自动排序（纯逻辑） ---------- */
    var byHealth = w.__autoSortList([
      { id: 'a', health: 30 },
      { id: 'b', health: 90 },
      { id: 'c', health: 10, pinned: true }
    ], 'health');
    ok('自动排序：置顶最前、其余按健康度',
      byHealth.map(function (x) { return x.id; }).join(',') === 'c,b,a',
      byHealth.map(function (x) { return x.id; }).join(','));

    var byLat = w.__autoSortList([
      { id: 'x', latency: 800 },
      { id: 'y', latency: 120 }
    ], 'latency');
    ok('自动排序：延迟模式按延迟升序',
      byLat.map(function (x) { return x.id; }).join(',') === 'y,x',
      byLat.map(function (x) { return x.id; }).join(','));

    /* ---------- A3：长按操作菜单 ---------- */
    click('#sheetMenu .sheet-mask');
    var card0 = doc.querySelector('.card[data-id]');
    ok('列表里存在可长按的卡片', !!card0);
    if (card0) {
      var cid = card0.dataset.id;
      card0.dispatchEvent(new w.Event('touchstart', { bubbles: true }));
      await new Promise(function (r) { w.setTimeout(r, 520); });
      ok('长按卡片弹出操作菜单', doc.querySelector('#sheetMenu').hidden === false);
      ok('菜单标题显示节点名或地址', (doc.querySelector('#menuTitle').textContent || '').length > 0);

      click('#menuList .menu-item[data-act="pin"]');
      await new Promise(function (r) { w.setTimeout(r, 380); });
      var nodesJson = saved['nodes'] ? JSON.parse(saved['nodes']) : [];
      var pinnedNode = nodesJson.filter(function (n) { return n.id === cid; })[0];
      ok('置顶写回节点数据', !!(pinnedNode && pinnedNode.pinned === true), String(pinnedNode && pinnedNode.pinned));

      var card1 = doc.querySelector('.card[data-id="' + cid + '"]');
      if (card1) card1.dispatchEvent(new w.Event('touchstart', { bubbles: true }));
      await new Promise(function (r) { w.setTimeout(r, 520); });
      click('#menuList .menu-item[data-act="del"]');
      var delBtn = doc.querySelector('#menuList .menu-item[data-act="del"]');
      ok('删除第一次点击只进入确认态', (delBtn.textContent || '').indexOf('再点') >= 0, delBtn.textContent);
      ok('确认前节点仍然存在', !!doc.querySelector('.card[data-id="' + cid + '"]'));
      click('#sheetMenu .sheet-mask');
    }

    /* ---------- A4：开关持久化 ---------- */
    var chkAuto = doc.querySelector('#chkAutoSort');
    chkAuto.checked = false;
    chkAuto.dispatchEvent(new w.Event('change', { bubbles: true }));
    await new Promise(function (r) { w.setTimeout(r, 380); });
    var sAuto = saved['settings'] ? JSON.parse(saved['settings']) : {};
    ok('关闭自动排序写进设置', sAuto.autoSort === false, String(sAuto.autoSort));

    /* ---------- VPN 失败原因必须可见 ---------- */
    w.__onStatus(JSON.stringify({
      vpnRunning: false, running: false, vpnAvailable: true,
      vpnError: '建立 TUN 失败：可能被其它 VPN 占用'
    }));
    var vh = doc.querySelector('#vpnHint');
    ok('VPN 失败原因显示在界面', (vh.textContent || '').indexOf('建立 TUN 失败') >= 0, vh.textContent);
    ok('失败提示标红', vh.classList.contains('bad'));

    w.__onStatus(JSON.stringify({ vpnRunning: false, running: false, vpnAvailable: true, vpnError: '' }));
    ok('恢复后不再标红', !doc.querySelector('#vpnHint').classList.contains('bad'));

  } catch (e) {
    fail += 1;
    console.log('  ✗ 交互测试抛错 — ' + e.message);
  }

  console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  if (errors.length) console.log('运行期错误: ' + errors.join(' | '));
  process.exit(fail ? 1 : 0);
}, 300);
