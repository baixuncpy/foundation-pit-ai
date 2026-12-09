// calc-support 模块测试：土钉墙 nail（SCR-NAIL-01/FACE）、稳定性 stb（SCR-STB-01～05）、降水 dew（SCR-DEW-01）
// 运行：node tests/calc-support.test.mjs（或用 tests/run-all.mjs 统一跑）
// 数据：js/data/examples.js（例 3 完整状态；例 4/5/6 对照值见 benchmarks）
// 断言口径：
//   1) 公式内部一致性用严格比较（同一公式链复算，容差 0.5%）；
//   2) 教材值比较按相对误差，容差在每处注明；教材自身存在取值/印刷疑点者（见各条注释）按较宽容差
//      并说明原因，依据 docs/开发约定.md §9、§10（以本工具正确口径为准）：
//      · 例3 pa2：原书该处孔压印为 13 kPa，按坑外水位 0.6 m、钉深 2.0 m 应为 14 kPa，且 Ka 取 0.28（精确 0.28256）；
//      · 例3 η1：原书 η1 打印 1.09，但 Nk1 计算时代入 1.00（原书自身矛盾，ref_book.txt 第 743 行）；
//      · 例3 lw2：原书第二排土钉用 τ=70 kPa（中砂值），表 6.2.1 圆砾层为 80 kPa；
//      · 例3 As：原书 fyk 取 300 MPa（HRB335 设计值），标准值应为 335 MPa；实配钢筋仍同为 Φ12/Φ16；
//      · 例5：原书 MSk/Esk 中水压力重复计入（土压力分块已含孔压，又另加 Fw 项），且 Erk 未计被动项，
//        本工具按式 7.3.2/7.4.2 正确叠加，Kr/KH 均大于教材值且满足限值（见 stb.js 文件头）。
import { loadFiles, makeAsserter, near } from './loader.mjs';

const FILES = [
  'js/data/formulas.js',
  'js/data/rules.js',
  'js/data/examples.js',
  'js/calc/nail.js',
  'js/calc/stb.js',
  'js/calc/dew.js',
  'js/store.js',
  'js/engine.js'
];
const { JK } = loadFiles(FILES);
const T = makeAsserter();
const E = JK.data.examples;

function ctxOf(state) {
  JK.store.state = JSON.parse(JSON.stringify(state));
  return JK.store.ctx();
}
function priorOf(results) {
  const arr = results || [];
  return {
    results: arr,
    byModule: {},
    get: function (code) { for (const r of arr) if (r.item_code === code) return r.value; return undefined; },
    getItem: function (code) { for (const r of arr) if (r.item_code === code) return r; return undefined; },
    module: function () { return null; }
  };
}
function val(res, code) {
  const r = (res.results || []).find(x => x.item_code === code);
  return r ? r.value : undefined;
}
function item(res, code) {
  return (res.results || []).find(x => x.item_code === code);
}
function checkPassed(res, rule) {
  const cs = (res.checks || []).filter(c => c.rule === rule);
  return cs.length > 0 && cs.every(c => c.passed === true);
}
const VALID_TYPES = ['标准值', '设计值', '中间量', '构造值'];

// ==================== 0. 模块注册与返回值结构（契约 §5） ====================
console.log('0. 模块注册与返回值结构');
['nail', 'stb', 'dew'].forEach(function (m) {
  T.ok(JK.calc[m] && typeof JK.calc[m].run === 'function', 'JK.calc.' + m + '.run 存在');
  T.ok(typeof JK.calc[m].script_version === 'string' && JK.calc[m].script_version.length > 0, m + ' 带 script_version');
});

// ==================== 1. 例3 土钉墙（SCR-NAIL-01 / SCR-FACE-01） ====================
console.log('\n1. 例3 土钉墙 nail（H=6.6 m，两层土钉，70°放坡）');
const ctx3 = ctxOf(E.ex3);
const nail3 = JK.calc.nail.run(ctx3, priorOf([]));
T.ok(nail3.status === 'ok', '例3 nail 计算成功' + (nail3.status !== 'ok' ? '：' + JSON.stringify(nail3.error) : ''));
const b3 = E.benchmarks.ex3.book;

