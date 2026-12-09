// 端到端集成测试：三个教材算例全链路（预检 → 计算 → 校验 → 追溯）
import { loadApp, makeAsserter } from './loader.mjs';

const t = makeAsserter();
const { JK, missing } = loadApp();
t.ok(missing.length === 0, '全部脚本存在（缺失：' + missing.join(',') + '）');
if (missing.length) { console.error('缺失脚本导致无法继续'); process.exit(1); }

const MODS = ['ty', 'emb', 'int', 'reb', 'cro', 'anc', 'nail', 'stb', 'dew'];
MODS.forEach(m => t.ok(JK.calc && JK.calc[m] && typeof JK.calc[m].run === 'function', '计算模块存在：' + m));
t.ok(JK.ai && (typeof JK.ai.ask === 'function' || typeof JK.ai.askQA === 'function'), 'AI 模块问答接口存在');
t.ok(JK.report && (typeof JK.report.build === 'function' || typeof JK.report.buildHTML === 'function'), '计算书模块 build 存在');

async function runExample(id) {
  JK.store.loadExample(id);
  const pre = JK.engine.precheck();
  const run = await JK.engine.runAll();
  return { pre, run };
}

// ---------- 例1 悬臂排桩 ----------
{
  const { pre, run } = await runExample('ex1');
  console.log('\n[例1] status=' + run.status + '，results=' + run.results.length + '，checks=' + run.checks.length);
  t.ok(pre.missing.length === 0, '例1 预检无缺项');
  t.ok(run.results.length > 20, '例1 结果条数 > 20（' + run.results.length + '）');
  t.ok(run.trace.length >= 5, '例1 执行轨迹 ≥ 5 模块（' + run.trace.length + '）');
  t.ok(run.trace.every(x => x.script_id), '每条轨迹带脚本编号');
  const codes = ['TY.Ea_total', 'TY.Ep_total', 'EMB.hd', 'EMB.balance', 'INT.Mmax', 'INT.Vmax', 'REB.As_actual', 'REB.Mu', 'CRO.Ag', 'STB.Ks', 'DEW.Q'];
  codes.forEach(c => t.ok(JK.engine.findValue(run, c) != null || JK.engine.findValue(run, c) === 0, '例1 结果存在：' + c));
  const results = run.results;
  t.ok(results.every(r => typeof r.value === 'number' && isFinite(r.value)), '例1 全部结果为有限数值');
  t.ok(results.every(r => r.formula_code), '例1 每条结果带公式号');
  t.ok(results.every(r => r.unit), '例1 每条结果带单位');
  console.log('  hd=' + fmt(JK.engine.findValue(run, 'EMB.hd')) + ' m, L=' + fmt(JK.engine.findValue(run, 'EMB.L')) + ' m, Mmax=' + fmt(JK.engine.findValue(run, 'INT.Mmax')) + ' kN·m, Vmax=' + fmt(JK.engine.findValue(run, 'INT.Vmax')) + ' kN, As=' + fmt(JK.engine.findValue(run, 'REB.As_actual')) + ' mm²');
  console.log('  规则检查：' + run.checks.filter(c => c.check_type === '规则校验').length + ' 条，通过 ' + run.checks.filter(c => c.conclusion === '通过').length + '，不通过 ' + run.checks.filter(c => c.conclusion === '不通过').length + '，警告 ' + run.checks.filter(c => c.conclusion === '警告').length);
  t.ok(run.checks.length >= 22, '例1 校验记录 ≥ 22（' + run.checks.length + '）');
  t.ok(run.snapshot && run.snapshot.layers.length === 6, '例1 运行快照完整（追溯 L4）');
  t.ok(['verified', 'manual'].indexOf(run.status) >= 0, '例1 运行结束状态正常：' + run.status);
}

// ---------- 例2 桩锚 ----------
{
  const { run } = await runExample('ex2');
  console.log('\n[例2] status=' + run.status + '，results=' + run.results.length);
  t.ok(run.results.length > 15, '例2 结果条数 > 15（' + run.results.length + '）');
  ['ANC.T1', 'ANC.T2', 'ANC.hd', 'ANC.lf_1', 'ANC.la_1', 'ANC.Mmax', 'REB.As_actual'].forEach(c =>
    t.ok(JK.engine.findValue(run, c) != null, '例2 结果存在：' + c));
  console.log('  T1=' + fmt(JK.engine.findValue(run, 'ANC.T1')) + ' kN, T2=' + fmt(JK.engine.findValue(run, 'ANC.T2')) + ' kN, hd=' + fmt(JK.engine.findValue(run, 'ANC.hd')) + ' m');
}

// ---------- 例3 土钉墙 ----------
{
  const { run } = await runExample('ex3');
  console.log('\n[例3] status=' + run.status + '，results=' + run.results.length);
  t.ok(run.results.length > 10, '例3 结果条数 > 10（' + run.results.length + '）');
  ['NAIL.K', 'NAIL.la_1', 'NAIL.Nk_1', 'NAIL.lw_1', 'NAIL.l_1', 'STB.Kr', 'STB.KH'].forEach(c =>
    t.ok(JK.engine.findValue(run, c) != null, '例3 结果存在：' + c));
  console.log('  K=' + fmt(JK.engine.findValue(run, 'NAIL.K')) + ', la1=' + fmt(JK.engine.findValue(run, 'NAIL.la_1')) + ' m, Nk1=' + fmt(JK.engine.findValue(run, 'NAIL.Nk_1')) + ' kN, l1=' + fmt(JK.engine.findValue(run, 'NAIL.l_1')) + ' m');
}

// ---------- 单模块（AI 工具入口） ----------
{
  JK.store.loadExample('ex1');
  const r = JK.engine.runModule('int');
  t.ok(r.results.some(x => x.item_code === 'INT.Mmax'), 'runModule("int") 返回 Mmax');
  t.ok(r.trace_id, 'runModule 返回追溯 id');
}

// ---------- 计算书装配 ----------
{
  JK.store.loadExample('ex1');
  const run = await JK.engine.runAll();
  const built = typeof JK.report.buildHTML === 'function' ? JK.report.buildHTML(run) : JK.report.build(run);
  const html = typeof built === 'string' ? built : (built && (built.html || built.body || JSON.stringify(built))) || '';
  t.ok(typeof html === 'string' && html.length > 500, '计算书 HTML 长度 > 500');
  t.ok(html.indexOf('嵌固') >= 0 && html.indexOf('稳定性') >= 0, '计算书含主要章节');
}

function fmt(v) { return v == null ? '—' : (typeof v === 'number' ? v.toFixed(2) : String(v)); }

const r = t.result();
console.log('\n集成测试：通过 ' + r.pass + ' 项' + (r.fail ? '，失败 ' + r.fail + ' 项' : '，全部通过'));
if (r.fail) { r.failures.forEach(f => console.log('  - ' + f)); process.exit(1); }
