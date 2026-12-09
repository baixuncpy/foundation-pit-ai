// calc-core 测试：SCR-TY-01 / SCR-EMB-01 / SCR-INT-01 / SCR-REB-01 / SCR-CRO-01
// 运行：node tests/calc-core.test.mjs
// 口径说明（开发约定 §10 + Lead 裁决）：
//  1) 土压力系数用精确 tan²，例1 各层 Ea/Ep 与书值（js/data/examples.js benchmarks.ex1）误差≤1%；
//  2) 原书 pa5下 印 36.62 kPa（按式应为 32.63），本工具精确系数下 Ea5≈49.38 kN/m；
//     若按书中四舍五入系数（Ka=0.41、√Ka=0.64031）复算，订正后 Ea5≈50.43 kN/m —— 与自算值差 2.1%，
//     完全来自“精确系数 vs 原书 0.41/0.61 圆整”（§10 规定用精确值，故以 49.38 为准，测试对 50.43 放 2.2% 容差）；
//  3) 原书 Mmax=492.29、Vmax=243.43 无法由书中公式复算（§10），INT 按公式自算：
//     Mmax≈779.7 kN·m；Vmax 按 Lead 最终裁决取「上部平衡段 0～剪力零点 z0 内 |V| 最大值」≈196.3 kN
//     （约 6.7 m 层界处；Lead 初估的 172 kN 实为 V(7.7)≈169.9，并非该段最大值），
//     桩底净剪力 INT.V_tip≈-482.5 kN 仅作诊断输出、不作抗剪设计值（嵌固段被动土压力为极限平衡假定，
//     其值随 hd 增大而暴涨）；
//  4) 因 Mmax 自算值远大于书值，例1 的 20Φ18（As=5090 mm²）按式4.1.16/4.1.17 复算 Mu≈480 kN·m < M≈988 kN·m，
//     REB.check_bend 预期为 0（不满足），REB.As_req 给出所需纵筋面积建议；这是正确口径下的真实结论。
import { loadFiles, makeAsserter } from './loader.mjs';

const A = makeAsserter();
const { JK } = loadFiles([
  'js/data/examples.js',
  'js/store.js',
  'js/calc/ty.js',
  'js/calc/emb.js',
  'js/calc/int.js',
  'js/calc/reb.js',
  'js/calc/cro.js'
]);

function resMap(mod) {
  const m = {};
  (mod.results || []).forEach(function (r) { m[r.item_code] = r.value; });
  return m;
}
function itemOf(mod, code) {
  return (mod.results || []).filter(function (r) { return r.item_code === code; })[0];
}
function val(mod, code) { const r = itemOf(mod, code); return r ? r.value : undefined; }
function buildCtx() {
  JK.store.state = JSON.parse(JSON.stringify(JK.data.examples.ex1));
  return JK.store.ctx();
}

// ============================================================================
// 0. 公共接口/返回结构合同（开发约定 §5）
// ============================================================================
console.log('\n[0] 接口合同检查');
const ctx = buildCtx();
const mods = {
  TY: JK.calc.ty, EMB: JK.calc.emb, INT: JK.calc.int, REB: JK.calc.reb, CRO: JK.calc.cro
};
A.ok(!!JK.calc && !!mods.TY && !!mods.EMB && !!mods.INT && !!mods.REB && !!mods.CRO, '五个模块均已挂到 JK.calc');
Object.keys(mods).forEach(function (k) {
  const m = mods[k];
  A.ok(typeof m.run === 'function', k + ' 暴露 run(ctx, prior)');
  A.ok(m.script_version === '1.0.0' && m.version === '1.0.0', k + ' 版本常量 1.0.0');
  A.ok(typeof m.id === 'string' && /^SCR-/.test(m.id), k + ' 具有 SCR id');
});
// ty 辅助函数（emb/int 依赖）
['splitLayers', 'layerAt', 'ka', 'kp', 'pressureAt', 'segments', 'total'].forEach(function (fn) {
  A.ok(typeof JK.calc.ty[fn] === 'function', 'JK.calc.ty.' + fn + ' 已导出');
});
A.ok(ctx.layers.length === 6 && Math.abs(ctx.profileDepth - 29.8) < 1e-9, '例1 ctx：6 层、总厚 29.8 m');
A.ok(Math.abs(ctx.calcDepth - 10.0) < 1e-9, '例1 ctx.calcDepth = H+hd = 10.0 m');
A.ok(ctx.waterOut === 4.4 && ctx.waterIn === 6.0, '例1 ctx 水位 out=4.4 / in=6.0');

const ty = JK.calc.ty.run(ctx);
const T = resMap(ty);
const emb = JK.calc.emb.run(ctx);
const E = resMap(emb);
const it = JK.calc.int.run(ctx);
const I = resMap(it);
const rb = JK.calc.reb.run(ctx);
const Rb = resMap(rb);
const cr = JK.calc.cro.run(ctx);
const C = resMap(cr);