// 1.1 加权内摩擦角 / 主动区长度系数 / 折减系数（式 6.1.2/6.1.3，教材 6.2.2 ①②④）
T.near(val(nail3, 'NAIL.phi_m'), b3.phiM, 1, '加权内摩擦角 φm=29.7°');
T.near(val(nail3, 'NAIL.K'), b3.K, 2, '主动区长度系数 K≈0.4（原书取 1 位小数，精确值 0.4053）');
T.near(val(nail3, 'NAIL.xi'), b3.xi, 1, '坡面主动土压力折减系数 ξ≈0.52');

// 1.2 土钉处主动土压力（4.1.1，教材 6.2.2 ①）
T.near(val(nail3, 'NAIL.eak_1'), b3.pa1, 1.5, '第一层土钉处主动土压力 pa1≈15.45 kPa（精确 Ka=0.4054，原书取 0.41）');
// 原书 pa2 的孔压印为 13 kPa（应为 14 kPa）且 Ka 取 0.28，叠加后使书值偏低约 3%，容差放宽
T.near(val(nail3, 'NAIL.eak_2'), b3.pa2, 4, '第二层土钉处主动土压力 pa2≈25.57 kPa（原书孔压 13→应 14 kPa）');

// 1.3 主动区长度（式 6.1.1，教材 6.2.2 ③）
T.near(val(nail3, 'NAIL.la_1'), b3.la1, 2, 'la1=(6.6−0.8)×K≈2.32 m（K 一位小数舍入）');
T.near(val(nail3, 'NAIL.la_2'), b3.la2, 2, 'la2=(6.6−2.0)×K≈1.84 m');

// 1.4 调整系数（式 6.1.4/6.1.5，教材 6.2.2 ④；原书 η1 与 Nk1 自相矛盾，容差 5%）
T.near(val(nail3, 'NAIL.eta_1'), b3.eta1, 5, 'η1≈1.09（原书打印 1.09，但 Nk1 代入 1.00，按式重算 1.045）');
T.near(val(nail3, 'NAIL.eta_2'), b3.eta2, 2, 'η2≈0.99');
T.ok(val(nail3, 'NAIL.eta_a') > 1 && val(nail3, 'NAIL.eta_a') < 1.2, 'ηa 在 1.0~1.2 合理范围');

// 1.5 土钉荷载（式 6.1.6/6.1.7，教材 6.2.2 ⑤⑥）
T.near(val(nail3, 'NAIL.Nk_1'), b3.Nk1, 5, 'Nk1≈14.97 kN（随 η1 口径差异 +4%）');
T.near(val(nail3, 'NAIL.Nk_2'), b3.Nk2, 3, 'Nk2≈24.54 kN');
T.near(val(nail3, 'NAIL.Nu_1'), 1.25 * val(nail3, 'NAIL.Nk_1'), 0.5, 'Nu1=1.25γ0Nk1（式 6.1.7 内部一致）');

// 1.6 稳定区长度（式 6.1.8）、总长取整、配筋（式 6.1.9，教材 6.2.2 ⑦⑧⑨）
T.near(val(nail3, 'NAIL.lw_1'), b3.lw1, 5, 'lw1≈1.36 m');
T.ok(Math.abs(val(nail3, 'NAIL.lw_2') - b3.lw2) / b3.lw2 <= 0.12,
  'lw2 与教材 2.23 m 相差 ≤12%（原书按 τ=70 kPa 计算，本工具按圆砾层 τ=80 kPa：' + val(nail3, 'NAIL.lw_2').toFixed(2) + ' m）');
T.near(val(nail3, 'NAIL.l_1'), b3.l1, 1, '第一层土钉总长取整 l1=4.0 m');
T.ok(val(nail3, 'NAIL.l_2') >= 3 && val(nail3, 'NAIL.l_2') <= 12, '第二层土钉总长在 3~12 m（本工具 ' + val(nail3, 'NAIL.l_2') + ' m；教材按 τ=70 得 4.07→4.5 m）');
T.near(val(nail3, 'NAIL.As_1'), b3.As1, 8, 'As1≈99.7 mm²（原书 fyk=300；本工具按标准值 335 MPa）');
T.near(val(nail3, 'NAIL.As_2'), b3.As2, 10, 'As2≈163.7 mm²（同上，fyk 口径差异）');
T.ok(Math.abs(val(nail3, 'NAIL.As_actual_1') - 113.1) < 0.1, '第一层实配 Φ12，As=113.1 mm²');
T.ok(Math.abs(val(nail3, 'NAIL.As_actual_2') - 201.1) < 0.1, '第二层实配 Φ16，As=201.1 mm²');
T.ok(val(nail3, 'NAIL.l_1') + 1e-9 >= val(nail3, 'NAIL.la_1') + val(nail3, 'NAIL.lw_1'), 'l1 ≥ la1+lw1（CONS-03）');
T.ok(val(nail3, 'NAIL.l_2') + 1e-9 >= val(nail3, 'NAIL.la_2') + val(nail3, 'NAIL.lw_2'), 'l2 ≥ la2+lw2（CONS-03）');

