'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, nativeTheme, clipboard, Tray, Menu, nativeImage, screen, powerMonitor } = require('electron');
const path = require('path');
const fs = require('fs');
const { rotateIfBig } = require('./lib/logRotate');
const { execFile } = require('child_process');
const http = require('http');

const { Store, DEFAULT_SETTINGS } = require('./lib/store');
const parser = require('./lib/parser');
const { CoreManager } = require('./lib/core');
const { Runner } = require('./lib/runner');
const clash = require('./lib/clash');
const { SystemProxy, DEFAULT_BYPASS } = require('./lib/sysproxy');
const { Gateway, DEFAULT_PORT, ROUTE_MODES } = require('./lib/gateway');
const { fetchExitIP, requestThrough, PROXY_CHECK_IP_URLS, DIRECT_CHECK_IP_URLS, DOMESTIC_CHECK_IP_URLS } = require('./lib/tester');
const { detectConflicts } = require('./lib/netcheck');
const netGuard = require('./lib/netGuard');
const autostart = require('./lib/autostart');
const { buildSingBox } = require('./lib/exporters');
const QRCode = require('qrcode');
const { deriveProxyState, pickRouteMode, STATE_TEXT } = require('./lib/proxyState');

const isDev = process.argv.includes('--dev');

let win = null;
/** 主窗口是否正在创建：并发调用时用它拦住第二次建窗（启动阶段点击多开就是这么来的） */
let creatingWindow = false;
/** app 还没 ready 时收到的第二次启动请求：先记下，等窗口建好再聚焦 */
let pendingSecondLaunch = false;

/** 只有加载了 renderer/index.html 的窗口才算主窗口；流量悬浮窗没有页面标题，不能按标题判断 */
function isMainWindow(w) {
  try {
    if (w === win) return true;
    const url = (w.webContents && w.webContents.getURL()) || '';
    return /renderer[\\/]+index\.html/i.test(url);
  } catch (e) {
    return false;
  }
}

/**
 * show/hide 往返后窗口可能停在 Chromium 给的屏外占位坐标（-25600,-25600、159x27），
 * 表现就是「点了快捷方式但看不到窗口」。这里把明显异常的 bounds 拉回工作区中央。
 */
function ensureOnScreenBounds(w) {
  try {
    const b = w.getBounds();
    const bad = b.x <= -10000 || b.y <= -10000 || b.width < 600 || b.height < 400;
    if (!bad) return;
    const wa = screen.getPrimaryDisplay().workArea;
    const width = Math.min(1440, wa.width);
    const height = Math.min(900, wa.height);
    w.setBounds({
      x: wa.x + Math.round((wa.width - width) / 2),
      y: wa.y + Math.round((wa.height - height) / 2),
      width,
      height,
    });
  } catch (e) {}
}

/**
 * 单窗口守卫：已有主窗口就叫到前台、销毁重复的主窗口，真没有才新建。
 * second-instance / 托盘「显示主窗口」/ activate / 启动流程全部走这里，
 * 避免各处各自 createWindow() 造成「点一次多一个窗口」。
 */
function ensureMainWindow({ flash = false } = {}) {
  const alive = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed());
  const mains = alive.filter(isMainWindow);
  const primary = win && !win.isDestroyed() ? win : mains[0] || null;

  if (!primary) {
    if (creatingWindow) return win;
    return createWindow();
  }

  // 只清重复的主窗口，悬浮窗和其它窗口一律不动
  for (const w of mains) {
    if (w === primary) continue;
    try {
      w.destroy();
    } catch (e) {}
  }

  const dumpWin = (w) => {
    try {
      return JSON.stringify({ min: w.isMinimized(), vis: w.isVisible(), b: w.getBounds(), nb: w.getNormalBounds() });
    } catch (e) {
      return 'dump-fail';
    }
  };
  bootLog('ensureMainWindow 进入 ' + dumpWin(primary));
  try {
    if (primary.isMinimized()) primary.restore();
  } catch (e) {}
  try {
    if (!primary.isVisible()) primary.show();
  } catch (e) {}
  // hide 之后 show 可能仍是「最小化 / 屏外」状态，先 restore 再把异常坐标拉回屏幕
  try {
    if (primary.isMinimized()) primary.restore();
  } catch (e) {}
  ensureOnScreenBounds(primary);
  // 最小化兜底：某些情况下 restore() 不生效（窗口被系统最小化后仍报 isMinimized），
  // 用「按正常尺寸重新 setBounds + show」强制把窗口拉回屏幕
  try {
    if (primary.isMinimized() || !primary.isVisible()) {
      const nb = primary.getNormalBounds();
      primary.setBounds({ x: nb.x, y: nb.y, width: nb.width, height: nb.height });
      primary.show();
    }
  } catch (e) {}
  bootLog('ensureMainWindow 退出 ' + dumpWin(primary));
  try {
    primary.setSkipTaskbar(false);
  } catch (e) {}
  try {
    primary.focus();
  } catch (e) {}
  if (flash) {
    try {
      primary.flashFrame(true);
      setTimeout(() => {
        if (primary && !primary.isDestroyed()) primary.flashFrame(false);
      }, 2500);
    } catch (e) {}
  }
  return primary;
}
let store = null;
let core = null;
let runner = null;
let gateway = null;
let sysproxy = null;
let quitting = false;
/** 渲染进程连续崩溃计数：超过阈值就不再自动重载，避免崩溃-重载死循环 */
let renderCrashCount = 0;
/** 启动自愈结果：窗口还没加载完时先存着，did-finish-load 再推给界面 */
let pendingGuardNotice = null;

/**
 * 单实例锁：多开会抢 7890 端口和系统代理，第二个实例开代理必然失败。
 * 第二次启动直接把已有窗口叫到前面（含「窗口在但没显示」的情况）。
 *
 * 提权重启的交接不能只靠运气：旧实例要 `releaseSingleInstanceLock()` 之后才退，
 * 而新进程往往在旧实例还没放锁时就抢锁失败 → 新进程 `app.exit(0)`、旧进程也退，
 * 最后「一个都不剩」。这是 1.6.7 以前「点了 TUN 程序直接消失」的真正成因。
 * 所以新进程带 `--relaunch-takeover` 时，抢不到锁要重试到旧实例退出为止。
 */
const TAKEOVER = process.argv.includes('--relaunch-takeover');
let gotLock = app.requestSingleInstanceLock();
if (!gotLock && TAKEOVER) {
  const deadline = Date.now() + 6000;
  while (!gotLock && Date.now() < deadline) {
    try {
      // 同步小睡：此刻 Electron 还没 ready，没有窗口，阻塞主线程不会造成界面卡顿
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
    } catch (e) {
      // 极老的内核不支持 Atomics.wait 时退化成忙等
    }
    gotLock = app.requestSingleInstanceLock();
  }
}
if (!gotLock) {
  app.exit(0);
} else {
  app.on('second-instance', () => {
    bootLog('second-instance');
    // 启动阶段窗口还没建出来时不能在这里建窗：app ready 之前 new BrowserWindow()
    // 会直接抛错（表现就是「点几下就闪退」）；而 whenReady 里还会再建一个（变成多窗口）。
    if (!app.isReady() || creatingWindow) {
      pendingSecondLaunch = true;
      return;
    }
    ensureMainWindow({ flash: true });
  });
}

/** 启动阶段日志：仅 V2P_DEBUG 时写入 userData/boot.log（打包版没有控制台，靠它排错） */
function bootLog(msg) {
  if (!process.env.V2P_DEBUG) return;
  try {
    const bootFile = path.join(app.getPath('userData'), 'boot.log');
    // 每次启动都会追加几十行，长年累积会变成没人看的几 MB；超过 1MB 滚一份
    rotateIfBig(bootFile, 1024 * 1024);
    fs.appendFileSync(bootFile, `${new Date().toISOString()} ${msg}\n`);
  } catch (e) {}
}

process.on('uncaughtException', (err) => bootLog('uncaughtException: ' + (err && err.stack ? err.stack : err)));
process.on('unhandledRejection', (err) => bootLog('unhandledRejection: ' + (err && err.stack ? err.stack : err)));

// 退出兜底：不论走 before-quit、app.exit 还是异常退出，都同步杀掉内核子进程。
// Windows 不会在父进程结束时自动回收子进程，不杀就会留下孤儿 mihomo 占端口/内存。
process.on('exit', () => {
  for (const mgr of [core, gateway]) {
    try {
      if (mgr && mgr.proc && mgr.proc.exitCode === null) mgr.proc.kill();
    } catch (e) {}
  }
});

/* ------------------------------------------------------------------ */
/* 路径                                                                */
/* ------------------------------------------------------------------ */

function resolveCorePath() {
  const candidates = [];
  if (app.isPackaged) {
    candidates.push(path.join(process.resourcesPath, 'core', 'mihomo.exe'));
  }
  candidates.push(path.join(__dirname, '..', 'vendor', 'mihomo.exe'));
  candidates.push(path.join(app.getPath('userData'), 'core', 'mihomo.exe'));
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[candidates.length - 1];
}

/** 分流规则目录（随包分发的 assets/rules） */
function resolveRulesDir() {
  const candidates = [];
  if (app.isPackaged) candidates.push(path.join(process.resourcesPath, 'rules'));
  candidates.push(path.join(__dirname, '..', 'assets', 'rules'));
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[candidates.length - 1];
}

/* ------------------------------------------------------------------ */
/* 订阅拉取                                                            */
/* ------------------------------------------------------------------ */

const { fetchSubscription, normalizeProxy, detectLocalProxy } = require('./lib/subscribe');

/* ------------------------------------------------------------------ */
/* 窗口                                                                */
/* ------------------------------------------------------------------ */

let tray = null;
let trayTipShown = false;