[['TY', ty], ['EMB', emb], ['INT', it], ['REB', rb], ['CRO', cr]].forEach(function (pair) {
  const name = pair[0], mod = pair[1];
  A.ok(mod.status === 'ok', name + '.run 状态 ok');
  A.ok(Array.isArray(mod.results) && mod.results.length > 0, name + ' 输出 results 数组');
  A.ok(Array.isArray(mod.checks), name + ' 输出 checks 数组');
  A.ok(Array.isArray(mod.warnings), name + ' 输出 warnings 数组');
  // 每条结果必须有 item_code/item_name/value/unit/formula_code/subst/value_type，且数值有限、单位非空（兼容 R-GN-01）
  const bad = (mod.results || []).filter(function (r) {
    return !r.item_code || !r.item_name || typeof r.value !== 'number' || !isFinite(r.value) ||
      !r.unit || typeof r.formula_code !== 'string' || typeof r.subst !== 'string' ||
      ['标准值', '设计值', '中间量', '构造值'].indexOf(r.value_type) < 0;
  });
  A.ok(bad.length === 0, name + ' 每条结果字段齐备、数值有限、单位非空（兼容 R-GN-01）');
});

// ============================================================================
// 1. TY 土压力（式 4.1.1～4.1.12）
// ============================================================================
console.log('\n[1] TY 土压力 / 例1 各层 Ea、Ep 与书值对照');
const bench = JK.data.examples.benchmarks.ex1;
A.ok(ty.status === 'ok', 'TY 状态 ok');
A.near(T['TY.L1.Ka'], Math.tan(Math.PI * 40 / 180) ** 2, 0.001, 'Ka1 = tan²(45°−10°/2)≈0.704');
A.near(T['TY.L3.Kp'], Math.tan(Math.PI * 57.5 / 180) ** 2, 0.001, 'Kp3 = tan²(45°+25°/2)≈2.464');
// 各层 Ea：与原型自算值（1%）+ 原书值（1%）
const eaSelf = { 1: 84.49, 2: 17.66, 3: 129.07, 4: 63.23 };
const eaBook = { 1: 83.84, 2: 17.64, 3: 130.12, 4: 62.89 };
[1, 2, 3, 4].forEach(function (i) {
  A.near(T['TY.L' + i + '.Ea'], eaSelf[i], 1, 'TY.L' + i + '.Ea 自算≈' + eaSelf[i]);
  A.near(T['TY.L' + i + '.Ea'], bench.layers.Ea[i], 1, 'TY.L' + i + '.Ea 书值 ' + bench.layers.Ea[i] + '（≤1%）');
});
// 第5层：原书 54.62 有误（pa5下 印刷/取值为 36.62，按式应 32.63）
A.near(T['TY.L5.Ea'], 49.38, 0.5, 'TY.L5.Ea 精确系数自算≈49.38');
A.near(T['TY.L5.Ea'], 50.43, 2.2, 'TY.L5.Ea 书系数口径订正值≈50.43（差 2.1% 来自精确系数 vs 原书 0.41 圆整，§10）');
A.ok(Math.abs(T['TY.L5.Ea'] - bench.layers.Ea[5]) / bench.layers.Ea[5] > 0.05, '原书 Ea5=54.62 与正确公式相差>5%（原书中间量错误，§10）');
// 被动：书值按“层3水位上/下两段 + 层4 + 层5”给出
A.near(T['TY.L3.Ep.1'], bench.layers.Ep[3], 1, 'Ep3 水位线以上子段≈书 8.19');
A.near(T['TY.L3.Ep.2'], bench.layers.Ep[3.5], 1, 'Ep3 水位线以下子段≈书 26.69');
A.near(T['TY.L3.Ep'], bench.layers.Ep[3] + bench.layers.Ep[3.5], 1, 'Ep3 全层=两段和≈书 34.88');
A.near(T['TY.L4.Ep'], bench.layers.Ep[4], 1, 'Ep4≈书 89.71');
A.near(T['TY.L5.Ep'], bench.layers.Ep[5], 1, 'Ep5≈书 598.52');
A.near(T['TY.L6.Ep'], 103.29, 1, 'Ep6（9.8~10.0m 嵌固段）≈书 103.29');
// 层间界面取上下两层强度：界面处上下压力不相等
A.ok(Math.abs(T['TY.L3.pa_bot'] - T['TY.L4.pa_top']) > 1e-6, '层间界面按上下两层强度分别取值（压力不连续）');
// 水压力：分算层水位以下叠加静水压力
A.ok(Math.abs(T['TY.L1.u_top']) < 1e-9 && Math.abs(T['TY.L1.u_bot']) < 1e-9, '水位以上层静水压力=0');
A.near(T['TY.L3.u_bot'], 23.0, 0.001, '第3层底静水压力 ua=γw×(6.7−4.4)=23 kPa');
A.near(T['TY.L3.pa_bot'] - (T['TY.L3.u_bot']), (function () { // 分算层：pa=(σ−u)Ka−2c√Ka（c=0，未加 u）
  const st = JK.calc.ty.verticalStress(ctx, 6.7, 'a');
  return (st.sigma - st.u) * Math.tan(Math.PI * 32.5 / 180) ** 2;
})(), 0.0001, '分算层式4.1.5 代入正确');
// 合力守恒：总合力 = 各层合力之和
let sumEa = 0, sumEp = 0;
for (let i = 1; i <= 6; i++) { sumEa += T['TY.L' + i + '.Ea']; sumEp += T['TY.L' + i + '.Ep']; }
A.near(T['TY.Ea_total'], sumEa, 1e-6, 'CONS-01：Ea_total=Σ各层Ea');
A.near(T['TY.Ep_total'], sumEp, 1e-6, 'CONS-01：Ep_total=Σ各层Ep');
A.ok(Math.abs(T['TY.Ea_total'] - 344.61) < 3, '例1 Ea_total≈344.6 kN/m（至 zEnd=10m）');
A.ok(T['TY.ha'] > 0 && T['TY.ha'] < 10 && T['TY.hp'] > 0 && T['TY.hp'] < 10, 'ha/hp 在合理范围');
A.ok(ty.checks.every(function (c) { return c.passed; }), 'TY 全部守恒断言通过');
A.ok(ty.checks.some(function (c) { return c.rule === 'CONS-03'; }), 'TY 输出 CONS-03 层厚守恒');
// 辅助函数
A.near(JK.calc.ty.pressureAt(ctx, 0, 'a'), T['TY.L1.pa_top'], 1e-9, 'pressureAt(0,"a")=pa1上');
A.near(JK.calc.ty.pressureAt(ctx, 5.4, 'p'), 0, 1e-9, '坑底处被动压力=0（被动侧自坑底起算）');
A.ok(JK.calc.ty.segments(ctx, 'a', 10).length >= 6, 'segments 返回压力分段');
A.ok(JK.calc.ty.splitLayers(ctx).length === 6, 'splitLayers 归一化 6 层');

