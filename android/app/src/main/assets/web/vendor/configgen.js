/**
 * mihomo 配置生成（桌面 / 安卓共用）
 *
 * 设计要点：
 *  1. 一个 mihomo 进程同时承担两件事 ——
 *     · mixed-port 作为系统代理 / VPN 出口（走分流规则）
 *     · listeners 为**每个节点**各开一个独立端口，绑死到该节点（绕过规则）
 *     这样测速可以并发进行，不用反复切换 selector。
 *  2. 节点名必须唯一且不能带控制字符，否则 mihomo 会拒绝启动。
 *  3. 分流规则用 rule-providers 引用本地文件（相对 dataDir），运行时不需要联网。
 *
 * UMD：Node 下 require('js-yaml')，浏览器下用全局 jsyaml。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('js-yaml'));
  } else {
    root.V2PConfigGen = factory(root.jsyaml);
  }
})(typeof self !== 'undefined' ? self : this, function (yaml) {
  'use strict';

  var DEFAULT_MIXED_PORT = 7890;
  var DEFAULT_CTL_PORT = 9090;
  var DEFAULT_LISTENER_BASE = 20000;
  var MAX_LISTENERS = 200;
  // 写进配置的节点上限：节点再多也只取前 N 个。
  // 配置体积直接决定生成耗时、跨桥字符串大小和内核内存，订阅动辄上千个时必须有上限。
  var MAX_PROXIES = 400;

  var ROUTE_MODES = {
    global: { label: '全局代理', desc: '所有流量都走节点' },
    'bypass-cn': { label: '绕过大陆', desc: '国内域名/IP 直连，其余走节点' },
    'proxy-list': { label: '仅名单代理', desc: '只有名单内的站点走节点' }
  };

  var RULE_FILES = {
    'cn-domain': { file: 'cn-domain.yaml', behavior: 'domain' },
    'cn-cidr': { file: 'cn-cidr.yaml', behavior: 'ipcidr' },
    'gfw-domain': { file: 'gfw-domain.yaml', behavior: 'domain' }
  };

  /** 节点名清洗：去控制字符、压缩空白、限长，并保证唯一 */
  function uniqueName(base, used) {
    var name = String(base == null ? '' : base)
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim()
      .slice(0, 60);
    if (!name) name = 'node';
    if (!used.has(name)) {
      used.add(name);
      return name;
    }
    for (var i = 2; i < 10000; i += 1) {
      var cand = name + ' #' + i;
      if (!used.has(cand)) {
        used.add(cand);
        return cand;
      }
    }
    var fallback = name + ' #' + Date.now();
    used.add(fallback);
    return fallback;
  }

  /** 把节点模型转成 mihomo 的 proxy 对象 */
  function toProxy(node, name) {
    var conf = Object.assign({}, node.conf || {});
    // 关键字段以节点模型为准，避免 conf 里的残留值覆盖
    delete conf.name;
    delete conf.type;
    delete conf.server;
    delete conf.port;

    var proxy = Object.assign({}, conf, {
      name: name,
      type: node.type,
      server: node.server,
      port: Number(node.port)
    });
    // 去掉 undefined，否则 YAML 里会出现空值字段
    Object.keys(proxy).forEach(function (k) {
      if (proxy[k] === undefined) delete proxy[k];
    });
    return proxy;
  }

  /** 自定义站点：去 *. / 前导点、trim、去重（mihomo 只认 DOMAIN-SUFFIX） */
  function normalizeForceDomains(list) {
    var seen = {};
    var out = [];
    (Array.isArray(list) ? list : []).forEach(function (x) {
      var d = String(x == null ? '' : x).trim().replace(/^\*\./, '').replace(/^\./, '');
      if (!d || seen[d]) return;
      seen[d] = 1;
      out.push(d);
    });
    return out;
  }

  // VPN 全量接管时，打印机 / NAS / 路由器管理页这些私网地址不该被塞进节点。
  // 用规则拦截而不是拆 TUN 路由：VpnService 只能加路由不能减，拆路由会把配置搞得很脆。
  var LAN_RULES = [
    'IP-CIDR,127.0.0.0/8,DIRECT,no-resolve',
    'IP-CIDR,10.0.0.0/8,DIRECT,no-resolve',
    'IP-CIDR,172.16.0.0/12,DIRECT,no-resolve',
    'IP-CIDR,192.168.0.0/16,DIRECT,no-resolve',
    'IP-CIDR,169.254.0.0/16,DIRECT,no-resolve',
    'IP-CIDR,100.64.0.0/10,DIRECT,no-resolve',
    'IP-CIDR6,fc00::/7,DIRECT,no-resolve',
    'IP-CIDR6,fe80::/10,DIRECT,no-resolve'
  ];

  function buildRouting(routeMode, forceProxyDomains, lanBypass) {
    var mode = ROUTE_MODES[routeMode] ? routeMode : 'global';
    // 自定义站点的 DNS 策略与分流方式无关：全局模式虽然全量走节点，
    // redir-host 下域名仍是本地解析，被污染的地址会让「已连上但不通」
    var force = normalizeForceDomains(forceProxyDomains);
    var nameserverPolicy = null;
    if (force.length) {
      nameserverPolicy = {};
      force.forEach(function (d) {
        nameserverPolicy['+.' + d] = ['https://dns.google/dns-query', 'https://cloudflare-dns.com/dns-query'];
      });
    }
    var lan = lanBypass ? LAN_RULES.slice() : [];
    if (mode === 'global') return { providers: null, rules: lan.concat(['MATCH,PROXY']), nameserverPolicy: nameserverPolicy, forceDomains: force };

    var need = mode === 'bypass-cn' ? ['cn-domain', 'cn-cidr'] : ['gfw-domain'];
    var providers = {};
    need.forEach(function (key) {
      var meta = RULE_FILES[key];
      providers[key] = {
        type: 'file',
        behavior: meta.behavior,
        format: 'yaml',
        path: './rules/' + meta.file
      };
    });
    // 自定义站点必须排在 CN 直连规则之前：cn-domain 里本身就有 minimax.io 之类的 DIRECT，
    // 顺序反了就会出现「界面上加了站点、实际仍然直连」—— 桌面端踩过这个坑（1.0.6）
    var forceRules = force.map(function (d) { return 'DOMAIN-SUFFIX,' + d + ',PROXY'; });

    var rules = lan.concat(
      mode === 'bypass-cn'
        ? forceRules.concat(['RULE-SET,cn-domain,DIRECT', 'RULE-SET,cn-cidr,DIRECT', 'MATCH,PROXY'])
        : forceRules.concat(['RULE-SET,gfw-domain,PROXY', 'MATCH,DIRECT'])
    );

    return { providers: providers, rules: rules, nameserverPolicy: nameserverPolicy, forceDomains: force };
  }

  /**
   * 生成完整配置
   * @param {object} opts
   * @param {Array} opts.nodes            节点数组（需含 type/server/port/conf）
   * @param {string} opts.routeMode       global | bypass-cn | proxy-list
   * @param {number} opts.mixedPort       系统代理 / VPN 出口端口
   * @param {number} opts.ctlPort         external-controller 端口
   * @param {number} opts.listenerBase    每节点测速端口起始值
   * @param {boolean} opts.enableTun      是否启用 TUN（VPN 模式）
   * @param {number} opts.tunFd           VpnService 提供的 TUN fd
   * @returns {{yaml: string, config: object, names: Array, listeners: Array}}
   */
  function buildMihomoConfig(opts) {
    opts = opts || {};
    var nodes = Array.isArray(opts.nodes) ? opts.nodes : [];
    if (!nodes.length) throw new Error('没有可用节点');

    var mixedPort = Number(opts.mixedPort) || DEFAULT_MIXED_PORT;
    var ctlPort = Number(opts.ctlPort) || DEFAULT_CTL_PORT;
    var listenerBase = Number(opts.listenerBase) || DEFAULT_LISTENER_BASE;
    var routeMode = ROUTE_MODES[opts.routeMode] ? opts.routeMode : 'global';

    var used = new Set();
    var proxies = [];
    var names = [];
    var listeners = [];

    // 所有节点都进代理池（有上限）：否则「设为使用中」时第 201 个之后的节点在配置里根本不存在
    nodes.slice(0, MAX_PROXIES).forEach(function (node) {
      var name = uniqueName(node.name || node.server, used);
      names.push(name);
      proxies.push(toProxy(node, name));
    });

    // 测速端口只给前 MAX_LISTENERS 个节点开，避免几千个 inbound 监听把内核内存吃光
    nodes.slice(0, MAX_LISTENERS).forEach(function (node, i) {
      listeners.push({
        name: 'probe-' + i,
        type: 'mixed',
        port: listenerBase + i,
        listen: '127.0.0.1',
        // proxy 字段让该监听器绕过规则，直接走指定节点 —— 测速专用
        proxy: names[i]
      });
    });

    var routing = buildRouting(routeMode, opts.forceProxyDomains, opts.lanBypass === true);

    var config = {
      'mixed-port': mixedPort,
      'allow-lan': false,
      mode: 'rule',
      'log-level': 'warning',
      ipv6: false,
      'external-controller': '127.0.0.1:' + ctlPort,
      'unified-delay': true,
      'tcp-concurrent': true,
      'find-process-mode': 'off',
      'geodata-mode': false,
      'geo-auto-update': false,
      profile: { 'store-selected': false, 'store-fake-ip': false },
      // fake-ip 而不是 redir-host：VPN(TUN) 下内核收到的是「目的 IP」，没有域名。
      // redir-host 会先本地解析并把真 IP 交给应用，一旦这个 IP 被投毒（实测 google
      // 被解析到 104.244.42.197），连接时就只剩假 IP、无法还原域名，必然连不上。
      // fake-ip 让内核自己记账：域名 -> 198.18.x.x，连接时反查回域名交给节点解析。
      // 代理(7890)模式本来就是 HTTP CONNECT 带域名，不受影响。
      dns: {
        enable: true,
        ipv6: false,
        'enhanced-mode': 'fake-ip',
        'fake-ip-range': '198.18.0.1/16',
        'fake-ip-filter': [
          '*.lan',
          '*.local',
          '+.msftconnecttest.com',
          '+.msftncsi.com',
          '+.srv.nintendo.net',
          '+.stun.playstation.net',
          'xbox.*.microsoft.com',
          '+.xboxlive.com',
          'localhost.ptlogin2.qq.com'
        ],
        // 8.8.8.8 是明文境外 DNS，国内几乎无响应，只拖慢解析，去掉
        'default-nameserver': ['223.5.5.5', '119.29.29.29'],
        nameserver: ['223.5.5.5', '119.29.29.29']
      },
      proxies: proxies,
      'proxy-groups': [
        {
          name: 'PROXY',
          type: 'select',
          proxies: names.slice()
        }
      ],
      listeners: listeners,
      rules: routing.rules
    };

    if (routing.providers) config['rule-providers'] = routing.providers;
    if (routing.nameserverPolicy) config.dns['nameserver-policy'] = routing.nameserverPolicy;

    // TUN：仅在拿到 VpnService 的 fd 时才启用
    if (opts.enableTun) {
      config.tun = {
        enable: true,
        // AAR 是按 with_gvisor 编的。Android 上 system 栈走的是原始 socket，
        // 非 root 设备对 UDP 的处理常常不工作；而 external-controller 是独立监听，
        // 照样会「就绪」——表现就是 VPN 看着起来了、一点流量都不通。
        stack: 'gvisor',
        'auto-route': true,
        'auto-detect-interface': true,
        'dns-hijack': ['any:53'],
        'strict-route': false
      };
      if (opts.tunFd != null) config.tun.fd = Number(opts.tunFd);
    } else {
      config.tun = { enable: false };
    }

    var text = yaml.dump(config, { lineWidth: 4096, noRefs: true });
    return {
      yaml: text,
      config: config,
      names: names,
      listeners: listeners,
      routeMode: routeMode,
      routeLabel: ROUTE_MODES[routeMode].label,
      // 节点被截断时界面要提示「只取前 N 个」，避免用户以为后面的节点也在配置里
      total: nodes.length,
      used: Math.min(nodes.length, MAX_PROXIES),
      truncated: nodes.length > MAX_PROXIES
    };
  }

  /** 单节点测速端口 */
  function listenerPort(base, index) {
    return (Number(base) || DEFAULT_LISTENER_BASE) + index;
  }

  return {
    buildMihomoConfig: buildMihomoConfig,
    listenerPort: listenerPort,
    uniqueName: uniqueName,
    ROUTE_MODES: ROUTE_MODES,
    RULE_FILES: RULE_FILES,
    DEFAULT_MIXED_PORT: DEFAULT_MIXED_PORT,
    DEFAULT_CTL_PORT: DEFAULT_CTL_PORT,
    DEFAULT_LISTENER_BASE: DEFAULT_LISTENER_BASE,
    MAX_LISTENERS: MAX_LISTENERS,
    MAX_PROXIES: MAX_PROXIES
  };
});