/** 托盘：关掉窗口后还能点回来，退出走菜单（会完整还原系统代理并杀内核） */
function createTray() {
  if (tray) return;

  let icon = null;
  // 图标候选路径：electron/assets（随 electron/** 进包，最可靠）→ build/（本打包额外带入）→ resources/build
  const iconCandidates = [
    path.join(__dirname, 'assets', 'icon.ico'),
    path.join(__dirname, 'assets', 'icon.png'),
    path.join(__dirname, '..', 'build', 'icon.ico'),
    process.resourcesPath ? path.join(process.resourcesPath, 'build', 'icon.ico') : '',
  ];
  for (const p of iconCandidates) {
    if (!p) continue;
    try {
      if (!fs.existsSync(p)) continue;
      const img = nativeImage.createFromPath(p);
      if (img && !img.isEmpty()) {
        icon = img;
        break;
      }
    } catch (e) {
      /* 单个候选失败不影响后续 */
    }
  }
  tray = new Tray(icon && !icon.isEmpty() ? icon : nativeImage.createEmpty());
  tray.setToolTip('V2PTools');

  if (!icon || icon.isEmpty()) {
    app
      .getFileIcon(process.execPath, { size: 'normal' })
      .then((img) => {
        if (tray && img && !img.isEmpty()) tray.setImage(img);
      })
      .catch(() => {});
  }

  const showWindow = () => {
    ensureMainWindow();
  };

  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '显示主窗口', click: showWindow },
      {
        label: '开启 / 关闭系统代理',
        click: () => {
          showWindow();
          if (win) win.webContents.send('tray:toggle-proxy');
        },
      },
      {
        label: '流量悬浮窗',
        click: () => {
          if (trafficWin && !trafficWin.isDestroyed()) trafficWin.close();
          else createTrafficWindow();
        },
      },
      { type: 'separator' },
      {
        label: '退出 V2PTools',
        click: () => {
          quitting = true;
          app.quit();
        },
      },
    ])
  );
  tray.on('double-click', showWindow);
  tray.on('click', showWindow);
}

/* ------------------------------------------------------------------ */
/* 流量悬浮窗                                                          */
/* ------------------------------------------------------------------ */

let trafficWin = null;
let trafficTimer = null;
let lastTraffic = null;
/** 最近 40 次下载速度，给悬浮窗画迷你波形 */
const trafficHistory = [];

/** 读 mihomo 的 /connections：里面有累计上下行字节数，两次采样相减就是实时速度 */
function fetchConnections() {
  if (!gateway || !gateway.running || !gateway.ctlPort) return Promise.resolve(null);
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port: gateway.ctlPort, path: '/connections', timeout: 1500 },
      (res) => {
        let d = '';
        res.setEncoding('utf8');
        res.on('data', (c) => {
          d += c;
        });
        res.on('end', () => {
          try {
            resolve(JSON.parse(d));
          } catch (e) {
            resolve(null);
          }
        });
      }
    );
    req.on('error', () => resolve(null));
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
  });
}

function pushTraffic() {
  if (!trafficWin || trafficWin.isDestroyed()) return;
  // 悬浮窗被挡住/最小化时没人看，不必每秒拉一次
  if (!trafficWin.isVisible()) return;
  const running = !!(gateway && gateway.running);

  fetchConnections().then((data) => {
    if (!trafficWin || trafficWin.isDestroyed()) return;
    const now = Date.now();
    const down = data && typeof data.downloadTotal === 'number' ? data.downloadTotal : 0;
    const up = data && typeof data.uploadTotal === 'number' ? data.uploadTotal : 0;

    let spDown = 0;
    let spUp = 0;
    if (running && lastTraffic) {
      const dt = Math.max(0.2, (now - lastTraffic.t) / 1000);
      spDown = Math.max(0, (down - lastTraffic.down) / dt);
      spUp = Math.max(0, (up - lastTraffic.up) / dt);
    }
    lastTraffic = running ? { t: now, down, up } : null;

    if (running) {
      trafficHistory.push(spDown);
      if (trafficHistory.length > 40) trafficHistory.shift();
    } else {
      trafficHistory.length = 0;
    }

    trafficWin.webContents.send('traffic:data', {
      running,
      up: spUp,
      down: spDown,
      upTotal: up,
      downTotal: down,
      tunMode: !!(gateway && gateway.tunMode),
      // 顺带把「当前用哪个节点、什么分流」带过去，悬浮窗就不用再单独问一次
      nodeName: (gateway && gateway.node && (gateway.node.name || gateway.node.server)) || '',
      routeLabel: (ROUTE_MODES[gateway && gateway.routeMode] || ROUTE_MODES.global).label,
      port: (gateway && gateway.port) || 0,
      history: trafficHistory.slice(),
    });
  });
}

function startTrafficLoop() {
  if (trafficTimer) return;
  lastTraffic = null;
  trafficTimer = setInterval(pushTraffic, 1000);
  pushTraffic();
}

function stopTrafficLoop() {
  if (trafficTimer) clearInterval(trafficTimer);
  trafficTimer = null;
  lastTraffic = null;
}

function createTrafficWindow() {
  if (trafficWin && !trafficWin.isDestroyed()) {
    trafficWin.show();
    trafficWin.focus();
    return trafficWin;
  }

  const saved = store.read('trafficPos.json', null);
  const opts = {
    width: 240,
    height: 154,
    frame: false,
    // Windows 上透明窗口做不出背景模糊（backdrop-filter 无效），
    // 还会把桌面图标透出来、CSS 阴影被窗口矩形裁成方形。改不透明实色。
    transparent: false,
    backgroundColor: nativeTheme.themeSource === 'light' ? '#ffffff' : '#14171f',
    roundedCorners: true,
    resizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload-traffic.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  };
  if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
    opts.x = saved.x;
    opts.y = saved.y;
  }

  trafficWin = new BrowserWindow(opts);
  trafficWin.loadFile(path.join(__dirname, '..', 'renderer', 'traffic.html'));
  trafficWin.once('ready-to-show', () => {
    trafficWin.show();
    trafficWin.webContents.send('traffic:theme', nativeTheme.themeSource === 'light' ? 'light' : 'dark');
  });
  /* ---- 贴边收拢 / 悬停弹出 ---- */
  const PEEK = 6; // 收拢后留在屏幕内的宽度
  const SNAP = 40; // 距边缘多近算「贴边」
  let dockEdge = null; // 'left' | 'right' | 'top' | 'bottom'
  let collapsed = false;
  let dockTimer = null;
  let leaveTimer = null;
  let collapseTimer = null;
  let hovered = false;
  let snapGuard = false;

  const displayOf = (b) => screen.getDisplayMatching(b);

  /** 收拢后的位置：把窗口推出屏幕，只留 PEEK 像素露在外面 */
  function collapsedBounds(edge, b, wa) {
    const out = { x: b.x, y: b.y, width: b.width, height: b.height };
    if (edge === 'left') out.x = wa.x - b.width + PEEK;
    else if (edge === 'right') out.x = wa.x + wa.width - PEEK;
    else if (edge === 'top') out.y = wa.y - b.height + PEEK;
    else if (edge === 'bottom') out.y = wa.y + wa.height - PEEK;
    return out;
  }

  /** 展开后的位置：贴齐边缘 */
  function expandedBounds(edge, b, wa) {
    const out = { x: b.x, y: b.y, width: b.width, height: b.height };
    if (edge === 'left') out.x = wa.x;
    else if (edge === 'right') out.x = wa.x + wa.width - b.width;
    else if (edge === 'top') out.y = wa.y;
    else if (edge === 'bottom') out.y = wa.y + wa.height - b.height;
    return out;
  }

  function setGuard(ms) {
    snapGuard = true;
    setTimeout(() => {
      snapGuard = false;
    }, ms);
  }

  function stopDockWatch() {
    if (dockTimer) {
      clearInterval(dockTimer);
      dockTimer = null;
    }
    if (leaveTimer) {
      clearTimeout(leaveTimer);
      leaveTimer = null;
    }
    if (collapseTimer) {
      clearTimeout(collapseTimer);
      collapseTimer = null;
    }
  }

  function collapseNow() {
    if (!trafficWin || trafficWin.isDestroyed() || !dockEdge || collapsed) return;
    const b = trafficWin.getBounds();
    const wa = displayOf(b).workArea;
    collapsed = true;
    setGuard(240);
    trafficWin.setBounds(collapsedBounds(dockEdge, b, wa));
  }

  function expandNow() {
    if (!trafficWin || trafficWin.isDestroyed() || !dockEdge || !collapsed) return;
    const b = trafficWin.getBounds();
    const wa = displayOf(b).workArea;
    collapsed = false;
    setGuard(240);
    trafficWin.setBounds(expandedBounds(dockEdge, b, wa));
  }

  /** 鼠标是否靠近「露在屏幕内那一条」 */
  function nearDockEdge(p, b, wa) {
    if (!dockEdge) return false;
    const T = PEEK + 8; // 热区比露出宽度略大，划过就能弹
    if (dockEdge === 'left') return p.x <= wa.x + T && p.y >= b.y && p.y <= b.y + b.height;
    if (dockEdge === 'right') return p.x >= wa.x + wa.width - T && p.y >= b.y && p.y <= b.y + b.height;
    if (dockEdge === 'top') return p.y <= wa.y + T && p.x >= b.x && p.x <= b.x + b.width;
    if (dockEdge === 'bottom') return p.y >= wa.y + wa.height - T && p.x >= b.x && p.x <= b.x + b.width;
    return false;
  }

  /** 每 150ms 看一眼鼠标：靠近就弹，离开就收 */
  function startDockWatch() {
    if (dockTimer) return;
    dockTimer = setInterval(() => {
      if (!trafficWin || trafficWin.isDestroyed() || !dockEdge) return;
      const p = screen.getCursorScreenPoint();
      const b = trafficWin.getBounds();
      const wa = displayOf(b).workArea;

      if (collapsed) {
        if (nearDockEdge(p, b, wa)) {
          hovered = true;
          expandNow();
        }
        return;
      }

      const inside = p.x >= b.x && p.x <= b.x + b.width && p.y >= b.y && p.y <= b.y + b.height;
      if (inside) {
        hovered = true;
        if (leaveTimer) {
          clearTimeout(leaveTimer);
          leaveTimer = null;
        }
      } else if (hovered && !leaveTimer) {
        // 移开一会儿再收，避免手一抖就缩回去
        leaveTimer = setTimeout(() => {
          leaveTimer = null;
          hovered = false;
          collapseNow();
        }, 650);
      }
    }, 150);
  }

  trafficWin.on('moved', () => {
    if (!trafficWin || snapGuard) return;
    const [x, y] = trafficWin.getPosition();
    const [w, h] = trafficWin.getSize();
    const b = { x, y, width: w, height: h };
    const wa = displayOf(b).workArea;

    // 用「到边或越界」判断，而不是绝对距离：
    // 窗口被拖出屏幕一半时 x 已经是负数，Math.abs(x - wa.x) 会大于阈值，就判不出来了
    let edge = null;
    if (x <= wa.x + SNAP) edge = 'left';
    else if (x + w >= wa.x + wa.width - SNAP) edge = 'right';
    else if (y <= wa.y + SNAP) edge = 'top';
    else if (y + h >= wa.y + wa.height - SNAP) edge = 'bottom';

    if (!edge) {
      // 拖回屏幕中间：解除停靠
      if (dockEdge) {
        stopDockWatch();
        dockEdge = null;
        collapsed = false;
        hovered = false;
      }
      store.write('trafficPos.json', { x, y });
      return;
    }

    // 先贴齐（四边都贴）
    const eb = expandedBounds(edge, b, wa);
    dockEdge = edge;
    collapsed = false;
    hovered = false;
    setGuard(240);
    trafficWin.setBounds(eb);
    store.write('trafficPos.json', { x: eb.x, y: eb.y });

    // 停一下再收进去，让人看清「贴上了」
    if (!dockTimer) startDockWatch();
    if (collapseTimer) clearTimeout(collapseTimer);
    collapseTimer = setTimeout(() => {
      collapseTimer = null;
      if (dockEdge === edge && !hovered) collapseNow();
    }, 600);
  });
  trafficWin.on('closed', () => {
    stopDockWatch();
    trafficWin = null;
    stopTrafficLoop();
  });

  startTrafficLoop();
  return trafficWin;
}