// ============================================================================
// 2. EMB 嵌固深度（式 4.1.13，0.01 m 精度 + 0.1 m 取整）
// ============================================================================
console.log('\n[2] EMB 嵌固深度 / 式4.1.13 试算');
A.ok(emb.status === 'ok', 'EMB 状态 ok');
A.ok(Array.isArray(emb.tables.trial) && emb.tables.trial.length >= 5, 'EMB.tables.trial 试算表存在');
A.ok(Math.abs(E['EMB.hd_req'] * 100 - Math.round(E['EMB.hd_req'] * 100)) < 1e-6, 'hd_req 为 0.01 m 网格值');
A.ok(E['EMB.hd_req'] > 5.5 && E['EMB.hd_req'] < 5.9, '例1 计算所需 hd≈5.68 m（原型同口径；原书 4.48 无法由公式复算）');
A.ok(Math.abs(E['EMB.hd'] * 10 - Math.round(E['EMB.hd'] * 10)) < 1e-9, 'EMB.hd 按 0.1 m 取整');
A.ok(E['EMB.hd'] >= E['EMB.hd_req'] - 1e-9, '采用值 ≥ 最小满足值');
A.ok(E['EMB.hd'] >= 5.6 && E['EMB.hd'] <= 5.7, '例1 采用 hd≈5.7 m');
A.ok(Math.abs(E['EMB.L'] - (ctx.H + E['EMB.hd'])) < 1e-9, 'CONS-03：桩长 L = H + hd');
A.ok(E['EMB.balance'] >= -1e-6, '采用 hd 时式4.1.13 左端 ≥0');
A.ok(E['EMB.ratio'] >= 1.2 - 1e-9, '平衡比 hp·Ep/(γ0·ha·Ea) ≥1.2');
A.ok(E['EMB.hd_input'] === 4.6 && E['EMB.check_hd'] === 0, '方案初拟 hd=4.6 m 判为不满足（1=满足/0=不满足）');
A.ok(emb.tables.hd_used === E['EMB.hd'], 'tables.hd_used 与 EMB.hd 一致');
// 0.01 m 最小性：hd_req−0.01 不满足
(function () {
  const hdPrev = Math.round((E['EMB.hd_req'] - 0.01) * 100) / 100;
  const t = JK.calc.ty.total(ctx, ctx.H + hdPrev);
  const bal = t.hp * t.Ep - 1.2 * ctx.gamma0 * t.ha * t.Ea;
  A.ok(bal < 0, 'hd_req−0.01=' + hdPrev + ' m 时式4.1.13 左端=' + bal.toFixed(2) + ' <0（搜索最小性成立）');
})();
// 试算表每行字段完整、passed 与 value 一致
A.ok(emb.tables.trial.every(function (r) {
  return ['hd', 'Ea', 'Ep', 'ha', 'hp', 'value'].every(function (k) { return typeof r[k] === 'number' && isFinite(r[k]); }) &&
    r.passed === (r.value >= -1e-9);
}), 'trial 每行 {hd,Ea,Ep,ha,hp,value} 完整且 passed 与 value 一致');
A.ok(!!itemOf(emb, 'EMB.trial.1.hd') && !!itemOf(emb, 'EMB.trial.1.check'), '按合同 §6 输出 EMB.trial.i.hd / EMB.trial.i.check');
A.ok(itemOf(emb, 'EMB.trial.1.check').unit === '判定', '试算判定项 unit="判定"');
A.ok(emb.checks.every(function (c) { return c.passed; }), 'EMB 全部守恒断言通过');
A.ok(emb.warnings.some(function (w) { return /小于计算所需/.test(w); }), 'EMB 对方案 hd 不足给出警告');