// 1.7 面层（6.1.5，SCR-FACE-01）
T.ok(val(nail3, 'FACE.thickness') === 120, '面层厚度 120 mm');
T.ok(val(nail3, 'FACE.concrete') === 25, '面层混凝土 C25');
T.ok(val(nail3, 'FACE.mesh') === 8, '钢筋网 Φ8');
T.ok(val(nail3, 'FACE.mesh_sx') === 200 && val(nail3, 'FACE.mesh_sy') === 200, '钢筋网 200×200');
T.ok(val(nail3, 'FACE.strength') === 16, '土钉处加强筋 Φ16');
T.ok(nail3.tables && nail3.tables.face && nail3.tables.face.advice.length >= 1, '面层构造建议（6.1.5）已生成');
T.ok(checkPassed(nail3, 'CONS-01') && checkPassed(nail3, 'CONS-03'), 'nail 守恒断言 CONS-01/CONS-03 通过');

// ==================== 2. 例2 稳定性（SCR-STB-01～05；教材例4） ====================
console.log('\n2. 例2 桩锚稳定性（教材例4：Ks=1.56、Khe=3.79、Kse=5.84）');
const ctx2 = ctxOf(E.ex2);
const stb2 = JK.calc.stb.run(ctx2, priorOf([]));
T.ok(stb2.status === 'ok', '例2 stb 计算成功' + (stb2.status !== 'ok' ? '：' + JSON.stringify(stb2.error) : ''));
T.ok(val(stb2, 'STB.Ks') >= 1.2 && val(stb2, 'STB.Ks') <= 2.5,
  '例2 整体稳定 Ks 在合理区间 1.2~2.5（教材搜索值 1.56，本工具独立搜索 ' + val(stb2, 'STB.Ks').toFixed(3) + '）');
T.near(val(stb2, 'STB.Ks'), 1.56, 8, '例2 Ks 与教材 1.56 对照（独立滑弧搜索+无锚杆项，±8%）');
T.ok(val(stb2, 'STB.Ks') >= val(stb2, 'STB.Ks_req'), 'Ks ≥ 限值 1.30');
T.near(val(stb2, 'STB.Khe'), 3.79, 1, '抗隆起 Khe=3.79（式 7.5.1）');
T.near(val(stb2, 'STB.Nq'), 5.798, 1, '承载力系数 Nq=5.798（式 7.5.2）');
T.near(val(stb2, 'STB.Nc'), 13.93, 1, '承载力系数 Nc=13.93（式 7.5.3）');
T.near(val(stb2, 'STB.gamma_m1'), 15.46, 1, '基坑外加权重度 γm1=15.46 kN/m³');
T.near(val(stb2, 'STB.gamma_m2'), 15.78, 1, '基坑内加权重度 γm2=15.78 kN/m³');
T.ok(val(stb2, 'STB.Khe.applicable') === 1, '桩锚 Khe 适用（applicable=1）');
// 教材例4 的流土验算参数（悬挂式帷幕 D=13 m、D1=4 m、γ′=10 kN/m³、Δh=5 m）通过可选参数注入
const ctx2b = ctxOf(E.ex2);
ctx2b.scheme.curtain = { D: 13, D1: 4, gamma_sub: 10 };
const stb2b = JK.calc.stb.run(ctx2b, priorOf([]));
T.near(val(stb2b, 'STB.Kse'), 5.84, 1, '流土 Kse=5.84（式 7.6.2，注入教材例4 帷幕参数 D=13/D1=4/γ′=10/Δh=5）');
T.ok(val(stb2b, 'STB.Kse') >= val(stb2b, 'STB.Kse_req'), 'Kse ≥ 限值 1.50');
T.ok(checkPassed(stb2, 'CONS-01') && checkPassed(stb2, 'CONS-02'), 'stb 整体稳定守恒断言 CONS-01/CONS-02 通过');
T.ok(stb2.tables && stb2.tables.circle && isFinite(stb2.tables.circle.R) && stb2.tables.circle.R > 0, '最危险滑弧 {x,y,R} 写入 tables.circle');
T.ok(stb2.tables.search.evaluated > 500 && stb2.tables.search.evaluated <= 4800,
  '滑弧搜索规模 ' + stb2.tables.search.evaluated + ' 个（≤4800，满足浏览器端 <1 s 要求）');