ipcMain.handle('traffic:toggle', () => {
  if (trafficWin && !trafficWin.isDestroyed()) {
    trafficWin.close();
    return false;
  }
  createTrafficWindow();
  return true;
});

ipcMain.on('traffic:close', () => {
  if (trafficWin && !trafficWin.isDestroyed()) trafficWin.close();
});

function createWindow() {
  // 已有主窗口就不再建；正在创建时并发调用也直接返回，避免一次点击建出两个
  if (creatingWindow) return win;
  if (win && !win.isDestroyed()) return win;
  creatingWindow = true;
  try {
    return buildMainWindow();
  } finally {
    creatingWindow = false;
  }
}

function buildMainWindow() {
  bootLog('createWindow 开始');
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1080,
    minHeight: 660,
    show: false,
    backgroundColor: '#0e1015',
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#0e1015',
      symbolColor: '#9aa3b2',
      height: 44,
    },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });

  bootLog('BrowserWindow 已创建，加载页面');
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.webContents.on('did-fail-load', (e, code, desc, url) => bootLog(`did-fail-load ${code} ${desc} ${url}`));
  win.webContents.on('render-process-gone', (e, d) => {
    bootLog('render-process-gone ' + JSON.stringify(d));
    // 渲染进程崩溃（GPU / OOM / 被系统回收）后自动重载，避免「进程还在但白屏」。
    // 正常退出不重载；连续崩溃超过 3 次则停止重试，防止死循环。
    if (quitting || !win || win.isDestroyed()) return;
    if (d && d.reason === 'clean-exit') return;
    renderCrashCount += 1;
    if (renderCrashCount > 3) {
      bootLog('渲染进程连续崩溃 ' + renderCrashCount + ' 次，停止自动重载');
      return;
    }
    setTimeout(() => {
      if (win && !win.isDestroyed()) win.reload();
    }, 800);
  });
  win.webContents.on('did-finish-load', () => {
    renderCrashCount = 0;
    // 首帧兜底：个别机器上 ready-to-show 会被合成器拖到几秒后（页面其实早加载完了），
    // 页面 did-finish-load 就直接显示，保证窗口 0.2~0.3s 出画面。
    if (win && !win.isDestroyed() && !win.isVisible()) {
      bootLog('did-finish-load 直接显示窗口');
      try {
        win.show();
      } catch (e) {}
    }
    if (!pendingGuardNotice) return;
    win.webContents.send('net:guard-notice', pendingGuardNotice);
    pendingGuardNotice = null;
  });

  // 兜底：首帧迟迟不来（页面卡住 / GPU 异常）也要把窗口显示出来，
  // 否则进程活着但没窗口，用户只会看到「双击没反应」，而且它占着单实例锁。
  const showTimer = setTimeout(() => {
    if (win && !win.isDestroyed() && !win.isVisible()) {
      bootLog('ready-to-show 超时，强制显示窗口');
      try {
        win.show();
      } catch (e) {}
    }
  }, 8000);

  win.once('ready-to-show', () => {
    bootLog('ready-to-show');
    clearTimeout(showTimer);
    win.show();
    if (isDev) win.webContents.openDevTools({ mode: 'detach' });
  });

  // 关闭窗口 = 收进托盘（代理还在跑，用户随时要点回来）；
  // 真正退出走托盘菜单或 before-quit，那里会还原系统代理并杀掉内核
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
    if (process.platform === 'win32' && !trayTipShown) {
      trayTipShown = true;
      try {
        tray.displayBalloon({
          title: 'V2PTools 仍在后台运行',
          content: '窗口已收进托盘。要完全退出，右键托盘图标选「退出」。',
        });
      } catch (err) {
        // 系统通知不可用就算了，托盘图标本身已经说明状态
      }
    }
  });

  win.on('closed', () => {
    clearTimeout(showTimer);
    win = null;
  });

  // 调试用：V2P_DEBUG=1 时打印渲染层日志与关键节点自检结果
  // 打包版是无控制台的 GUI 程序，结果同时写到 userData/smoke.json 方便验证
  if (process.env.V2P_DEBUG) {
    const logs = [];
    const writeSmoke = (payload) => {
      try {
        fs.writeFileSync(path.join(app.getPath('userData'), 'smoke.json'), JSON.stringify(payload, null, 2), 'utf8');
      } catch (e) {}
    };
    win.webContents.on('console-message', (e, level, message) => {
      logs.push(message);
      console.log('[renderer]', message);
    });
    win.webContents.on('did-finish-load', async () => {
      try {
        const probe = await win.webContents.executeJavaScript(
          `({ title: document.title,
              apiKeys: Object.keys(window.api || {}).length,
              hasProxyBtn: !!document.querySelector('#btnProxy'),
              hasProxyBadge: !!document.querySelector('#proxyBadge'),
              hasPortInput: !!document.querySelector('#setProxyPort'),
              hasRouteMenu: !!document.querySelector('#proxyMenu [data-route="bypass-cn"]'),
              hasRouteSelect: !!document.querySelector('#setRouteMode'),
              brand: (document.querySelector('.brand-name') || {}).textContent,
              btnText: (document.querySelector('#btnProxyText') || {}).textContent,
              badgeText: (document.querySelector('#proxyBadgeText') || {}).textContent,
              state: typeof state !== 'undefined' ? { nodes: state.nodes.length, route: state.settings.routeMode, proxy: state.proxy } : null })`
        );
        writeSmoke({ ok: true, probe, logs, at: new Date().toISOString() });
        console.log('[smoke]', JSON.stringify(probe));
      } catch (err) {
        writeSmoke({ ok: false, error: err.message, logs, at: new Date().toISOString() });
        console.log('[smoke] 失败:', err.message);
      }
    });
  }

  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  return win;
}

/* ------------------------------------------------------------------ */
/* 系统代理                                                            */
/* ------------------------------------------------------------------ */

function currentSettings() {
  return { ...DEFAULT_SETTINGS, ...store.read('settings.json', {}) };
}

function sendProxyState() {
  if (!win || win.isDestroyed()) return;
  proxyStatus()
    .then((st) => win.webContents.send('proxy:state', st))
    .catch(() => {});
}

/**
 * 代理状态：见 electron/lib/proxyState.js 的状态机说明。
 * 这里只负责组装 gateway / sysproxy / settings 三份数据。
 */
async function proxyStatus() {
  const gw = gateway ? gateway.status() : { running: false, port: 0, node: null };
  const sys = sysproxy ? await sysproxy.status() : { supported: false, active: false };
  const s = store ? currentSettings() : {};

  const state = deriveProxyState(gw, sys);

  // 分流方式以谁为准：内核在跑用内核的实际值，没跑用保存的设置。
  // 详见 proxyState.js 的 pickRouteMode 注释（这里曾出现「关掉代理后改模式不生效」）。
  const routeMode = pickRouteMode(gw, s);
  const routeLabel = (ROUTE_MODES[routeMode] || ROUTE_MODES.global).label;

  // 每种状态给一句人话，避免用户对着徽标猜
  const hint = {
    off: '',
    on: `已生效：系统流量 → ${sys.server}（${routeLabel}）`,
    starting: '内核正在启动，请稍候…',
    hijacked: `系统代理已被其它程序改为 ${sys.server || '未设置'}，本工具不再生效。重新开启即可抢回。`,
    orphan: `系统代理仍指向 ${sys.server}，但代理内核已退出 —— 可能无法上网。点击可关闭并还原。`,
    foreign: `系统代理当前指向 ${sys.server}（非本工具）。开启后会被接管。`,
  }[state];

  return {
    gateway: gw,
    system: sys,
    platform: process.platform,
    routeMode,
    routeLabel,
    routeModes: ROUTE_MODES,
    state,
    stateText: state === 'on' ? `${STATE_TEXT.on}· ${routeLabel}` : STATE_TEXT[state] || STATE_TEXT.off,
    hint,
    healthy: state === 'on',
    // 「真正生效」= 内核在跑 且 系统代理指向这个内核端口
    on: state === 'on',
    // 需要用户注意的异常态
    alert: state === 'hijacked' || state === 'orphan' || state === 'foreign',
  };
}

/**
 * 开启系统代理：启动/切换到目标节点 → 把 Windows 系统代理指向本地 mixed 端口
 * @param {string} nodeId 节点 id
 */
