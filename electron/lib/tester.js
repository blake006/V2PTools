'use strict';

const http = require('http');
const https = require('https');
const { agentFor } = require('./proxyAgent');

/**
 * 延迟检测地址必须用**国内访问不了**的域名。
 * 之前用 cp.cloudflare.com / hicloud / baidu —— 这些在国内都有节点，
 * 经代理请求即使节点翻不了墙也能成功，于是「能连上但用不了」的废节点
 * 被判定为可用（实测：某 ss 节点国内地址 512ms 通过，访问 gstatic 超时）。
 * 换成境外被墙地址后，「经代理能通」才等价于「真能翻墙」。
 */
const DEFAULT_LATENCY_URLS = [
  'https://www.gstatic.com/generate_204',
  'https://www.google.com/generate_204',
  'https://www.youtube.com/generate_204',
];

/** 诊断用：节点境外不通时，再用国内地址测一次，区分「节点死」和「只是翻不了墙」 */
const DOMESTIC_LATENCY_URLS = [
  'http://cp.cloudflare.com/generate_204',
  'http://www.baidu.com',
];

/**
 * 境外可达性验证：延迟用国内地址测（数值低、反映线路质量），
 * 但必须再用境外地址确认一次 —— 否则「能连上、返回 204，但翻不了墙」的
 * 半死节点会被判成可用（用户实测就踩过这个坑）。
 */
const PROBE_URLS = [
  'https://www.gstatic.com/generate_204',
  'https://cp.cloudflare.com/generate_204',
  'https://www.google.com/generate_204',
];

const DEFAULT_IP_URLS = [
  'https://icanhazip.com',
  'https://ipinfo.io/ip',
  'https://api.ipify.org',
  'http://ip-api.com/line/?fields=query',
  'http://ip.3322.net',
];

/**
 * 自检专用（境外）：网关里给这些域名加了强制 PROXY 规则，
 * 所以无论什么分流模式，走它测出来的都是节点出口。
 */
const PROXY_CHECK_IP_URLS = [
  'https://icanhazip.com',
  'https://api.ipify.org',
  'https://ipinfo.io/ip',
  'https://ifconfig.me/ip',
];

/**
 * 自检专用（国内）：**故意不加白名单**，让分流规则自己判断。
 * 用它测出来的出口能反推模式：
 *   出口 = 节点 IP → 国内流量也走代理 = 全局
 *   出口 = 本机 IP → 国内直连 = 绕过大陆
 */
const DOMESTIC_CHECK_IP_URLS = ['https://myip.ipip.net', 'http://ip.3322.net'];

/** 直连测试：境内优先，保证国内网络也能测通 */
const DIRECT_CHECK_IP_URLS = [
  'http://ip.3322.net',
  'https://myip.ipip.net',
  'https://icanhazip.com',
  'https://api.ipify.org',
];

const SPEED_SOURCES = [
  {
    id: 'cloudflare',
    name: 'Cloudflare (自动)',
    build: (bytes) => `https://speed.cloudflare.com/__down?bytes=${bytes}`,
  },
  {
    id: 'cachefly',
    name: 'Cachefly 10MB',
    build: () => 'http://cachefly.cachefly.net/10mb.test',
  },
  {
    id: 'ovh',
    name: 'OVH 10MB',
    build: () => 'https://proof.ovh.net/files/10Mb.dat',
  },
  {
    id: 'tele2',
    name: 'Tele2 10MB',
    build: () => 'http://speedtest.tele2.net/10MB.zip',
  },
];

/**
 * 通过本地代理端口发起 HTTP(S) 请求
 */
