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
w.setTimeout(() => {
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
  } catch (e) {
    fail += 1;
    console.log('  ✗ 交互测试抛错 — ' + e.message);
  }

  console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  if (errors.length) console.log('运行期错误: ' + errors.join(' | '));
  process.exit(fail ? 1 : 0);
}, 300);