async function enableSystemProxy(nodeId, mode = 'system') {
  if (process.platform !== 'win32') throw new Error('系统代理设置目前仅支持 Windows');
  const nodes = store.read('nodes.json', []);
  const node = nodes.find((n) => n.id === nodeId);
  if (!node) throw new Error('找不到该节点，请重新导入后再试');

  const wantTun = mode === 'tun';
  if (wantTun) {
    const ready = await checkTunReady();
    if (!ready.ok) throw new Error(ready.reasons.join('；'));
  }

  const s = currentSettings();
  const wantPort = Number(s.systemProxyPort) || DEFAULT_PORT;
  // TUN 语义就是「整机全走代理」：TUN 下强制全局分流，系统代理模式才沿用用户选的分流模式。
  // 用户自定义站点规则（forceProxyDomains / overseasDnsDomains）在两种模式下都保留。
  const routeMode = wantTun ? 'global' : ROUTE_MODES[s.routeMode] ? s.routeMode : 'global';
  const bypass = s.systemProxyBypass && String(s.systemProxyBypass).trim() ? String(s.systemProxyBypass).trim() : DEFAULT_BYPASS;

  const sameNode = gateway.running && gateway.node && gateway.node.id === node.id;
  const sameMode = !!gateway.tunMode === wantTun;
  if (!sameNode || gateway.port !== wantPort || gateway.routeMode !== routeMode || !sameMode) {
    await gateway.start(node, { port: wantPort, routeMode, tun: wantTun });
  }

  // ② 代理逻辑：绝不把系统代理指向一个没验证过的端口。
  // 内核刚报过「启动成功」但下一秒就退了，若此时写入 ProxyEnable=1，
  // 整机立刻断网 —— 这正是本次事故最危险的窗口。
  const healthy = await gateway.alive().catch(() => false);
  if (!healthy) {
    await gateway.stop().catch(() => {});
    throw new Error('代理内核未通过存活校验，已取消开启系统代理（网络设置未改动）');
  }

  if (wantTun) {
    // TUN 已经在网卡层接管全部流量，再挂系统代理就是双重代理，必须还原掉
    await sysproxy.restore().catch(() => {});
    // 内核说起来了不代表 TUN 真接管：网卡被禁用时内核照样打印 listening，
    // 而系统里没有 198.18.0.1、没有路由，流量全走直连。这种「假成功」必须当场拆穿。
    const th = gateway.status().tunHealth;
    if (!th || !th.ok) {
      await gateway.stop().catch(() => {});
      throw new Error('TUN 未能真正接管流量（' + ((th && th.detail) || '网卡未生效') + '），已停止内核；请改用系统代理或重启系统后再试');
    }
  } else {
    try {
      await sysproxy.apply({ port: gateway.port, bypass, winhttp: !!s.systemProxyWinhttp });
      // 写回读校验：注册表写失败 / 被别的软件瞬间抢走，都要立刻回滚
      const st = await sysproxy.status();
      if (!st.active) {
        await sysproxy.restore().catch(() => {});
        await gateway.stop().catch(() => {});
        throw new Error('系统代理写入后校验失败（可能被其它代理软件抢占），已自动回滚');
      }
    } catch (err) {
      await sysproxy.restore().catch(() => {});
      await gateway.stop().catch(() => {});
      throw err;
    }
  }

  // 记住这次的开启状态：下次启动应用自动恢复，省得每次手动点「启动」
  try {
    store.write('settings.json', {
      ...currentSettings(),
      proxyOn: true,
      lastNodeId: node.id,
      lastProxyMode: wantTun ? 'tun' : 'system',
    });
  } catch (err) {}

  sendProxyState();
  const conflicts = await detectConflicts().catch(() => null);
  const st = await proxyStatus();
  return { ...st, conflicts };
}

/** 关闭系统代理：先还原系统设置，再停内核（避免流量打到已关闭的端口） */
async function disableSystemProxy() {
  let restoreErr = null;
  if (sysproxy) {
    try {
      await sysproxy.restore();
    } catch (err) {
      restoreErr = err;
      // ③ 关闭逻辑：还原失败绝不能把用户留在「代理指向死端口」的状态。
      // 哪怕完整快照写不回去，也要先把开关关掉、把失效地址清掉。
      try {
        await sysproxy.forceDirect();
      } catch (e) {
        /* 已经尽力，错误信息交给上层提示 */
      }
    }
  }
  // 只有确认系统设置已安全复位，才停内核
  const sys = await sysproxy.status().catch(() => ({ proxyEnable: 1 }));
  if (!restoreErr || sys.proxyEnable === 0) {
    if (gateway) await gateway.stop().catch(() => {});
  }
  // 主动关闭 = 下次启动不要再自动开
  try {
    store.write('settings.json', { ...currentSettings(), proxyOn: false });
  } catch (err) {}
  sendProxyState();
  if (restoreErr && sys.proxyEnable !== 0) {
    throw new Error('还原系统代理失败：' + restoreErr.message + '（请用「一键修复网络」复位）');
  }
  return proxyStatus();
}

/**
 * 启动时恢复上次的代理状态：上次是开着的，就自动把内核拉起来并接管系统代理。
 * 用户主动关过（settings.proxyOn=false）则保持关闭，不会强行打开。
 */
async function restoreProxyOnLaunch() {
  const s = currentSettings();
  if (!s.proxyOn) return;
  const nodes = store.read('nodes.json', []);
  const usable = (nodes || []).filter((n) => n && n.type && n.server && n.port && n.status === 'ok');
  const pick = (nodes || []).find((n) => n.id === s.lastNodeId) || usable[0];
  if (!pick) {
    bootLog('自动恢复代理跳过：没有可用节点');
    return;
  }
  // 等窗口先出来，避免启动阶段和内核启动抢占
  setTimeout(() => {
    enableSystemProxy(pick.id, s.lastProxyMode === 'tun' ? 'tun' : 'system')
      .then(() => bootLog('已自动恢复上次的代理状态'))
      .catch((err) => bootLog('自动恢复代理失败: ' + (err && err.message)));
  }, 1500);
}

/* ------------------------------------------------------------------ */
/* 代理状态看守：把「已关闭」之外的异常态主动推给界面                     */
/* ------------------------------------------------------------------ */

let watchTimer = null;
let lastWatchSig = '';
let watchFails = 0;
let deadTicks = 0;

/**
 * 定期自检：
 *  1. 内核是否还活着（external-controller + mixed 端口）
 *  2. 系统代理是否还指向本工具（防止被其它软件改掉）
 *  3. 每 30s 做一次真实出口探测，保证绿灯不是假的
 * 只有状态签名变化时才推送，避免界面频繁重绘。
 *
 * 空闲时（系统代理没开）自动放慢到 20s，别为了看一个「还是关着」白白跑 reg query。
 */
const WATCH_IDLE_MS = 25000;
const WATCH_ACTIVE_MS = 8000;
const WATCH_MAX_BACKOFF = 60000;

function startProxyWatch() {
  if (watchTimer) return;
  let tick = 0;

  const schedule = () => {
    const active = !!(gateway && gateway.running);
    // 连续失败时指数退避，避免在受限环境下疯狂刷日志
    const base = active ? WATCH_ACTIVE_MS : WATCH_IDLE_MS;
    const delay = watchFails ? Math.min(base * Math.pow(2, watchFails), WATCH_MAX_BACKOFF) : base;
    watchTimer = setTimeout(run, delay);
  };

  const run = async () => {
    watchTimer = null;
    if (!gateway || !win || win.isDestroyed()) return schedule();
    tick += 1;
    try {
      // 1. 内核存活自检（不依赖外部命令，先做）
      if (gateway.running) {
        const alive = await gateway.alive();
        gateway.aliveFlag = alive;
        // ⑥ 断网机制：内核僵了而系统代理还指着它 = 整机断网。
        // 连续两次自检失败就先复位网络，不让用户「开着代理却上不了网」等人工发现。
        deadTicks = alive ? 0 : deadTicks + 1;
        if (!alive) bootLog('看守：网关内核无响应，标记为异常 (' + deadTicks + ')');
        if (deadTicks >= 2) {
          deadTicks = 0;
          bootLog('看守：内核连续无响应，自动还原系统代理');
          await sysproxy.restore().catch(() => sysproxy.forceDirect().catch(() => {}));
          await gateway.stop().catch(() => {});
          if (win && !win.isDestroyed()) {
            win.webContents.send('proxy:error', '代理内核已失去响应，系统代理已自动还原（可用「一键修复网络」复查）');
          }
        }
        // 3. 每 30s（约 6 个 tick）做一次真实出口探测
        if (alive && tick % 8 === 0) await gateway.probeWithCache({ timeout: 8000 });
      } else {
        gateway.aliveFlag = false;
        deadTicks = 0;
      }

      // 2. 系统代理是否被外部改动（这一步要调 reg query）
      const st = await proxyStatus();
      watchFails = 0;
      const probe = st.gateway.lastProbe;
      const sig = `${st.state}|${st.gateway.port}|${st.gateway.node ? st.gateway.node.id : ''}|${st.system.server}|${probe ? probe.ok : ''}|${probe ? probe.ip : ''}`;
      if (sig !== lastWatchSig) {
        lastWatchSig = sig;
        win.webContents.send('proxy:state', st);
      }
    } catch (e) {
      // 权限受限（沙箱）或系统调用失败：计数退避，只在首次记录，别刷屏
      watchFails += 1;
      if (watchFails === 1) bootLog('看守循环异常（将自动退避重试）: ' + e.message);
    }
    schedule();
  };

  schedule();
}

function stopProxyWatch() {
  if (watchTimer) clearTimeout(watchTimer);
  watchTimer = null;
}

/* ------------------------------------------------------------------ */
/* 初始化                                                              */
/* ------------------------------------------------------------------ */



/** 老默认值（并发 8 / 延迟 8s / 测速 20s / 10MB）迁移到更快的档位；只迁移仍是旧默认的设置，不动自定义值 */
function migratePerfDefaults() {
  try {
    const raw = store.read('settings.json', {}) || {};
    const next = {};
    if (raw.concurrency === 8) next.concurrency = DEFAULT_SETTINGS.concurrency;
    if (raw.latencyTimeout === 8000) next.latencyTimeout = DEFAULT_SETTINGS.latencyTimeout;
    if (raw.speedTimeout === 20000) next.speedTimeout = DEFAULT_SETTINGS.speedTimeout;
    if (raw.speedBytes === 10) next.speedBytes = DEFAULT_SETTINGS.speedBytes;
    if (Object.keys(next).length) {
      store.write('settings.json', Object.assign({}, raw, next));
      bootLog('性能默认值已迁移: ' + JSON.stringify(next));
    }
  } catch (e) {
    bootLog('性能默认值迁移失败: ' + e.message);
  }
}

