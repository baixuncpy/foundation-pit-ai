// 校核案例测试：内置「校核案例·含地下水软弱层（悬臂排桩）」VS 独立手算（work/cases/handcalc.py）
// 期望值由不调用本工具代码的独立手算脚本给出，用于交叉验证 JS 计算模块与引擎链路。
import { loadApp, makeAsserter } from './loader.mjs';

const t = makeAsserter();
const { JK, missing } = loadApp();
if (missing.length) { console.error('缺失脚本:', missing.join(',')); process.exit(1); }

// 案例已登记为内置示例
t.ok(JK.data.examples.list.some(x => x.id === 'check1'), '内置示例列表含 check1（界面「载入校核案例」按钮）');
t.ok(!!JK.data.examples.check1, 'check1 工程数据存在');

JK.store.loadExample('check1');
const pre = JK.engine.precheck();
t.ok(pre.missing.length === 0, '预检无缺项（' + JSON.stringify(pre.missing) + '）');

const run = await JK.engine.runAll();
const get = (code) => { const r = run.results.filter(x => x.item_code === code)[0]; return r ? r.value : undefined; };
const failed = run.checks.filter(c => c.conclusion === '不通过');
console.log('\n[校核案例] status=' + run.status + '，results=' + run.results.length + '，checks=' + run.checks.length + '，不通过=' + failed.length);

// 1) 链路完整性
t.ok(run.status === 'verified', '案例全链路核验通过（status=' + run.status + '）');
t.ok(failed.length === 0, '无阻断级校验不通过（' + failed.map(c => c.rule_id).join(',') + '）');
t.ok(run.results.length > 100, '结果条数 > 100（' + run.results.length + '）');
t.ok(run.trace.length >= 6, '执行轨迹模块数 ≥ 6（' + run.trace.length + '）');
t.ok(run.checks.filter(c => c.check_type === '规则校验').length === 22, '22 条规则全部执行');
t.ok(run.results.every(r => typeof r.value === 'number' && isFinite(r.value) && r.unit && r.formula_code), '全部结果均为有限数值且带单位/公式号');

// 2) 与独立手算对照（容差 0.5%，hd_req/z0 用绝对 0.02）
const cases = [
  ['TY.L1.Ea', 59.00, 0.5], ['TY.L2.Ea', 29.96, 0.5], ['TY.L3.Ea', 386.50, 0.5], ['TY.L4.Ea', 172.39, 0.5],
  ['TY.L3.Ep', 417.12, 0.5], ['TY.L4.Ep', 1428.04, 0.5],
  ['TY.Ea_total', 647.84, 0.5], ['TY.Ep_total', 1845.17, 0.5],
  ['TY.ha', 5.447, 0.5], ['TY.hp', 2.350, 0.5],
  ['EMB.hd', 7.90, 0.2], ['EMB.L', 13.90, 0.2], ['EMB.balance', 102.16, 0.5],
  ['INT.Mmax', 999.17, 0.5], ['INT.Vmax', 173.44, 0.5],
  ['REB.M', 1248.97, 0.5], ['REB.Mu', 1586.35, 0.5], ['REB.As_actual', 11781.6, 0.5],
  ['STB.Ks', 2.837, 1.0]
];
cases.forEach(([code, exp, tol]) => t.near(get(code), exp, tol, '对照 ' + code + '=' + exp));
t.near(get('EMB.hd_req'), 7.81, 0.02, '对照 EMB.hd_req=7.81');
t.near(get('INT.z0'), 10.692, 0.02, '对照 INT.z0=10.692');

// 3) 构造/判定一致性
t.ok(get('REB.check_bend') === 1, '受弯承载力判定=1（Mu=1586 > M=1249）');
t.ok(get('REB.Mu') > get('REB.M'), 'Mu > M 自动校核');
t.ok(get('CRO.Ag') >= 0.5 * get('REB.As_actual') - 1e-6 && get('CRO.Ag') <= 0.8 * get('REB.As_actual') + 1e-6, '冠梁配筋 Ag 落在(0.5~0.8)As');
t.ok(Math.abs(get('REB.M') - 1.25 * run.snapshot.ctx.gamma0 * get('REB.Mk')) <= 0.011 * get('REB.M'), '弯矩设计值 = γ0·γF·Mk（式4.1.15）');

// 4) 数字一致性：报告装配可完成且无数字告警
const built = typeof JK.report.build === 'function' ? JK.report.build(run) : null;
t.ok(built && built.ok !== false && typeof built.html === 'string' && built.html.length > 1000, '计算书可装配（len=' + (built && built.html ? built.html.length : 0) + '）');
t.ok(!built || !built.numberCheck || built.numberCheck.ok, '计算书数字一致性检查通过');

const r = t.result();
console.log('\n校核案例测试：通过 ' + r.pass + ' 项' + (r.fail ? '，失败 ' + r.fail + ' 项' : '，全部通过'));
if (r.fail) { r.failures.forEach(f => console.log('  - ' + f)); process.exit(1); }