// ==================== 3. 例1 悬臂排桩整体稳定（回归 Lead 反馈的异常） ====================
console.log('\n3. 例1 悬臂排桩整体稳定（H=5.4 m，无锚杆）');
const ctx1 = ctxOf(E.ex1);
const stb1 = JK.calc.stb.run(ctx1, priorOf([]));
T.ok(stb1.status === 'ok', '例1 stb 计算成功');
T.ok(val(stb1, 'STB.Ks') > 1.2, '例1 整体稳定 Ks=' + val(stb1, 'STB.Ks').toFixed(3) + ' > 1.2（悬臂排桩不应出现 <1 的整体失稳）');
T.ok(val(stb1, 'STB.Ks') >= 1.5 && val(stb1, 'STB.Ks') <= 4.0, '例1 Ks 在 1.5~4.0 量级（Lead 验收基准）');
T.ok(val(stb1, 'STB.Khe.applicable') === 0, '悬臂式抗隆起 applicable=0（7.5 节：悬臂式可不验算）');
T.ok((stb1.warnings || []).some(w => /抗隆起/.test(w)), '悬臂式抗隆起不适用已写入 warnings');

// ==================== 4. 例3 土钉墙稳定性（教材例5：Kr=1.51、KH=5.0） ====================
console.log('\n4. 例3 土钉墙稳定性 stb（教材例5；土钉拉力计入抗力项）');
const stb3 = JK.calc.stb.run(ctx3, priorOf(nail3.results));
T.ok(stb3.status === 'ok', '例3 stb 计算成功' + (stb3.status !== 'ok' ? '：' + JSON.stringify(stb3.error) : ''));
T.ok(val(stb3, 'STB.Ks') > 1.25, '例3 土钉墙整体稳定 Ks=' + val(stb3, 'STB.Ks').toFixed(3) + ' > 1.25');
T.near(val(stb3, 'STB.Mrk'), 442, 5, '抗倾覆稳定力矩 Mrk≈442 kN·m（教材例5；本工具按 7.3.3 取 Gk·B/2+Fp·zp+ΣNk·z）');
T.ok(val(stb3, 'STB.Kr') >= 1.51 - 1e-9,
  'Kr=' + val(stb3, 'STB.Kr').toFixed(2) + ' ≥ 教材 1.51（教材 MSk 重复计入水压力，见 stb.js 文件头；本工具按式 7.3.2 正确叠加）');
T.ok(val(stb3, 'STB.Kr') >= val(stb3, 'STB.Kr_req'), 'Kr ≥ 限值 1.30');
T.ok(val(stb3, 'STB.KH') >= 5.0 - 1e-9,
  'KH=' + val(stb3, 'STB.KH').toFixed(2) + ' ≥ 教材 5.0（教材 Esk 重复计入水压力、Erk 未计被动项）');
T.ok(val(stb3, 'STB.KH') >= val(stb3, 'STB.KH_req'), 'KH ≥ 限值 1.20');
T.ok(val(stb3, 'STB.Khe.applicable') === 0, '土钉墙抗隆起 applicable=0（7.5 节适用于锚拉/支撑式）');
T.ok(stb3.tables.wall && stb3.tables.wall.bookCompare && stb3.tables.wall.bookCompare.ex5, '例5 教材对照说明写入 tables.wall.bookCompare');