/** 睡眠/休眠唤醒后：内核常常已经被系统掐掉，系统代理却还指着它 = 断网。
 *  这里立刻探活，不活就按上次的节点把代理重建起来，比等 8s 看守循环快得多。 */
async function recoverAfterResume() {
  try {
    const s = currentSettings();
    if (!s.proxyOn) return;
    if (gateway && gateway.running) {
      const alive = await gateway.alive().catch(() => false);
      if (alive) {
        sendProxyState();
        return;
      }
      // 进程还在但端口不通：先清掉僵尸内核，再重建
      await gateway.stop({ silent: true }).catch(() => {});
    }
    const nodes = store.read('nodes.json', []);
    const pick = (nodes || []).find((n) => n.id === s.lastNodeId) || (nodes || []).find((n) => n && n.status === 'ok');
    if (!pick) {
      bootLog('唤醒恢复跳过：没有可用节点');
      return;
    }
    bootLog('唤醒后重建代理: ' + pick.id);
    await enableSystemProxy(pick.id, s.lastProxyMode === 'tun' ? 'tun' : 'system');
    bootLog('唤醒后代理已恢复');
  } catch (e) {
    bootLog('唤醒恢复失败: ' + (e && e.message));
  }
}

/** 开机网络安全体检：reg/powershell 调用较重，放到窗口之后异步执行，避免阻塞首屏 */
async function runStartupGuard() {
  const __t0 = Date.now();
  // 等自动恢复把内核拉起来再体检：否则体检可能把刚设好的系统代理当成「遗留残留」拆掉
  const __waitStart = Date.now();
  while (!(gateway && gateway.running) && Date.now() - __waitStart < 6000) {
    await new Promise((r) => setTimeout(r, 200));
  }
  // 自动恢复已经接管系统代理（内核在跑）时跳过体检：
  // 否则 recoverIfStale 会把刚设好的代理当成「上次遗留的残留」还原掉。
  if (gateway && gateway.running) {
    bootLog('开机体检跳过：自动恢复已接管系统代理');
    return;
  }
  bootLog('Gateway 就绪，开始开机网络安全体检');
  /**
   * ④ 恢复逻辑 / ⑥ 断网机制：开机第一件事是检查上次异常退出有没有把
   * 系统代理锁死在失效端口。这一步必须发生在「开窗口」和「用户点开启」之前，
   * 否则用户连界面里的自检都打不开（流量都进黑洞了）。
   *
   * 只看「确定是本工具留下的 + 端口确实没人监听」的项，绝不整体重置网络：
   * 其它代理软件正在用的端口是活的，不会被误伤。
   */
  try {
    const s0 = currentSettings();
    const report = await netGuard.inspect(sysproxy, {
      preferredPort: Number(s0.systemProxyPort) || DEFAULT_PORT,
      gatewayRunning: false,
      probe: false, // 开机不额外做外网探测，避免拖慢启动
    });
    if (report.findings.length) {
      const fixed = await netGuard.repair(sysproxy, {
        preferredPort: Number(s0.systemProxyPort) || DEFAULT_PORT,
        gatewayRunning: false,
        probe: false,
      });
      const critical = report.findings.filter((f) => f.level === 'critical');
      if (critical.length) {
        pendingGuardNotice = {
          level: fixed.ok ? 'warn' : 'err',
          title: fixed.ok ? '已自动修复上次遗留的代理设置' : '代理残留修复未完成',
          text: fixed.summary,
          details: fixed.actions.map((a) => `${a.ok ? '✓' : '✗'} ${a.label}${a.message ? '：' + a.message : ''}`),
        };
      }
      bootLog('开机自愈：' + fixed.summary);
    }
    // 兼容旧路径：备份/标记指向同一地址但端口仍活着时也做一次常规还原
    const rec = await sysproxy.recoverIfStale();
    if (rec.recovered) bootLog('已还原上次遗留的系统代理设置: ' + rec.target);
  } catch (e) {
    bootLog('开机网络安全体检失败: ' + e.message);
  }
  bootLog('开机网络体检耗时 ' + (Date.now() - __t0) + 'ms');
}

/**
 * 开机自启（最高权限计划任务）。
 *
 * Run 键只能以标准用户启动，而 TUN 要建虚拟网卡必须管理员 —— 这就是「TUN 能开，
 * 重启后开不起来」的根因。这里改成计划任务 + HighestAvailable，登录后静默提权启动。
 *
 * 非提权实例改不了任务，只记录原因，不阻塞启动；
 * 换版本目录后旧任务指向旧 exe，所以每次启动都要对齐一次（幂等，参数一致时不动注册表）。
 */
async function ensureAutoStart(force = false) {
  try {
    const s = (store && store.read('settings.json')) || {};
    if (!force && s.autoStart === false) {
      // 用户关掉「开机自启」时要把已注册的计划任务一起删掉，
      // 否则设置里关了、重启照样自己起来（1.6.8 及以前只跳过创建，不删旧任务）。
      const elevated = await isElevated();
      if (!elevated) return { ok: false, skipped: true, reason: '用户已关闭开机自启（需管理员权限才能删除任务）' };
      const q = await autostart.query().catch(() => ({ exists: false }));
      if (!q || !q.exists) return { ok: true, skipped: true, removed: false, reason: '用户已关闭开机自启（任务本就不存在）' };
      const rm = await autostart.remove();
      bootLog(rm.ok ? '已按设置删除开机自启任务' : '删除开机自启任务失败: ' + (rm.error || ''));
      return { ok: rm.ok, skipped: true, removed: rm.ok, reason: '用户已关闭开机自启' };
    }
    const elevated = await isElevated();
    const r = await autostart.ensure({ exePath: process.execPath, elevated, delaySeconds: 20 });
    if (r.ok && r.changed) {
      bootLog((r.created ? '已注册开机自启：' : '已更新开机自启指向：') + process.execPath);
    } else if (!r.ok && !r.skipped) {
      bootLog('注册开机自启失败: ' + (r.error || ''));
    } else if (r.skipped && !elevated) {
      bootLog('开机自启未更新：' + (r.reason || '需要管理员权限'));
    }
    return r;
  } catch (e) {
    bootLog('开机自启处理异常: ' + e.message);
    return { ok: false, error: e.message };
  }
}

app.whenReady().then(async () => {
  if (!gotLock) return; // 第二个实例已经在 second-instance 里处理完，不再初始化内核
  bootLog('whenReady 触发');
  const userData = app.getPath('userData');
  store = new Store(userData);
  nativeTheme.themeSource = 'dark';
  migratePerfDefaults();

  core = new CoreManager({
    corePath: resolveCorePath(),
    dataDir: path.join(userData, 'core-data'),
    onLog: (msg) => {
      if (win && !win.isDestroyed()) win.webContents.send('core:log', msg);
    },
  });

  bootLog('Store/CoreManager 就绪');
  sysproxy = new SystemProxy({ dataDir: path.join(userData, 'sysproxy') });
  // 登录兜底守护（幂等）：进程被强杀 / 关机来不及还原 / 重启后本工具没自启时，
  // 由它在下一次登录时把「指向死端口的系统代理」复位，避免整机连国内 IP 都打不开。
  sysproxy
    .installBootGuard()
    .then((r) => {
      if (!r.ok && !r.skipped) bootLog('安装开机守护失败: ' + (r.error || ''));
    })
    .catch(() => {});

  // 自启任务要等 store 就绪；异步跑，不挡首屏（schtasks 实测量到 0.2~0.6s）
  setTimeout(() => {
    ensureAutoStart().catch(() => {});
  }, 1500);

  gateway = new Gateway({
    corePath: resolveCorePath(),
    rulesDir: resolveRulesDir(),
    dataDir: path.join(userData, 'gateway'),
    onLog: (msg) => {
      if (win && !win.isDestroyed()) win.webContents.send('core:log', msg);
    },
    onExit: async ({ error }) => {
      // 内核意外退出：立刻还原系统代理，否则整台电脑会断网。
      // ③ 关闭逻辑：还原失败再走护栏的定点修复，绝不留「指向死端口」的状态。
      try {
        const sys = await sysproxy.status();
        if (sys.active) await sysproxy.restore();
        const after = await sysproxy.status();
        if (after.proxyEnable === 1 && after.server.startsWith('127.')) {
          await netGuard.repair(sysproxy, guardOpts({ probe: false }));
        }
      } catch (e) {
        bootLog('内核退出后还原系统代理失败: ' + e.message);
      }
      sendProxyState();
      if (win && !win.isDestroyed()) {
        win.webContents.send('proxy:error', error || '代理内核已退出，系统代理已自动还原');
      }
    },
  });

  bootLog('Gateway 就绪');
  // 首屏优先：开机体检要跑 reg query / powershell（本机实测 4~5s），
  // 不能再挡在首帧前面；改为窗口创建之后异步执行。
  bootLog('开始创建窗口');
  ensureMainWindow();
  createTray();
  bootLog('窗口创建完成');
  restoreProxyOnLaunch();

  // 启动阶段来的「再点一次」请求，现在窗口已经在了，补一次聚焦
  if (pendingSecondLaunch) {
    pendingSecondLaunch = false;
    setTimeout(() => ensureMainWindow({ flash: true }), 200);
  }
  // 兜底：老版本或异常路径可能留下重复主窗口，启动 2 秒后再清一次（只动主窗口）
  setTimeout(() => ensureMainWindow(), 2000);

  runStartupGuard();
  // 睡眠唤醒 / 解锁后立刻检查内核，而不是等看守循环（8~25s）
  try {
    powerMonitor.on('resume', () => recoverAfterResume());
    powerMonitor.on('unlock-screen', () => recoverAfterResume());
  } catch (e) {
    bootLog('注册唤醒恢复失败: ' + e.message);
  }
  startProxyWatch();

  // 自动化冒烟测试用：启动后自动退出（会走完整的还原 + 退出流程）
  if (process.env.V2P_EXIT_AFTER) {
    setTimeout(() => app.quit(), Number(process.env.V2P_EXIT_AFTER) || 5000);
  }

  app.on('activate', () => {
    ensureMainWindow();
  });
});