function requestThrough(proxyPort, url, opts = {}) {
  const {
    timeout = 8000,
    maxBytes = 0,
    method = 'GET',
    signal,
    wantBody = true,
  } = opts;

  return new Promise((resolve) => {
    let done = false;
    const started = Date.now();
    let firstByteAt = 0;
    let bytes = 0;
    const chunks = [];

    const finish = (payload) => {
      if (done) return;
      done = true;
      resolve(payload);
    };

    let u;
    try {
      u = new URL(url);
    } catch (e) {
      return finish({ ok: false, error: 'URL 无效', ms: 0 });
    }

    const isHttps = u.protocol === 'https:';
    const lib = isHttps ? https : http;
    const agent = agentFor(proxyPort, isHttps);

    const req = lib.request(
      {
        host: u.hostname,
        port: Number(u.port) || (isHttps ? 443 : 80),
        path: u.pathname + u.search,
        method,
        agent,
        headers: {
          Host: u.host,
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) IPHealth/1.0',
          Accept: '*/*',
          Connection: 'close',
        },
      },
      (res) => {
        firstByteAt = Date.now();
        const status = res.statusCode;
        res.on('data', (chunk) => {
          bytes += chunk.length;
          if (wantBody && chunks.length < 64) chunks.push(chunk);
          if (maxBytes && bytes >= maxBytes) {
            req.destroy();
            finish({
              ok: true,
              status,
              ttfb: firstByteAt - started,
              total: Date.now() - started,
              bytes,
              body: wantBody ? Buffer.concat(chunks).toString('utf8') : '',
              truncated: true,
            });
          }
        });
        res.on('end', () =>
          finish({
            ok: true,
            status,
            ttfb: firstByteAt - started,
            total: Date.now() - started,
            bytes,
            body: wantBody ? Buffer.concat(chunks).toString('utf8') : '',
          })
        );
        res.on('error', (e) => finish({ ok: false, error: e.message, ms: Date.now() - started }));
      }
    );

    const timer = setTimeout(() => {
      const partial = bytes > 0;
      req.destroy();
      if (partial) {
        finish({
          ok: true,
          status: 0,
          ttfb: firstByteAt ? firstByteAt - started : 0,
          total: Date.now() - started,
          bytes,
          body: wantBody ? Buffer.concat(chunks).toString('utf8') : '',
          timedOut: true,
        });
      } else {
        finish({ ok: false, error: '请求超时', ms: Date.now() - started, timeout: true });
      }
    }, timeout);

    if (signal) {
      const onAbort = () => {
        req.destroy();
        finish({ ok: false, error: '已取消', ms: Date.now() - started });
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    req.on('error', (e) => {
      clearTimeout(timer);
      finish({ ok: false, error: e.message || '连接失败', ms: Date.now() - started });
    });

    req.on('close', () => clearTimeout(timer));
    req.end();
  });
}

/** 直连请求（不走代理） */
function requestDirect(url, opts = {}) {
  return requestThrough(0, url, opts);
}

async function tryUrls(proxyPort, urls, opts) {
  let lastErr = '';
  for (const url of urls) {
    // eslint-disable-next-line no-await-in-loop
    const r = await requestThrough(proxyPort, url, opts);
    if (r.ok && r.status && r.status < 400) return { ...r, url };
    lastErr = r.error || `HTTP ${r.status}`;
  }
  return { ok: false, error: lastErr || '全部测速源不可用' };
}

/** 境外可达性：任意一个境外 204 通过就算能翻墙 */
async function probeReachable(proxyPort, timeout = 8000) {
  let lastErr = '';
  for (const url of PROBE_URLS) {
    // eslint-disable-next-line no-await-in-loop
    const r = await requestThrough(proxyPort, url, { timeout, wantBody: false });
    if (r.ok && r.status && r.status < 400) return { ok: true, url, ms: r.ttfb };
    lastErr = r.error || 'HTTP ' + r.status;
  }
  return { ok: false, error: lastErr || '境外地址全部不可达' };
}

/** 延迟测试：先预热一次（建立 DNS/连接），再多次采样，返回 min / avg / 抖动 */
async function testLatency(proxyPort, opts = {}) {
  const urls = opts.urls && opts.urls.length ? opts.urls : DEFAULT_LATENCY_URLS;
  const samples = [];
  const rounds = opts.rounds || 3;
  const timeout = opts.timeout || 8000;
  // 单节点总预算：死节点不该把所有备用 URL 各吃满一次超时（5 个 URL × 5s = 25s/节点）
  const budget = opts.budget || 0;
  const startedAt = Date.now();
  const overBudget = () => budget > 0 && Date.now() - startedAt > budget;
  let usedUrl = '';
  let lastError = '';

  // 预热：结果不计入统计，避免首包 DNS 解析拖高延迟与抖动
  // 预热只试前两个 URL —— 代理不通时这已是明确的失败信号，没必要再为剩下几个各等一轮
  const warm = await tryUrls(proxyPort, urls.slice(0, 2), {
    timeout,
    signal: opts.signal,
    wantBody: false,
  });
  if (!warm.ok) {
    if (opts.signal && opts.signal.aborted) return { ok: false, error: '已取消' };
    return { ok: false, error: warm.error || '代理不可用' };
  }
  usedUrl = warm.url;

  for (let i = 0; i < rounds; i += 1) {
    if (overBudget()) break;
    // 已经失败过一次后只留「上次成功的 URL + 一个备选」，避免失败路径把超时乘成倍数
    const candidates = i === 0
      ? [usedUrl, ...urls.filter((u) => u !== usedUrl)]
      : [usedUrl, ...urls.filter((u) => u !== usedUrl)].slice(0, 2);
    // eslint-disable-next-line no-await-in-loop
    const r = await tryUrls(proxyPort, candidates, {
      timeout,
      signal: opts.signal,
      wantBody: false,
    });
    if (r.ok && r.status && r.status < 400) {
      usedUrl = r.url;
      samples.push(r.ttfb);
    } else {
      lastError = r.error;
      if (opts.signal && opts.signal.aborted) break;
    }
  }

  if (!samples.length) return { ok: false, error: lastError || '代理不可用' };
  const min = Math.min(...samples);
  const avg = Math.round(samples.reduce((a, b) => a + b, 0) / samples.length);
  const jitter = samples.length > 1 ? Math.max(...samples) - min : 0;
  return { ok: true, min, avg, jitter, samples };
}

/** 测速：返回 Mbps */
async function testSpeed(proxyPort, opts = {}) {
  const bytes = opts.bytes || 10 * 1024 * 1024;
  const source = SPEED_SOURCES.find((s) => s.id === opts.sourceId) || SPEED_SOURCES[0];
  const url = source.build(bytes);
  const timeout = opts.timeout || 20000;
  const started = Date.now();
  const r = await requestThrough(proxyPort, url, {
    timeout,
    maxBytes: bytes,
    wantBody: false,
    signal: opts.signal,
  });
  if (!r.ok || !r.bytes) {
    return { ok: false, error: r.error || '无数据返回' };
  }
  const elapsed = Math.max(r.total, 1);
  const mbps = (r.bytes * 8) / (elapsed / 1000) / 1e6;
  return {
    ok: true,
    mbps: Math.round(mbps * 100) / 100,
    bytes: r.bytes,
    ms: elapsed,
    partial: !!r.timedOut,
    source: source.id,
  };
}

/** 通过代理获取出口 IP */
async function fetchExitIP(proxyPort, opts = {}) {
  const urls = opts.urls && opts.urls.length ? opts.urls : DEFAULT_IP_URLS;
  const r = await tryUrls(proxyPort, urls, { timeout: opts.timeout || 8000, signal: opts.signal });
  if (!r.ok) return { ok: false, error: r.error };
  const text = String(r.body || '').trim();
  const m = /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})/.exec(text);
  if (!m) return { ok: false, error: '返回内容不是 IP' };
  return { ok: true, ip: m[1] };
}

/** TCP 直连延迟（UDP 类协议不适用） */
function testTcp(host, port, timeout = 4000) {
  const net = require('net');
  return new Promise((resolve) => {
    const started = Date.now();
    const sock = net.connect({ host, port });
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      try {
        sock.destroy();
      } catch (e) {}
      resolve(r);
    };
    sock.setTimeout(timeout);
    sock.once('connect', () => finish({ ok: true, ms: Date.now() - started }));
    sock.once('timeout', () => finish({ ok: false, error: 'TCP 超时' }));
    sock.once('error', (e) => finish({ ok: false, error: e.code || e.message }));
  });
}

module.exports = {
  PROBE_URLS,
  DOMESTIC_LATENCY_URLS,
  probeReachable,
  PROXY_CHECK_IP_URLS,
  DOMESTIC_CHECK_IP_URLS,
  DIRECT_CHECK_IP_URLS,
  requestThrough,
  requestDirect,
  testLatency,
  testSpeed,
  fetchExitIP,
  testTcp,
  DEFAULT_LATENCY_URLS,
  DEFAULT_IP_URLS,
  SPEED_SOURCES,
};
