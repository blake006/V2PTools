/* V2PTools Android · 界面逻辑
 *
 * 分工：
 *   这里负责 解析 / 筛选 / 体检调度 / 配置生成 / 导出
 *   原生层负责 内核进程、VPN、真实网络请求（WebView 里做不了 SOCKS 与跨域）
 */
(function () {
  'use strict';

  /* ================= 原生桥 ================= */

  var seq = 0;
  var pending = {};

  window.__resolve = function (id, json) {
    var fn = pending[id];
    if (!fn) return;
    delete pending[id];
    var data;
    try {
      data = JSON.parse(json);
    } catch (e) {
      data = { ok: false, error: '返回值解析失败' };
    }
    fn(data);
  };

  window.__onStatus = function (json) {
    try {
      state.proxy = JSON.parse(json);
      renderProxyPill();
    } catch (e) {}
  };

  /**
   * 调原生；浏览器里（无 Native）退化为本地兜底，方便桌面调试 UI。
   * 必须带超时：原生线程池被长任务（测速 15s）占满时，回包可能永远不来，
   * 没有超时的话 Promise 会一直挂着，界面上就是「点了没反应、越用越卡」。
   */
  function call(method, args, timeoutMs) {
    return new Promise(function (resolve) {
      if (!window.Native || typeof window.Native.invoke !== 'function') {
        resolve(fallback(method, args));
        return;
      }
      var id = 'c' + (++seq);
      var settled = false;
      var timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        delete pending[id];
        resolve({ ok: false, error: '原生调用超时（' + method + '）' });
      }, timeoutMs || 25000);

      pending[id] = function (data) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(data);
      };

      try {
        window.Native.invoke(method, JSON.stringify(args || {}), id);
      } catch (e) {
        settled = true;
        clearTimeout(timer);
        delete pending[id];
        resolve({ ok: false, error: e.message });
      }
    });
  }

  function fallback(method, args) {
    // 仅用于桌面预览：存储走 localStorage，其余返回不可用
    if (method === 'store.get') {
      var v = localStorage.getItem('v2p:' + args.key);
      return { ok: true, value: v == null ? null : v };
    }
    if (method === 'store.set') {
      localStorage.setItem('v2p:' + args.key, args.value);
      return { ok: true };
    }
    if (method === 'core.status') return { ok: true, running: false };
    if (method === 'app.info') return { ok: true, version: 'web', vpnAvailable: false };
    return { ok: false, error: '当前环境不支持该操作' };
  }

  /* ================= 状态 ================= */

  var DEFAULT_SETTINGS = {
    concurrency: 6,
    latencyTimeout: 6000,
    speedBytes: 5000000,
    syncInterval: 0,
    routeMode: 'bypass-cn',
    mixedPort: 7890,
    ctlPort: 9090,
    listenerBase: 20000,
    theme: 'dark',
    // A1：接管方式与 VPN 参数。vpn = TUN 全量接管；local = 127.0.0.1 本地代理
    vpnMode: 'vpn',
    vpnMtu: 1500,
    vpnIpv6: false,
    vpnLanBypass: true,
    vpnPkgMode: 'all',   // all | include | exclude
    vpnPkgs: [],
    // A4：测完把节点数组真正重排（不只是视图排序），导出与默认出口才会跟着变
    autoSort: true,
    latencyUrls: [
      'http://cp.cloudflare.com/generate_204',
      'http://www.gstatic.com/generate_204',
      'http://connectivitycheck.gstatic.com/generate_204'
    ],
    speedUrl: 'https://speed.cloudflare.com/__down?bytes=20000000'
  };

  var state = {
    nodes: [],
    sources: [],
    settings: Object.assign({}, DEFAULT_SETTINGS),
    proxy: {},
    running: false,
    testing: false,
    aborted: false,
    filter: { status: 'all', dnsbl: false },
    query: '',
    sort: 'health',
    selected: {},
    coreSig: '',
    activeNodeId: '',
    // A1：分应用列表缓存（原生只取一次，之后本地过滤）
    vpnApps: [],
    vpnAppsLoaded: false,
    vpnSystem: false,
    // 列表分页：节点上千时一次性插几千个 DOM 会直接卡死/闪退
    renderLimit: 120
  };

  var PAGE_SIZE = 120;

  var ROUTE_LABEL = { global: '全局代理', 'bypass-cn': '绕过大陆', 'proxy-list': '仅名单代理' };
  var ROUTE_HINT = {
    global: '所有流量都走节点。',
    'bypass-cn': '国内直连、其余走节点，日常最实用。',
    'proxy-list': '只有被墙名单走节点，其余直连。'
  };

  /* ================= 工具 ================= */

  function $(sel) { return document.querySelector(sel); }
  function $$(sel) { return Array.prototype.slice.call(document.querySelectorAll(sel)); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  function toast(msg, type, ms) {
    var el = document.createElement('div');
    el.className = 'toast' + (type ? ' ' + type : '');
    el.textContent = msg;
    $('#toastWrap').appendChild(el);
    setTimeout(function () {
      el.style.transition = 'opacity .25s';
      el.style.opacity = '0';
      setTimeout(function () { el.remove(); }, 260);
    }, ms || 2600);
  }

  function uid() {
    return 'n' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  /* ================= 健康度 ================= */

  function healthOf(n) {
    if (n.status !== 'ok') return 0;
    var s = 0;
    s += clamp((800 - (n.latency || 800)) / 700, 0, 1) * 40;
    s += clamp((300 - (n.jitter || 0)) / 280, 0, 1) * 20;
    s += clamp((n.speed || 0) / 20, 0, 1) * 25;
    s += n.dnsbl === 'listed' ? 0 : 15;
    return Math.round(s);
  }

  /* ================= 持久化 ================= */

  var saveTimer = null;
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function () {
      call('store.set', { key: 'nodes', value: JSON.stringify(state.nodes) });
      call('store.set', { key: 'settings', value: JSON.stringify(state.settings) });
      call('store.set', { key: 'sources', value: JSON.stringify(state.sources) });
    }, 300);
  }

  async function load() {
    var n = await call('store.get', { key: 'nodes' });
    if (n && n.ok && n.value) {
      try { state.nodes = JSON.parse(n.value) || []; } catch (e) { state.nodes = []; }
    }
    var s = await call('store.get', { key: 'settings' });
    if (s && s.ok && s.value) {
      try { state.settings = Object.assign({}, DEFAULT_SETTINGS, JSON.parse(s.value)); } catch (e) {}
    }
    var src = await call('store.get', { key: 'sources' });
    if (src && src.ok && src.value) {
      try { state.sources = JSON.parse(src.value) || []; } catch (e) { state.sources = []; }
    }
  }

  /* ================= 渲染 ================= */

  function sortedNodes() {
    var list = state.nodes.slice();
    var q = state.query.trim().toLowerCase();
    var f = state.filter;

    list = list.filter(function (n) {
      if (f.status && f.status !== 'all' && n.status !== f.status) return false;
      // 只看未命中：没查过的也不算（否则等于没筛）
      if (f.dnsbl && n.dnsbl !== 'clean') return false;
      if (!q) return true;
      var hay = [n.name, n.server, n.country, n.city, n.isp, n.type].join(' ').toLowerCase();
      return hay.indexOf(q) >= 0;
    });

    // 置顶的节点永远在最前，其余按当前排序键；同一函数既用于视图也用于物理重排
    var pinCmp = function (a, b) { return (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0); };
    if (state.sort === 'latency') {
      list.sort(function (a, b) {
        return pinCmp(a, b) || (a.latency || 99999) - (b.latency || 99999);
      });
    } else {
      list.sort(function (a, b) {
        return pinCmp(a, b) || (b.health || 0) - (a.health || 0);
      });
    }
    return list;
  }

  function renderStats() {
    var total = state.nodes.length;
    var ok = state.nodes.filter(function (n) { return n.status === 'ok'; }).length;
    var lat = state.nodes.filter(function (n) { return n.status === 'ok' && n.latency; });
    var avgLat = lat.length
      ? Math.round(lat.reduce(function (a, n) { return a + n.latency; }, 0) / lat.length) + ' ms'
      : '—';
    var hs = state.nodes.filter(function (n) { return n.health > 0; });
    var avgH = hs.length
      ? Math.round(hs.reduce(function (a, n) { return a + n.health; }, 0) / hs.length)
      : '—';

    $('#statTotal').textContent = total;
    $('#statOk').textContent = ok;
    $('#statLatency').textContent = avgLat;
    $('#statHealth').textContent = avgH;
  }

  function latencyClass(v) {
    if (!v) return '';
    if (v < 200) return 'good';
    if (v < 500) return 'mid';
    return 'bad';
  }

  /** 单个节点的卡片 HTML（列表与局部更新共用，保证两条路径渲染一致） */
  function cardHtml(n) {
    var sel = state.selected[n.id] ? ' on' : '';
    var inUse = n.id === state.activeNodeId ? ' in-use' : '';
    var fail = n.status === 'fail' ? ' fail' : '';
    var h = n.health || 0;
    var hCls = h >= 75 ? 'h-good' : h >= 45 ? 'h-mid' : 'h-bad';

    var meta = [];
    if (n.latency) meta.push('<span class="' + latencyClass(n.latency) + '">' + n.latency + ' ms</span>');
    if (n.jitter) meta.push('<span>抖动 ' + n.jitter + '</span>');
    if (n.speed) meta.push('<span>' + n.speed + ' Mbps</span>');
    if (n.country) meta.push('<span>' + esc(n.country) + (n.city ? '·' + esc(n.city) : '') + '</span>');
    if (n.ip) meta.push('<span>' + esc(n.ip) + '</span>');
    if (n.status === 'testing') meta.push('<span>检测中…</span>');
    else if (n.status === 'idle') meta.push('<span>未检测</span>');
    if (n.status === 'fail') meta.push('<span class="bad">' + esc(n.error || '失败') + '</span>');
    if (n.dnsbl === 'listed') meta.push('<span class="bad">DNSBL</span>');

    return '' +
      '<div class="card' + inUse + fail + '" data-id="' + n.id + '">' +
        '<div class="check' + sel + '" data-check="' + n.id + '">✓</div>' +
        '<div class="card-main">' +
          '<div class="card-top">' +
            '<div class="card-name">' + esc(n.name || n.server) + '</div>' +
            (inUse ? '<span class="tag use">使用中</span>' : '') +
            '<span class="tag">' + esc(n.type) + '</span>' +
          '</div>' +
          '<div class="card-meta">' + meta.join('') + '</div>' +
        '</div>' +
        '<div class="health ' + hCls + '"><b>' + (h || '—') + '</b><span>健康</span></div>' +
      '</div>';
  }

  /** 只重绘一个卡片；找不到（被分页截掉）时返回 false 由调用方兜底 */
  function updateCard(n) {
    var el = document.querySelector('.card[data-id="' + n.id + '"]');
    if (!el) return false;
    var tmp = document.createElement('div');
    tmp.innerHTML = cardHtml(n);
    var fresh = tmp.firstElementChild;
    if (!fresh || !el.parentNode) return false;
    el.parentNode.replaceChild(fresh, el);
    return true;
  }

  /**
   * 分页渲染：默认只插前 120 个，底部给「显示更多」。
   * 之前是一次性 innerHTML 全部节点，节点上千时字符串拼接 + 布局就够卡死一次，
   * 检测过程中还会每 3 个节点整体重建，内存直接被抬上去。
   */
  /**
   * #empty 是空态占位，和节点卡片同在 #list 里。
   * 有节点时 renderList 用 box.innerHTML 整体重写，会把 #empty 一起销毁；
   * 下一次渲染再 $('#empty') 就是 null，`empty.hidden = true` 直接抛
   * "Cannot set properties of null (setting 'hidden')"。
   * 这个异常发生在 renderAll 里，会被 importSubscription 的 catch 吞掉，
   * 界面上就成了「订阅解析失败：Cannot set properties of null」——节点其实已经加进去了。
   * 所以每次渲染先把 #empty 摘出来，渲染完再放回去；真丢了就重建一个。
   */
  function takeEmpty() {
    var empty = $('#empty');
    if (!empty) {
      empty = document.createElement('div');
      empty.className = 'empty';
      empty.id = 'empty';
      empty.innerHTML =
        '<p>还没有节点</p><span>点下方「导入」添加代理</span>' +
        '<div class="empty-tips"><div class="et-title">第一次用、手上还没有可用代理？</div>' +
        '<div>· 本机开着 Clash / v2rayN 等客户端：先「开启代理」，再导入订阅</div>' +
        '<div>· 手机上能打开订阅：把订阅内容整段复制，粘到「批量链接」里导入</div>' +
        '<div>· 手上只有一条节点链接：用「单条」先加一个，测通后就能用它拉订阅</div></div>';
      return empty;
    }
    if (empty.parentNode) empty.parentNode.removeChild(empty);
    return empty;
  }

  /**
   * A4：测完把 state.nodes 真正重排。
   * 视图排序（sortedNodes）只影响这一屏；导出 CSV/Clash 和「默认出口」取的是数组顺序，
   * 不重排就会出现「界面上第一条是东京，导出的第一条还是老顺序」的割裂。
   * 置顶节点不参与重排。
   */
  function autoSortList(list, mode) {
    var key = mode === 'latency'
      ? function (a, b) { return (a.latency || 99999) - (b.latency || 99999); }
      : function (a, b) { return (b.health || 0) - (a.health || 0); };
    return list.slice().sort(function (a, b) {
      return ((b.pinned ? 1 : 0) - (a.pinned ? 1 : 0)) || key(a, b);
    });
  }

  function applyAutoSort() {
    if (!state.settings.autoSort) return;
    state.nodes = autoSortList(state.nodes, state.sort);
  }

  // 纯排序逻辑单独暴露：jsdom 里直接验证「置顶优先 + 排序键」，不必构造整页状态
  window.__autoSortList = autoSortList;

  function renderList(keepLimit) {
    var list = sortedNodes();
    var box = $('#list');
    var empty = takeEmpty();

    if (!list.length) {
      box.innerHTML = '';
      box.appendChild(empty);
      empty.hidden = false;
      empty.querySelector('p').textContent = state.nodes.length ? '没有匹配的节点' : '还没有节点';
      empty.querySelector('span').textContent = state.nodes.length
        ? '换个筛选条件试试'
        : '点下方「导入」添加代理';
      return;
    }
    if (!keepLimit) state.renderLimit = PAGE_SIZE;
    var limit = Math.min(list.length, Math.max(PAGE_SIZE, state.renderLimit || PAGE_SIZE));
    state.listTotal = list.length;

    var parts = [];
    for (var i = 0; i < limit; i += 1) parts.push(cardHtml(list[i]));
    if (list.length > limit) {
      parts.push('<button class="btn btn-ghost" id="btnMoreNodes" style="margin:12px auto;display:block">显示更多（还有 ' + (list.length - limit) + ' 个）</button>');
    }
    box.innerHTML = parts.join('');
    box.appendChild(empty);
    empty.hidden = true;

    var more = $('#btnMoreNodes');
    if (more) {
      more.addEventListener('click', function () {
        state.renderLimit = (state.renderLimit || PAGE_SIZE) + 200;
        renderList(true);
      });
    }
  }

  function renderProxyPill() {
    var p = state.proxy || {};
    var running = !!p.running || !!p.vpnRunning;
    var pill = $('#proxyPill');
    var text = $('#proxyPillText');

    if (p.vpnRunning) {
      pill.dataset.state = 'on';
      text.textContent = 'VPN 已开启';
    } else if (running) {
      pill.dataset.state = 'on';
      text.textContent = '代理 :' + p.mixedPort;
    } else if (p.error) {
      pill.dataset.state = 'bad';
      text.textContent = '代理异常';
    } else {
      pill.dataset.state = 'off';
      text.textContent = '代理未开启';
    }

    state.running = running;

    var mode = state.settings.vpnMode || 'vpn';
    var vpnOk = p.vpnAvailable === true;
    var port = p.mixedPort || state.settings.mixedPort;

    // 一个开关，走哪条路由「接管方式」决定
    var toggle = $('#btnToggleProxy');
    if (toggle) {
      toggle.textContent = running ? '关闭' : '开启';
      toggle.disabled = !running && mode === 'vpn' && !vpnOk;
    }

    $$('#vpnModeSeg button').forEach(function (b) {
      b.classList.toggle('active', b.dataset.vmode === mode);
    });
    var modeHint = $('#vpnModeHint');
    if (modeHint) {
      modeHint.textContent = mode === 'vpn'
        ? 'VPN 接管所有 App，不用去 Wi-Fi 填任何东西。'
        : '本地代理只监听 127.0.0.1，只有主动读系统代理的 App 才会走。';
    }

    var hint = $('#vpnHint');
    if (hint) {
      var bad = false;
      var msg;
      if (p.vpnRunning) {
        var pk = p.vpnPkgCount || 0;
        var pm = p.vpnPkgMode || 'all';
        msg = 'VPN 运行中' + (
          pm === 'include' ? ' · 仅 ' + pk + ' 个应用走 VPN'
            : pm === 'exclude' ? ' · 排除 ' + pk + ' 个应用'
              : ' · 全部应用'
        );
      } else if (running) {
        msg = '本地代理运行中 127.0.0.1:' + port + '——只有主动读系统代理的 App 会走它，浏览器通常不走。';
      } else if (p.vpnError) {
        // 失败原因必须落在界面上：否则表现就是「点了开启又自己弹回去」，无从下手
        msg = 'VPN 没起来：' + p.vpnError;
        bad = true;
      } else if (mode === 'vpn' && !vpnOk) {
        msg = '当前包未集成 mihomo.aar，只能先用本地代理。';
        bad = true;
      } else {
        msg = mode === 'vpn'
          ? 'VPN 会接管全机流量（首次需要系统授权）。'
          : '开启后到 App 或 Wi-Fi 设置里指向 127.0.0.1:' + port + '。';
      }
      hint.textContent = msg;
      hint.classList.toggle('bad', bad);

      // 同一错误只弹一次，避免每 5 秒的状态轮询把人刷屏
      if (p.vpnError && p.vpnError !== state._lastVpnErr) {
        state._lastVpnErr = p.vpnError;
        toast('VPN 没起来：' + p.vpnError, 'err', 8000);
      }
      if (!p.vpnError) state._lastVpnErr = '';
    }
  }

  function renderRoute() {
    var mode = state.settings.routeMode;
    $$('#routeSeg button').forEach(function (b) {
      b.classList.toggle('active', b.dataset.route === mode);
    });
    $('#routeHint').textContent = ROUTE_HINT[mode] || '';
  }

  function renderAll(keepLimit) {
    renderStats();
    renderList(keepLimit);
    renderProxyPill();
    renderRoute();
  }

  /* ================= 导入 ================= */

  /* ---------- 订阅流量 / 到期 / 更新差异 ---------- */

  /** 节点去重键，和 addNodes 用的必须完全一致，否则差异统计会飘 */
  function nodeKey(n) {
    return n.type + '|' + n.server + '|' + n.port + '|' + ((n.conf && (n.conf.password || n.conf.uuid)) || '');
  }

  /**
   * 解析 subscription-userinfo：
   *   upload=123; download=456; total=1000; expire=1767225600
   * expire 是秒级时间戳；不少机场压根不返回，全部字段按 0 处理，界面就不显示这条。
   */
  function pickSubInfo(r) {
    if (!r) return null;
    var o = { up: 0, down: 0, total: 0, expire: 0, interval: 0, name: '' };
    String(r.userinfo || '').split(';').forEach(function (kv) {
      var i = kv.indexOf('=');
      if (i < 0) return;
      var k = kv.slice(0, i).trim().toLowerCase();
      var v = Number(kv.slice(i + 1).trim()) || 0;
      if (k === 'upload') o.up = v;
      else if (k === 'download') o.down = v;
      else if (k === 'total') o.total = v;
      else if (k === 'expire') o.expire = v;
    });
    o.interval = Number(r.interval) || 0;
    var d = String(r.disposition || '');
    var m = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(d) || /filename\s*=\s*"?([^";]+)"?/i.exec(d);
    if (m) {
      var raw = m[1].trim().replace(/^["']|["']$/g, '');
      try { o.name = decodeURIComponent(raw); } catch (e) { o.name = raw; }
    }
    return o;
  }

  // 只读导出：测试与排障时能直接喂一段 header 看解析结果
  window.__pickSubInfo = pickSubInfo;

  function fmtDay(sec) {
    if (!sec) return '';
    // 有的机场给毫秒，按 1e12 分界判一下，避免显示成 5 万年以后
    var ms = sec > 1e12 ? sec : sec * 1000;
    var d = new Date(ms);
    if (isNaN(d.getTime())) return '';
    return (d.getMonth() + 1) + '-' + d.getDate();
  }

  function subMetaHtml(s) {
    if (!s || (!s.total && !s.expire && !s.used)) return '';
    var out = '';
    if (s.total > 0) {
      var used = Number(s.used) || 0;
      var pct = Math.max(0, Math.min(100, used / s.total * 100));
      out += '<div class="src-bar"><i style="width:' + pct.toFixed(1) + '%"></i></div>' +
        '<div class="src-meta">已用 ' + fmtBytes(used) + ' / ' + fmtBytes(s.total) +
        (s.expire ? ' · ' + fmtDay(s.expire) + ' 到期' : '') + '</div>';
    } else if (s.used) {
      out += '<div class="src-meta">已用 ' + fmtBytes(s.used) + (s.expire ? ' · ' + fmtDay(s.expire) + ' 到期' : '') + '</div>';
    } else if (s.expire) {
      out += '<div class="src-meta">' + fmtDay(s.expire) + ' 到期</div>';
    }
    return out;
  }

  function addNodes(incoming, sourceUrl) {
    var added = 0;
    var seen = {};
    state.nodes.forEach(function (n) { seen[nodeKey(n)] = true; });
    incoming.forEach(function (n) {
      var key = nodeKey(n);
      if (seen[key]) return;
      seen[key] = true;
      n.id = uid();
      n.status = 'idle';
      n.health = 0;
      if (sourceUrl) n.source = sourceUrl;
      state.nodes.push(n);
      added++;
    });
    return added;
  }

  function parseAndAdd(text, sourceUrl) {
    var r = V2P.parser.parseText(text, { plainType: 'socks5', source: sourceUrl });
    if (!r.nodes.length) {
      var msg = r.errors && r.errors.length ? r.errors[0].error : '没识别出代理';
      toast('解析失败：' + msg, 'err');
      return 0;
    }
    var added = addNodes(r.nodes, sourceUrl);
    save();
    renderAll();
    if (added) toast('已添加 ' + added + ' 个节点（格式：' + r.format + '）', 'ok');
    else toast('这些节点已经在列表里了', 'warn');
    return added;
  }

  async function importFile() {
    var r = await call('file.pick', {});
    if (!r || !r.ok) {
      if (r && r.canceled) return;
      toast('读取失败：' + ((r && r.error) || '未知'), 'err');
      return;
    }
    parseAndAdd(r.text, 'file:' + (r.name || 'import'));
    closeSheets();
  }

  /** 把原生返回的失败原因翻译成人话（4xx/5xx 不是网络问题，别让用户反复重试） */
  function subErrorText(r, fallback) {
    if (!r) return fallback || '拉取失败';
    if (r.kind === 'http') {
      if (r.code === 401 || r.code === 403 || r.code === 404) return '订阅链接无效或已过期（HTTP ' + r.code + '）';
      if (r.code >= 500) return '订阅服务端异常（HTTP ' + r.code + '）';
    }
    if (r.kind === 'timeout') return '拉取超时：订阅站可能被墙，开启代理后再试';
    if (r.kind === 'dns') return '域名解析失败：检查订阅链接或 DNS';
    if (r.kind === 'tls') return 'TLS 握手失败：可能是证书问题或代理干扰';
    return r.error || fallback || '拉取失败';
  }

  /**
   * 拉订阅文本：原生（内核在跑走 mixed 端口）→ 借道已测通节点 → WebView 直连。
   * 返回 { text, why, viaNode }
   */
  async function fetchSubText(url) {
    var text = '';
    var why = '';
    var last = null;
    var viaNode = '';
    var info = null;

    // 1) 原生拉取：WebView 的 fetch 只能直连，被 DNS 污染的订阅站必超时
    try {
      var port = state.proxy && state.proxy.running
        ? (state.proxy.mixedPort || state.settings.mixedPort)
        : 0;
      var r = await call('sub.fetch', { url: url, port: port, timeout: 25000 });
      if (r && r.ok && r.text) { text = r.text; info = pickSubInfo(r); }
      else {
        last = r;
        why = subErrorText(r, '原生拉取失败');
      }
    } catch (e) {
      why = e.message || '原生拉取失败';
    }

    // 2) 借道已测通的节点：订阅站被墙、又没开代理时唯一的自救路径
    //    （用内核给每个节点开的 listener 端口当出口，和桌面版一致）
    if (!text) {
      var cap = (window.V2PConfigGen && V2PConfigGen.MAX_LISTENERS) || 200;
      var usable = state.nodes
        .map(function (n, i) { return { n: n, i: i }; })
        .filter(function (x) { return x.n.status === 'ok' && x.i < cap; })
        .sort(function (a, b) { return (a.n.latency || 1e9) - (b.n.latency || 1e9); })
        .slice(0, 3);

      if (usable.length) {
        if (await ensureCore()) {
          for (var k = 0; k < usable.length; k += 1) {
            var pr = nodePort(usable[k].i);
            // eslint-disable-next-line no-await-in-loop
            var r2 = await call('sub.fetch', { url: url, port: pr, timeout: 25000 });
            if (r2 && r2.ok && r2.text) {
              text = r2.text;
              viaNode = usable[k].n.name || usable[k].n.server;
              info = pickSubInfo(r2);
              break;
            }
            last = r2 || last;
          }
          if (!text) why = subErrorText(last, why);
        }
      }
    }

    // 3) 回退 WebView fetch（桌面预览、或原生通道不可用时）
    if (!text) {
      try {
        var res = await fetch(url, { headers: { Accept: '*/*' } });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        text = await res.text();
      } catch (e) {
        return { text: '', why: why || e.message, viaNode: '', info: null };
      }
    }

    return { text: text, why: '', viaNode: viaNode, info: info };
  }

  async function importSubscription(url) {
    if (!/^https?:\/\//i.test(url)) return toast('请输入 http(s) 开头的订阅地址', 'err');
    toast('正在拉取订阅…');

    var got = await fetchSubText(url);
    if (!got.text) {
      toast('订阅拉取失败：' + (got.why || '未知原因'), 'err', 6000);
      return;
    }

    // 只有「解析」失败才叫解析失败。后面记录订阅源 / 刷新界面出错，
    // 不能混成一句「订阅解析失败」——1.2.1 就是这样把 #empty 的 DOM 异常
    // 伪装成订阅坏了，害用户反复重导。
    var added = 0;
    try {
      added = parseAndAdd(got.text, url);
    } catch (e) {
      return toast('订阅内容解析失败：' + e.message, 'err', 5000);
    }
    try {
      if (added > 0) {
        var host = '';
        try { host = new URL(url).hostname; } catch (e) {}
        var exist = state.sources.filter(function (s) { return s.url === url; })[0];
        var rec = exist;
        if (exist) {
          exist.count = added;
          exist.lastSync = Date.now();
          exist.error = '';
        } else {
          rec = { id: uid(), url: url, group: host, count: added, lastSync: Date.now(), error: '' };
          state.sources.push(rec);
        }
        applySubInfo(rec, got.info);
        save();
        renderSources();
      }
      closeSheets();
      if (got.viaNode) toast('已通过节点「' + got.viaNode + '」拉取订阅', 'ok', 4000);
    } catch (e) {
      toast('订阅已导入 ' + added + ' 个节点，但界面刷新出错：' + e.message, 'warn', 6000);
    }
  }

  /** 订阅源列表 + 一键更新（安卓之前没有刷新订阅的入口，订阅过期只能删了重导） */
  function renderSources() {
    var box = $('#sourceList');
    if (!box) return;
    if (!state.sources.length) {
      box.innerHTML = '<div class="hint">还没有订阅源；导入订阅后会自动记录，可在这里一键更新</div>';
      return;
    }
    box.innerHTML = state.sources
      .map(function (s) {
        var when = s.lastSync ? new Date(s.lastSync).toLocaleString('zh-CN', { hour12: false }) : '未更新';
        var err = s.error ? '<div class="src-err">' + esc(s.error) + '</div>' : '';
        var meta = subMetaHtml(s);
        // 机场会在 profile-update-interval 里给建议间隔；本地没设定时更新才提示，
        // 否则两句话打架（"建议 12h 更新"和"定时更新：关闭"同时出现）
        var tip = '';
        if (s.interval && !Number(state.settings.syncInterval)) {
          tip = ' · 机场建议 ' + s.interval + 'h 更新';
        }
        return (
          '<div class="src-row">' +
          '<div class="src-main"><b>' + esc(s.group || '订阅') + '</b>' +
          '<span>' + (s.count || 0) + ' 个 · ' + when + tip + '</span>' + meta + err + '</div>' +
          '<div class="src-actions">' +
          '<button class="mini" data-src-update="' + s.id + '">更新</button>' +
          '<button class="mini" data-src-del="' + s.id + '">删除</button>' +
          '</div></div>'
        );
      })
      .join('');
  }

  /** 单源更新：拉取 → 解析 → 合并，返回 { ok, added, removed, viaNode } */
  async function syncSource(src) {
    var got = await fetchSubText(src.url);
    if (!got.text) {
      src.error = got.why || '拉取失败';
      return { ok: false, added: 0, removed: 0 };
    }
    var parsed = null;
    try {
      parsed = V2P.parser.parseText(got.text, { plainType: 'socks5', source: src.url });
    } catch (e) {
      src.error = e.message;
      return { ok: false, added: 0, removed: 0 };
    }
    if (!parsed || !parsed.nodes.length) {
      src.error = '未解析到节点';
      return { ok: false, added: 0, removed: 0 };
    }

    // 差异口径：本次订阅给出的 key 集合 vs 更新前该源已入库的 key 集合。
    // 只统计「订阅里已经没有了」的条数，不动列表——旧节点可能已经被测过、
    // 甚至正在当出口，自动删掉风险更大。
    var before = {};
    state.nodes.forEach(function (n) { if (n.source === src.url) before[nodeKey(n)] = true; });
    var now = {};
    parsed.nodes.forEach(function (n) { now[nodeKey(n)] = true; });
    var removed = Object.keys(before).filter(function (k) { return !now[k]; }).length;

    var added = addNodes(parsed.nodes, src.url);
    src.count = Object.keys(now).length;
    src.lastSync = Date.now();
    src.error = '';
    applySubInfo(src, got.info);
    return { ok: true, added: added, removed: removed, viaNode: got.viaNode };
  }

  /** 把 header 里的流量/到期/更新间隔写回订阅记录 */
  function applySubInfo(src, info) {
    if (!info || !src) return;
    if (info.total > 0) src.total = info.total;
    if (info.up || info.down) src.used = (info.up || 0) + (info.down || 0);
    if (info.expire > 0) src.expire = info.expire;
    if (info.interval > 0) src.interval = info.interval;
    if (info.name) src.group = info.name;
  }

  async function syncOneSource(id) {
    if (state.testing) return toast('体检进行中，稍后再更新订阅', 'err');
    var src = state.sources.filter(function (s) { return s.id === id; })[0];
    if (!src) return;
    toast('正在更新订阅…');
    var r = await syncSource(src);
    save();
    renderAll();
    renderSources();
    if (!r.ok) return toast('更新失败：' + (src.error || '未知'), 'err', 5000);
    var one = '已更新：新增 ' + r.added + ' 个';
    if (r.removed) one += '，订阅里少了 ' + r.removed + ' 个（列表保留）';
    if (r.viaNode) one += '（经节点「' + r.viaNode + '」）';
    toast(one, 'ok', 4500);
  }

  var syncTimer = null;
  function startSyncTimer() {
    if (syncTimer) { clearInterval(syncTimer); syncTimer = null; }
    var mins = Number(state.settings.syncInterval) || 0;
    if (!mins) return;
    syncTimer = setInterval(function () {
      if (!state.sources.length || state.testing) return;
      syncAllSources();
    }, Math.max(5, mins) * 60000);
  }

  async function syncAllSources() {
    if (state.testing) return toast('体检进行中，稍后再更新订阅', 'err');
    if (!state.sources.length) return toast('还没有订阅源', 'err');

    var added = 0;
    var removed = 0;
    var failed = 0;
    var viaCount = 0;
    for (var i = 0; i < state.sources.length; i += 1) {
      var src = state.sources[i];
      toast('更新订阅 ' + (i + 1) + '/' + state.sources.length + '…', '', 1500);
      // eslint-disable-next-line no-await-in-loop
      var r = await syncSource(src);
      if (!r.ok) failed += 1;
      else {
        added += r.added;
        removed += r.removed || 0;
        if (r.viaNode) viaCount += 1;
      }
    }

    save();
    renderAll();
    renderSources();
    var msg = '订阅更新完成：新增 ' + added + ' 个';
    if (removed) msg += '，订阅里少了 ' + removed + ' 个（列表保留）';
    if (failed) msg += '，' + failed + ' 个失败';
    if (viaCount) msg += '（' + viaCount + ' 个经节点拉取）';
    toast(msg, failed ? 'warn' : 'ok', 5000);
  }

  /* ================= 内核运行监控（日志 / 实时连接 / 流量） ================= */

  /**
   * 数据由原生侧 CoreApi.kt 代连 mihomo 控制接口后推过来：
   *   logs    {"type":"info","payload":"[TCP] 1.2.3.4:5 --> a.com:80 match Domains using PROXY"}
   *   traffic {"up":91,"down":942,"upTotal":184,"downTotal":942}
   *   conns   {"downloadTotal":..,"uploadTotal":..,"memory":..,"connections":[...]}
   * 页面源是 https，前端自己连 ws://127.0.0.1:9090 会被混合内容策略拦，所以必须走原生。
   */
  var mon = {
    logs: [],
    conns: null,
    traffic: { up: 0, down: 0, upTotal: 0, downTotal: 0 },
    level: 'info',
    query: '',
    watching: {},
    down: false
  };

  var LOG_KEEP = 800;     // 内存里保留多少条
  var LOG_DOM_MAX = 300;  // 界面上最多留多少行，再多就删最老的（上千行 DOM 会拖死 WebView）

  function ctlPort() {
    return Number(state.proxy && state.proxy.ctlPort) || 9090;
  }

  function coreRunning() {
    return !!(state.proxy && state.proxy.running);
  }

  function fmtBytes(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
    return (n / 1073741824).toFixed(2) + ' GB';
  }

  function fmtRate(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + ' B/s';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB/s';
    return (n / 1048576).toFixed(2) + ' MB/s';
  }

  function logHit(it) {
    if (!mon.query) return true;
    return it.payload.toLowerCase().indexOf(mon.query) >= 0 || it.type.indexOf(mon.query) >= 0;
  }

  function logRowNode(it) {
    var d = document.createElement('div');
    var cls = it.type === 'error' ? 'lv-error'
      : it.type === 'warning' ? 'lv-warn'
      : it.type === 'debug' ? 'lv-debug' : 'lv-info';
    d.className = 'log-row ' + cls;
    d.textContent = it.payload;
    return d;
  }

  function renderLogsAll() {
    var box = $('#logList');
    if (!box) return;
    box.innerHTML = '';
    var shown = mon.logs.filter(logHit).slice(-LOG_DOM_MAX);
    if (!shown.length) {
      box.innerHTML = '<div class="hint">还没有日志。开着代理时，这里会实时显示每条流量的走向。</div>';
      return;
    }
    var frag = document.createDocumentFragment();
    shown.forEach(function (it) { frag.appendChild(logRowNode(it)); });
    box.appendChild(frag);
    box.scrollTop = box.scrollHeight;
  }

  function pushLog(raw) {
    var it = { t: Date.now(), type: String(raw.type || 'info'), payload: String(raw.payload || '') };
    mon.logs.push(it);
    if (mon.logs.length > LOG_KEEP) mon.logs.shift();

    var box = $('#logList');
    if (!box || $('#sheetLog').hidden) return;
    if (!logHit(it)) return;
    // 强制显示提示行的占位先清掉，否则第一行日志会接在提示后面
    var hint = box.querySelector('.hint');
    if (hint) box.innerHTML = '';
    var nearBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 48;
    box.appendChild(logRowNode(it));
    while (box.childElementCount > LOG_DOM_MAX) box.removeChild(box.firstElementChild);
    if (nearBottom) box.scrollTop = box.scrollHeight;
  }

  function connRow(c) {
    var m = c.metadata || {};
    var host = m.host || m.sniffHost || '';
    if (!host) host = (m.destinationIP || '—') + (m.destinationPort ? ':' + m.destinationPort : '');
    var rule = c.rule ? (c.rule + (c.rulePayload ? ' ' + c.rulePayload : '')) : '—';
    var chain = (c.chains || []).filter(function (x) { return !!x; }).join(' → ') || '—';
    var size = fmtBytes((Number(c.download) || 0) + (Number(c.upload) || 0));
    return (
      '<div class="conn-row" data-conn="' + esc(c.id || '') + '">' +
      '<div class="conn-main"><b>' + esc(host) + '</b><span>' + esc(rule) + '</span></div>' +
      '<div class="conn-side"><b>' + size + '</b><span>' + esc(chain) + '</span></div>' +
      '</div>'
    );
  }

  /** 只刷新顶部那行摘要。traffic 每秒一帧，没必要为它重建整张连接列表 */
  function renderConnSum() {
    var sum = $('#connSum');
    if (!sum) return;
    var d = mon.conns || {};
    var n = (d.connections || []).length;
    sum.textContent = coreRunning()
      ? (n + ' 条 · ↓' + fmtRate(mon.traffic.down) + ' ↑' + fmtRate(mon.traffic.up) +
         ' · 累计 ↓' + fmtBytes(d.downloadTotal) + ' ↑' + fmtBytes(d.uploadTotal))
      : '内核未运行';
  }

  function renderConns() {
    var box = $('#connList');
    if (!box) return;
    var d = mon.conns || {};
    var list = (d.connections || []).slice();
    renderConnSum();
    // 连接多的直接按流量降序，最占带宽的排前面
    list.sort(function (a, b) {
      return ((Number(b.download) || 0) + (Number(b.upload) || 0)) -
             ((Number(a.download) || 0) + (Number(a.upload) || 0));
    });
    var show = list.slice(0, 150);
    box.innerHTML = show.length
      ? show.map(connRow).join('')
      : '<div class="hint">暂无活动连接。手机上打开一个网页就会出现在这里。</div>';
  }

  /** 原生侧推上来的入口 */
  window.__coreEvent = function (type, raw) {
    var d;
    try { d = JSON.parse(raw); } catch (e) { return; }
    if (d && d.__down) {
      if (!mon.down) {
        mon.down = true;
        toast('内核控制接口连不上，监控已停（重启代理后再试）', 'warn', 5000);
      }
      return;
    }
    mon.down = false;
    if (type === 'logs') return pushLog(d);
    if (type === 'traffic') {
      mon.traffic = {
        up: Number(d.up) || 0,
        down: Number(d.down) || 0,
        upTotal: Number(d.upTotal) || 0,
        downTotal: Number(d.downTotal) || 0
      };
      renderConnSum();
      return;
    }
    if (type === 'conns') {
      mon.conns = d;
      renderConns();
    }
  };

  function setWatch(type, on) {
    on = !!on;
    if (!!mon.watching[type] === on) return;
    mon.watching[type] = on;
    if (on && !coreRunning()) { mon.watching[type] = false; return; }
    var m = on ? 'core.watch' : 'core.unwatch';
    var args = on ? { type: type, port: ctlPort(), level: mon.level } : { type: type };
    Promise.resolve(call(m, args)).catch(function () {});
  }

  /** 面板一开就订阅、一关就退订，别让 WS 在后台空跑 */
  function syncMon() {
    var logSheet = $('#sheetLog');
    var connSheet = $('#sheetConns');
    var logOpen = !!(logSheet && !logSheet.hidden);
    var connOpen = !!(connSheet && !connSheet.hidden);
    setWatch('logs', logOpen);
    setWatch('conns', connOpen);
    setWatch('traffic', logOpen || connOpen);
  }

  function openMonLog() {
    if (!coreRunning()) return toast('先开启代理，内核跑起来才有日志', 'err', 4000);
    openSheet('sheetLog');
    renderLogsAll();
  }

  function openMonConns() {
    if (!coreRunning()) return toast('先开启代理，内核跑起来才有连接', 'err', 4000);
    openSheet('sheetConns');
    renderConns();
  }

  if ($('#btnOpenLog')) $('#btnOpenLog').addEventListener('click', openMonLog);
  if ($('#btnOpenConns')) $('#btnOpenConns').addEventListener('click', openMonConns);

  if ($('#logLevel')) {
    $('#logLevel').addEventListener('change', function () {
      mon.level = this.value || 'info';
      // 换级别要重连（级别是 WS 的查询参数，服务端过滤，不是前端筛）
      if (mon.watching.logs) {
        mon.watching.logs = false;
        setWatch('logs', true);
      }
      toast('日志级别已切到 ' + mon.level, 'ok', 2500);
    });
  }

  if ($('#logSearch')) {
    $('#logSearch').addEventListener('input', function () {
      mon.query = (this.value || '').trim().toLowerCase();
      renderLogsAll();
    });
  }

  if ($('#btnLogClear')) {
    $('#btnLogClear').addEventListener('click', function () {
      mon.logs = [];
      renderLogsAll();
    });
  }

  // 点某条连接 = 断开它（mihomo 支持 DELETE /connections/{id}）
  if ($('#connList')) {
    $('#connList').addEventListener('click', async function (e) {
      var row = e.target.closest('[data-conn]');
      if (!row) return;
      var id = row.dataset.conn;
      if (!id) return;
      var r = await call('core.close', { port: ctlPort(), id: id });
      toast(r && r.ok ? '已断开这条连接' : '断开失败：' + ((r && r.error) || '未知'), r && r.ok ? 'ok' : 'err');
      if (r && r.ok) row.remove();
    });
  }

  /* ================= 体检 ================= */

  function nodePort(index) {
    return (Number(state.settings.listenerBase) || 20000) + index;
  }

  function coreSignature() {
    // 节点集合变化才需要重启内核（与配置里的节点上限保持一致）
    var cap = (window.V2PConfigGen && V2PConfigGen.MAX_PROXIES) || 400;
    return state.nodes.slice(0, cap).map(function (n) {
      return n.type + ':' + n.server + ':' + n.port;
    }).join(',') + '|' + state.settings.routeMode + '|' + state.settings.mixedPort +
      '|' + (state.settings.forceProxyDomains || []).join(',');
  }

  /** 等内核真正就绪：1.0.4 起启动改在服务线程里做，core.start 返回时进程还没起来 */
  async function waitCoreReady(timeoutMs) {
    var deadline = Date.now() + (timeoutMs || 20000);
    while (Date.now() < deadline) {
      var st = await call('core.status', {}, 5000);
      if (st && st.running) {
        state.proxy = st;
        renderProxyPill();
        return true;
      }
      await new Promise(function (r) { setTimeout(r, 300); });
    }
    return false;
  }

  /**
   * 内核刚起来时端口就绪顺序是：9090 控制器 → mixed/listener 绑定 → 规则集(2MB cn-domain)加载。
   * waitCoreReady 只看进程活着，探针这时打过去会拿到 502（内核自己拨号失败），
   * 单节点只采样一次，撞上就直接判「节点失效」——用户最常看到的就是这个假 502。
   * 这里先用第一个节点端口打一次真实请求把 listener 焐热，失败就短线重试几次。
   */
  async function warmListeners() {
    if (!state.nodes.length) return true;
    var port = nodePort(0);
    var urls = state.settings.latencyUrls || [];
    // 用户把测速地址清空时不能传 [undefined]（会变成字面量 "null" 去请求）
    var url = urls[0] || 'http://cp.cloudflare.com/generate_204';
    // 硬上限 4s：节点本身不通时 probe 会等满 timeout，
    // 不能让「预热」把每次体检的开局拖成几十秒
    var deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      var pr = await call('probe', { port: port, urls: [url], timeout: 2500, samples: 1 });
      if (pr && pr.ok) return true;
      await new Promise(function (r) { setTimeout(r, 250); });
    }
    return false;
  }

  async function ensureCore() {
    var sig = coreSignature();
    var st = await call('core.status', {});
    if (st && st.running && state.coreSig === sig) return true;

    if (!state.nodes.length) {
      toast('没有节点可测', 'err');
      return false;
    }

    var built;
    try {
      built = V2PConfigGen.buildMihomoConfig({
        nodes: state.nodes,
        routeMode: state.settings.routeMode,
        mixedPort: state.settings.mixedPort,
        ctlPort: state.settings.ctlPort,
        listenerBase: state.settings.listenerBase,
        forceProxyDomains: state.settings.forceProxyDomains || []
      });
    } catch (e) {
      toast('配置生成失败：' + e.message, 'err');
      return false;
    }

    var r = await call('core.start', {
      config: built.yaml,
      mixedPort: state.settings.mixedPort,
      ctlPort: state.settings.ctlPort,
      routeMode: state.settings.routeMode,
      nodeCount: built.used || state.nodes.length
    });
    if (!r || !r.ok) {
      toast('内核启动失败：' + ((r && r.error) || '未知'), 'err', 6000);
      return false;
    }
    // 必须等内核监听端口就绪，否则紧接着的测速会全部连不上、被判成失败
    var ready = await waitCoreReady(20000);
    if (!ready) {
      toast('内核启动超时：请检查是否被系统限制后台运行', 'err', 6000);
      return false;
    }
    // 节点超过配置上限时说明一次，避免用户以为「后面的节点也能用」
    if (built.truncated && !state.truncTipShown) {
      state.truncTipShown = true;
      toast('节点共 ' + built.total + ' 个，内核配置只取前 ' + built.used + ' 个（可「设为默认出口」把常用节点前移）', 'warn', 6000);
    }
    // 新起的内核：等 listener 真正通一次再开跑，避免开局那几秒的 502 被当成节点失败
    await warmListeners();
    state.coreSig = sig;
    return true;
  }

  /** 规则变更后重开代理：内核一旦起来就按旧规则跑，必须 stop → start 才生效 */
  function restartCoreSoon() {
    (async function () {
      try {
        var st = await call('core.status', {}, 8000);
        if (!st || !st.running) return; // 没在跑：下次开局自然用新配置
        var useVpn = !!(st.vpnRunning || (state.proxy && state.proxy.vpnRunning));
        await call('core.stop', {}, 10000);
        await startProxy(useVpn);
        toast('已按新规则重开，自定义站点立即生效', 'ok', 3000);
      } catch (e) {
        toast('重开失败：' + e.message + '，请手动关闭再开启代理', 'err', 6000);
      }
    })();
  }

  function setProgress(done, total, text) {
    var p = $('#progress');
    p.hidden = false;
    $('#progressBar').style.width = total ? Math.round((done / total) * 100) + '%' : '0%';
    $('#progressText').textContent = text || (done + ' / ' + total);
  }

  async function testOne(n, index, deep) {
    var port = nodePort(index);

    var probeArgs = {
      port: port,
      urls: state.settings.latencyUrls,
      timeout: state.settings.latencyTimeout,
      samples: 2
    };
    var pr = await call('probe', probeArgs);

    // 502/504 是内核侧的瞬时错误（listener 刚换配置、出站还没接上），不是节点挂了。
    // 只重试这一种，连接超时/拒绝不重试，否则节点多时整体耗时翻倍。
    if (pr && !pr.ok && /HTTP 50[24]/.test(pr.error || '')) {
      await new Promise(function (r) { setTimeout(r, 600); });
      pr = await call('probe', probeArgs);
    }

    if (!pr || !pr.ok) {
      n.status = 'fail';
      n.error = (pr && pr.error) || '连接失败';
      // 502/504 是内核自己回的：说明代理进程活着，是它连不到上游节点
      if (n.error === 'HTTP 502' || n.error === 'HTTP 504') {
        n.error = 'HTTP ' + n.error.slice(5) + '（内核连不到该节点：节点失效 / 被墙 / 参数不符）';
      }
      n.latency = 0;
      n.jitter = 0;
      n.health = 0;
      return;
    }

    n.status = 'ok';
    n.error = '';
    n.latency = pr.ms;
    n.jitter = pr.jitter;

    if (!deep) {
      n.health = healthOf(n);
      return;
    }

    // 出口 IP + 归属地
    var ex = await call('exit', { port: port, timeout: 8000 });
    if (ex && ex.ok) {
      n.ip = ex.ip;
      n.country = ex.country;
      n.countryCode = ex.countryCode;
      n.city = ex.city;
      n.isp = ex.isp;
      n.asn = ex.asn;

      // DNSBL 只对拿到的 IP 查一次
      var d = await call('dnsbl', { ip: ex.ip, timeout: 5000 });
      if (d && d.ok) n.dnsbl = d.listed ? 'listed' : 'clean';
    }

    // 速度
    var sp = await call('speed', {
      port: port,
      url: state.settings.speedUrl,
      bytes: state.settings.speedBytes,
      timeout: 15000
    });
    if (sp && sp.ok) n.speed = sp.mbps;

    n.health = healthOf(n);

    // 留最近 20 次：判断节点是一直这么慢还是这次抽风
    n.history = (Array.isArray(n.history) ? n.history : [])
      .concat([{ t: Date.now(), latency: n.latency, speed: n.speed == null ? null : n.speed }])
      .slice(-20);
  }

  async function runTest(mode) {
    if (state.testing) return;
    if (!state.nodes.length) return toast('请先导入节点', 'err');

    var cap = (window.V2PConfigGen && V2PConfigGen.MAX_LISTENERS) || 200;
    var targets = state.nodes.slice(0, cap);
    if (mode === 'failed') {
      targets = state.nodes.filter(function (n) { return n.status === 'fail'; }).slice(0, cap);
      if (!targets.length) return toast('没有失败的节点', 'err');
    } else if (mode === 'latency') {
      targets = state.nodes.slice(0, cap);
    }

    state.testing = true;
    state.aborted = false;
    // 检测期间按钮变成「停止」：节点多、节点又不通时单轮可能要好几分钟，
    // 之前按钮直接 disabled，用户只能干等，体感就是「卡死」
    $('#btnTest').classList.add('testing');
    $('#btnTestText').textContent = '停止';
    setProgress(0, targets.length, '正在启动内核…');

    var ok = await ensureCore();
    if (!ok) {
      state.testing = false;
      $('#btnTest').classList.remove('testing');
      $('#btnTestText').textContent = '全面体检';
      $('#progress').hidden = true;
      return;
    }

    var deep = mode !== 'latency';
    var conc = clamp(Number(state.settings.concurrency) || 6, 1, 16);
    var cursor = 0;
    var done = 0;

    // 目标节点在完整列表里的下标决定端口
    var indexMap = {};
    state.nodes.forEach(function (n, i) { indexMap[n.id] = i; });

    async function worker() {
      while (!state.aborted) {
        var i = cursor++;
        if (i >= targets.length) return;
        var n = targets[i];
        n.status = 'testing';
        updateCard(n);
        try {
          await testOne(n, indexMap[n.id], deep);
        } catch (e) {
          n.status = 'fail';
          n.error = e.message;
          n.health = 0;
        }
        done++;
        // 只替换这一张卡片：整体重建在节点多时会把主线程按住不放
        updateCard(n);
        if (done % 3 === 0 || done === targets.length) {
          setProgress(done, targets.length, done + ' / ' + targets.length);
          renderStats();
        }
      }
    }

    var workers = [];
    for (var w = 0; w < conc; w++) workers.push(worker());
    await Promise.all(workers);

    state.testing = false;
    $('#btnTest').classList.remove('testing');
    $('#btnTestText').textContent = '全面体检';
    $('#progress').hidden = true;
    applyAutoSort();
    save();
    renderAll();

    var okCount = targets.filter(function (n) { return n.status === 'ok'; }).length;
    toast(state.aborted ? '已停止' : '体检完成：' + okCount + ' / ' + targets.length + ' 可用',
      okCount ? 'ok' : 'warn', 3500);
  }

  /* ================= 代理 ================= */

  async function startProxy(useVpn) {
    if (!state.nodes.length) return toast('请先导入节点', 'err');

    var built;
    try {
      built = V2PConfigGen.buildMihomoConfig({
        nodes: state.nodes,
        routeMode: state.settings.routeMode,
        mixedPort: state.settings.mixedPort,
        ctlPort: state.settings.ctlPort,
        listenerBase: state.settings.listenerBase,
        forceProxyDomains: state.settings.forceProxyDomains || [],
        // VPN 模式要生成 tun 段（含 dns-hijack），fd 由原生侧运行时注入
        enableTun: !!useVpn,
        // 私网/局域网地址直连，避免打印机、NAS、路由器管理页被塞进节点
        lanBypass: state.settings.vpnLanBypass !== false
      });
    } catch (e) {
      return toast('配置生成失败：' + e.message, 'err');
    }

    var payload = {
      config: built.yaml,
      mixedPort: state.settings.mixedPort,
      ctlPort: state.settings.ctlPort,
      routeMode: state.settings.routeMode,
      nodeCount: state.nodes.length,
      // A1：VPN 参数与分应用策略（本地代理模式会忽略这些字段）
      mtu: state.settings.vpnMtu || 1500,
      ipv6: !!state.settings.vpnIpv6,
      pkgMode: state.settings.vpnPkgMode || 'all',
      pkgs: (state.settings.vpnPkgs || []).slice()
    };

    var r = await call(useVpn ? 'vpn.start' : 'core.start', payload);
    if (!r || !r.ok) return toast('启动失败：' + ((r && r.error) || '未知'), 'err', 6000);

    state.coreSig = coreSignature();
    toast(useVpn ? 'VPN 已启动' : '代理已启动，端口 ' + state.settings.mixedPort, 'ok');

    if (!useVpn) {
      // 提示用户怎么让全机走代理
      setTimeout(function () {
        toast('如需全机生效：复制 127.0.0.1:' + state.settings.mixedPort + '，到 Wi-Fi 设置里填代理', 'warn', 6000);
      }, 1200);
    }
    setTimeout(refreshStatus, 800);
  }

  async function stopProxy() {
    var r = await call('core.stop', {});
    if (!r || !r.ok) toast('停止失败', 'err');
    else toast('代理已关闭', 'ok');
    setTimeout(refreshStatus, 600);
  }

  var statusBusy = false;

  async function refreshStatus() {
    // 上一次还没回包就跳过这一轮，避免原生线程池被长任务占满时任务越堆越多
    if (statusBusy) return;
    statusBusy = true;
    try {
      var st = await call('core.status', {}, 8000);
      if (st && st.ok !== false) {
        state.proxy = st;
        renderProxyPill();
      }
    } finally {
      statusBusy = false;
    }
  }

  /* ================= 导出 ================= */

  /** 节点 → sing-box outbound（只覆盖常见协议，其它跳过） */
  function toSingBoxOutbound(n) {
    var c = n.conf || {};
    var base = { tag: n.name || (n.server + ':' + n.port), server: n.server, server_port: Number(n.port) };
    function tls() {
      var t = { enabled: true, server_name: c.servername || c.sni || undefined, insecure: !!c['skip-cert-verify'] };
      if (c['client-fingerprint']) t.utls = { enabled: true, fingerprint: c['client-fingerprint'] };
      var re = c['reality-opts'];
      if (re && re['public-key']) t.reality = { enabled: true, public_key: re['public-key'], short_id: re['short-id'] || '' };
      return t;
    }
    function transport() {
      var net = c.network || 'tcp';
      if (net === 'ws') {
        var ws = c['ws-opts'] || {};
        return { type: 'ws', path: ws.path || '/', headers: ws.headers && ws.headers.Host ? { Host: ws.headers.Host } : undefined };
      }
      if (net === 'grpc') {
        var g = c['grpc-opts'] || {};
        return { type: 'grpc', service_name: g['grpc-service-name'] || '' };
      }
      return null;
    }

    var o;
    if (n.type === 'vmess') {
      o = Object.assign({ type: 'vmess' }, base, { uuid: c.uuid, security: c.cipher || 'auto', alter_id: Number(c.alterId || 0) });
      if (c.tls) o.tls = tls();
      var t1 = transport(); if (t1) o.transport = t1;
      return o;
    }
    if (n.type === 'vless') {
      o = Object.assign({ type: 'vless' }, base, { uuid: c.uuid });
      if (c.flow) o.flow = c.flow;
      if (c.tls) o.tls = tls();
      var t2 = transport(); if (t2) o.transport = t2;
      return o;
    }
    if (n.type === 'trojan') {
      o = Object.assign({ type: 'trojan' }, base, { password: c.password, tls: tls() });
      var t3 = transport(); if (t3) o.transport = t3;
      return o;
    }
    if (n.type === 'ss') return Object.assign({ type: 'shadowsocks' }, base, { method: c.cipher, password: c.password });
    if (n.type === 'hysteria2') {
      o = Object.assign({ type: 'hysteria2' }, base, { password: c.password || c.auth || '', tls: tls() });
      if (c.obfs) o.obfs = { type: c.obfs, password: c['obfs-password'] || '' };
      return o;
    }
    if (n.type === 'tuic') return Object.assign({ type: 'tuic' }, base, { uuid: c.uuid, password: c.password, tls: tls() });
    if (n.type === 'socks5') return Object.assign({ type: 'socks' }, base, { version: '5', username: c.username || undefined, password: c.password || undefined });
    if (n.type === 'http') return Object.assign({ type: 'http' }, base, { username: c.username || undefined, password: c.password || undefined });
    return null;
  }

  function buildSingBoxConfig(list) {
    var outbounds = [];
    list.forEach(function (n) {
      var o = toSingBoxOutbound(n);
      if (!o) return;
      var tag = o.tag, i = 2;
      while (outbounds.some(function (x) { return x.tag === tag; })) { tag = o.tag + ' (' + i + ')'; i += 1; }
      o.tag = tag;
      outbounds.push(o);
    });
    var tags = outbounds.map(function (o) { return o.tag; });
    return {
      log: { level: 'info', timestamp: true },
      inbounds: [{ type: 'mixed', tag: 'mixed-in', listen: '127.0.0.1', listen_port: 7890 }],
      outbounds: [{ type: 'selector', tag: 'proxy', outbounds: tags.length ? tags : ['direct'], default: tags[0] || 'direct' }]
        .concat(outbounds)
        .concat([{ type: 'direct', tag: 'direct' }]),
      route: { rules: [], final: 'proxy' },
    };
  }

  function buildExport(kind, list) {
    list = list || sortedNodes();
    if (!list.length) list = state.nodes;
    if (!list.length) {
      toast('没有可导出的节点', 'err');
      return null;
    }

    if (kind === 'singbox') {
      var sb = buildSingBoxConfig(list);
      var okCount = sb.outbounds.length - 2;
      if (!okCount) { toast('这些节点类型暂不支持导出为 sing-box', 'err'); return null; }
      return { name: 'v2ptools-singbox.json', content: JSON.stringify(sb, null, 2), count: okCount };
    }
    if (kind === 'clash') {
      var built = V2P.clash.buildClashYaml(list, {});
      return { name: 'v2ptools-clash.yaml', content: built.text, count: built.count };
    }
    if (kind === 'json') {
      var arr = list.map(function (n) {
        return {
          name: n.name, type: n.type, server: n.server, port: n.port,
          status: n.status, latency: n.latency, jitter: n.jitter, speed: n.speed,
          ip: n.ip, country: n.country, city: n.city, isp: n.isp, asn: n.asn,
          health: n.health, dnsbl: n.dnsbl, raw: n.raw
        };
      });
      return { name: 'v2ptools-nodes.json', content: JSON.stringify(arr, null, 2), count: arr.length };
    }
    if (kind === 'txt') {
      var lines = list.map(function (n) {
        return n.raw || (n.type + '://' + n.server + ':' + n.port);
      });
      return { name: 'v2ptools-links.txt', content: lines.join('\n'), count: lines.length };
    }

    // CSV
    var head = ['名称', '协议', '服务器', '端口', '状态', '延迟(ms)', '抖动(ms)', '速度(Mbps)', '出口IP', '国家', '城市', 'ISP', 'ASN', '健康度', 'DNSBL'];
    var rows = list.map(function (n) {
      return [n.name, n.type, n.server, n.port, n.status, n.latency || '', n.jitter || '', n.speed || '',
        n.ip || '', n.country || '', n.city || '', n.isp || '', n.asn || '', n.health || '', n.dnsbl || ''];
    });
    var csv = [head].concat(rows).map(function (r) {
      return r.map(function (c) {
        var s = String(c == null ? '' : c);
        return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
      }).join(',');
    }).join('\n');
    return { name: 'v2ptools-nodes.csv', content: '\ufeff' + csv, count: list.length };
  }

  async function exportAs(kind) {
    var all = sortedNodes();
    if (!all.length) return toast('没有可导出的节点', 'err');

    var list = all;
    // 上千节点时 YAML/JSON 序列化是同步的，会按住主线程；先给反馈并设上限
    if (all.length > 3000) {
      if (!confirm('共 ' + all.length + ' 个节点，导出会比较慢。只导出前 3000 个？')) return;
      list = all.slice(0, 3000);
    }

    toast('正在生成 ' + String(kind).toUpperCase() + '…', '', 2000);
    // 让提示先渲染出来，再做同步序列化
    await new Promise(function (r) { setTimeout(r, 40); });

    var e = buildExport(kind, list);
    if (!e) return;
    var r = await call('file.save', { name: e.name, content: e.content }, 120000);
    if (r && r.ok) toast('已导出 ' + e.count + ' 个节点', 'ok');
    else if (r && !r.canceled) toast('导出失败：' + ((r && r.error) || ''), 'err');
  }

  /* ================= A1：VPN 设置 ================= */

  var APP_RENDER_LIMIT = 80;

  function vpnCfg() {
    return {
      mode: state.settings.vpnMode || 'vpn',
      mtu: state.settings.vpnMtu || 1500,
      ipv6: !!state.settings.vpnIpv6,
      lan: state.settings.vpnLanBypass !== false,
      pkgMode: state.settings.vpnPkgMode || 'all',
      pkgs: state.settings.vpnPkgs || []
    };
  }

  function renderVpnPanel() {
    var c = vpnCfg();

    $$('#pkgModeSeg button').forEach(function (b) {
      b.classList.toggle('active', b.dataset.pmode === c.pkgMode);
    });

    var mtu = $('#inpMtu');
    if (mtu) mtu.value = c.mtu;
    var v6 = $('#chkIpv6');
    if (v6) v6.checked = c.ipv6;
    var lan = $('#chkLanBypass');
    if (lan) lan.checked = c.lan;

    var hint = $('#pkgHint');
    if (hint) {
      hint.textContent = c.pkgMode === 'all'
        ? '所有应用都走 VPN。'
        : c.pkgMode === 'include'
          ? '只有勾选的应用走 VPN，其余直连。已选 ' + c.pkgs.length + ' 个。'
          : '勾选的应用不走 VPN，其余全部走。已排除 ' + c.pkgs.length + ' 个。';
    }

    var list = $('#appList');
    if (list && !state.vpnAppsLoaded) {
      list.innerHTML = '<div class="hint">正在读取应用列表…</div>';
      loadVpnApps();
      return;
    }
    renderAppList();
  }

  async function loadVpnApps() {
    var r = await call('vpn.apps', { system: true }, 15000);
    var list = $('#appList');
    if (r && r.ok && r.apps) {
      state.vpnApps = r.apps;
      state.vpnAppsLoaded = true;
      renderAppList();
    } else if (list) {
      list.innerHTML = '<div class="hint">读取失败：' + esc((r && r.error) || '未知') + '</div>';
    }
  }

  function renderAppList() {
    var list = $('#appList');
    if (!list) return;
    var input = $('#appSearch');
    var q = (input && input.value || '').trim().toLowerCase();
    var sys = !!state.vpnSystem;
    var picked = {};
    (state.settings.vpnPkgs || []).forEach(function (p) { picked[p] = true; });

    var rows = state.vpnApps.filter(function (a) {
      if (a.s === 1 && !sys) return false;
      if (!q) return true;
      return (a.n || '').toLowerCase().indexOf(q) >= 0 || (a.p || '').toLowerCase().indexOf(q) >= 0;
    });

    var shown = rows.slice(0, APP_RENDER_LIMIT);
    var html = shown.map(function (a) {
      return '<label class="approw"><input type="checkbox" data-pkg="' + esc(a.p) + '"' +
        (picked[a.p] ? ' checked' : '') + '>' +
        '<span class="appname">' + esc(a.n) + '</span>' +
        (a.s === 1 ? '<span class="apptag">系统</span>' : '') +
        '<span class="apppkg">' + esc(a.p) + '</span></label>';
    }).join('');

    if (!rows.length) html = '<div class="hint">没有匹配的应用</div>';
    else if (rows.length > APP_RENDER_LIMIT) {
      html += '<div class="hint">只显示前 ' + APP_RENDER_LIMIT + ' 个，输入关键字继续找</div>';
    }
    list.innerHTML = html;

    $$('#appList input[data-pkg]').forEach(function (cb) {
      cb.addEventListener('change', function () {
        togglePkg(cb.dataset.pkg, cb.checked);
      });
    });
  }

  function togglePkg(pkg, on) {
    var arr = (state.settings.vpnPkgs || []).slice();
    var i = arr.indexOf(pkg);
    if (on && i < 0) arr.push(pkg);
    if (!on && i >= 0) arr.splice(i, 1);
    state.settings.vpnPkgs = arr;
    save();
    var c = vpnCfg();
    var hint = $('#pkgHint');
    if (hint) {
      hint.textContent = c.pkgMode === 'include'
        ? '只有勾选的应用走 VPN，其余直连。已选 ' + arr.length + ' 个。'
        : c.pkgMode === 'exclude'
          ? '勾选的应用不走 VPN，其余全部走。已排除 ' + arr.length + ' 个。'
          : '所有应用都走 VPN。';
    }
  }

  $$('#pkgModeSeg button').forEach(function (b) {
    b.addEventListener('click', function () {
      state.settings.vpnPkgMode = b.dataset.pmode;
      save();
      renderVpnPanel();
    });
  });

  if ($('#appSearch')) $('#appSearch').addEventListener('input', renderAppList);

  if ($('#btnSysApps')) {
    $('#btnSysApps').addEventListener('click', function () {
      state.vpnSystem = !state.vpnSystem;
      this.textContent = state.vpnSystem ? '隐藏系统应用' : '显示系统应用';
      renderAppList();
    });
  }

  if ($('#inpMtu')) {
    $('#inpMtu').addEventListener('change', function () {
      var v = parseInt(this.value, 10);
      if (!v || v < 1280) v = 1280;
      if (v > 9000) v = 9000;
      this.value = v;
      state.settings.vpnMtu = v;
      save();
    });
  }

  if ($('#chkIpv6')) {
    $('#chkIpv6').addEventListener('change', function () {
      state.settings.vpnIpv6 = this.checked;
      save();
    });
  }

  if ($('#chkLanBypass')) {
    $('#chkLanBypass').addEventListener('change', function () {
      state.settings.vpnLanBypass = this.checked;
      save();
    });
  }

  if ($('#chkAutoSort')) {
    $('#chkAutoSort').addEventListener('change', function () {
      state.settings.autoSort = this.checked;
      save();
      if (this.checked) {
        applyAutoSort();
        renderAll();
        toast('已按当前排序规则重排', 'ok');
      }
    });
  }

  /* ================= 交互 ================= */

  function openSheet(id) {
    $('#' + id).hidden = false;
    syncMon();
    if (id === 'sheetVpn' && typeof renderVpnPanel === 'function') renderVpnPanel();
  }
  function closeSheets() {
    $$('.sheet').forEach(function (s) { s.hidden = true; });
    if (typeof syncMon === 'function') syncMon();
  }

  document.addEventListener('click', function (e) {
    if (e.target.closest('[data-close]') || e.target.classList.contains('sheet-mask')) {
      closeSheets();
      return;
    }

    var check = e.target.closest('[data-check]');
    if (check) {
      e.stopPropagation();
      var id = check.dataset.check;
      if (state.selected[id]) delete state.selected[id];
      else state.selected[id] = true;
      renderList();
      return;
    }

    var card = e.target.closest('.card');
    if (card) {
      showNode(card.dataset.id);
      return;
    }
  });

  function showNode(id) {
    var n = state.nodes.filter(function (x) { return x.id === id; })[0];
    if (!n) return;
    state.activeNodeId = id;

    $('#nodeTitle').textContent = n.name || n.server;
    var kv = [
      ['协议', n.type],
      ['服务器', n.server + ':' + n.port],
      ['状态', n.status === 'ok' ? '可用' : n.status === 'fail' ? '失败：' + (n.error || '') : '未检测'],
      ['延迟', n.latency ? n.latency + ' ms' : '—'],
      ['抖动', n.jitter ? n.jitter + ' ms' : '—'],
      ['速度', n.speed ? n.speed + ' Mbps' : '—'],
      ['出口 IP', n.ip || '—'],
      ['归属地', [n.country, n.city].filter(Boolean).join(' ') || '—'],
      ['ISP', n.isp || '—'],
      ['ASN', n.asn || '—'],
      ['DNSBL', n.dnsbl === 'listed' ? '命中黑名单' : n.dnsbl === 'clean' ? '干净' : '未查'],
      ['健康度', n.health || '—']
    ];
    $('#nodeDetail').innerHTML = kv.map(function (p) {
      return '<div class="kv"><span>' + p[0] + '</span><b>' + esc(p[1]) + '</b></div>';
    }).join('');
    openSheet('sheetNode');
  }

  $('#btnImport').addEventListener('click', function () { openSheet('sheetImport'); });
  $('#btnMore').addEventListener('click', function () {
    // 回填只是“显示上一次的值”，它出错绝不能把面板一起带崩（1.2.0 就这样点不开）
    try { fillSettings(); } catch (e) { console.warn('fillSettings', e); }
    try { renderSources(); } catch (e) { console.warn('renderSources', e); }
    openSheet('sheetMore');
  });
  $('#btnSyncSources').addEventListener('click', syncAllSources);

  /* ================= 节点二维码 ================= */

  /** 把节点分享链接画成二维码，手机/别的设备扫一下就能导入 */
  /* ---------------- A3：长按操作菜单 ---------------- */

  var menuNodeId = '';

  function menuNode() {
    return state.nodes.filter(function (x) { return x.id === menuNodeId; })[0];
  }

  function openNodeMenu(nodeId) {
    var n = state.nodes.filter(function (x) { return x.id === nodeId; })[0];
    if (!n) return;
    menuNodeId = n.id;
    $('#menuTitle').textContent = n.name || (n.server + ':' + n.port);

    var pin = $('#menuList .menu-item[data-act="pin"]');
    if (pin) pin.textContent = n.pinned ? '取消置顶' : '置顶';

    // 删除必须点两次：WebView 原生 confirm 在不同厂商 ROM 上行为不一致，不能用
    var del = $('#menuList .menu-item[data-act="del"]');
    if (del) {
      del.textContent = '删除节点';
      del.dataset.armed = '';
    }

    $('#renameBox').hidden = true;
    openSheet('sheetMenu');
  }

  $('#menuList').addEventListener('click', async function (e) {
    var btn = e.target.closest ? e.target.closest('.menu-item') : null;
    if (!btn) return;
    var n = menuNode();
    if (!n) return;
    var act = btn.dataset.act;

    if (act === 'copy') {
      var link = window.IPHShare ? IPHShare.toShareLink(n) : '';
      if (!link) return toast('该协议暂不支持生成链接', 'err');
      var r = await call('copy', { text: link });
      return toast(r && r.ok ? '分享链接已复制' : '复制失败', r && r.ok ? 'ok' : 'err');
    }

    if (act === 'qr') {
      closeSheets();
      return showNodeQr(n.id);
    }

    if (act === 'test') {
      closeSheets();
      return runOneNode(n);
    }

    if (act === 'pin') {
      n.pinned = !n.pinned;
      save();
      renderAll();
      closeSheets();
      return toast(n.pinned ? '已置顶，自动排序时不参与' : '已取消置顶', 'ok');
    }

    if (act === 'rename') {
      $('#renameInput').value = n.name || '';
      $('#renameBox').hidden = false;
      try { $('#renameInput').focus(); } catch (e2) {}
      return;
    }

    if (act === 'del') {
      if (btn.dataset.armed !== '1') {
        btn.dataset.armed = '1';
        btn.textContent = '再点一次确认删除';
        try { if (navigator.vibrate) navigator.vibrate(10); } catch (e2) {}
        return;
      }
      state.nodes = state.nodes.filter(function (x) { return x.id !== n.id; });
      // 删掉的正好是当前出口时必须清掉，否则详情页和配置生成还会引用一个不存在的节点
      if (state.activeNodeId === n.id) state.activeNodeId = '';
      save();
      renderAll();
      closeSheets();
      toast('已删除节点，重开代理生效', 'ok');
    }
  });

  $('#btnRenameSave').addEventListener('click', function () {
    var n = menuNode();
    if (!n) return;
    var v = ($('#renameInput').value || '').trim();
    if (!v) return toast('名字不能为空', 'err');
    n.name = v;
    save();
    renderAll();
    closeSheets();
    toast('已重命名', 'ok');
  });

  function showNodeQr(nodeId) {
    var n = state.nodes.filter(function (x) { return x.id === nodeId; })[0];
    if (!n) return;

    var link = window.IPHShare ? window.IPHShare.toShareLink(n) : '';
    if (!link) return toast((n.type || '该协议') + ' 暂不支持生成链接，无法画二维码', 'err');

    var box = $('#qrBox');
    box.innerHTML = '';
    try {
      // typeNumber 0 = 自动选版本；M 级纠错，容错和尺寸平衡
      var qr = qrcode(0, 'M');
      qr.addData(link);
      qr.make();
      box.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
    } catch (e) {
      return toast('生成二维码失败：' + (e.message || e), 'err');
    }

    $('#qrTitle').textContent = n.name || (n.server + ':' + n.port);
    // 展示完整链接（可滚动）：只显示前 120 字时，长按文字复制到的是断链，
    // 贴进别的客户端就会「导入失败 / 缺参数」。复制按钮始终给完整串。
    $('#qrLink').textContent = link;
    $('#qrLink').title = '长按可选择全文；更稳妥的做法是点下面的「复制分享链接」';
    $('#sheetQr').dataset.nodeId = n.id;
    openSheet('sheetQr');
  }

  $('#btnQrCopy').addEventListener('click', async function () {
    var id = $('#sheetQr').dataset.nodeId;
    var n = state.nodes.filter(function (x) { return x.id === id; })[0];
    var link = n && window.IPHShare ? window.IPHShare.toShareLink(n) : '';
    if (!link) return;
    var r = await call('copy', { text: link });
    toast(r && r.ok ? '分享链接已复制' : '复制失败', r && r.ok ? 'ok' : 'err');
  });

  // 长按卡片弹出操作菜单（移动端没有右键，长按是最自然的入口）
  var pressTimer = null;
  function clearPress() {
    if (pressTimer) {
      clearTimeout(pressTimer);
      pressTimer = null;
    }
  }
  document.addEventListener(
    'touchstart',
    function (e) {
      var card = e.target.closest ? e.target.closest('.card') : null;
      if (!card || e.target.closest('[data-check]')) return;
      clearPress();
      var id = card.dataset.id;
      pressTimer = setTimeout(function () {
        pressTimer = null;
        if (navigator.vibrate) navigator.vibrate(15);
        openNodeMenu(id);
      }, 480);
    },
    { passive: true }
  );
  document.addEventListener('touchend', clearPress);
  document.addEventListener('touchcancel', clearPress);
  document.addEventListener('touchmove', clearPress, { passive: true });
  $('#btnQuickTest').addEventListener('click', function () {
    closeSheets();
    runTest('latency');
  });
  $('#btnFullTest').addEventListener('click', function () {
    closeSheets();
    runTest('full');
  });

  // 订阅源单条更新 / 删除（节点本身不删，只移除这条记录）
  $('#sourceList').addEventListener('click', function (e) {
    var up = e.target.getAttribute && e.target.getAttribute('data-src-update');
    if (up) {
      syncOneSource(up);
      return;
    }
    var del = e.target.getAttribute && e.target.getAttribute('data-src-del');
    if (del) {
      state.sources = state.sources.filter(function (s) { return s.id !== del; });
      save();
      renderSources();
      toast('已移除该订阅源（节点保留）', 'ok');
    }
  });
  $('#btnTest').addEventListener('click', function () {
    // 检测中再点一次 = 停止
    if (state.testing) {
      state.aborted = true;
      setProgress(0, 0, '正在停止…');
      return;
    }
    runTest('full');
  });
  $('#btnStopTest').addEventListener('click', function () { state.aborted = true; });
  $('#proxyPill').addEventListener('click', function () {
    if (state.running) stopProxy(); else openSheet('sheetMore');
  });

  /** 导入面板页签切换：扫码识别到订阅地址时也要把用户带到对应页签 */
  function switchImportTab(tab) {
    $$('#importTabs .tab').forEach(function (x) {
      x.classList.toggle('active', x.dataset.tab === tab);
    });
    $$('.tabpane').forEach(function (p) {
      p.hidden = p.dataset.pane !== tab;
    });
  }

  // 导入弹层 tab
  $$('#importTabs .tab').forEach(function (t) {
    t.addEventListener('click', function () { switchImportTab(t.dataset.tab); });
  });

  $('#btnBulkAdd').addEventListener('click', function () {
    var text = $('#bulkText').value.trim();
    if (!text) return toast('先粘贴内容', 'err');
    if (parseAndAdd(text) > 0) { $('#bulkText').value = ''; closeSheets(); }
  });

  $('#btnSubAdd').addEventListener('click', function () {
    importSubscription($('#subUrl').value.trim());
  });

  $('#btnSingleAdd').addEventListener('click', function () {
    var text = $('#singleText').value.trim();
    if (!text) return toast('先填链接', 'err');
    if (parseAndAdd(text) > 0) { $('#singleText').value = ''; closeSheets(); }
  });

  /**
   * 扫码导入：原生拉起相机（zxing CaptureActivity），识别到内容后回传。
   * 二维码里通常就是一条 ss:// / vmess:// 链接，也可能是一整段 base64 订阅，直接复用 parseAndAdd。
   */
  async function scanImport() {
    var r = await call('scan.qr', {}, 120000);
    if (!r || !r.ok) {
      if (r && r.canceled) return;
      return toast('扫码失败：' + ((r && r.error) || '未知'), 'err', 5000);
    }
    var text = String(r.text || '').trim();
    if (!text) return toast('没识别到内容，换个角度再试', 'err');
    // 机场面板常把订阅地址直接做成二维码：只填进去让用户自己点，别替他花流量拉取
    if (/^https?:\/\//i.test(text)) {
      $('#subUrl').value = text;
      switchImportTab('sub');
      return toast('识别到订阅地址，已填入「订阅地址」，点「拉取并添加」', 'ok', 4500);
    }
    if (text.length > 64 && !/^[a-z0-9]+:\/\//i.test(text)) {
      // 大概率是整段订阅内容，塞进批量框让用户确认
      $('#bulkText').value = text;
      switchImportTab('bulk');
      return toast('识别到一段订阅内容，已放到「批量链接」，点解析并添加', 'ok', 4000);
    }
    if (parseAndAdd(text) > 0) closeSheets();
  }

  $('#btnScanQr').addEventListener('click', scanImport);

  $('#btnFilePick').addEventListener('click', importFile);

  // 筛选
  $('#search').addEventListener('input', function (e) {
    state.query = e.target.value;
    state.renderLimit = PAGE_SIZE; // 条件变了，从第一页重新看
    renderList();
  });

  $$('#chips .chip').forEach(function (c) {
    c.addEventListener('click', function () {
      var f = c.dataset.f;
      var v = c.dataset.v;
      if (f === 'status') {
        state.filter.status = v;
        $$('#chips .chip[data-f="status"]').forEach(function (x) { x.classList.remove('active'); });
        c.classList.add('active');
      } else if (f === 'dnsbl') {
        state.filter.dnsbl = !state.filter.dnsbl;
        c.classList.toggle('active', state.filter.dnsbl);
      } else if (f === 'sort') {
        state.sort = v;
        $$('#chips .chip[data-f="sort"]').forEach(function (x) { x.classList.remove('active'); });
        c.classList.add('active');
      }
      state.renderLimit = PAGE_SIZE;
      renderList();
    });
  });

  // 分流方式
  $$('#routeSeg button').forEach(function (b) {
    b.addEventListener('click', async function () {
      state.settings.routeMode = b.dataset.route;
      renderRoute();
      save();
      if (state.running) {
        toast('正在按新分流方式重启…');
        await startProxy(state.proxy.vpnRunning);
      } else {
        toast('分流方式：' + ROUTE_LABEL[b.dataset.route], 'ok');
      }
    });
  });

  // 一个开关：由「接管方式」决定走 VPN 还是本地代理，避免两个按钮并列导致点错
  $('#btnToggleProxy').addEventListener('click', function () {
    if (state.running) { stopProxy(); return; }
    startProxy((state.settings.vpnMode || 'vpn') === 'vpn');
  });

  $$('#vpnModeSeg button').forEach(function (b) {
    b.addEventListener('click', function () {
      state.settings.vpnMode = b.dataset.vmode;
      save();
      renderProxyPill();
      if (state.running) toast('接管方式已切换，重启后生效');
    });
  });

  $('#btnVpnSettings').addEventListener('click', function () {
    openSheet('sheetVpn');
  });

  /**
   * 代理自检：分别用「本机代理端口」和「直连」查一次出口 IP。
   * 两个 IP 不一样 = 代理链路本身没问题，问题在系统层（Android 不允许 App 改系统代理，
   * 必须去 Wi-Fi 高级设置里手填，或者用 VPN 模式）。
   */
  $('#btnProxyCheck').addEventListener('click', async function () {
    var port = state.settings.mixedPort;
    toast('正在检查代理链路…');
    var via = await call('exit', { port: port, timeout: 8000 });
    var direct = await call('exit', { port: 0, timeout: 8000 });

    var lines = [];
    lines.push(via && via.ok
      ? '经代理 ' + '127.0.0.1:' + port + ' 出口：' + via.ip + ' ' + (via.country || '')
      : '代理端口不通：' + ((via && via.error) || '未知'));
    lines.push(direct && direct.ok
      ? '直连出口：' + direct.ip + ' ' + (direct.country || '')
      : '直连探测失败（不影响判断）');

    if (via && via.ok && direct && direct.ok && via.ip === direct.ip) {
      lines.push('两个 IP 相同：节点可能没生效，换节点或检查订阅');
    } else if (via && via.ok) {
      lines.push('代理链路正常。要让浏览器等 App 也走它，需要在 Wi-Fi 高级设置里填 ' + '127.0.0.1:' + port);
    }
    alert(lines.join('\n'));
  });

  $$('[data-export]').forEach(function (b) {
    b.addEventListener('click', function () { exportAs(b.dataset.export); });
  });

  /** 单条测速：详情页按钮和长按菜单共用，避免两处逻辑走偏 */
  async function runOneNode(n) {
    if (!n) return;
    var idx = state.nodes.indexOf(n);
    // 测速端口只给前 MAX_LISTENERS 个节点开，超出的节点没有 listener，测了也是白测
    var cap = (window.V2PConfigGen && V2PConfigGen.MAX_LISTENERS) || 200;
    if (idx >= cap) {
      return toast('该节点排在第 ' + (cap + 1) + ' 位之后，测速端口只开前 ' + cap + ' 个；请先精简列表，或把它「设为默认出口」后重开代理', 'err', 6000);
    }
    toast('正在检测…');
    var ok = await ensureCore();
    if (!ok) return;
    await testOne(n, idx, true);
    save();
    renderAll(true);
    toast(n.status === 'ok' ? '可用 · ' + n.latency + 'ms' : '失败：' + (n.error || ''), n.status === 'ok' ? 'ok' : 'err');
  }

  $('#btnNodeTest').addEventListener('click', async function () {
    var n = state.nodes.filter(function (x) { return x.id === state.activeNodeId; })[0];
    await runOneNode(n);
    if (n) showNode(n.id);
  });

  $('#btnNodeUse').addEventListener('click', function () {
    var n = state.nodes.filter(function (x) { return x.id === state.activeNodeId; })[0];
    if (!n) return;
    // 把该节点放到列表首位，让 PROXY 分组默认选它
    var idx = state.nodes.indexOf(n);
    if (idx > 0) {
      state.nodes.splice(idx, 1);
      state.nodes.unshift(n);
      save();
      renderAll();
    }
    toast('已设为默认出口，重新开启代理生效', 'ok');
    closeSheets();
  });

  /** 把当前设置回填到「更多」面板（存毫秒/字节，界面显示秒/MB） */
  function fillSettings() {
    $('#setConcurrency').value = state.settings.concurrency;
    $('#setTimeout').value = Math.round((state.settings.latencyTimeout || 6000) / 100) / 10;
    $('#setSpeedBytes').value = Math.round((state.settings.speedBytes || 5000000) / 1000000);
    var siEl = $('#setSyncInterval');
    if (siEl) siEl.value = String(state.settings.syncInterval || 0);
    var fdEl = $('#setForceDomains');
    if (fdEl) fdEl.value = (state.settings.forceProxyDomains || []).join(' ') || '';
    var asEl = $('#chkAutoSort');
    if (asEl) asEl.checked = state.settings.autoSort !== false;
    var btn = $('#btnTheme');
    if (btn) {
      var tm = state.settings.theme;
      btn.textContent = tm === 'system' ? '跟随系统' : tm === 'light' ? '浅色' : '深色';
    }
  }

  /** 主题：只切 body 上的类，颜色全在 CSS 变量里 */
  function resolveTheme() {
    var t = state.settings.theme;
    if (t === 'light' || t === 'dark') return t;
    var dark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    return dark ? 'dark' : 'light';
  }

  function applyTheme() {
    document.body.classList.toggle('light', resolveTheme() === 'light');
  }

  $('#btnTheme').addEventListener('click', function () {
    var order = ['dark', 'light', 'system'];
    var i = order.indexOf(state.settings.theme);
    state.settings.theme = order[((i < 0 ? 0 : i) + 1) % 3];
    applyTheme();
    fillSettings();
    save();
    toast('主题：' + (state.settings.theme === 'system' ? '跟随系统' : state.settings.theme === 'light' ? '浅色' : '深色'), '', 1500);
  });

  $('#btnSaveSettings').addEventListener('click', function () {
    state.settings.concurrency = clamp(parseInt($('#setConcurrency').value, 10) || 6, 1, 16);
    // 界面按秒/MB 输入，存回毫秒/字节
    state.settings.latencyTimeout = clamp(Math.round((parseFloat($('#setTimeout').value) || 6) * 1000), 1000, 30000);
    state.settings.speedBytes = clamp(Math.round((parseFloat($('#setSpeedBytes').value) || 5) * 1000000), 1000000, 50000000);
    var siSet = $('#setSyncInterval');
    if (siSet) state.settings.syncInterval = Number(siSet.value) || 0;
    save();
    startSyncTimer();
    toast('设置已保存', 'ok');
    closeSheets();
  });

  $('#btnClearNodes').addEventListener('click', function () {
    if (!confirm('确定清空全部节点？')) return;
    state.nodes = [];
    state.selected = {};
    state.coreSig = '';
    save();
    renderAll();
    toast('已清空', 'ok');
    closeSheets();
  });

  /* ================= 启动 ================= */

  async function boot() {
    await load();
    applyTheme();
    renderAll();

    var info = await call('app.info', {});
    if (info && info.ok) {
      $('#appInfo').textContent = '版本 ' + info.version + ' · Android SDK ' + info.sdk + ' · ' + info.abi +
        (info.vpnAvailable ? ' · VPN 可用' : ' · VPN 不可用（未集成 libcore）');
    }
    // 先起状态轮询：面板回填之类的小错不该把「代理状态/列表刷新」一起弄死
    await refreshStatus();
    setInterval(refreshStatus, 5000);

    try { fillSettings(); } catch (e) { console.warn('fillSettings', e); }
    try { renderSources(); } catch (e) { console.warn('renderSources', e); }
    startSyncTimer();

    // 滚到底部自动再加载一页（节流，避免滚动过程中反复重建）
    var loadMoreTimer = null;
    window.addEventListener('scroll', function () {
      if (loadMoreTimer) return;
      loadMoreTimer = setTimeout(function () { loadMoreTimer = null; }, 250);
      var total = state.listTotal || 0;
      if (total <= (state.renderLimit || PAGE_SIZE)) return;
      if (window.innerHeight + window.scrollY < document.body.scrollHeight - 500) return;
      state.renderLimit = (state.renderLimit || PAGE_SIZE) + 120;
      renderList(true);
    }, { passive: true });
  }

  boot();
})();