// ==================== 5. 例6 降水（SCR-DEW-01：R=103、Q=765、H=15.486、n=10） ====================
console.log('\n5. 例6 降水 dew（70×40 m，H=12 m，r0=29.86 m）');
const ex6State = E.makeState({
  section: { code: '6-6', H: 12, ground_elev: 0, pit_bottom_elev: -12, drawdown_level: 13, support_type: 'anchored', length: 70, width: 40 },
  water: { out: 2, in: 13, aquifer_type: 'phreatic', aquifer_thickness: 24, k: 1.0, mu: 0.15, confined_head: 0 },
  load: { q: 20 },
  layers: [
    { no: 1, name: '中砂', thickness: 24, gamma: 20, gamma_sat: 20, gamma_sub: 10, c: 0, phi: 30, water_mode: 'fen', k: 1, mu: 0.15, tau: 0, qsk: 0 },
    { no: 2, name: '隔水层', thickness: 20, gamma: 20, gamma_sat: 20, gamma_sub: 10, c: 30, phi: 18, water_mode: 'he', k: 0, mu: 0, tau: 0, qsk: 0 }
  ],
  scheme: {
    name: '例6 降水', type: 'anchored',
    pile: { d: 1.0, s: 1.6, L: 23, hd: 11, concrete: 'C30', steel: 'HRB400', cover: 50 },
    dewatering: { method: 'open', well_type: 'jet', well_q: 100, well_r: 0.2, filter_len: 2.0, pre_time: 10, layout: 'ring', i: 0.1, h: 0.5 }
  }
});
const ctx6 = ctxOf(ex6State);
const dew6 = JK.calc.dew.run(ctx6, priorOf([]));
T.ok(dew6.status === 'ok', '例6 dew 计算成功' + (dew6.status !== 'ok' ? '：' + JSON.stringify(dew6.error) : ''));
T.near(val(dew6, 'DEW.r0'), 29.86, 1, '等效半径 r0=√(A/π)=29.86 m');
T.near(val(dew6, 'DEW.R'), 103, 2, '影响半径 R=2sw√(kH0)=103 m（式 8.3.1）');
T.near(val(dew6, 'DEW.H_well'), 15.486, 2, '井管埋深 H=H1+h+iL=15.486 m（式 8.3.20）');
T.near(val(dew6, 'DEW.Q'), 765, 2, '基坑涌水量 Q=765 m³/d（式 8.3.15 潜水完整井）');
T.ok(val(dew6, 'DEW.n') === 10, '降水井数量 n=10 口（1.1Q/q=8.4→向上取整并按两排对称取偶数）');
T.ok(val(dew6, 'DEW.n') >= val(dew6, 'DEW.n_req'), 'n ≥ n_req（CONS-01）');
T.ok(val(dew6, 'DEW.q_well') === 100, '单井出水量取 100 m³/d（喷射井点）');
T.ok(val(dew6, 'DEW.type') === 3, '降水类型码 3=敞开型');
T.ok(checkPassed(dew6, 'CONS-01') && checkPassed(dew6, 'CONS-04'), 'dew 守恒断言通过');
T.ok(dew6.tables.dew && dew6.tables.dew.method === 'open' && /潜水完整井/.test(dew6.tables.dew.qType), 'tables.dew 记录公式口径（潜水完整井）');

// ==================== 6. 降水缺参提示（Lead 要求：缺平面尺寸/含水层厚度要 warning） ====================
console.log('\n6. 降水缺参提示');
const ctx1b = ctxOf(E.ex1);
const dew1 = JK.calc.dew.run(ctx1b, priorOf([]));
T.ok(dew1.status === 'ok', '例1 dew 按默认尺寸/厚度试算成功');
T.ok((dew1.warnings || []).some(w => /降水平面尺寸\/含水层厚度缺失/.test(w)), '缺平面尺寸/含水层厚度时输出 warning「降水平面尺寸/含水层厚度缺失，按默认值试算」');

// ==================== 7. 契约合规：results/checks 结构、formula_code、单位 ====================
console.log('\n7. 契约 §5/§6 合规检查');
const allRes = [nail3, stb3, dew6, stb2, stb1];
let structOk = true, unitOk = true, formulaOk = true, typeOk = true, dup = [];
allRes.forEach(function (res) {
  const seen = new Set();
  (res.results || []).forEach(function (it) {
    if (!(typeof it.value === 'number' && isFinite(it.value))) structOk = false;
    if (!it.unit) unitOk = false;
    if (!it.formula_code || !JK.data.formulas.byCode[it.formula_code]) formulaOk = false;
    if (VALID_TYPES.indexOf(it.value_type) < 0) typeOk = false;
    if (seen.has(it.item_code)) dup.push(it.item_code);
    seen.add(it.item_code);
    if (!it.subst || it.subst.length < 3) structOk = false;
  });
});
T.ok(structOk, '所有结果 value 为有限数值且带可读 subst');
T.ok(unitOk, '所有结果均有单位（R-GN-01）');
T.ok(formulaOk, '所有结果 formula_code 均存在于公式卡 JK.data.formulas.byCode');
T.ok(typeOk, '所有结果 value_type 属于契约四类');
T.ok(dup.length === 0, '同一模块内 item_code 不重复（重复：' + dup.join(',') + '）');
// 契约 §6 必含 item_code 清单（主值项按适用性输出：不适用的验算输出 .applicable=0 + 说明并给出 _req 限值，
// 依据契约 §6“不适用时输出 STB.xxx.applicable=false”；如把不适用的主值写成 0 会被 R-ST-01 误判为不通过）
const mustNail = ['NAIL.K', 'NAIL.phi_m', 'NAIL.xi', 'NAIL.eta_1', 'NAIL.la_1', 'NAIL.Nk_1', 'NAIL.Nu_1', 'NAIL.lw_1', 'NAIL.l_1', 'NAIL.As_1', 'NAIL.As_actual_1',
  'FACE.thickness', 'FACE.concrete', 'FACE.mesh', 'FACE.strength'];