// ============================================================================
// 3. INT 桩身内力（式 4.1.14）
// ============================================================================
console.log('\n[3] INT 桩身内力 / 剪力零点→Mmax、Vmax');
A.ok(it.status === 'ok', 'INT 状态 ok');
A.ok(Array.isArray(it.diagram) && it.diagram.length >= 10 && it.diagram.length <= 100, 'diagram ≤100 点且非空');
A.ok(it.diagram.every(function (p) { return typeof p.z === 'number' && isFinite(p.shear) && isFinite(p.moment); }), 'diagram 元素 {z,shear,moment} 均为有限值');
A.ok(I['INT.z0'] > ctx.H && I['INT.z0'] < I['INT.L'], '剪力零点 z0 位于坑底与桩底之间');
const z0Layer = JK.calc.ty.layerAt(ctx, I['INT.z0']);
A.ok(Math.abs(I['INT.h'] - (I['INT.z0'] - z0Layer.top)) < 1e-6, 'INT.h = z0 − 所在层顶深度');
A.near(I['INT.layer_no'], 5, 1e-9, '例1 剪力零点在第5层（强风化岩）内');
A.ok(Math.abs(JK.calc.int.shearAt(ctx, I['INT.z0'])) < 0.5, '剪力零点处 V≈0（|V| <0.5 kN）');
const M0 = I['INT.Mmax'];
A.ok(typeof M0 === 'number' && isFinite(M0) && M0 > 0, 'Mmax 有限且 >0（自算值，不硬套原书 492.29）');
let dM = 0.05;
A.ok(JK.calc.int.momentAt(ctx, I['INT.z0'] - dM) <= M0 + 1e-6 && JK.calc.int.momentAt(ctx, I['INT.z0'] + dM) <= M0 + 1e-6, 'M(z0±0.05) ≤ Mmax（弯矩极值）');
let bestDg = -Infinity;
it.diagram.forEach(function (p) { if (p.moment > bestDg) bestDg = p.moment; });
A.ok(Math.abs(bestDg - M0) <= 1e-6 * Math.max(1, Math.abs(M0)), '内力图正弯矩极值 = INT.Mmax');
// Vmax 口径（Lead 裁决）：上部平衡段 0～z0 内 |V| 最大值（不再取桩底净剪力）
// 按本模型自算：V 在 6.7 m 层界处达到峰值 ≈196.3 kN（Lead 初估的 172 kN 实为 V(7.7)≈169.9，
// 并非该段最大值；6.7 m 后被动压力增长快于主动，V 转为下降）。桩底净剪力 V_tip≈-482.5 kN 仅诊断。
let vmaxDense = 0, zmaxDense = 0;
const vTestZ = [0, ctx.H, I['INT.z0']];
JK.calc.ty.splitLayers(ctx).forEach(function (Ly) {
  if (Ly.top <= I['INT.z0'] + 1e-9) vTestZ.push(Ly.top);
  if (Ly.bottom <= I['INT.z0'] + 1e-9) vTestZ.push(Ly.bottom);
});
for (let k = 0; k <= 20000; k++) vTestZ.push(I['INT.z0'] * k / 20000);
vTestZ.forEach(function (z) {
  const sv = Math.abs(JK.calc.int.shearAt(ctx, z));
  if (sv > vmaxDense) { vmaxDense = sv; zmaxDense = z; }
});
A.near(I['INT.Vmax'], vmaxDense, 1e-6, 'Vmax 独立密采样复算一致（0～z0 段，含层界断点）');
A.near(I['INT.Vmax'], 196.29, 3, '例1 Vmax≈196.3 kN（0～z0 段 |V| 峰值，位于 z≈6.7 m 层界）');
A.ok(I['INT.Vmax'] > 0 && isFinite(I['INT.Vmax']), 'Vmax 有限且 >0（自算值）');
A.ok(I['INT.Vmax'] >= I['INT.V_H'] - 1e-9, 'Vmax ≥ 坑底剪力 V_H');
let diagVmaxUpper = 0;
it.diagram.forEach(function (p) { if (p.z <= I['INT.z0'] + 1e-9 && Math.abs(p.shear) > diagVmaxUpper) diagVmaxUpper = Math.abs(p.shear); });
A.ok(I['INT.Vmax'] >= diagVmaxUpper - 1e-6, 'Vmax ≥ 内力图 0～z0 段 |V| 抽样最大值');
A.ok(Number.isFinite(I['INT.V_tip']), 'V_tip 有限（桩底净剪力，诊断用）');
A.ok(Math.abs(I['INT.V_tip']) > I['INT.Vmax'], '例1 |V_tip| > Vmax（桩底净剪力仅作对照，不作抗剪设计值）');
A.ok(/桩底净剪力/.test(itemOf(it, 'INT.V_tip').subst), 'INT.V_tip 的 subst 注明“桩底净剪力”');
A.ok(Math.abs(I['INT.V_H'] - JK.calc.int.shearAt(ctx, ctx.H)) < 1e-9, 'V_H = 坑底处剪力');
A.ok(I['INT.V_H'] > 0, '坑底剪力 V_H > 0');
A.ok(it.checks.every(function (c) { return c.passed; }), 'INT 全部守恒断言通过');
console.log('    z0=' + I['INT.z0'].toFixed(3) + ' m, h=' + I['INT.h'].toFixed(3) +
  ' m, Mmax=' + M0.toFixed(2) + ' kN·m, Vmax=' + I['INT.Vmax'].toFixed(2) + ' kN（0~z0 段）, V_tip=' +
  I['INT.V_tip'].toFixed(2) + ' kN（诊断）, V_H=' + I['INT.V_H'].toFixed(2) + ' kN');

