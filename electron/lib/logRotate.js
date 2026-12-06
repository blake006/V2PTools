'use strict';

/**
 * 日志轮转：超过上限就滚一份（只留一代 `.1`），避免长跑几天后日志无限长大。
 *
 * 为什么单独抽出来：`gateway.log`（内核输出，一次长跑能到几十 MB）、
 * `boot.log`（每次启动追加）、`tun-diag.log`（每轮 TUN 自检追加）三处都需要，
 * 而它们分属两个模块，各写一份容易写歪。
 *
 * 全部 best-effort：日志写不进去不该影响代理本身，任何异常都吞掉。
 */

const fs = require('fs');

function rotateIfBig(file, maxBytes, backup) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size < maxBytes) return false;
    const dst = backup || `${file}.1`;
    try {
      fs.rmSync(dst, { force: true });
    } catch (e) {}
    fs.renameSync(file, dst);
    return true;
  } catch (e) {
    // 文件不存在 / 被内核句柄占住 —— 交给下次启动再滚
    return false;
  }
}

module.exports = { rotateIfBig };
