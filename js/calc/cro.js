/* 基坑计算 AI 工具 —— SCR-CRO-01 冠梁设计
 * 依据：《土木工程毕业设计指导书——基坑工程方向》3.1.5 节、式 4.1.24：
 *   冠梁高度一般取 0.5～1.5d，宽度一般取 1.0～1.2d（d 为桩径）；
 *   冠梁配筋面积按 Ag = (0.5～0.8)·As 估算（As 为桩身纵筋配筋面积）。
 * 纯函数：不读写 DOM / localStorage / 网络。
 */
(function () {
  'use strict';
  const SCRIPT_VERSION = '1.0.0';
  const EPS = 1e-9;
  const JK = (window.JK = window.JK || {});
  JK.calc = JK.calc || {};

  const BAR_AREA = { 6: 28.3, 8: 50.3, 10: 78.5, 12: 113.1, 14: 153.9, 16: 201.1, 18: 254.5, 20: 314.2, 22: 380.1, 25: 490.9, 28: 615.8, 32: 804.2, 36: 1017.9, 40: 1256.6 };
  function barArea(dia) {
    const r = window.JK && window.JK.rules;
    if (r && r.BAR_AREA && r.BAR_AREA[dia]) return r.BAR_AREA[dia];
    return BAR_AREA[dia] || (Math.PI * dia * dia / 4);
  }
  function finite(x) { return typeof x === 'number' && isFinite(x); }
  function n(x, d) {
    if (!finite(x)) return String(x);
    const p = Math.pow(10, d == null ? 2 : d);
    return String(Math.round(x * p) / p);
  }
  function numOr(x, dft) { return finite(Number(x)) ? Number(x) : dft; }
  function makeError(field, detail) {
    return {
      status: 'error', results: [], checks: [], warnings: [],
      error: { code: 'MISSING_PARAM', field: field, detail: detail },
      script_version: SCRIPT_VERSION, id: 'SCR-CRO-01', version: SCRIPT_VERSION, module: 'CRO'
    };
  }

  function run(ctx, prior) {
    if (!ctx || typeof ctx !== 'object') return makeError('ctx', '未提供计算上下文 ctx。');
    const pile = (ctx.scheme && ctx.scheme.pile) || {};
    const d = Number(pile.d);
    if (!finite(d) || d <= 0) return makeError('scheme.pile.d', '桩径 d 缺失或 ≤0。');
    const crown = pile.crown || null;
    if (!crown) return makeError('scheme.pile.crown', '冠梁参数（scheme.pile.crown）缺失。');
    const b = Number(crown.b), h = Number(crown.h);
    if (!finite(b) || b <= 0) return makeError('scheme.pile.crown.b', '冠梁宽度 b 缺失或 ≤0。');
    if (!finite(h) || h <= 0) return makeError('scheme.pile.crown.h', '冠梁高度 h 缺失或 ≤0。');

    const results = [], checks = [], warnings = [];
    function add(code, name, value, unit, formula, subst, vtype) {
      results.push({ item_code: code, item_name: name, value: value, unit: unit, formula_code: formula || '', subst: subst || '', value_type: vtype || '中间量' });
    }

    // 桩身纵筋面积 As：优先取 SCR-REB-01 的实配值（prior），否则按方案 main 直接算
    const main = pile.main || {};
    const pileCount = numOr(main.count, 0);
    const pileDia = numOr(main.dia, 0);
    let AsPile;
    if (prior && typeof prior.get === 'function') {
      const v = prior.get('REB.As_actual');
      if (finite(v) && v > 0) AsPile = v;
    }
    if (!finite(AsPile)) AsPile = (pileCount > 0 && pileDia > 0) ? pileCount * barArea(pileDia) : 0;
    if (!(AsPile > 0)) warnings.push('桩身纵筋面积未知（未配置纵筋），冠梁配筋按 Ag=(0.5~0.8)As 计算时 As=0，请先完成桩身配筋。');

    const crownMain = crown.main || {};
    const cCount = numOr(crownMain.count, 0);
    const cDia = numOr(crownMain.dia, 0);
    const Ag = (cCount > 0 && cDia > 0) ? cCount * barArea(cDia) : 0;
    const AgLo = 0.5 * AsPile;      // 下限 0.5As
    const AgHi = 0.8 * AsPile;      // 上限 0.8As
    const AgReq = 0.5 * AsPile;     // 合同口径：Ag_req 取 (0.5~0.8)As 的下限值
    const crownArea_mm2 = b * h * 1e6;
    const rho = crownArea_mm2 > 0 ? Ag / crownArea_mm2 * 100 : 0;
    const bMin = 1.0 * d, bMax = 1.2 * d;
    const hMin = 0.5 * d, hMax = 1.5 * d;
    const bOk = b >= bMin - 1e-9 && b <= bMax + 1e-9;
    const hOk = h >= hMin - 1e-9 && h <= hMax + 1e-9;
    const agOk = (AsPile <= 0) ? true : (Ag >= AgLo - 1e-6 && Ag <= AgHi + 1e-6);
    const constructOk = bOk && hOk && agOk;

    add('CRO.d', '桩体直径 d', d, 'm', '—', 'd=' + n(d, 3) + ' m', '构造值');
    add('CRO.b', '冠梁宽度 b', b, 'm', '—', 'b=' + n(b, 3) + ' m（宜 ' + n(bMin, 2) + '~' + n(bMax, 2) + ' m = 1.0~1.2d）', '构造值');
    add('CRO.h', '冠梁高度 h', h, 'm', '—', 'h=' + n(h, 3) + ' m（宜 ' + n(hMin, 2) + '~' + n(hMax, 2) + ' m = 0.5~1.5d）', '构造值');
    add('CRO.As_pile', '桩身纵筋配筋面积 As', AsPile, 'mm²', '—', 'As=' + (pileCount > 0 ? pileCount + '×' + n(barArea(pileDia), 1) : '0') + '=' + n(AsPile, 0) + ' mm²', '构造值');
    add('CRO.Ag', '冠梁实配纵筋面积 Ag', Ag, 'mm²', '4.1.24', 'Ag=' + (cCount > 0 ? cCount + '×' + n(barArea(cDia), 1) : '0') + '=' + n(Ag, 0) + ' mm²', '构造值');
    add('CRO.Ag_req', '冠梁配筋面积下限 0.5As', AgReq, 'mm²', '4.1.24', 'Ag_req=0.5×As=0.5×' + n(AsPile, 0) + '=' + n(AgReq, 0) + ' mm²', '设计值');
    add('CRO.Ag_req_max', '冠梁配筋面积上限 0.8As', AgHi, 'mm²', '4.1.24', 'Ag_max=0.8×As=0.8×' + n(AsPile, 0) + '=' + n(AgHi, 0) + ' mm²', '设计值');
    add('CRO.rho', '冠梁配筋率 ρ', rho, '%', '—', 'ρ=Ag/(b·h)=' + n(Ag, 0) + '/(' + n(b, 2) + '×' + n(h, 2) + '×10⁶)=' + n(rho, 3) + '%', '构造值');
    add('CRO.check_construct', '冠梁构造判定（1=满足）', constructOk ? 1 : 0, '判定', '4.1.24',
      (constructOk ? '1=满足' : '0=不满足') + '：b=' + n(b, 2) + ' m(宜' + n(bMin, 2) + '~' + n(bMax, 2) + ')、h=' + n(h, 2) + ' m(宜' + n(hMin, 2) + '~' + n(hMax, 2) + ')、Ag=' + n(Ag, 0) + ' mm²(宜' + n(AgLo, 0) + '~' + n(AgHi, 0) + ')', '构造值');
    add('CRO.check_ag', '冠梁配筋 Ag=(0.5~0.8)As 判定（1=满足）', agOk ? 1 : 0, '判定', '4.1.24',
      (agOk ? '1=满足' : '0=不满足') + '：Ag=' + n(Ag, 0) + ' mm²，区间 [' + n(AgLo, 0) + ', ' + n(AgHi, 0) + '] mm²', '构造值');

    checks.push({
      rule: 'CONS-01', passed: agOk,
      detail: '式4.1.24 配筋面积区间：0.5As=' + n(AgLo, 0) + ' ≤ Ag=' + n(Ag, 0) + ' ≤ 0.8As=' + n(AgHi, 0) + ' mm²'
    });
    checks.push({
      rule: 'CONS-03', passed: bOk && hOk,
      detail: '冠梁尺寸：b=' + n(b, 2) + ' m（1.0~1.2d → ' + n(bMin, 2) + '~' + n(bMax, 2) + '），h=' + n(h, 2) + ' m（0.5~1.5d → ' + n(hMin, 2) + '~' + n(hMax, 2) + '）'
    });
    const bad = results.filter(function (r) { return !finite(r.value) || !r.unit; });
    checks.push({
      rule: 'CONS-04', passed: bad.length === 0,
      detail: bad.length ? ('存在 ' + bad.length + ' 条非有限值或缺单位结果') : ('全部 ' + results.length + ' 条结果均为有限数值且单位非空')
    });

    if (!agOk && AsPile > 0) warnings.push('冠梁配筋 Ag=' + n(Ag, 0) + ' mm² 不在 0.5As~0.8As（' + n(AgLo, 0) + '~' + n(AgHi, 0) + ' mm²）区间，建议调整冠梁纵筋根数/直径。');
    if (!bOk) warnings.push('冠梁宽度 b=' + n(b, 2) + ' m 超出 1.0~1.2d（' + n(bMin, 2) + '~' + n(bMax, 2) + ' m）常用范围。');
    if (!hOk) warnings.push('冠梁高度 h=' + n(h, 2) + ' m 超出 0.5~1.5d（' + n(hMin, 2) + '~' + n(hMax, 2) + ' m）常用范围。');
    if (cCount > 0 && cCount < 4) warnings.push('冠梁纵筋仅 ' + cCount + ' 根，偏少（构造宜 ≥4 根，且直径 ≥12 mm）。');
    if (cDia > 0 && cDia < 12) warnings.push('冠梁纵筋直径 ' + cDia + ' mm < 12 mm，偏细。');

    return {
      status: 'ok',
      results: results,
      checks: checks,
      warnings: warnings,
      error: null,
      script_version: SCRIPT_VERSION,
      id: 'SCR-CRO-01',
      version: SCRIPT_VERSION,
      module: 'CRO',
      tables: {
        crown: { b: b, h: h, count: cCount, dia: cDia, Ag: Ag },
        As_pile: AsPile,
        Ag_range: [AgLo, AgHi],
        construct: { b_ok: bOk, h_ok: hOk, ag_ok: agOk }
      }
    };
  }

  JK.calc.cro = {
    id: 'SCR-CRO-01', version: SCRIPT_VERSION, script_version: SCRIPT_VERSION, module: 'CRO',
    run: run
  };
})();