app.on('window-all-closed', () => {
  // 有托盘时窗口只是隐藏，进程继续跑（代理还在工作）；
  // 托盘创建失败才走传统退出，避免留下看不见的后台进程
  if (!tray && process.platform !== 'darwin') app.quit();
});

app.on('before-quit', async (e) => {
  if (quitting) return;
  quitting = true;
  e.preventDefault();
  stopProxyWatch();
  stopTrafficLoop();
  if (trafficWin && !trafficWin.isDestroyed()) {
    try {
      trafficWin.destroy();
    } catch (err) {
      /* 已销毁 */
    }
  }
  const __q0 = Date.now();
  bootLog('退出流程开始');
  try {
    // 退出前必须还原系统代理，否则用户会「上不了网」。
    // 关机留给应用的窗口很短：先同步关开关（毫秒级），再把「还原快照」和「停内核」并行跑，
    // 各自带短超时，绝不串行叠加等待。
    const withTimeout = (p, ms) =>
      Promise.race([Promise.resolve(p).catch(() => {}), new Promise((r) => setTimeout(r, ms))]);

      // 停内核放到「代理开关已关」之后执行：先关开关再杀内核，中间不留断网窗口
      const stopLater = [];
      const queueStop = (fn, ms) => stopLater.push(() => withTimeout(fn(), ms));
      if (gateway) queueStop(() => gateway.stop(), 900);
      if (core) queueStop(() => core.stop(), 900);

    if (sysproxy) {
      // ① 同步先关开关：哪怕后面异步还原被系统掐断，也只会剩「直连 + 没人用的地址」
      try {
        sysproxy.disableSync();
      } catch (e) {}
      // 还原快照是「尽力而为」：disableSync 已同步把开关关掉，
      // 这里不再 await 它（一次 restore 要跑好几个 reg/powershell，约 1~2s），
      // 否则用户每次关闭都要多等 2 秒。写不完最多留个没人用的地址，不会断网。
      withTimeout(sysproxy.restore(), 1500).then(() => {
        sysproxy.status().catch(() => ({})).then((st) => {
          if (st.proxyEnable === 1) withTimeout(sysproxy.forceDirect(), 1000);
        });
      });
      }
    await Promise.allSettled(stopLater.map((fn) => fn()));
    bootLog('退出流程耗时 ' + (Date.now() - __q0) + 'ms');
  } finally {
    app.exit(0);
  }
});

/* ------------------------------------------------------------------ */
/* IPC                                                                 */
/* ------------------------------------------------------------------ */

ipcMain.handle('app:info', async () => {
  const coreVersion = await core.version();
  return {
    appVersion: app.getVersion(),
    electron: process.versions.electron,
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    coreVersion,
    corePath: core.corePath,
    coreFound: fs.existsSync(core.corePath),
    userData: app.getPath('userData'),
  };
});

ipcMain.handle('store:get', (e, key) => {
  if (key === 'nodes') return store.read('nodes.json', []);
  if (key === 'settings') return { ...DEFAULT_SETTINGS, ...store.read('settings.json', {}) };
  if (key === 'sources') return store.read('sources.json', []);
  return null;
});

ipcMain.handle('store:set', (e, key, value) => {
  if (key === 'nodes') return store.write('nodes.json', value);
  if (key === 'settings') {
    // 代理运行态字段由主进程独占维护。界面里的 settings 是启动时的快照，
    // 用户先点过「启动」、再来保存设置时，快照里的 proxyOn 还是 false，
    // 整包覆盖会把自动恢复标记抹掉 —— 下次启动就不自动开代理了。
    const { proxyOn, lastNodeId, lastProxyMode } = currentSettings();
    const wrote = store.write('settings.json', { ...(value || {}), proxyOn, lastNodeId, lastProxyMode });
    // 开关「开机自启」立刻生效，不必等下次启动：关了就删任务，开了就重建。
    ensureAutoStart().catch(() => {});
    return wrote;
  }
  if (key === 'sources') return store.write('sources.json', value);
  return false;
});

ipcMain.handle('import:parse', (e, payload) => {
  const { text, opts } = payload || {};
  const res = parser.parseText(text, opts || {});
  return res;
});

/**
 * 订阅拉取走哪个代理：
 *   1) 设置里显式填的「订阅拉取代理」
 *   2) 本机代理内核正在跑 → 自动借用它的 mixed 端口
 *   3) 本机开着别的客户端（Clash Verge 7897 / v2rayN 10809 …）→ 探到哪个借哪个
 *   4) 都没有 → 直连（失败后还有「借道可用节点」兜底）
 * 被墙的订阅站只有 1)–3) 能通，这也是「订阅拉取超时」的根因。
 */
let localProxyCache = { at: 0, port: 0 };

async function resolveSubProxy() {
  const s = currentSettings();
  const explicit = normalizeProxy(s.subProxy);
  if (explicit) return { proxy: explicit, auto: false };

  const gw = gateway ? gateway.status() : null;
  if (gw && gw.running && gw.port) {
    return { proxy: `127.0.0.1:${gw.port}`, auto: true };
  }

  // 扫本机端口有成本（最坏 7×350ms），缓存 60 秒
  if (Date.now() - localProxyCache.at > 60000) {
    localProxyCache = { at: Date.now(), port: await detectLocalProxy() };
  }
  if (localProxyCache.port) {
    return { proxy: `127.0.0.1:${localProxyCache.port}`, auto: true };
  }
  return { proxy: '', auto: false };
}

/* ------------------------------------------------------------------ */
/* 借道「已检测可用的节点」拉订阅                                        */
/* ------------------------------------------------------------------ */

const NODE_PROXY_TTL = 60000;
let nodeProxy = { at: 0, nodeId: '' };

/** 检测通过、按延迟排序的节点（借道时优先用最快的） */
function usableNodes() {
  return store
    .read('nodes.json', [])
    .filter((n) => n && n.status === 'ok' && n.type && n.server && n.port)
    .sort((a, b) => (a.latency == null ? 1e9 : a.latency) - (b.latency == null ? 1e9 : b.latency));
}

async function ensureNodeProxy(nodes) {
  const fresh =
    nodeProxy.nodeId &&
    Date.now() - nodeProxy.at < NODE_PROXY_TTL &&
    core &&
    core.running &&
    nodes.some((n) => n.id === nodeProxy.nodeId);
  if (fresh) return;
  await core.start(nodes);
  nodeProxy = { at: Date.now(), nodeId: nodes[0].id };
}

/** 依次尝试前几个可用节点，谁先拉到内容用谁 */
async function fetchViaNodes(url) {
  const nodes = usableNodes().slice(0, 3);
  if (!nodes.length) return null;
  await ensureNodeProxy(nodes);

  const errors = [];
  for (const n of nodes) {
    const port = core.portOf(n.id);
    if (!port) continue;
    try {
      // eslint-disable-next-line no-await-in-loop
      const text = await fetchSubscription(url, { proxy: `127.0.0.1:${port}`, timeout: 20000 });
      if (text && text.trim()) return { text, node: n };
    } catch (err) {
      errors.push(`${n.name || n.server}：${err.message}`);
    }
  }
  throw new Error(errors[0] || '通过节点拉取失败');
}

ipcMain.handle('import:fetch', async (e, url) => {
  const { proxy, auto } = await resolveSubProxy();
  let text = null;
  let viaNode = null;
  let directErr = null;

  try {
    text = await fetchSubscription(url, { proxy });
  } catch (err) {
    directErr = err;
  }

  // 直连/代理都失败 → 借道已检测可用的节点再试一次。
  // 之前要求「gateway 没在跑」才借道，导致开着系统代理时永远借不了：
  // 系统代理的 7890 是按分流规则转发的，「绕过大陆」模式下订阅域名被判成
  // 直连就等于直连访问被墙的 Cloudflare，必然失败。
  // 检测内核是独立进程 + 独立端口，与 gateway 不冲突，只避开测速中（抢内核）。
  if (!text && !runner) {
    try {
      const r = await fetchViaNodes(url);
      if (r) {
        text = r.text;
        viaNode = r.node;
      }
    } catch (err) {
      /* 节点也失败时，报直连的原因更有参考价值 */
    }
  }

  if (!text) {
    const hint = auto ? `；已自动借用本机代理 127.0.0.1:${proxy.split(':').pop()}` : '';
    throw new Error(`${(directErr && directErr.message) || '订阅拉取失败'}${hint}`);
  }

  const res = parser.parseText(text, { group: new URL(url).hostname, source: url });
  return {
    nodes: res.nodes,
    errors: res.errors,
    format: res.format,
    bytes: text.length,
    viaProxy: proxy || '',
    autoProxy: auto,
    viaNode: viaNode ? { id: viaNode.id, name: viaNode.name || viaNode.server, latency: viaNode.latency } : null,
  };
});

ipcMain.handle('import:file', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: '选择代理配置文件',
    properties: ['openFile'],
    filters: [
      { name: '代理配置', extensions: ['txt', 'yaml', 'yml', 'json', 'conf', 'list'] },
      { name: '全部文件', extensions: ['*'] },
    ],
  });
  if (r.canceled || !r.filePaths.length) return null;
  const file = r.filePaths[0];
  const text = fs.readFileSync(file, 'utf8');
  const res = parser.parseText(text, { group: path.basename(file), source: file });
  return { file, text, ...res };
});

ipcMain.handle('test:run', async (e, payload) => {
  if (runner) return { error: '已有测试任务在运行' };
  const { nodes, mode, settings } = payload || {};
  if (!nodes || !nodes.length) return { error: '没有可测试的节点' };

  runner = new Runner({
    core,
    settings: settings || {},
    emit: (ev) => {
      if (win && !win.isDestroyed()) win.webContents.send('test:event', ev);
    },
  });

  try {
    const r = await runner.run(nodes, mode || 'full');
    return r;
  } catch (err) {
    return { error: err.message };
  } finally {
    runner = null;
    await core.stop();
  }
});

