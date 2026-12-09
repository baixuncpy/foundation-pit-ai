// calc-anchor 测试：SCR-ANC-01（支反力与嵌固）/ SCR-ANC-02（锚杆）/ SCR-WAL-01（腰梁）
// 运行：node tests/calc-anchor.test.mjs
//
// 口径说明（开发约定 §9、§10 + Lead 裁决）：
//  1) 原书例2（p.037~043）T1=123.6 kN、T2=816 kN、PB2=198 kN、hd_calc=10.1 m 与其图 5.2.1 压力分布
//     及式(5.1.8)/(5.1.12) 不自洽（PB2=E2−T1−T2 反推 E2=1137.6 kN/m，而图 5.2.1 各段之和仅 995.3 kN/m；
//     T2=816 又要求 E2 对 B2 力矩≈8510 kN·m/m，图值仅 4163）。原书该例支反力/嵌固深度应为软件（弹性支点法）结果。
//     本工具按书内公式 + 书图压力模型（与 SCR-TY-01 一致）自洽计算：
//       · 阶段1 y1≈0.97 m（书 0.67 m）、阶段2 y2≈3.40 m（书 3.40 m ✓，等值点口径一致）；
//       · T1≈160.4 kN、T2≈557.0 kN（每根桩计算宽度 ba=1.6 m；与书值差异见上，不属公式错误）；
//       · hd_calc≈10.20 m（书 10.1 m ✓，差 1.0%）、hd 建议 10.3 m、方案取 11 m 满足、L=23 m ✓。
//  2) 锚杆设计链（As/lf/la/Nk/Rk/腰梁 M/W0/选型）均为 T 的显式函数，本测试用**书中 T 值**代入本模块暴露的
//     纯函数做回归，验证式(5.1.15)~(5.1.22) 实现正确（全部 ±5% 内，实际多在 ±0.5%）。
//  3) 例2 的桩身弯矩包络 Mmax≈1167.9 kN·m（书 1019.2，软件口径），故原书 16Φ28 在本工具口径下配筋不足
//     （REB.check_bend=0，规则 R-SL-04 打回）——这是正确口径下的真实结论，已在 engine 联调中断言并注释。
import { loadFiles, loadApp, makeAsserter } from './loader.mjs';

const A = makeAsserter();
const { JK } = loadFiles([
  'js/data/examples.js',
  'js/store.js',
  'js/calc/ty.js',
  'js/calc/anc.js'
]);

const anc = JK.calc.anc;
function resMap(mod) {
  const m = {};
  (mod.results || []).forEach(function (r) { m[r.item_code] = r.value; });
  return m;
}
function val(mod, code) {
  const r = (mod.results || []).filter(function (x) { return x.item_code === code; })[0];
  return r ? r.value : undefined;
}
function buildCtx(ex, mutate) {
  const st = JSON.parse(JSON.stringify(JK.data.examples[ex]));
  if (mutate) mutate(st);
  JK.store.state = st;
  return JK.store.ctx();
}
function runAnc(ctx) {
  const tyRes = JK.calc.ty.run(ctx);
  const prior = {
    get: function (code) {
      const it = (tyRes.results || []).filter(function (r) { return r.item_code === code; })[0];
      return it ? it.value : undefined;
    }
  };
  return anc.run(ctx, prior);
}

// ============================================================================
// 0. 接口合同（开发约定 §5/§6）与纯函数导出
// ============================================================================
console.log('\n[0] 接口合同');
A.ok(!!JK.calc && !!JK.calc.anc, 'JK.calc.anc 已挂载');
A.ok(anc.id === 'SCR-ANC-01', 'id = SCR-ANC-01');
A.ok(anc.version === '1.0.0' && anc.script_version === '1.0.0', '版本常量 1.0.0');
A.ok(typeof anc.run === 'function', '暴露 run(ctx, prior)');
A.ok(anc.scripts && anc.scripts.reaction === 'SCR-ANC-01' && anc.scripts.anchor === 'SCR-ANC-02' && anc.scripts.wale === 'SCR-WAL-01',
  '三个子脚本编号 ANC-01/02、WAL-01');
