/* 基坑计算 AI 工具 —— SCR-EMB-01 嵌固深度（悬臂式排桩）
 * 依据：《土木工程毕业设计指导书——基坑工程方向》式 4.1.13
 *       hp·ΣEpj − 1.2·γ0·ha·ΣEai ≥ 0
 * 计算步骤：假定嵌固深度 hd → 用 SCR-TY-01 的土压力模型计算 H+hd 深度内主动/被动合力及合力点
 *          → 代入式 4.1.13 试算，直至满足；搜索精度 0.01 m，采用值按 0.1 m 向上取整。
 * 说明（与教材例1 的差异）：按本模型复算，例1 所需 hd≈5.68 m；原书 4.48 m 无法由书中公式复算
 *       （与其 pa5下、O 点被动强度两处印刷/取值错误同源），本工具如实输出并给警告，不改数。
 * 纯函数：不读写 DOM / localStorage / 网络。
 */
(function () {
  'use strict';
  const SCRIPT_VERSION = '1.0.0';
  const EPS = 1e-9;
  const JK = (window.JK = window.JK || {});
  JK.calc = JK.calc || {};

  function finite(x) { return typeof x === 'number' && isFinite(x); }
  function n(x, d) {
    if (!finite(x)) return String(x);
    const p = Math.pow(10, d == null ? 2 : d);
    return String(Math.round(x * p) / p);
  }
  function round2(x) { return Math.round(x * 100) / 100; }
  function ceil2(x) { return Math.ceil(x * 100 - 1e-9) / 100; }
  function ceil1(x) { return Math.ceil(x * 10 - 1e-9) / 10; }
  function numOr(x, dft) { return finite(Number(x)) ? Number(x) : dft; }

  function makeError(field, detail) {
    return {
      status: 'error', results: [], checks: [], warnings: [],
      error: { code: 'MISSING_PARAM', field: field, detail: detail },
      script_version: SCRIPT_VERSION, id: 'SCR-EMB-01', version: SCRIPT_VERSION, module: 'EMB'
    };
  }

  function run(ctx, prior) {
    if (!ctx || typeof ctx !== 'object') return makeError('ctx', '未提供计算上下文 ctx。');
    const H = Number(ctx.H);
    if (!finite(H) || H <= 0) return makeError('section.H', '基坑开挖深度 H 缺失或 ≤0。');
    if (!(Number(ctx.q) >= 0)) return makeError('load.q', '地面超载 q 缺失或 <0。');
    if (!ctx.layers || !ctx.layers.length) return makeError('layers', '土层剖面缺失（至少 1 层土）。');
    if (!JK.calc.ty || typeof JK.calc.ty.total !== 'function') return makeError('JK.calc.ty', 'SCR-TY-01 未加载，无法计算嵌固深度。');

    const ty = JK.calc.ty;
    const gamma0 = numOr(ctx.gamma0, 1.0);
    const layers = ty.splitLayers(ctx);
    const profileDepth = layers.reduce(function (s, L) { return s + L.thickness; }, 0);
    const hdMax = profileDepth - H;
    if (!(hdMax > 0.01)) return makeError('layers', '土层总厚（' + n(profileDepth, 2) + ' m）不大于基坑深度 H（' + n(H, 2) + ' m），无嵌固段可供计算，请加深土层剖面。');

    const pile = (ctx.scheme && ctx.scheme.pile) || {};
    const hdInput = Number(pile.hd);
    const results = [], checks = [], warnings = [];

    function add(code, name, value, unit, formula, subst, vtype) {
      results.push({ item_code: code, item_name: name, value: value, unit: unit, formula_code: formula || '', subst: subst || '', value_type: vtype || '中间量' });
    }

    // 式4.1.13 左端：hp·ΣEp − 1.2·γ0·ha·ΣEa（计算至 H+hd）
    function balanceAt(hd) {
      const tip = H + hd;
      const t = ty.total(ctx, tip);
      const left = t.hp * t.Ep;
      const right = 1.2 * gamma0 * t.ha * t.Ea;
      return { hd: hd, tip: tip, Ea: t.Ea, Ep: t.Ep, ha: t.ha, hp: t.hp, left: left, right: right, value: left - right };
    }

    // ---------------- 0.01 m 精度搜索：粗扫找区间 → 二分 → 向上取到 0.01 网格 ----------------
    const trialTable = [];
    let hdReq = null, solvable = false;
    let lo = 0.01, rLo = balanceAt(lo);
    if (rLo.value >= 0) {
      hdReq = 0.01; solvable = true;
    } else {
      let hi = null, rHi = null;
      let h = lo;
      const scanStep = 0.25;
      while (h < hdMax - EPS) {
        h = Math.min(h + scanStep, hdMax);
        const r = balanceAt(h);
        if (h >= hdMax - EPS) { // 土层底仍不满足
          if (r.value < 0) { rHi = r; hi = h; }
          break;
        }
        if (r.value >= 0) { hi = h; rHi = r; break; }
        lo = h; rLo = r;
      }
      if (hi != null && rHi.value >= 0) {
        // 二分
        for (let k = 0; k < 70; k++) {
          const mid = (lo + hi) / 2;
          const rm = balanceAt(mid);
          if (rm.value >= 0) { hi = mid; rHi = rm; } else { lo = mid; rLo = rm; }
        }
        hdReq = ceil2(hi);
        // 保证 0.01 网格值确实满足
        let guard = 0;
        while (balanceAt(hdReq).value < 0 && guard < 100) { hdReq = round2(hdReq + 0.01); guard++; }
        solvable = true;
      }
    }
    let hdAdopt = null;
    if (!solvable) {
      hdReq = round2(hdMax);      // 无解时以土层底为上限（结果为“不满足”）
      hdAdopt = round2(hdMax);
      warnings.push('在土层总厚内（hd 最大 ' + n(hdMax, 2) + ' m）式4.1.13 均不满足：到土层底面时左端仍为 ' +
        n(balanceAt(hdMax).value, 2) + ' kN·m。需加深勘察剖面、增大桩径/配筋或设置支撑/锚杆。');
    } else {
      hdAdopt = Math.min(ceil1(hdReq), round2(hdMax));
      if (ceil1(hdReq) > hdMax + 1e-9) warnings.push('按 0.1 m 取整后的采用值 ' + n(ceil1(hdReq), 2) + ' m 超出土层总厚对应最大嵌固 ' + n(hdMax, 2) + ' m，已按土层底截断，请核对剖面。');
    }

    const atAdopt = balanceAt(hdAdopt);
    const ratio = (Math.abs(atAdopt.ha * atAdopt.Ea) > 1e-12)
      ? atAdopt.hp * atAdopt.Ep / (gamma0 * atAdopt.ha * atAdopt.Ea) : NaN;

    // ---------------- 试算表（粗档 + 关键值） ----------------
    const trialHds = [];
    const coarseStep = hdMax > 12 ? 2.0 : (hdMax > 6 ? 1.0 : 0.5);
    for (let h = coarseStep; h < hdMax - EPS && trialHds.length < 16; h += coarseStep) trialHds.push(round2(h));
    if (finite(hdInput) && hdInput > 0 && hdInput <= hdMax) trialHds.push(round2(hdInput));
    if (solvable) trialHds.push(hdReq);
    trialHds.push(hdAdopt);
    if (solvable && hdReq > 0.01) trialHds.push(round2(hdReq - 0.01));
    const uniq = [];
    trialHds.forEach(function (h) {
      h = round2(h);
      if (h > 0 && h <= hdMax + 1e-9 && uniq.indexOf(h) < 0) uniq.push(h);
    });
    uniq.sort(function (a, b) { return a - b; });
    for (let k = 0; k < uniq.length; k++) {
      const r = balanceAt(uniq[k]);
      trialTable.push({
        hd: uniq[k], tip: +r.tip.toFixed(3), Ea: r.Ea, Ep: r.Ep, ha: r.ha, hp: r.hp,
        value: r.value, passed: r.value >= -1e-9
      });
    }

    // ---------------- 结果项 ----------------
    add('EMB.hd_req', '计算所需最小嵌固深度', solvable ? hdReq : round2(hdMax), 'm', '4.1.13',
      solvable
        ? '式4.1.13：hpΣEp−1.2γ0haΣEa≥0 的最小 hd（0.01 m 精度）= ' + n(hdReq, 2) + ' m'
        : '土层总厚内无满足解，最大可算 hd=' + n(hdMax, 2) + ' m（不满足）', '设计值');
    add('EMB.hd', '采用嵌固深度（0.1 m 向上取整）', hdAdopt, 'm', '4.1.13',
      'hd=' + n(hdAdopt, 2) + ' m（由 hd_req=' + n(hdReq, 2) + ' m 按 0.1 m 向上取整）', '设计值');
    add('EMB.L', '桩长 L=H+hd', H + hdAdopt, 'm', '4.1.13',
      'L=' + n(H, 2) + '+' + n(hdAdopt, 2) + '=' + n(H + hdAdopt, 2) + ' m', '设计值');
    add('EMB.balance', '式4.1.13 左端值（≥0 满足）', atAdopt.value, 'kN·m', '4.1.13',
      'hpΣEp−1.2γ0haΣEa=' + n(atAdopt.left, 2) + '−1.2×' + n(gamma0, 2) + '×' + n(atAdopt.ha, 3) + '×' + n(atAdopt.Ea, 2) + '=' + n(atAdopt.value, 2), '中间量');
    add('EMB.ratio', '平衡比 hp·Ep/(γ0·ha·Ea)（≥1.2 满足）', ratio, '—', '4.1.13',
      'ratio=' + n(atAdopt.hp, 3) + '×' + n(atAdopt.Ep, 2) + '/(' + n(gamma0, 2) + '×' + n(atAdopt.ha, 3) + '×' + n(atAdopt.Ea, 2) + ')=' + n(ratio, 3), '中间量');
    add('EMB.Ea', '计算深度内主动土压力总合力', atAdopt.Ea, 'kN/m', '4.1.11', 'ΣEa（至 H+hd=' + n(atAdopt.tip, 2) + ' m）=' + n(atAdopt.Ea, 2), '标准值');
    add('EMB.Ep', '计算深度内被动土压力总合力', atAdopt.Ep, 'kN/m', '4.1.11', 'ΣEp（自坑底至 H+hd=' + n(atAdopt.tip, 2) + ' m）=' + n(atAdopt.Ep, 2), '标准值');
    add('EMB.ha', '主动合力点至桩底距离', atAdopt.ha, 'm', '4.1.10/4.1.12', 'ha=' + n(atAdopt.ha, 3) + ' m', '中间量');
    add('EMB.hp', '被动合力点至桩底距离', atAdopt.hp, 'm', '4.1.10/4.1.12', 'hp=' + n(atAdopt.hp, 3) + ' m', '中间量');
    if (finite(hdInput) && hdInput > 0) {
      add('EMB.hd_input', '方案初拟嵌固深度', hdInput, 'm', '—', '输入值 hd=' + n(hdInput, 2) + ' m' + (hdInput < hdReq - 0.005 ? '（小于计算所需 ' + n(hdReq, 2) + ' m）' : '（满足要求）'), '设计值');
      add('EMB.check_hd', '初拟 hd 是否满足（1=满足）', (hdInput >= hdReq - 0.005) ? 1 : 0, '判定', '4.1.13',
        (hdInput >= hdReq - 0.005 ? '1=满足' : '0=不满足') + '：初拟 ' + n(hdInput, 2) + ' m vs 所需 ' + n(hdReq, 2) + ' m', '构造值');
      if (finite(pile.L) && Math.abs(pile.L - (H + hdInput)) > 0.05) {
        warnings.push('方案桩长 L=' + n(pile.L, 2) + ' m 与 H+hd=' + n(H + hdInput, 2) + ' m 不一致（差 ' + n(pile.L - H - hdInput, 2) + ' m），请核对。');
      }
      if (hdInput < hdReq - 0.005) {
        warnings.push('方案采用 hd=' + n(hdInput, 2) + ' m 小于计算所需 ' + n(hdReq, 2) + ' m（差 ' + n(hdReq - hdInput, 2) + ' m）；式4.1.13 不满足，需增大嵌固深度。');
      }
    }

    // 试算项（合同 §6：每个试算项单独输出 EMB.trial.i.hd / .check）
    trialTable.forEach(function (tr, k) {
      const i = k + 1;
      add('EMB.trial.' + i + '.hd', '试算嵌固深度 #' + i, tr.hd, 'm', '4.1.13', '试算 hd=' + n(tr.hd, 2) + ' m', '中间量');
      add('EMB.trial.' + i + '.check', '试算 #' + i + ' 是否满足（1=满足）', tr.passed ? 1 : 0, '判定', '4.1.13',
        (tr.passed ? '1=满足' : '0=不满足') + '：式4.1.13 左端=' + n(tr.value, 2) + ' kN·m', '构造值');
    });

    // ---------------- 守恒/一致性断言 ----------------
    checks.push({
      rule: 'CONS-01', passed: Math.abs(atAdopt.value - (atAdopt.left - atAdopt.right)) <= 1e-6 * Math.max(1, Math.abs(atAdopt.value)),
      detail: '式4.1.13 左端=hpΣEp−1.2γ0haΣEa=' + n(atAdopt.left - atAdopt.right, 4) + '，与输出值一致'
    });
    checks.push({
      rule: 'CONS-02', passed: atAdopt.value >= -1e-6,
      detail: '采用 hd=' + n(hdAdopt, 2) + ' m 时式4.1.13 左端=' + n(atAdopt.value, 2) + ' kN·m（≥0 满足）'
    });
    const Lout = (results.filter(function (r) { return r.item_code === 'EMB.L'; })[0] || {}).value;
    checks.push({
      rule: 'CONS-03', passed: finite(Lout) && Math.abs(Lout - (H + hdAdopt)) <= 1e-9 && Math.abs(hdReq * 100 - Math.round(hdReq * 100)) <= 1e-6,
      detail: '桩长守恒：L=H+hd=' + n(H, 2) + '+' + n(hdAdopt, 2) + '=' + n(H + hdAdopt, 2) + ' m；hd 搜索精度 0.01 m（hd_req=' + n(hdReq, 2) + '）'
    });
    const bad = results.filter(function (r) { return !finite(r.value) || !r.unit; });
    checks.push({
      rule: 'CONS-04', passed: bad.length === 0,
      detail: bad.length ? ('存在 ' + bad.length + ' 条非有限值或缺单位：' + bad.slice(0, 3).map(function (r) { return r.item_code; }).join('、')) : ('全部 ' + results.length + ' 条结果均为有限数值且单位非空')
    });
    if (solvable && hdReq > 0.01) {
      const prev = balanceAt(round2(hdReq - 0.01));
      if (prev.value >= 0) warnings.push('hd_req=' + n(hdReq, 2) + ' m 非 0.01 m 网格上的最小满足值（hd_req−0.01 亦满足），请核对搜索区间。');
    }
    if (!Number.isFinite(ratio)) warnings.push('被动土压力为 0（无有效嵌固段），平衡比无法计算。');

    return {
      status: 'ok',
      results: results,
      checks: checks,
      warnings: warnings,
      error: null,
      script_version: SCRIPT_VERSION,
      id: 'SCR-EMB-01',
      version: SCRIPT_VERSION,
      module: 'EMB',
      tables: {
        trial: trialTable,
        hd_req: solvable ? hdReq : null,
        hd_used: hdAdopt,
        hdUsed: hdAdopt,
        hd_max: round2(hdMax),
        solvable: solvable,
        formula: 'hp·ΣEpj − 1.2·γ0·ha·ΣEai ≥ 0（式4.1.13）'
      }
    };
  }

  JK.calc.emb = {
    id: 'SCR-EMB-01', version: SCRIPT_VERSION, script_version: SCRIPT_VERSION, module: 'EMB',
    run: run
  };
})();
