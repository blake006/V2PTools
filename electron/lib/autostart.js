'use strict';

/**
 * 开机自启（最高权限计划任务）。
 *
 * 为什么不用 HKCU\Run：
 *   Run 键只能以「标准用户」启动，而 TUN 模式要建 wintun 虚拟网卡，必须有管理员权限。
 *   用 Run 键自启的结果就是「重启后 TUN 起不来，只能退化成系统代理」。
 *
 * 所以用计划任务 + RunLevel=HighestAvailable：登录后静默以管理员身份拉起，TUN 能直接恢复。
 * 代价是注册/更新任务本身需要管理员权限 —— 调用方负责判断（elevated），非提权时返回 skipped，
 * 不报错、不影响主流程。
 *
 * 设计要点：
 *   1) 幂等：每次启动都对比现有任务的命令行与权限级别，不一致才重建；
 *      换版本目录（V2PTools-1.6.7 → 1.6.8）后旧任务必须跟着改，否则开机跑的是旧版本。
 *   2) 延迟 20 秒：登录时网络栈往往还没就绪，太早恢复 TUN 会失败并留下「代理开着但没网」的假象。
 *   3) 多实例策略 IgnoreNew：和单实例锁配合，用户手动双击也不会起第二个内核。
 *   4) 只用 schtasks，不引第三方依赖，也不写服务。
 */

const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TASK_NAME = 'V2PTools-AutoStart';
const DEFAULT_DELAY_SECONDS = 20;

function schtasksExe() {
  return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'schtasks.exe');
}

function run(args, timeout = 15000) {
  return new Promise((resolve) => {
    execFile(schtasksExe(), args, { windowsHide: true, timeout }, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        code: error ? error.code : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        error: error ? error.message : '',
      });
    });
  });
}

function xmlEscape(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 当前用户（DOMAIN\user），计划任务的 UserId 必须是这种形式 */
function currentUser() {
  const domain = process.env.USERDOMAIN || os.hostname();
  const name = process.env.USERNAME || os.userInfo().username;
  return `${domain}\\${name}`;
}

function buildTaskXml({ exePath, delaySeconds = DEFAULT_DELAY_SECONDS }) {
  const user = xmlEscape(currentUser());
  const delay = `PT${Math.max(0, Math.round(delaySeconds))}S`;
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>V2PTools 登录后自动启动（最高权限）。TUN 模式需要管理员权限创建虚拟网卡，普通登录项做不到。</Description>
    <URI>\\${xmlEscape(TASK_NAME)}</URI>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${user}</UserId>
      <Delay>${delay}</Delay>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${user}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>HighestAvailable</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xmlEscape(exePath)}</Command>
      <WorkingDirectory>${xmlEscape(path.dirname(exePath))}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;
}

/** 读取现有任务；不存在返回 { exists: false } */
async function query() {
  const r = await run(['/Query', '/TN', TASK_NAME, '/XML']);
  if (!r.ok) return { exists: false, raw: '', error: r.stderr || r.error };
  const raw = r.stdout;
  const cmd = (raw.match(/<Command>([\s\S]*?)<\/Command>/) || [])[1] || '';
  const runLevel = (raw.match(/<RunLevel>([\s\S]*?)<\/RunLevel>/) || [])[1] || '';
  const delay = (raw.match(/<Delay>([\s\S]*?)<\/Delay>/) || [])[1] || '';
  return {
    exists: true,
    raw,
    command: cmd.trim(),
    runLevel: runLevel.trim(),
    delay: delay.trim(),
  };
}

/**
 * 确保自启任务存在且指向当前 exe。
 *
 * @param {object} opts
 * @param {string} opts.exePath     当前可执行文件路径
 * @param {boolean} opts.elevated   当前进程是否管理员
 * @param {boolean} [opts.disabled] 用户明确关闭自启
 * @param {number} [opts.delaySeconds]
 * @returns {Promise<{ok:boolean, changed?:boolean, created?:boolean, skipped?:boolean, reason?:string, error?:string}>}
 */
async function ensure(opts = {}) {
  const { exePath, elevated, disabled, delaySeconds = DEFAULT_DELAY_SECONDS } = opts;
  if (process.platform !== 'win32') return { ok: false, skipped: true, reason: '仅支持 Windows' };
  if (!exePath) return { ok: false, error: '缺少 exePath' };
  if (disabled) return { ok: false, skipped: true, reason: '用户已关闭开机自启' };

  const before = await query();

  // 现状已经一致：参数、权限、延迟都对得上，不重复写注册表
  if (
    before.exists &&
    before.command.toLowerCase() === exePath.toLowerCase() &&
    /highest/i.test(before.runLevel) &&
    before.delay === `PT${delaySeconds}S`
  ) {
    return { ok: true, changed: false, created: false, task: TASK_NAME };
  }

  if (!elevated) {
    // 非提权实例没法注册/更新计划任务：说清楚原因，让上层决定怎么提示用户
    return {
      ok: false,
      skipped: true,
      reason: before.exists
        ? '开机自启任务存在，但指向旧路径或权限不足，需要以管理员身份启动一次才能更新'
        : '注册开机自启需要管理员权限（TUN 模式本身也需要）',
      task: TASK_NAME,
    };
  }

  const tmp = path.join(os.tmpdir(), `v2ptools-autostart-${process.pid}.xml`);
  try {
    // Task Scheduler 导出/导入都是 UTF-16LE BOM，手写也用同一编码，避免中文乱码
    const bom = Buffer.from([0xff, 0xfe]);
    fs.writeFileSync(tmp, Buffer.concat([bom, Buffer.from(buildTaskXml({ exePath, delaySeconds }), 'utf16le')]));
    const r = await run(['/Create', '/TN', TASK_NAME, '/XML', tmp, '/F'], 20000);
    const after = await query();
    const ok = r.ok && after.exists && after.command.toLowerCase() === exePath.toLowerCase();
    if (!ok) {
      return {
        ok: false,
        error: (r.stderr || r.stdout || r.error || 'schtasks 创建任务失败').trim().slice(0, 300),
        task: TASK_NAME,
      };
    }
    return { ok: true, changed: true, created: !before.exists, task: TASK_NAME, command: after.command };
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch (e) {}
  }
}

/** 删除自启任务（卸载/便携版移走时用） */
async function remove() {
  if (process.platform !== 'win32') return { ok: false, skipped: true };
  const r = await run(['/Delete', '/TN', TASK_NAME, '/F']);
  return { ok: r.ok, task: TASK_NAME, error: r.ok ? '' : (r.stderr || r.error || '').trim() };
}

/** 只读查询，给 UI / 诊断用 */
async function status() {
  const r = await query();
  return {
    task: TASK_NAME,
    installed: r.exists,
    command: r.command || '',
    runLevel: r.runLevel || '',
    delay: r.delay || '',
  };
}

module.exports = { TASK_NAME, ensure, remove, status, query, buildTaskXml };