// ============================================================================
// 4. REB 配筋（式 4.1.15～4.1.23）
// ============================================================================
console.log('\n[4] REB 桩身配筋 / α解方程、受弯承载力、箍筋判别');
A.ok(rb.status === 'ok', 'REB 状态 ok');
A.near(Rb['REB.Mk'], I['INT.Mmax'], 1e-9, 'Mk 取自 INT.Mmax');
A.near(Rb['REB.M'], ctx.gamma0 * 1.25 * Rb['REB.Mk'], 1e-9, '式4.1.15：M=γ0·γF·Mk（γF=1.25）');
A.near(Rb['REB.Vk'], Math.abs(I['INT.Vmax']), 1e-9, 'Vk 取自 INT.Vmax（0～z0 段最大剪力，非桩底净剪力）');
A.near(Rb['REB.V'], ctx.gamma0 * 1.25 * Rb['REB.Vk'], 1e-9, '式4.1.19：V=γ0·γF·Vk');
A.ok(Rb['REB.V'] < Rb['REB.Vc'], '例1 剪力设计值 V=' + Rb['REB.V'].toFixed(1) + ' kN < Vc=' + Rb['REB.Vc'].toFixed(1) + ' kN（箍筋可按构造配）');
A.near(Rb['REB.Vk'], 196.29, 3, '例1 Vk≈196.3 kN（Vmax 新口径）');
// 式4.1.17 代入残差（α 应为方程精确解）
(function () {
  const fc = Rb['REB.fc'], fy = Rb['REB.fy'], A_mm2 = Rb['REB.A'], As = Rb['REB.As_actual'];
  const a = Rb['REB.alpha'], at = Rb['REB.alpha_t'];
  const x = 2 * Math.PI * a;
  const s = Math.abs(x) < 1e-12 ? 1 : Math.sin(x) / x;
  const resid = a * fc * A_mm2 * (1 - s) + (a - at) * fy * As; // N
  A.ok(Math.abs(resid) <= 1e-6 * Math.max(1, fy * As), '式4.1.17 残差≈0（α=' + a.toFixed(5) + '）');
  A.ok(Math.abs(at - (1.25 - 2 * a)) < 1e-9, '式4.1.18：αt=1.25−2α');
})();
// 式4.1.16 承载力复算（独立路径）
(function () {
  const fc = Rb['REB.fc'], fy = Rb['REB.fy'], A_mm2 = Rb['REB.A'], As = Rb['REB.As_actual'];
  const rmm = Rb['REB.r'] * 1000, rsmm = Rb['REB.rs'] * 1000;
  const a = Rb['REB.alpha'], at = Rb['REB.alpha_t'];
  const sa = Math.sin(Math.PI * a), sat = Math.sin(Math.PI * at);
  const Mu = ((2 / 3) * fc * A_mm2 * rmm * Math.pow(sa, 3) / Math.PI + fy * As * rsmm * (sa + sat) / Math.PI) / 1e6; // kN·m
  A.ok(Math.abs(Mu - Rb['REB.Mu']) <= 1e-6 * Math.max(1, Math.abs(Rb['REB.Mu'])), '式4.1.16 受弯承载力复算一致（Mu=' + Rb['REB.Mu'].toFixed(2) + ' kN·m）');
})();
A.ok(Rb['REB.check_bend'] === (Rb['REB.Mu'] >= Rb['REB.M'] ? 1 : 0), 'check_bend 与 Mu≥M 一致（1=满足/0=不满足）');
A.ok(Rb['REB.check_bend'] === 0, '例1 20Φ18 按本工具正确公式判为受弯不满足（书 492.29/α=0.32 系原书中间量矛盾，§10）');
A.ok(Rb['REB.As_req'] > Rb['REB.As_actual'], 'As_req 给出大于实配的纵筋面积建议值');
A.near(Rb['REB.As_req'], 11340, 3, '例1 所需纵筋 As_req≈11.3e3 mm²（按 Mu≥M 反算）');
A.near(Rb['REB.rho'], Rb['REB.As_actual'] / Rb['REB.A'] * 100, 1e-6, 'ρ=As/A（%）');
A.ok(Math.abs(Rb['REB.rho_min'] - 0.4) < 1e-9, 'ρmin=0.4%（灌注排桩构造取用值）');
// 式4.1.20～4.1.23 独立复算
(function () {
  const r = Rb['REB.r'], ci = Rb['REB.fc'], ft = Rb['REB.ft'], fyv = Rb['REB.fyv'];
  const bEq = 1.76 * r, h0 = 1.6 * r;
  const Vc = 0.7 * ft * 1000 * bEq * h0; // kN
  A.ok(Math.abs(Vc - Rb['REB.Vc']) <= 1e-6 * Math.max(1, Vc), '式4.1.20：Vc=0.7ft·b·h0 复算一致');
  const V = Rb['REB.V'];
  const AsvReq = V > Vc ? (V - Vc) / (fyv * 1000 * h0) * 1000 : 0; // mm²/mm
  A.ok(Math.abs(AsvReq - Rb['REB.Asv_s_req']) <= 1e-6 * Math.max(1e-6, Math.abs(AsvReq)), '式4.1.21：nAsv/s 复算一致');
  A.near(Rb['REB.rho_sv_min'], 0.24 * ft / fyv, 1e-6, '式4.1.23：ρsv,min=0.24ft/fyv');
  A.ok(Rb['REB.check_shear'] === (Rb['REB.V'] <= Rb['REB.Vc'] ? 1 : (Rb['REB.Asv_s_prov'] >= Rb['REB.Asv_s_req'] ? 1 : 0)), 'check_shear 与式4.1.20/4.1.21 判别一致');
  A.ok(Rb['REB.Asv_s_req'] === 0, '例1 按计算配箍量 nAsv/s=0（V≤Vc，按构造配箍）');
  A.ok(Rb['REB.check_shear'] === 1, '例1 check_shear=1（V<Vc 且实配 Φ12@200 满足构造配箍）');
})();
A.ok([Rb['REB.check_bend'], Rb['REB.check_shear'], Rb['REB.check_construct']].every(function (x) { return x === 0 || x === 1; }), '判定类结果均为 1/0 数值（unit=判定，兼容 R-GN-01）');
A.ok(itemOf(rb, 'REB.check_bend').unit === '判定', '判定项 unit="判定"');
A.ok(Array.isArray(rb.tables.rebarOptions) && rb.tables.rebarOptions.length === 5, 'tables.rebarOptions 提供 5 种直径建议');
A.ok(rb.tables.rebarOptions.every(function (o) {
  return [18, 20, 22, 25, 28].indexOf(o.dia) >= 0 && typeof o.count === 'number' && o.count >= 6 &&
    typeof o.As === 'number' && isFinite(o.Mu) && (o.ok === 0 || o.ok === 1);
}), 'rebarOptions 元素 {dia,count,As,Mu,rho,ok} 完整');
A.ok(rb.tables.rebarOptions.every(function (o) { return o.ok === 0 || o.Mu >= Rb['REB.M'] - 1e-6; }), 'rebarOptions 中 ok=1 的方案 Mu≥M');
A.ok(rb.checks.every(function (c) { return c.passed; }), 'REB 全部守恒断言通过');
console.log('    Mk=' + Rb['REB.Mk'].toFixed(2) + ' kN·m, M=' + Rb['REB.M'].toFixed(2) +
  ' kN·m, α=' + Rb['REB.alpha'].toFixed(4) + ', αt=' + Rb['REB.alpha_t'].toFixed(4) +
  ', Mu=' + Rb['REB.Mu'].toFixed(1) + ' kN·m, As_req=' + Rb['REB.As_req'] +
  ' mm², V=' + Rb['REB.V'].toFixed(1) + ' kN/Vc=' + Rb['REB.Vc'].toFixed(1) +
  ' kN, 判定 bend/shear/construct=' + [Rb['REB.check_bend'], Rb['REB.check_shear'], Rb['REB.check_construct']].join('/'));