const mustStbAnchored = ['STB.Ks', 'STB.Ks_req', 'STB.Khe', 'STB.Khe_req', 'STB.Kty_req', 'STB.Kty.applicable',
  'STB.Kse', 'STB.Kse_req', 'STB.Kr_req', 'STB.Kr.applicable', 'STB.KH_req', 'STB.KH.applicable',
  'STB.KRL_req', 'STB.KRL.applicable'];
const mustStbSoilnail = ['STB.Ks', 'STB.Ks_req', 'STB.Khe_req', 'STB.Khe.applicable', 'STB.Kty_req', 'STB.Kty.applicable',
  'STB.Kse_req', 'STB.Kse.applicable', 'STB.Kr', 'STB.Kr_req', 'STB.KH', 'STB.KH_req', 'STB.KRL_req', 'STB.KRL.applicable'];
const mustDew = ['DEW.R', 'DEW.r0', 'DEW.Q', 'DEW.H_well', 'DEW.n', 'DEW.q_well', 'DEW.type'];
T.ok(mustNail.every(c => !!item(nail3, c)), 'nail/face 契约 item_code 齐备');
T.ok(mustStbAnchored.every(c => !!item(stb2, c)), 'stb（桩锚）契约 item_code 齐备（含各 _req 限值与 applicable）');
T.ok(mustStbSoilnail.every(c => !!item(stb3, c)), 'stb（土钉墙）契约 item_code 齐备（含 Kr/KH 主值与各 _req/applicable）');
T.ok(mustDew.every(c => !!item(dew6, c)), 'dew 契约 item_code 齐备');

// ==================== 8. 降级/异常路径（契约 §5 硬规则 5：缺参不得插值） ====================
console.log('\n8. 缺参与适用性处理');
const ctxBad = ctxOf(E.ex3);
ctxBad.scheme.slopeAngle = undefined;
const nailBad = JK.calc.nail.run(ctxBad, priorOf([]));
T.ok(nailBad.status === 'error' && nailBad.error.code === 'MISSING_PARAM', '土钉墙缺放坡角 β → MISSING_PARAM');
const ctxBad2 = ctxOf(E.ex3);
ctxBad2.type = 'cantilever';
const nailBad2 = JK.calc.nail.run(ctxBad2, priorOf([]));
T.ok(nailBad2.status === 'error' && nailBad2.error.code === 'UNSUPPORTED_CASE', '非土钉墙工况调用 nail → UNSUPPORTED_CASE');
const ctxNoK = ctxOf(E.ex1);
ctxNoK.water.k = 0;
const dewBad = JK.calc.dew.run(ctxNoK, priorOf([]));
T.ok(dewBad.status === 'error' && dewBad.error.code === 'MISSING_PARAM' && /water\.k/.test(dewBad.error.field), '降水缺渗透系数 k → MISSING_PARAM');
const stbNoLayers = ctxOf(E.ex1);
stbNoLayers.layers = [];
const stbBad = JK.calc.stb.run(stbNoLayers, priorOf([]));
T.ok(stbBad.status === 'error' && stbBad.error.code === 'MISSING_PARAM', '稳定性缺土层 → MISSING_PARAM');

