'use strict';

/**
 * 自定义站点规则回归：设置页那个文本框最终只落到 settings.json 的
 * forceProxyDomains / overseasDnsDomains，然后由 Gateway.buildRouting 写进 gateway.yaml。
 * 这条链路任何一环断掉，用户填的站点就不会真的走代理，而且界面看不出来。
 *
 * 这里直接喂一份 settings.json，断言生成的 rules 顺序与内容。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const { Gateway } = require('../electron/lib/gateway');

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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v2p-custom-'));
const dataDir = path.join(tmp, 'gateway');
fs.mkdirSync(dataDir, { recursive: true });

// 打包源码树里没有 assets/rules，用占位规则文件顶上（只验证 rules 列表，不解析规则内容）
const assetsRules = path.join(ROOT, 'assets', 'rules');
let rulesDir = assetsRules;
if (!fs.existsSync(path.join(assetsRules, 'cn-domain.yaml'))) {
  rulesDir = path.join(tmp, 'rules');
  fs.mkdirSync(rulesDir, { recursive: true });
  for (const f of ['cn-domain.yaml', 'cn-cidr.yaml', 'gfw-domain.yaml']) {
    fs.writeFileSync(path.join(rulesDir, f), 'payload: []\n');
  }
}

const settings = {
  forceProxyDomains: ['my-corp.example', 'sub.other.example'],
  overseasDnsDomains: ['+.my-corp.example', '+.sub.other.example'],
};
fs.writeFileSync(path.join(tmp, 'settings.json'), JSON.stringify(settings), 'utf8');

const gw = new Gateway({ corePath: path.join(tmp, 'missing-core.exe'), dataDir, rulesDir });

t('绕过大陆：自定义站点排在 cn 规则之前，确保不被直连规则抢走', () => {
  const { rules } = gw.buildRouting('bypass-cn');
  const iCustom = rules.indexOf('DOMAIN-SUFFIX,my-corp.example,PROXY');
  const iCn = rules.indexOf('RULE-SET,cn-domain,DIRECT');
  if (iCustom < 0) throw new Error('没有生成自定义站点规则：' + rules.join(' | '));
  if (iCn < 0) throw new Error('没有生成 cn-domain 规则');
  if (iCustom > iCn) throw new Error('自定义规则排在 cn-domain 之后，会被直连吃掉');
  if (!rules.includes('DOMAIN-SUFFIX,sub.other.example,PROXY')) throw new Error('第二个站点丢了');
});

t('仅名单代理：自定义站点同样生效', () => {
  const { rules } = gw.buildRouting('proxy-list');
  if (!rules.includes('DOMAIN-SUFFIX,my-corp.example,PROXY')) throw new Error('名单模式下丢了自定义站点');
});

t('全局模式：不掺站点规则（MATCH,PROXY 已经覆盖一切）', () => {
  const { rules } = gw.buildRouting('global');
  if (rules.length !== 1 || rules[0] !== 'MATCH,PROXY') throw new Error('全局模式规则应只有 MATCH,PROXY：' + rules.join(' | '));
});

t('通配写法 *.x.com 会被归一化成 DOMAIN-SUFFIX,x.com', () => {
  fs.writeFileSync(
    path.join(tmp, 'settings.json'),
    JSON.stringify({ forceProxyDomains: ['*.wild.example'], overseasDnsDomains: [] }),
    'utf8'
  );
  const { rules } = gw.buildRouting('bypass-cn');
  if (!rules.includes('DOMAIN-SUFFIX,wild.example,PROXY')) throw new Error('通配没归一化：' + rules.join(' | '));
  if (rules.some((r) => r.includes('*.wild'))) throw new Error('rules 里残留了 * 号，mihomo 不认');
});

try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch (e) {}

console.log(fail ? `\n✘ 失败 ${fail} 项` : '\n✔ 自定义站点规则全部通过');
process.exit(fail ? 1 : 0);