// ============================================================================
// 5. CRO 冠梁（式 4.1.24）
// ============================================================================
console.log('\n[5] CRO 冠梁 / Ag=(0.5~0.8)As、尺寸构造');
A.ok(cr.status === 'ok', 'CRO 状态 ok');
A.near(C['CRO.d'], 0.8, 1e-9, 'CRO.d=桩径 0.8 m');
A.near(C['CRO.b'], 0.8, 1e-9, 'CRO.b=0.8 m');
A.near(C['CRO.h'], 1.0, 1e-9, 'CRO.h=1.0 m');
A.near(C['CRO.Ag'], 10 * 314.2, 1e-9, '冠梁实配 10Φ20 → Ag=10×314.2=3142 mm²');
A.near(C['CRO.Ag_req'], 0.5 * C['CRO.As_pile'], 1e-9, 'Ag_req=0.5As');
A.near(C['CRO.Ag_req_max'], 0.8 * C['CRO.As_pile'], 1e-9, 'Ag_max=0.8As');
A.near(C['CRO.rho'], C['CRO.Ag'] / (0.8 * 1.0 * 1e6) * 100, 1e-9, 'CRO.rho=Ag/(b·h)（%）');
A.ok(C['CRO.check_construct'] === 1 && C['CRO.check_ag'] === 1, '例1 冠梁尺寸与配筋均满足（1=满足）');
A.ok(itemOf(cr, 'CRO.check_construct').unit === '判定', 'CRO 判定项 unit="判定"');
A.ok(cr.checks.every(function (c) { return c.passed; }), 'CRO 全部守恒断言通过');
// prior 传递：优先用 REB.As_actual
(function () {
  const prior = { get: function (code) { return code === 'REB.As_actual' ? Rb['REB.As_actual'] : undefined; } };
  const cr2 = JK.calc.cro.run(ctx, prior);
  A.ok(cr2.status === 'ok' && Math.abs(resMap(cr2)['CRO.As_pile'] - Rb['REB.As_actual']) < 1e-9, 'CRO 可读取 prior 中的 REB.As_actual');
  // REB 可通过 prior 读取 INT 结果
  const prior2 = { get: function (code) { return code === 'INT.Mmax' ? I['INT.Mmax'] : (code === 'INT.Vmax' ? I['INT.Vmax'] : undefined); } };
  const rb2 = JK.calc.reb.run(ctx, prior2);
  A.ok(rb2.status === 'ok' && Math.abs(val(rb2, 'REB.Mk') - I['INT.Mmax']) < 1e-9, 'REB 可通过 prior 读取 INT.Mmax/Vmax');
})();