// ==================== 9. 确定性（同输入同输出） ====================
console.log('\n9. 确定性');
const a = JSON.stringify(JK.calc.nail.run(ctxOf(E.ex3), priorOf([])).results);
const b = JSON.stringify(JK.calc.nail.run(ctxOf(E.ex3), priorOf([])).results);
T.ok(a === b, 'nail 同输入两次结果逐位一致');
const s1 = JSON.stringify(JK.calc.stb.run(ctxOf(E.ex2), priorOf([])).results);
const s2 = JSON.stringify(JK.calc.stb.run(ctxOf(E.ex2), priorOf([])).results);
T.ok(s1 === s2, 'stb 同输入两次结果逐位一致（滑弧搜索确定性）');

// ==================== 10. 引擎集成（engine.runAll 按支护类型编排） ====================
console.log('\n10. engine 集成（runAll）');
for (const exId of ['ex1', 'ex2', 'ex3']) {
  ctxOf(E[exId]);
  const run = await JK.engine.runAll();
  T.ok(run.status !== 'failed', 'engine.runAll(' + exId + ') 未失败（status=' + run.status + '）');
  T.ok(run.results.some(r => r.item_code === 'STB.Ks'), 'engine.runAll(' + exId + ') 输出 STB.Ks');
  T.ok(run.results.some(r => r.item_code === 'DEW.Q'), 'engine.runAll(' + exId + ') 输出 DEW.Q');
  T.ok(!run.errors.length, 'engine.runAll(' + exId + ') 模块无异常' + (run.errors.length ? '：' + run.errors.map(e => e.detail).join('；') : ''));
}
// 例3 全链：nail → stb，Ks 与限值判定一致
ctxOf(E.ex3);
const run3 = await JK.engine.runAll();
const evKs = run3.results.find(r => r.item_code === 'STB.Ks');
const evKsReq = run3.results.find(r => r.item_code === 'STB.Ks_req');
T.ok(evKs && evKsReq && evKs.value >= evKsReq.value, '例3 引擎链 STB.Ks ≥ STB.Ks_req（' + (evKs ? evKs.value.toFixed(3) : '—') + ' ≥ ' + (evKsReq ? evKsReq.value : '—') + '）');

// ==================== 11. 与 calc-core ty 模块的接口切换（优先 ty.pressureAt） ====================
console.log('\n11. 土压力接口切换（JK.calc.ty.pressureAt 就绪后优先调用）');
const ALL_CALC = [
  'js/data/formulas.js', 'js/data/rules.js', 'js/data/examples.js',
  'js/calc/ty.js', 'js/calc/emb.js', 'js/calc/int.js', 'js/calc/reb.js', 'js/calc/cro.js', 'js/calc/anc.js',
  'js/calc/nail.js', 'js/calc/stb.js', 'js/calc/dew.js', 'js/store.js', 'js/engine.js'
];
let full = null;
try {
  full = loadFiles(ALL_CALC);
} catch (e) {
  console.log('  （跳过：其它模块尚未全部就绪 —— ' + e.message + '）');
}
if (full && full.JK && full.JK.calc && full.JK.calc.ty) {
  const JK2 = full.JK;
  JK2.store.state = JSON.parse(JSON.stringify(JK2.data.examples.ex3));
  const ctx3b = JK2.store.ctx();
  const nailTy = JK2.calc.nail.run(ctx3b, priorOf([]));
  T.ok(nailTy.status === 'ok', 'ty 就绪时 nail 计算成功（走 JK.calc.ty.pressureAt）');
  T.near(val(nailTy, 'NAIL.eak_1'), 15.45, 2, 'ty 接口下 pa1 与教材 15.45 kPa 一致（±2%）');
  T.near(val(nailTy, 'NAIL.eak_2'), 25.57, 4, 'ty 接口下 pa2 与教材 25.57 kPa 一致（±4%，见文件头注）');
  JK2.store.state = JSON.parse(JSON.stringify(JK2.data.examples.ex3));
  const runAll3 = await JK2.engine.runAll();
  T.ok(runAll3.status !== 'failed' && !runAll3.errors.length, 'ty+emb+…+nail+stb+dew 全模块链（例3）运行无异常（status=' + runAll3.status + '）');
} else {
  console.log('  （ty.js 未加载，本项接口对照跳过；nail.js 内置 4.1.1 兜底压力函数）');
}

// ==================== 汇总 ====================
const r = T.result();
console.log('\n================ calc-support 测试汇总 ================');
console.log('通过 ' + r.pass + ' 项，失败 ' + r.fail + ' 项');
if (r.fail) {
  console.error('失败明细：');
  r.failures.forEach(f => console.error('  - ' + f));
  process.exit(1);
}
console.log('全部通过');