['axialForce', 'steelArea', 'bondLength', 'freeLength', 'waleMoment', 'waleW0', 'selectWale',
  'upliftCapacity', 'equalPointY', 'rangeIntegral', 'beamDiagram', 'buildStages', 'softFactor'].forEach(function (fn) {
  A.ok(typeof anc[fn] === 'function', '辅助函数 ' + fn + ' 已导出');
});
A.ok(Array.isArray(anc.CHANNELS) && anc.CHANNELS.length >= 7, '内置常用槽钢截面表（≥7 种）');

// ============================================================================
// 1. 锚杆设计链纯函数回归（书例2 T 值代入；±5%，原书口径）
// ============================================================================
console.log('\n[1] 锚杆/腰梁纯函数回归（书例2 书值 ±5%）');
// 式5.1.19：Nk = T·s/(ba·cosα) → 书 Nk1=128、Nk2=845 kN（T=123.6/816 kN，s=ba=1.6 m，α=15°）
A.near(anc.axialForce(123.6, 1.6, 1.6, 15), 128, 5, 'Nk1=式5.1.19（书 128 kN）');
A.near(anc.axialForce(816, 1.6, 1.6, 15), 845, 5, 'Nk2=式5.1.19（书 845 kN）');
// 式5.1.15：As = T·K/(fy·cosα) → 书 As1=569、As2=3754 mm²（K=1.6，HRB400 fy=360 N/mm²）
A.near(anc.steelArea(123.6, 1.6, 15, 360), 569, 5, 'As1=式5.1.15（书 569 mm²）');
A.near(anc.steelArea(816, 1.6, 15, 360), 3754, 5, 'As2=式5.1.15（书 3754 mm²）');
// 式5.1.17：la = T·K/(cosα·π·D·τ) → 书 la1=7.24 m（τ=60）、la2=19.1 m（τ=150）
A.near(anc.bondLength(123.6, 1.6, 15, 0.15, 60), 7.24, 5, 'la1=式5.1.17（书 7.24 m）');
A.near(anc.bondLength(816, 1.6, 15, 0.15, 150), 19.1, 5, 'la2=式5.1.17（书 19.1 m）');
// 式5.1.16：lf 由 a1/a2/d/φm/α 决定 → 书 lf1=12.26 m（a1=10）、lf2=9.46 m（a1=5）
// a2=6.734 m、d=桩距 1.6 m、φm=25.55° 为原书例2 反解参数（figure 5.1.4 / p.041 代入式可精确复现 12.26/9.46）
A.near(anc.freeLength(10, 6.734, 1.6, 25.55, 15), 12.26, 5, 'lf1=式5.1.16（书 12.26 m）');
A.near(anc.freeLength(5, 6.734, 1.6, 25.55, 15), 9.46, 5, 'lf2=式5.1.16（书 9.46 m）');
A.ok(anc.freeLength(1, 0, 1.6, 25, 15) < 5, '自由段短时返回值 <5 m（由调用方按 5 m 下限处理）');
// 式5.1.20：Rk = π·d·Σqsk,i·li → 书 Rk1=239 kN（π×0.15×70×7.24）、Rk2=1440 kN（π×0.15×160×19.1）
A.near(anc.upliftCapacity(0.15, [{ qsk: 70, li: 7.24 }]), 239, 5, 'Rk1=式5.1.20（书 239 kN）');
A.near(anc.upliftCapacity(0.15, [{ qsk: 160, li: 19.1 }]), 1440, 5, 'Rk2=式5.1.20（书 1440 kN）');
A.near(anc.upliftCapacity(0.15, [{ qsk: 160, li: 9.0 }, { qsk: 100, li: 10.1 }]), Math.PI * 0.15 * (160 * 9 + 100 * 10.1), 1, 'Rk 分层求和 = πdΣqsk·li（多土层）');
// 式5.1.21/5.1.22：腰梁 → 书第二层 M=112.2 kN·m、W0=454.7 cm³、选 2[24（W0实 483.6 cm³）
const Mw = anc.waleMoment(845, 1.6);
A.near(Mw, 112.2, 5, '腰梁 M=式5.1.21（书 112.2 kN·m）');
const W0w = anc.waleW0(Mw, 1.05, 235);
A.near(W0w, 454.7, 5, '腰梁 W0=式5.1.22（书 454.7 cm³）');
const sel = anc.selectWale(W0w);
A.ok(/^2\[24/.test(sel.model), '腰梁选型 2[24（书 2[24），实得 ' + sel.model);
A.near(sel.W0_actual, 483.6, 5, '所选型号 W0 实测值（书 483.6 cm³）');
A.ok(sel.W0_actual >= W0w - 1e-9, '所选型号 W0 ≥ 需求值');

// ============================================================================
// 2. 例2 阶段法（对照书值 ±5% 并注释口径差异）
// ============================================================================
console.log('\n[2] 例2 桩锚分阶段计算');
const ctx2 = buildCtx('ex2');
const res = runAnc(ctx2);
A.ok(res.status === 'ok', 'run 状态 ok（' + (res.error ? JSON.stringify(res.error) : '') + '）');
A.ok(res.script_version === '1.0.0', '返回值带 script_version');
A.ok(Array.isArray(res.results) && res.results.length > 30, 'results 条数 >30（中间量齐全）');
A.ok(Array.isArray(res.checks) && res.checks.length >= 4, 'checks 数组');
A.ok(Array.isArray(res.warnings), 'warnings 数组');
A.ok(Array.isArray(res.tables.stages) && res.tables.stages.length === 2, 'tables.stages 两阶段');
A.ok(Array.isArray(res.tables.anchors) && res.tables.anchors.length === 2, 'tables.anchors 两排');
// 阶段 / 等值点
A.near(val(res, 'ANC.stage1.y'), 0.97, 5, '阶段1 弯矩零点 y1（自洽值 0.97 m；书 0.67 m，见文件头口径）');
A.near(val(res, 'ANC.stage2.y'), 3.4, 5, '阶段2 弯矩零点 y2（书 3.4 m ✓，式5.1.9 等值点口径一致）');
A.near(val(res, 'ANC.stage2.Ea'), 995.3, 5, '阶段2 主动合力 Ea2（书图5.2.1 各段之和 995.3 kN/m）');
A.ok(val(res, 'ANC.stage1.za') > 0 && val(res, 'ANC.stage1.za') < 7, '阶段1 合力点 za 在 0~7 m 内');
A.ok(val(res, 'ANC.stage2.za') > 0 && val(res, 'ANC.stage2.za') < 15.4, '阶段2 合力点 za 在 0~15.4 m 内');
// 支反力（自洽值；书值 123.6/816 为软件结果，见文件头）
A.near(val(res, 'ANC.tk1'), 100.23, 5, '第1层支反力 tk1（kN/m，自洽值）');
A.near(val(res, 'ANC.T1'), 160.37, 5, '第1层支反力 T1（kN/根桩，=tk1×ba；书 123.6 见文件头）');
A.near(val(res, 'ANC.tk2'), 348.14, 5, '第2层支反力 tk2（kN/m，自洽值）');
A.near(val(res, 'ANC.T2'), 557.02, 5, '第2层支反力 T2（kN/根桩；书 816 见文件头）');
A.ok(Math.abs(val(res, 'ANC.T1') - val(res, 'ANC.tk1') * 1.6) < 1e-6, 'T1 = tk1×ba（ba=桩距1.6 m）');
A.ok(Math.abs(val(res, 'ANC.T2') - val(res, 'ANC.tk2') * 1.6) < 1e-6, 'T2 = tk2×ba');
A.ok(val(res, 'ANC.PB1') > 0 && val(res, 'ANC.PB2') > 0, '各阶段 B 点支反力 PBk > 0');
// 守恒：Ea − Ep = ΣT + PB（每阶段）
[1, 2].forEach(function (k) {
  const lhs = val(res, 'ANC.stage' + k + '.Ea') - val(res, 'ANC.stage' + k + '.Ep');
  let sum = val(res, 'ANC.PB' + k);
  for (let j = 1; j <= k; j++) sum += val(res, 'ANC.tk' + j);
  A.ok(Math.abs(lhs - sum) <= 1e-6 * Math.max(1, Math.abs(lhs)), '阶段' + k + ' 水平力守恒 Ea−Ep=ΣT+PB（' + lhs.toFixed(2) + ' vs ' + sum.toFixed(2) + ' kN/m）');
});
// 嵌固深度（书 10.1 m；±5%）
A.near(val(res, 'ANC.hd_calc'), 10.1, 5, 'hd 计算值（书 10.1 m）');
A.near(val(res, 'ANC.hd_calc'), 1.1 * (val(res, 'ANC.stage2.y') + val(res, 'ANC.x')), 1, 'hd_calc = 土质系数 1.1 ×(y2+x)（±1%）');
A.ok(Math.abs(val(res, 'ANC.hd') - Math.ceil(val(res, 'ANC.hd_calc') * 10 - 1e-9) / 10) < 1e-9, 'ANC.hd = 0.1 m 向上取整');
A.ok(val(res, 'ANC.hd_input') === 11, 'ANC.hd_input = 方案采用值 11 m（不覆盖用户方案）');
A.ok(val(res, 'ANC.check_hd') === 1, '方案 hd=11 m ≥ 计算值 → check_hd=1');
A.ok(val(res, 'ANC.L') === 23, 'ANC.L = 方案桩长 23 m');
A.near(val(res, 'ANC.L_calc'), 12 + val(res, 'ANC.hd_calc'), 1, 'ANC.L_calc = H + hd_calc（±1%）');
A.ok(Math.abs(val(res, 'ANC.hd_req') - val(res, 'ANC.hd_calc')) < 1e-9, 'ANC.hd_req = hd_calc（report.js 计算嵌固深度口径）');
A.ok(res.tables.hdUsed === 11, 'tables.hdUsed = 方案采用值 11（engine 不回写）');
A.ok(Math.abs(res.tables.hdCalc - val(res, 'ANC.hd_calc')) < 1e-9, 'tables.hdCalc = 计算值');
// 锚杆设计（自洽值；书值见注释）
const a1 = res.tables.anchors[0], a2 = res.tables.anchors[1];
A.near(a1.lf, 12.26, 5, '第1层自由段 lf1（书 12.26 m）');
A.near(a2.lf, 9.46, 5, '第2层自由段 lf2（书 9.46 m）');
A.ok(a1.lf >= 5 && a2.lf >= 5, '自由段均 ≥ 5 m（5.1.5(5)）');
A.near(a1.Nk, val(res, 'ANC.T1') / Math.cos(Math.PI / 12), 1, 'Nk1 = T1/cosα（s=ba 时，±1%）');
A.near(a1.As, a1.Nk * 1000 * 1.6 / 360, 1, 'As1 = Nk·K/fy（Nk 由 kN 换算 N，±1%）');
A.near(a2.As, a2.Nk * 1000 * 1.6 / 360, 1, 'As2 = Nk·K/fy（±1%）');
A.near(a1.la, val(res, 'ANC.T1') * 1.6 / (Math.cos(Math.PI / 12) * Math.PI * 0.15 * 60), 1, 'la1 = T1·K/(cosα·π·D·τ)（±1%）');
A.ok(a1.ratio >= a1.Kt - 1e-9 && a2.ratio >= a2.Kt - 1e-9, '各层抗拔 Rk/Nk ≥ Kt（例2 Rk/Nk=' + a1.ratio + '/' + a2.ratio + '）');
A.ok(Math.abs(val(res, 'ANC.Kt_1') - a1.ratio) < 1e-3 && Math.abs(val(res, 'ANC.Kt_2') - a2.ratio) < 1e-3, 'ANC.Kt_k = 实际 Rk/Nk（规则 R-AN-03 口径；表内保留 3 位）');
A.ok(Math.abs(val(res, 'ANC.Kt_req_1') - a1.Kt) < 1e-9 && Math.abs(val(res, 'ANC.Kt_req_2') - a2.Kt) < 1e-9, 'ANC.Kt_req_k = 要求值 Kt（二级 1.6）');
A.ok(a1.qsk.length >= 1 && a2.qsk.length >= 1, '抗拔按锚固段所在土层分层取 qsk');
// 腰梁（自洽值；书 112.2/454.7 由第1节纯函数以书 T 回归验证）
A.ok(val(res, 'ANC.WAL.M') > 0, 'ANC.WAL.M > 0（书 112.2 kN·m 见第1节回归）');
A.ok(val(res, 'ANC.WAL.W0_req') > 0, 'ANC.WAL.W0_req > 0（需求值；书 454.7 cm³ 见第1节回归）');
A.ok(val(res, 'ANC.WAL.W0') >= val(res, 'ANC.WAL.W0_req') - 1e-9, 'ANC.WAL.W0（实配）≥ W0_req（规则 R-AN-04 口径）');
A.ok(Math.abs(val(res, 'ANC.WAL.W0_actual') - val(res, 'ANC.WAL.W0')) < 1e-9, 'W0_actual 与 W0 同值（实配）');
A.ok(val(res, 'ANC.WAL.model') === 1, 'ANC.WAL.model 为数值 1（型号文本在 item_name/subst/tables，符合 R-GN-01）');
A.ok(res.tables.wale && typeof res.tables.wale.governing.model === 'string', 'tables.wale.governing.model 给出型号文本');
A.ok(Array.isArray(res.tables.waleOptions) && res.tables.waleOptions.length >= 7, 'tables.waleOptions 给出可选型号列表');

// ============================================================================
// 3. 桩身内力包络（INT.* 供配筋链）
// ============================================================================
console.log('\n[3] 分阶段内力包络');
A.ok(val(res, 'ANC.Mmax') > 0 && val(res, 'ANC.Vmax') > 0, 'ANC.Mmax / ANC.Vmax > 0');
A.near(val(res, 'INT.Mmax'), 1167.9, 5, 'INT.Mmax = ANC 分阶段包络（书 1019.2 为软件结果，差 14.6%，见文件头）');
A.near(val(res, 'INT.Vmax'), 471.0, 5, 'INT.Vmax = ANC 分阶段包络（书 504.66，差 6.7%）');
A.ok(val(res, 'INT.Mmax') === val(res, 'ANC.Mmax') && val(res, 'INT.Vmax') === val(res, 'ANC.Vmax'),
  'INT.Mmax/Vmax 与 ANC.Mmax/Vmax 同值（桩锚链不跑 SCR-INT-01）');
A.ok(/桩锚分阶段包络/.test((res.results.filter(function (r) { return r.item_code === 'INT.Mmax'; })[0] || {}).item_name || ''),
  'INT.Mmax 的 item_name 注明“桩锚分阶段包络”');
A.ok(Array.isArray(res.diagram) && res.diagram.length >= 5 && res.diagram.length <= 100, 'diagram 点数 5~100');
const dgMax = res.diagram.reduce(function (s, p) { return Math.max(s, Math.abs(p.moment)); }, 0);
A.near(dgMax, val(res, 'INT.Mmax'), 2, '内力图极值 = INT.Mmax（±2%）');
A.ok(Math.abs(res.diagram[res.diagram.length - 1].moment) <= 1.5, '内力图末端（B 点）弯矩 ≈ 0');
A.ok(res.tables.stageBeams.length === 2, 'tables.stageBeams 两阶段');
A.ok(Math.abs(res.tables.stageBeams[1].MzB) <= 1.5, '阶段2 对 B2 取矩残差 ≤1.5 kN·m/m（数值积分精度）');

// ============================================================================
// 4. 结果结构与数值约定（R-GN-01：数值结果不得为字符串）
// ============================================================================
console.log('\n[4] 结果结构 / R-GN-01');
let strBad = 0, unitBad = 0, formulaBad = 0, substBad = 0, typeBad = 0;
res.results.forEach(function (r) {
  if (typeof r.value === 'string') strBad++;
  if (!r.unit) unitBad++;
  if (!r.formula_code) formulaBad++;
  if (!r.subst || r.subst.length < 4) substBad++;
  if (['标准值', '设计值', '中间量', '构造值'].indexOf(r.value_type) < 0) typeBad++;
});
A.ok(strBad === 0, '全部结果 value 为数值（无字符串）');
A.ok(unitBad === 0, '全部结果带单位');
A.ok(formulaBad === 0, '全部结果带 formula_code');
A.ok(substBad === 0, '全部结果带可读 subst 代入式');
A.ok(typeBad === 0, 'value_type 合法（标准值/设计值/中间量/构造值）');
A.ok(res.checks.every(function (c) { return c.passed === true; }), '例2 模块内 checks 全部通过');
A.ok(res.warnings.some(function (w) { return /无法复算|软件结果|第九部分/.test(w); }), 'warnings 注明原书例2 口径差异');
A.ok(!res.warnings.some(function (w) { return /抗拔不满足/.test(w); }), '例2 抗拔满足（qsk 已按 Lead 调整为 200/180）');

// ============================================================================
// 5. 纯函数性 / 确定性 / 不修改 ctx
// ============================================================================
console.log('\n[5] 纯函数性与确定性');
const ctxAgain = buildCtx('ex2');
const snapshot = JSON.stringify({ pile: ctxAgain.scheme.pile, anchors: ctxAgain.scheme.anchors, layers: ctxAgain.layers.map(function (L) { return [L.name, L.top, L.bottom, L.gamma, L.c]; }) });
const r1 = runAnc(ctxAgain);
const r2 = runAnc(ctxAgain);
A.ok(JSON.stringify(r1.results) === JSON.stringify(r2.results), '同输入同输出（确定性）');
A.ok(snapshot === JSON.stringify({ pile: ctxAgain.scheme.pile, anchors: ctxAgain.scheme.anchors, layers: ctxAgain.layers.map(function (L) { return [L.name, L.top, L.bottom, L.gamma, L.c]; }) }),
  'run 不修改 ctx（方案/土层未被写回）');

// ============================================================================
// 6. 分支：单支点（1 排锚杆，式5.1.3~5.1.6）/ 缺参 / 缺 ty 兜底
// ============================================================================
console.log('\n[6] 分支与容错');
const ctxSingle = buildCtx('ex2', function (st) {
  st.scheme.anchors = [st.scheme.anchors[0]];
  delete st.scheme.stages;
});
const rSingle = runAnc(ctxSingle);
A.ok(rSingle.status === 'ok', '单排锚杆（单支点等值梁法）可计算');
A.ok(rSingle.tables.stages.length === 1, '单排锚杆自动生成 1 个阶段');
A.ok(Array.isArray(rSingle.tables.stages[0].Tk ? [rSingle.tables.stages[0].Tk] : null), '单支点阶段输出 Tk');
A.ok(val(rSingle, 'ANC.hd_calc') > 0 && val(rSingle, 'ANC.hd_calc') < 20, '单支点 hd_calc 合理（0~20 m）');
const ctxBad = buildCtx('ex2', function (st) { st.scheme.anchors = []; });
const rBad = anc.run(ctxBad, null);
A.ok(rBad.status === 'error', '无锚杆 → status=error');
A.ok(rBad.error && rBad.error.code === 'MISSING_PARAM' && rBad.error.field === 'scheme.anchors', '缺参错误码 MISSING_PARAM / field=scheme.anchors');
// 缺 ty.js 时内置兜底应与 ty 口径一致
const { JK: JKnoTy } = loadFiles(['js/data/examples.js', 'js/store.js', 'js/calc/anc.js']);
JKnoTy.store.state = JSON.parse(JSON.stringify(JKnoTy.data.examples.ex2));
const resNoTy = JKnoTy.calc.anc.run(JKnoTy.store.ctx(), null);
A.ok(resNoTy.status === 'ok', 'ty.js 未加载时 anc 用内置兜底仍可计算');
A.near(val(resNoTy, 'ANC.stage2.y'), val(res, 'ANC.stage2.y'), 1, '兜底压力模型与 ty 一致（y2 差 ≤1%）');
A.near(val(resNoTy, 'ANC.T2'), val(res, 'ANC.T2'), 1, '兜底压力模型与 ty 一致（T2 差 ≤1%）');

// ============================================================================
// 7. 与 SCR-TY-01 的一致性：阶段主动/被动合力可独立复算
// ============================================================================
console.log('\n[7] 与 ty 模块一致性');
const c2s = Object.assign({}, ctx2, { H: 12 });
const zB2 = 12 + val(res, 'ANC.stage2.y');
const aInt = anc.rangeIntegral(c2s, 'a', 0, zB2);
const pInt = anc.rangeIntegral(c2s, 'p', 12, zB2);
A.near(aInt.E, val(res, 'ANC.stage2.Ea'), 1e-6 * 100, '阶段2 Ea 与 rangeIntegral 复算一致');
A.near(pInt.E, val(res, 'ANC.stage2.Ep'), 1e-6 * 100, '阶段2 Ep 与 rangeIntegral 复算一致');
const tySegs = JK.calc.ty.segments(c2s, 'a', zB2);
const segSum = tySegs.reduce(function (s, seg) { return s + seg.E; }, 0);
A.near(segSum, val(res, 'ANC.stage2.Ea'), 1, '阶段2 Ea = ty 各分段合力之和（±1%）');

// ============================================================================
// 8. engine 联调：例2 走完整 anchored 链（ty → anc → reb → cro → stb → dew）
// ============================================================================
console.log('\n[8] engine 联调（例2）');
const app = loadApp();
const JK2 = app.JK;
JK2.store.state = JSON.parse(JSON.stringify(JK2.data.examples.ex2));
const run = await JK2.engine.runAll();
A.ok(run.status !== 'failed' && run.status !== 'blocked', 'engine.runAll 未失败（status=' + run.status + '）');
A.ok((run.errors || []).length === 0, 'engine 无模块级 error');
// engine.buildSummary 取 ANC.hd（建议值）；方案采用值见 ANC.hd_input=11、ANC.check_hd=1（已在 [2] 断言）
A.near(run.summary.hd, val(res, 'ANC.hd'), 1, 'summary.hd = ANC.hd（建议取整值，engine summary 取 ANC.hd）');
A.ok(run.summary.L === 23, 'summary.L = 23 m');
A.near(run.summary.Mmax, 1167.9, 5, 'summary.Mmax 取 ANC 分阶段包络（书 1019.2 见文件头）');
const runMmax = JK2.engine.findValue(run.results, 'INT.Mmax');
A.ok(runMmax != null && Math.abs(runMmax - val(res, 'INT.Mmax')) < 1e-6, 'engine 结果含 INT.Mmax 且与 ANC 一致');
const runReb = (run.results || []).filter(function (x) { return x.module === 'REB'; });
A.ok(runReb.length > 0, 'REB 模块已按 INT.Mmax 继续配筋链');
const resOf = function (code) { const it = (run.results || []).filter(function (x) { return x.item_code === code; })[0]; return it ? it.value : undefined; };
A.ok(Math.abs(resOf('REB.Mk') - val(res, 'INT.Mmax')) < 1e-6, 'REB.Mk = INT.Mmax（弯矩标准值传递）');
['R-AN-01', 'R-AN-02', 'R-AN-03', 'R-AN-04', 'R-GN-01', 'R-GN-02'].forEach(function (rid) {
  const c = (run.checks || []).filter(function (x) { return x.rule_id === rid; })[0];
  A.ok(c && c.conclusion === '通过', '规则 ' + rid + ' 通过');
});
// 结论注释：本工具口径 Mmax≈1167.9 > 书 1019.2 → 例2 原 16Φ28 配筋不足（REB.check_bend=0 / R-SL-04 打回），
// 属自洽计算的真实结论；若需例2 全绿，需把示例纵筋调至 ≥18Φ28（As_req≈10755 mm²），由 ai-service 维护 examples.js。
const bendCheck = resOf('REB.check_bend');
if (bendCheck === 0) {
  A.ok((run.warnings || []).some(function (w) { return /纵筋受弯承载力不足/.test(w); }), '配筋不足时 REB 给出明确 warning（口径一致的联动）');
} else {
  A.ok(true, '当前示例配筋满足（若 ai-service 调大示例纵筋则走此分支）');
}

// ============================================================================
// 汇总
// ============================================================================
const r = A.result();
console.log('\n================ calc-anchor 测试结果 ================');
console.log('通过 ' + r.pass + ' 项，失败 ' + r.fail + ' 项');
if (r.fail) {
  r.failures.forEach(function (f) { console.error('  ✗ ' + f); });
  process.exit(1);
}
console.log('全部通过 ✓');