// ============================================================================
// 6. 缺参错误处理（§5 硬规则 5：status=error + MISSING_PARAM，不插值）
// ============================================================================
console.log('\n[6] 缺参错误处理');
(function () {
  const bad = Object.assign({}, ctx, { layers: [] });
  const r = JK.calc.ty.run(bad);
  A.ok(r.status === 'error' && r.error.code === 'MISSING_PARAM' && r.error.field === 'layers', 'TY 缺土层 → MISSING_PARAM(layers)');
  const bad2 = Object.assign({}, ctx, { scheme: { pile: { s: 1.0 } } });
  const r2 = JK.calc.reb.run(bad2);
  A.ok(r2.status === 'error' && r2.error.code === 'MISSING_PARAM', 'REB 缺桩径 → MISSING_PARAM');
  const shallow = Object.assign({}, ctx, { layers: [{ thickness: 5.4, gamma: 18, c: 5, phi: 12, water_mode: 'he' }], profileDepth: 5.4 });
  const r3 = JK.calc.emb.run(shallow);
  A.ok(r3.status === 'error' && r3.error.code === 'MISSING_PARAM', 'EMB 土层总厚≤H → MISSING_PARAM');
})();

// ============================================================================
// 7. 合同 §6 与 rules.js / engine.js 引用的 item_code 覆盖检查
// ============================================================================
console.log('\n[7] item_code 覆盖（合同 §6 + rules.js/engine.js 实际引用）');
const allItems = {};
[ty, emb, it, rb, cr].forEach(function (m) {
  (m.results || []).forEach(function (r) { allItems[r.item_code] = true; });
});
const mustCodes = [
  // ty（§6）
  'TY.L1.Ka', 'TY.L1.Kp', 'TY.L1.pa_top', 'TY.L1.pa_bot', 'TY.L1.pp_top', 'TY.L1.pp_bot',
  'TY.L1.Ea', 'TY.L1.Ep', 'TY.L1.ya', 'TY.L1.yp', 'TY.L1.u_top', 'TY.L1.u_bot',
  'TY.Ea_total', 'TY.Ep_total', 'TY.ha', 'TY.hp', 'TY.water_out', 'TY.water_in',
  // emb（§6 + rules.js）
  'EMB.hd_req', 'EMB.hd', 'EMB.balance', 'EMB.L', 'EMB.ratio', 'EMB.hd_input', 'EMB.check_hd',
  // int（§6 + rules.js/engine.js）
  'INT.z0', 'INT.h', 'INT.Mmax', 'INT.Vmax', 'INT.V_H',
  // reb（§6 + rules.js）
  'REB.Mk', 'REB.M', 'REB.Vk', 'REB.V', 'REB.As_actual', 'REB.As_req', 'REB.alpha', 'REB.alpha_t',
  'REB.Mu', 'REB.rho', 'REB.rho_min', 'REB.Vc', 'REB.Asv_s_req', 'REB.rho_sv', 'REB.rho_sv_min',
  'REB.check_bend', 'REB.check_shear', 'REB.check_construct',
  // cro（§6 + rules.js）
  'CRO.d', 'CRO.b', 'CRO.h', 'CRO.Ag', 'CRO.Ag_req', 'CRO.rho', 'CRO.As_pile'
];
const missingCodes = mustCodes.filter(function (c) { return !allItems[c]; });
A.ok(missingCodes.length === 0, '合同/规则引用的 item_code 全部存在（缺失：' + missingCodes.join(',') + '）');

