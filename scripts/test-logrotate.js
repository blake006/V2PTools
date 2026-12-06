'use strict';

/**
 * 日志轮转回归：三处日志（gateway.log / boot.log / tun-diag.log）都靠 rotateIfBig，
 * 这个用例把「够大才滚、滚了不丢数据、不存在不报错」钉住。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const { rotateIfBig } = require('../electron/lib/logRotate');

let fail = 0;
const t = (name, fn) => {
  try {
    fn();
  } catch (e) {
    fail += 1;
    console.log(`✘ ${name}\n   ${e.message}`);
    return;
  }
  console.log(`✔ ${name}`);
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v2p-rotate-'));

t('超过上限：滚成 .1，原文件不再存在，内容一字不丢', () => {
  const f = path.join(tmp, 'big.log');
  const body = 'x'.repeat(600 * 1024);
  fs.writeFileSync(f, body);
  if (rotateIfBig(f, 512 * 1024) !== true) throw new Error('应返回 true');
  if (fs.existsSync(f)) throw new Error('原文件应已被改名');
  const bak = `${f}.1`;
  if (!fs.existsSync(bak)) throw new Error('没有生成 .1');
  if (fs.statSync(bak).size !== body.length) throw new Error('.1 大小不符，数据被截断了');
});

t('已有 .1 时会覆盖，不会无限堆积', () => {
  const f = path.join(tmp, 'big2.log');
  fs.writeFileSync(`${f}.1`, 'old');
  fs.writeFileSync(f, 'y'.repeat(600 * 1024));
  rotateIfBig(f, 512 * 1024);
  const bak = fs.readFileSync(`${f}.1`, 'utf8');
  if (bak === 'old') throw new Error('.1 没有被新的覆盖');
  if (fs.existsSync(`${f}.1.1`)) throw new Error('出现了二代备份');
});

t('没到上限：不动它', () => {
  const f = path.join(tmp, 'small.log');
  fs.writeFileSync(f, 'small');
  if (rotateIfBig(f, 512 * 1024) !== false) throw new Error('应返回 false');
  if (!fs.existsSync(f)) throw new Error('小文件被误删/误滚');
  if (fs.existsSync(`${f}.1`)) throw new Error('小文件不该产生 .1');
});

t('文件不存在：安静返回 false，不抛错', () => {
  if (rotateIfBig(path.join(tmp, 'nope.log'), 1024) !== false) throw new Error('应返回 false');
});

try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch (e) {}

console.log(fail ? `\n✘ 失败 ${fail} 项` : '\n✔ 日志轮转全部通过');
process.exit(fail ? 1 : 0);