ipcMain.handle('test:cancel', async () => {
  if (runner) runner.cancel();
  return true;
});

ipcMain.handle('core:restart', async (e, nodes) => {
  await core.start(nodes || []);
  return { ok: true, ports: core.portMap.size };
});

ipcMain.handle('export:save', async (e, payload) => {
  const { format, content, defaultName } = payload || {};
  const filters =
    format === 'json'
      ? [{ name: 'JSON', extensions: ['json'] }]
      : format === 'csv'
        ? [{ name: 'CSV', extensions: ['csv'] }]
        : [{ name: '文本', extensions: ['txt'] }];
  const r = await dialog.showSaveDialog(win, {
    title: '导出结果',
    defaultPath: defaultName || 'iphealth-export',
    filters,
  });
  if (r.canceled || !r.filePath) return { ok: false };
  fs.writeFileSync(r.filePath, content, 'utf8');
  return { ok: true, path: r.filePath };
});

/** 导出为 sing-box 配置（JSON） */
ipcMain.handle('export:singbox', async (e, payload) => {
  const { nodes, defaultName } = payload || {};
  let built;
  try {
    built = buildSingBox(nodes || []);
  } catch (err) {
    return { ok: false, error: err.message };
  }
  if (!built.count) {
    return { ok: false, error: '所选节点类型暂不支持导出为 sing-box' };
  }
  const r = await dialog.showSaveDialog(win, {
    title: '导出 sing-box 配置',
    defaultPath: defaultName || 'v2ptools-singbox',
    filters: [{ name: 'sing-box 配置', extensions: ['json'] }],
  });
  if (r.canceled || !r.filePath) return { ok: false, canceled: true };
  fs.writeFileSync(r.filePath, JSON.stringify(built.config, null, 2), 'utf8');
  return { ok: true, path: r.filePath, count: built.count, skipped: built.skipped };
});

/* ------------------------------------------------------------------ */
/* 备份 / 还原 / 恢复出厂                                               */
/* ------------------------------------------------------------------ */

/** 备份：把节点、订阅、设置打成一个 JSON，换机器/重装前存一份 */
ipcMain.handle('data:backup', async () => {
  const payload = {
    app: 'V2PTools',
    version: app.getVersion(),
    exportedAt: new Date().toISOString(),
    nodes: store.read('nodes.json', []),
    sources: store.read('sources.json', []),
    settings: store.read('settings.json', {}),
  };
  const r = await dialog.showSaveDialog(win, {
    title: '备份配置',
    defaultPath: 'v2ptools-backup-' + new Date().toISOString().slice(0, 10) + '.json',
    filters: [{ name: 'V2PTools 备份', extensions: ['json'] }],
  });
  if (r.canceled || !r.filePath) return { ok: false, canceled: true };
  fs.writeFileSync(r.filePath, JSON.stringify(payload, null, 2), 'utf8');
  return { ok: true, path: r.filePath, nodes: payload.nodes.length, sources: payload.sources.length };
});

/** 还原：读备份覆盖当前数据，先停代理免得旧配置残留 */
ipcMain.handle('data:restore', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: '选择备份文件',
    properties: ['openFile'],
    filters: [{ name: 'V2PTools 备份', extensions: ['json'] }],
  });
  if (r.canceled || !r.filePaths || !r.filePaths.length) return { ok: false, canceled: true };

  let data;
  try {
    data = JSON.parse(fs.readFileSync(r.filePaths[0], 'utf8'));
  } catch (err) {
    return { ok: false, error: '文件不是合法 JSON' };
  }
  if (!data || !Array.isArray(data.nodes)) return { ok: false, error: '这不是 V2PTools 的备份文件' };

  await disableSystemProxy().catch(() => {});
  store.write('nodes.json', data.nodes);
  if (Array.isArray(data.sources)) store.write('sources.json', data.sources);
  if (data.settings && typeof data.settings === 'object') store.write('settings.json', data.settings);
  sendProxyState();
  return { ok: true, nodes: data.nodes.length, sources: (data.sources || []).length };
});

/** 恢复出厂：清空所有本地数据（节点 / 订阅 / 设置），并还原系统代理 */
ipcMain.handle('data:reset', async () => {
  await disableSystemProxy().catch(() => {});
  store.write('nodes.json', []);
  store.write('sources.json', []);
  store.write('settings.json', {});
  // 悬浮窗位置、列宽、列顺序这些界面痕迹也一并清掉
  for (const f of ['trafficPos.json']) {
    try {
      fs.unlinkSync(store.file(f));
    } catch (e) {
      /* 不存在就算了 */
    }
  }
  sendProxyState();
  return { ok: true };
});

/** 导出为 Clash / mihomo 配置（YAML）—— 同步自 IPHealth 1.0.3 */
ipcMain.handle('export:clash', async (e, payload) => {
  const { nodes, defaultName, opts } = payload || {};
  let built;
  try {
    built = clash.buildClashYaml(nodes || [], opts || {});
  } catch (err) {
    return { ok: false, error: err.message };
  }
  const r = await dialog.showSaveDialog(win, {
    title: '导出 Clash 配置',
    defaultPath: defaultName || 'v2ptools-clash',
    filters: [{ name: 'Clash 配置', extensions: ['yaml', 'yml'] }],
  });
  if (r.canceled || !r.filePath) return { ok: false, canceled: true };
  try {
    fs.writeFileSync(r.filePath, built.text, 'utf8');
  } catch (err) {
    return { ok: false, error: err.message };
  }
  return { ok: true, path: r.filePath, count: built.count };
});

ipcMain.handle('clipboard:write', (e, text) => {
  clipboard.writeText(String(text == null ? '' : text));
  return true;
});

ipcMain.handle('theme:set', (e, theme) => {
  const light = theme === 'light';
  nativeTheme.themeSource = light ? 'light' : 'dark';
  if (win && !win.isDestroyed()) {
    try {
      win.setTitleBarOverlay({
        color: light ? '#f5f7fb' : '#0e1015',
        symbolColor: light ? '#5c6579' : '#9aa3b2',
        height: 44,
      });
    } catch (err) {}
    win.setBackgroundColor(light ? '#f5f7fb' : '#0e1015');
  }

  // 悬浮窗跟着主界面一起换色
  if (trafficWin && !trafficWin.isDestroyed()) {
    try {
      trafficWin.setBackgroundColor(light ? '#ffffff' : '#14171f');
      trafficWin.webContents.send('traffic:theme', light ? 'light' : 'dark');
    } catch (err) {
      /* 窗口正在销毁 */
    }
  }
  return true;
});

ipcMain.handle('shell:open', (e, url) => {
  if (/^https?:\/\//i.test(url)) shell.openExternal(url);
});

ipcMain.handle('app:openDataDir', () => {
  shell.openPath(app.getPath('userData'));
});

/* ------------------------------------------------------------------ */
/* 系统代理 IPC                                                        */
/* ------------------------------------------------------------------ */

ipcMain.handle('proxy:status', async () => {
  try {
    return await proxyStatus();
  } catch (err) {
    return { error: err.message, on: false };
  }
});

/* ------------------------------------------------------------------ */
/* TUN 模式（虚拟网卡全局接管）                                        */
/* ------------------------------------------------------------------ */

/** wintun.dll 必须和 mihomo.exe 同目录，Windows 才会加载 */
function wintunPath() {
  const candidates = [];
  try {
    candidates.push(path.join(path.dirname(resolveCorePath()), 'wintun.dll'));
  } catch (e) {
    /* 开发环境内核路径可能还没就绪 */
  }
  if (app.isPackaged) candidates.push(path.join(process.resourcesPath, 'core', 'wintun.dll'));
  candidates.push(path.join(__dirname, '..', 'vendor', 'wintun.dll'));
  candidates.push(path.join(app.getPath('userData'), 'core', 'wintun.dll'));
  return candidates.find((p) => fs.existsSync(p)) || '';
}

/** 当前进程是否以管理员身份运行（TUN 建虚拟网卡必须） */
function isElevated() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve(false);
    execFile(
      'powershell',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)',
      ],
      { timeout: 6000, windowsHide: true },
      (err, out) => resolve(!err && /true/i.test(String(out)))
    );
  });
}

/**
 * 开启 TUN 前的环境检查。
 * 宁可多问一句，也不要建出第二张虚拟网卡把用户网络搞乱。
 */
async function checkTunReady() {
  const reasons = [];
  const dll = wintunPath();
  const admin = await isElevated();
  const conflicts = await detectConflicts().catch(() => null);

  if (!dll) {
    reasons.push(
      '缺少 wintun.dll（虚拟网卡驱动）。请重新下载完整压缩包，或把 wintun.dll 放到内核同目录：' +
        path.dirname(resolveCorePath())
    );
  }
  if (!admin) reasons.push('需要管理员权限才能创建虚拟网卡（可用「以管理员身份重启」一键提权）');
  if (conflicts && conflicts.tunAdapters && conflicts.tunAdapters.length) {
    reasons.push(`已有虚拟网卡 ${conflicts.tunAdapters.join('/')}，可能被其它 VPN 占用，请先退出它们`);
  }
  return {
    ok: reasons.length === 0,
    reasons,
    admin,
    hasWintun: !!dll,
    dll,
    // 渲染层据此给「改用系统代理」的退路：TUN 不是上网的唯一方式，
    // 缺驱动/权限时不应该让用户以为整个工具都坏了
    fallbackToSystem: true,
    canElevate: !admin && !!dll,
  };
}

ipcMain.handle('proxy:tun-check', () => checkTunReady());

/* ------------------------------------------------------------------ */
/* 网络安全护栏 IPC：体检 + 一键修复                                     */
/* ------------------------------------------------------------------ */

function guardOpts(extra = {}) {
  const s = currentSettings();
  return {
    preferredPort: Number(s.systemProxyPort) || DEFAULT_PORT,
    gatewayPort: gateway && gateway.running ? gateway.port : 0,
    gatewayRunning: !!(gateway && gateway.running),
    ...extra,
  };
}

ipcMain.handle('net:inspect', async () => {
  try {
    return await netGuard.inspect(sysproxy, guardOpts());
  } catch (err) {
    return { ok: false, findings: [], summary: '体检失败：' + err.message, error: err.message };
  }
});