// ============================================================================
// 8. 桩锚工况：INT 转出 ANC 阶段法包络内力（式5.1.3 / 5.1.x），REB 沿用该包络
// ============================================================================
console.log('\n[8] 桩锚工况（INT 转出 ANC 包络）');
(function () {
  JK.store.state = JSON.parse(JSON.stringify(JK.data.examples.ex2));
  const ctx2 = JK.store.ctx();
  A.ok(ctx2.type === 'anchored', '例2 ctx 类型 anchored');
  const fake = { 'ANC.Mmax': 1019.2, 'ANC.Vmax': -504.66, 'ANC.L': 23.0, 'ANC.T1': 123.6, 'ANC.T2': 816 };
  const prior = { get: function (c) { return fake[c]; } };
  const r = JK.calc.int.run(ctx2, prior);
  const R = resMap(r);
  A.ok(r.status === 'ok', 'anchored：INT 状态 ok');
  A.near(R['INT.Mmax'], 1019.2, 1e-9, 'anchored：INT.Mmax=ANC.Mmax');
  A.near(R['INT.Vmax'], 504.66, 1e-9, 'anchored：INT.Vmax=|ANC.Vmax|');
  A.near(R['INT.L'], 23, 1e-9, 'anchored：INT.L=ANC.L');
  A.ok(Number.isFinite(R['INT.V_H']), 'anchored：INT.V_H 有限（坑底剪力）');
  const EaH = JK.calc.ty.total(ctx2, ctx2.H).Ea;
  A.near(R['INT.V_H'], EaH - 123.6 - 816, 1e-6, 'anchored：V_H=ΣEa(0~H)−Σ锚杆支反力');
  A.ok(Array.isArray(r.diagram) && r.diagram.length === 0, 'anchored：diagram 置空（内力由 ANC 阶段法决定）');
  A.ok(r.checks.every(function (c) { return c.passed; }), 'anchored：INT 守恒断言全部通过');
  const prior2 = { get: function (c) { return ({ 'INT.Mmax': R['INT.Mmax'], 'INT.Vmax': R['INT.Vmax'], 'INT.L': R['INT.L'] })[c]; } };
  const rb2 = JK.calc.reb.run(ctx2, prior2);
  const R2 = resMap(rb2);
  A.ok(rb2.status === 'ok', 'anchored：REB 状态 ok');
  A.near(R2['REB.Mk'], 1019.2, 1e-9, 'anchored：REB.Mk=ANC.Mmax（经 INT 转出）');
  A.near(R2['REB.M'], ctx2.gamma0 * 1.25 * 1019.2, 1e-9, 'anchored：M=γ0γF·Mk');
  A.near(R2['REB.Vk'], 504.66, 1e-9, 'anchored：REB.Vk=|ANC.Vmax|');
  // 仅提供 ANC 包络（模拟 engine anchored 链：anc 输出包络 → reb 直接采用，不经 INT 近似）
  const prior3 = { get: function (c) { return ({ 'ANC.Mmax': 1019.2, 'ANC.Vmax': -504.66, 'ANC.L': 23 })[c]; } };
  const rb3 = JK.calc.reb.run(ctx2, prior3);
  const R3 = resMap(rb3);
  A.ok(rb3.status === 'ok', 'anchored：仅 ANC 包络时 REB 状态 ok');
  A.near(R3['REB.Mk'], 1019.2, 1e-9, 'anchored：仅有 ANC 包络时 REB.Mk=ANC.Mmax（不落入 INT 近似）');
  A.near(R3['REB.Vk'], 504.66, 1e-9, 'anchored：仅有 ANC 包络时 REB.Vk=|ANC.Vmax|');
})();

// ============================================================================
// 汇总
// ============================================================================
const rst = A.result();
console.log('\n================ calc-core 测试结果 ================');
console.log((rst.fail ? '✗ 失败' : '✓ 通过') + '：' + rst.pass + ' 项断言通过，' + rst.fail + ' 项失败');
if (rst.fail) {
  rst.failures.slice(0, 20).forEach(function (f) { console.log('  - ' + f); });
  process.exit(1);
}
process.exit(0);