ipcMain.handle('net:repair', async () => {
  try {
    const r = await netGuard.repair(sysproxy, guardOpts({ force: true }));
    sendProxyState();
    return r;
  } catch (err) {
    return { ok: false, actions: [], summary: '修复失败：' + err.message, error: err.message };
  }
});

/** 节点二维码：把分享链接画成图，手机扫码直接导入 */
ipcMain.handle('qr:make', async (e, text) => {
  try {
    const dataUrl = await QRCode.toDataURL(String(text || ''), { margin: 1, width: 320, errorCorrectionLevel: 'M' });
    return { ok: true, dataUrl };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

/** 以管理员身份重启（TUN 需要提权，普通权限下引导用户重开） */
ipcMain.handle('app:relaunch-elevated', async () => {
  if (process.platform !== 'win32') return { ok: false, error: '仅支持 Windows' };
  const exe = process.execPath;
  const args = process.argv.slice(1).filter((a) => a && !a.startsWith('--'));
  // 带上接管标记：新实例抢单实例锁失败时会重试，避免「旧实例已退、新实例也没起来」
  const passArgs = [...args, '--relaunch-takeover'];
  const argStr = passArgs.map((a) => `'${String(a).replace(/'/g, "''")}'`).join(' ');
  const inner = `Start-Process -FilePath '${exe}' -ArgumentList ${argStr} -Verb RunAs`;
  // UAC 被取消时 Start-Process 会抛错。以前的写法把错误整个吞掉、还无条件 app.quit()，
  // 结果就是「点了 TUN，程序直接消失，也没人告诉用户为什么」。这里必须区分成败：
  // 失败就留在当前实例（系统代理仍在，不会断网），把原因回给渲染层去提示。
  const cmd =
    `$ErrorActionPreference='Stop'; ` +
    `try { ${inner} -ErrorAction Stop | Out-Null; exit 0 } ` +
    `catch { [Console]::Error.WriteLine($_.Exception.Message); exit 3 }`;
  const res = await new Promise((resolve) => {
    execFile(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', cmd],
      { timeout: 30000, windowsHide: true },
      (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stderr: String(stderr || '') })
    );
  });
  if (res.code !== 0) {
    const msg = res.stderr.trim().split(/\r?\n/).filter(Boolean).pop() || '提权启动被取消或失败';
    return { ok: false, error: msg };
  }
  // 交接：先显式放锁，再退出。新实例同时带 --relaunch-takeover 兜底重试，
  // 两道保险保证「旧的退了、新的接得上」，不会两边都消失。
  quitting = true;
  try {
    app.releaseSingleInstanceLock();
  } catch (e) {}
  setTimeout(() => app.quit(), 250);
  return { ok: true };
});

ipcMain.handle('proxy:enable', async (e, nodeId, mode) => {
  // 检测用的是独立的 CoreManager 实例与端口，和 gateway 不冲突，可以同时开。
  // （以前这里直接拒绝，用户体检到一半想开代理只能干等）
  try {
    const st = await enableSystemProxy(nodeId, mode === 'tun' ? 'tun' : 'system');
    // TUN 成功即说明当前是提权实例，正好把自启任务对齐到当前版本目录：
    // 否则换版本后旧任务还指着旧 exe，重启跑的是上一版
    if (mode === 'tun' && st && !st.error) ensureAutoStart().catch(() => {});
    return st;
  } catch (err) {
    return { error: err.message };
  }
});

/** 自启任务只读状态（诊断 / 设置页展示用） */
ipcMain.handle('app:autostart-status', () => autostart.status().catch(() => ({ installed: false })));

/**
 * 链路自检：分别用「本机代理端口」和「直连」查一次出口 IP。
 * 两个 IP 不同 = 代理真的生效；相同 = 流量没走代理（或节点本身是国内出口）。
 */
ipcMain.handle('env:conflicts', async () => detectConflicts().catch(() => null));

ipcMain.handle('proxy:check', async () => {
  const gw = gateway ? gateway.status() : { running: false, port: 0, node: null };
  const sys = sysproxy ? await sysproxy.status() : { supported: false, active: false };

  const [direct, via, viaDomestic, https, conflicts, guard] = await Promise.all([
    fetchExitIP(0, { timeout: 8000, urls: DIRECT_CHECK_IP_URLS }).catch((e) => ({ ok: false, error: e.message })),
    gw.running
      ? fetchExitIP(gw.port, { timeout: 12000, urls: PROXY_CHECK_IP_URLS }).catch((e) => ({ ok: false, error: e.message }))
      : Promise.resolve({ ok: false, error: '内核未运行' }),
    // 国内域名走分流规则（没加白名单），用它反推「国内流量到底走没走节点」
    gw.running
      ? fetchExitIP(gw.port, { timeout: 10000, urls: DOMESTIC_CHECK_IP_URLS }).catch((e) => ({ ok: false, error: e.message }))
      : Promise.resolve({ ok: false, error: '内核未运行' }),
    // 只测 HTTP 会误判：代理能过 HTTP 但 HTTPS（CONNECT）不通的情况真实存在，
    // 浏览器打不开网页恰恰是后者。测两个域名，任一通过即算通，
    // 免得单个域名被劫持/临时故障就报「HTTPS 不通」
    gw.running
      ? Promise.all(
          ['https://www.gstatic.com/generate_204', 'https://cp.cloudflare.com/generate_204'].map((u) =>
            requestThrough(gw.port, u, { timeout: 12000, wantBody: false })
              .then((r) => ({ ok: r.ok && r.status < 400, status: r.status, ms: r.ms, url: u, error: r.error }))
              .catch((e) => ({ ok: false, url: u, error: e.message }))
          )
        ).then((list) => list.find((x) => x.ok) || list[0])
      : Promise.resolve({ ok: false, error: '内核未运行' }),
    detectConflicts().catch(() => null),
    // ⑦ 自检机制：链路自检顺带查一遍「有没有会让整机断网的残留」
    netGuard
      .inspect(sysproxy, guardOpts({ probe: false }))
      .catch((e) => ({ ok: false, findings: [], summary: '护栏体检失败：' + e.message })),
  ]);

  return {
    gateway: gw,
    system: sys,
    direct,
    via,
    https,
    conflicts,
    guard,
    viaDomestic,
    same: !!(via && via.ok && direct && direct.ok && via.ip === direct.ip),
    /**
     * 用「国内流量的实际出口」反推当前模式，跟设置里的 routeMode 对比：
     *   国内出口 = 节点 IP → 国内也走代理 = 全局
     *   国内出口 = 本机 IP → 国内直连 = 绕过大陆
     * 这样不用开浏览器就能确认模式到底有没有生效。
     */
    observed: (() => {
      if (!gw.running || !via || !via.ok) return { kind: 'off', text: '代理未运行' };
      const localIp = direct && direct.ok ? direct.ip : '';
      if (localIp && via.ip === localIp) return { kind: 'broken', text: '代理未生效（出口仍是本机 IP）' };
      if (!viaDomestic || !viaDomestic.ok) return { kind: 'unknown', text: '无法判断（国内探测失败）' };

      // 关键看「国内流量有没有直连」，而不是出口 IP 是否和节点完全相等：
      // 有的节点多出口 / 走 WARP 中转，访问国内和国外拿到的出口 IP 本来就不一样。
      if (localIp && viaDomestic.ip === localIp) {
        return { kind: 'bypass-cn', text: '绕过大陆：国内直连、国外走节点' };
      }
      if (viaDomestic.ip === via.ip) {
        return { kind: 'global', text: '全局：国内流量也走节点' };
      }
      // 既不是本机也不是节点出口 → 国内确实走了代理，只是出口不同
      return { kind: 'global', text: '全局：国内流量也走代理（出口 ' + viaDomestic.ip + '，与节点出口不同）' };
    })(),
  };
});

ipcMain.handle('proxy:disable', async () => {
  try {
    return await disableSystemProxy();
  } catch (err) {
    return { error: err.message };
  }
});

/** 已开启时换节点：端口不变，系统代理无需改动 */
/**
 * 切换类操作的最后一道保险：内核没在跑，但系统代理还指着它 = 整机断网。
 * 正常路径由 gateway 自动回退原配置保证；只有回退也失败时才会走到这里。
 */
async function ensureProxySafe() {
  if (gateway && gateway.running) return false;
  try {
    const sys = await sysproxy.status();
    if (sys.active) {
      await sysproxy.restore().catch(() => sysproxy.forceDirect().catch(() => {}));
      bootLog('切换失败且内核未恢复，已复位系统代理以避免断网');
      return true;
    }
  } catch (e) {
    bootLog('ensureProxySafe 失败: ' + e.message);
  }
  return false;
}

ipcMain.handle('proxy:switch', async (e, nodeId) => {
  if (!gateway.running) return { error: '系统代理未开启' };
  const nodes = store.read('nodes.json', []);
  const node = nodes.find((n) => n.id === nodeId);
  if (!node) return { error: '找不到该节点' };
  try {
    await gateway.switchNode(node);
    sendProxyState();
    return await proxyStatus();
  } catch (err) {
    const restored = await ensureProxySafe();
    sendProxyState();
    return { error: err.message + (restored ? '；系统代理已复位为直连，可重新开启' : '') };
  }
});

/** 切换路由模式：已开启时立即生效（端口不变，系统代理不动），未开启时只记设置 */
ipcMain.handle('proxy:route', async (e, mode) => {
  if (!ROUTE_MODES[mode]) return { error: '未知的路由模式：' + mode };
  const s = currentSettings();
  store.write('settings.json', { ...s, routeMode: mode });
  if (!gateway.running) return await proxyStatus();
  try {
    await gateway.setRouteMode(mode);
    sendProxyState();
    return await proxyStatus();
  } catch (err) {
    const restored = await ensureProxySafe();
    sendProxyState();
    return { error: err.message + (restored ? '；系统代理已复位为直连，可重新开启' : '') };
  }
});

/** 通过本地网关取一次出口 IP，校验代理真的通了 */
ipcMain.handle('proxy:probe', async () => {
  try {
    const r = await gateway.probe({ timeout: 9000 });
    return r;
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('proxy:bypassDefault', () => DEFAULT_BYPASS);
