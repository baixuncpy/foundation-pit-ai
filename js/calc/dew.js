/* 基坑计算 AI 工具 —— 地下水控制（降水）SCR-DEW-01
 * 公式来源：《土木工程毕业设计指导书——基坑工程方向》第 8 章（原书 p.66~80）；
 *   8.3.1 影响半径 R、8.3.2 承压 R、8.3.3/8.3.4 渗透系数反算（本文件不实现，k 由勘察给定）、
 *   8.3.5 封闭型涌水量、8.3.6 轻型井点单井出水量、8.3.7 井点管数量、
 *   8.3.13 半封闭型涌水量、8.3.14 半封闭型管井数量、
 *   8.3.15/8.3.16/8.3.17/8.3.18/8.3.19 敞开型四种井涌水量、
 *   8.3.20 井管埋设深度、8.3.21 单井出水能力、8.3.22 井点数量。
 * 口径与假定（均可追溯，不臆造规则）：
 *   1) 等效圆半径 r0=√(A/π)（8.3.15 定义，教材例 6 亦按此取 29.86 m）；矩形基坑
 *      若需按 8.3.13 的 r0=ξ(l+b)/4 计算，可置 scheme.dewatering.r0Model='rect'（ξ 按表 8.3.6 线性插值）。
 *   2) 设计降深 sw 优先取 ctx.waterIn−ctx.waterOut（坑内降水后水位埋深−坑外水位埋深）；
 *      未给坑内水位时按 sw=H+(dewatering.drawdown||1.0)−waterOut 推算。
 *   3) 潜水含水层厚度 H0 = water.aquifer_thickness − waterOut（例 6：24−2=22 m）；未给含水层厚度时取剖面总深−waterOut。
 *   4) 单井出水能力优先取方案值 dewatering.well_q（教材例 6 取喷射井点 100 m³/d）；
 *      未给时按 8.3.6/8.3.21 计算 qmax=120π·rw·l·∛k。
 *   5) 井数：敞开型 n=1.1Q/q（8.3.22）、封闭型 n=Q/qmax（8.3.7）；环状布置井点沿基坑周边闭合，
 *      按长边两排对称布置取偶数（例 6：1.1×765/100=8.4→9→取 10）。该取整规则在 subst 中写明。
 *   6) 井管埋深 H=H1+h+iL（8.3.20）：H1=基坑深度 H（井口位于地表）、h=降低后地下水位至坑底距离
 *      （dewatering.h，缺省 0.5 m）、i=降水漏斗坡度（环状 1/10、单排 1/4~1/5、双排 1/7）、L=井点至基坑中心距离（取 r0）。
 *   7) 完整井/非完整井按 scheme.dewatering.complete 判断，缺省 true（例 6 按潜水完整井 8.3.15）。
 * 计算结果全部为确定性纯函数输出，不读写 DOM/网络。
 */
(function () {
  'use strict';
  const JK = (window.JK = window.JK || {});
  JK.calc = JK.calc || {};

  const SCRIPT_ID = 'SCR-DEW-01';
  const SCRIPT_VERSION = '1.0.0';
  const GW = 10.0;
  const DEFAULT_L = 70, DEFAULT_B = 40; // 教材例 6 平面尺寸，缺省值并写 warning

  function num(x) { return typeof x === 'number' && isFinite(x); }
  function fx(x, n) { const d = n == null ? 2 : dflt(n); return num(x) ? (+x).toFixed(d) : '—'; }
  function dflt(n) { return n == null ? 2 : n; }
  function cbrt(x) { return Math.cbrt(x); }
  function result(code, name, value, unit, fcode, subst, vtype) {
    return { item_code: code, item_name: name, value: value, unit: unit, formula_code: fcode, subst: subst, value_type: vtype || '中间量' };
  }
  // 表 8.3.6 矩形基坑形状修正系数 ξ（b/l=0,0.2,0.4,0.6,0.8,1.0 → 1.0,1.12,1.16,1.18,1.18,1.18）
  function xiRect(b, l) {
    const r = l > 0 ? b / l : 0;
    const xs = [0, 0.2, 0.4, 0.6, 0.8, 1.0];
    const ys = [1.0, 1.12, 1.16, 1.18, 1.18, 1.18];
    if (r <= 0) return 1.0;
    for (let i = 1; i < xs.length; i++) {
      if (r <= xs[i] + 1e-12) {
        const t = (r - xs[i - 1]) / (xs[i] - xs[i - 1]);
        return ys[i - 1] + t * (ys[i] - ys[i - 1]);
      }
    }
    return 1.18;
  }
  function normMethod(m) {
    const s = String(m || '').toLowerCase();
    if (/closed|封闭/.test(s)) return 'closed';
    if (/semi|半封闭/.test(s)) return 'semi';
    return 'open';
  }
  function normWell(w) {
    const s = String(w || '').toLowerCase();
    if (/tube|管井/.test(s)) return 'tube';
    if (/light|轻型/.test(s)) return 'light';
    if (/jet|喷射/.test(s)) return 'jet';
    return 'tube';
  }
  function wellTypeName(method, well) {
    const m = { closed: '封闭型', semi: '半封闭型', open: '敞开型' }[method] || method;
    const w = { tube: '管井', light: '轻型井点', jet: '喷射井点' }[well] || well;
    return m + '·' + w;
  }

  function run(ctx, prior) {
    const warnings = [], results = [], checks = [], tables = {};
    const out = { status: 'ok', script_id: SCRIPT_ID, script_version: SCRIPT_VERSION, results: results, checks: checks, warnings: warnings, tables: tables };
    function fail(field, detail) {
      out.status = 'error';
      out.error = { code: 'MISSING_PARAM', field: field, detail: detail };
      return out;
    }
    const H = Number(ctx.H);
    const water = ctx.water || {};
    const section = ctx.section || {};
    const dw = (ctx.scheme && ctx.scheme.dewatering) || {};
    if (!(H > 0)) return fail('section.H', '基坑深度 H 必须 > 0');
    const k = Number(water.k);
    const mu = Number(water.mu);
    if (!(k > 0)) return fail('water.k', '含水层渗透系数 k（m/d）未填写或 ≤0');
    let length = Number(section.length), width = Number(section.width);
    const sizeMissing = !(length > 0) || !(width > 0);
    if (sizeMissing) {
      length = num(length) && length > 0 ? length : DEFAULT_L;
      width = num(width) && width > 0 ? width : DEFAULT_B;
    }
    const aqMissing = !(Number(water.aquifer_thickness) > 0);
    if (sizeMissing || aqMissing) {
      warnings.push('降水平面尺寸/含水层厚度缺失，按默认值试算'
        + (sizeMissing ? '（section.length/width 取 ' + length + '×' + width + ' m，教材例 6 尺寸）' : '')
        + (aqMissing ? '（water.aquifer_thickness 取剖面总深−坑外水位）' : '')
        + '，结果仅供试算，请补填实测参数后重新计算。');
      out.tables.sizeDefaulted = sizeMissing;
      out.tables.aquiferThicknessDefaulted = aqMissing;
    }
    const A = length * width;
    const perimeter = 2 * (length + width);
    const waterOut = num(ctx.waterOut) ? ctx.waterOut : 0;
    const waterIn = num(ctx.waterIn) ? ctx.waterIn : 0;
    const method = normMethod(dw.method);
    const well = normWell(dw.well_type);
    const layout = String(dw.layout || 'ring');
    const hGap = num(dw.h) ? dw.h : 0.5;               // 8.3.20 h：降低后地下水位至基坑中心底的距离
    const hFl = num(dw.h) ? dw.h : 0.5;
    const iSlope = num(dw.i) ? dw.i : (layout === 'single' ? 0.2 : (layout === 'double' ? 1 / 7 : 0.1));
    const filterLen = Number(dw.filter_len);
    const wellR = Number(dw.well_r);
    const wellQ = Number(dw.well_q);
    const preTime = Number(dw.pre_time);
    const complete = dw.complete !== false;

    // ---------- 设计降深 sw ----------
    let sw;
    if (waterIn > waterOut + 1e-9) sw = waterIn - waterOut;
    else {
      const below = num(dw.drawdown) ? dw.drawdown : 1.0;
      sw = H + below - waterOut;
      warnings.push('坑内降水后水位埋深未填写（water.in），按“坑底以下 ' + fx(below, 2) + ' m”推算设计降深 sw=' + fx(sw, 2) + ' m');
    }
    if (!(sw > 0)) return fail('water.in', '设计降深 sw=' + fx(sw, 2) + ' m 不合理，请核对坑内外水位');
    results.push(result('DEW.sw', '基坑设计水位降深 sw', +sw.toFixed(3), 'm', '8.3.1',
      'sw=坑内降水后水位−坑外水位=' + fx(waterIn, 2) + '−' + fx(waterOut, 2) + '=' + fx(sw, 2) + ' m', '中间量'));

    // ---------- 平面尺寸与等效半径 ----------
    results.push(result('DEW.A', '基坑开挖面积 A', +A.toFixed(2), 'm²', '8.3.5', 'A=l×b=' + fx(length, 1) + '×' + fx(width, 1) + '=' + fx(A, 1) + ' m²', '中间量'));
    const r0eq = Math.sqrt(A / Math.PI);
    let r0 = r0eq, r0Desc = 'r0=√(A/π)=' + fx(r0eq, 3) + ' m';
    if (method === 'semi' && String(dw.r0Model || '') === 'rect') {
      const xi = xiRect(width, length);
      r0 = xi * (length + width) / 4;
      r0Desc = '矩形基坑 r0=ξ(l+b)/4=' + fx(xi, 3) + '×(' + fx(length, 1) + '+' + fx(width, 1) + ')/4=' + fx(r0, 3) + ' m（8.3.13、表 8.3.6）';
    }
    results.push(result('DEW.r0', '基坑等效圆半径 r0', +r0.toFixed(3), 'm', '8.3.13', r0Desc, '中间量'));

    // ---------- 含水层厚度 H0 / M ----------
    const profDepth = num(ctx.profileDepth) ? ctx.profileDepth : ((ctx.layers && ctx.layers.length) ? ctx.layers[ctx.layers.length - 1].bottom : 0);
    const aqThk = Number(water.aquifer_thickness);
    const confined = String(water.aquifer_type || 'phreatic') === 'confined';
    let H0 = 0;
    if (aqThk > 0) H0 = aqThk - waterOut;
    else if (profDepth > 0) H0 = profDepth - waterOut;
    if (H0 <= 0) return fail('water.aquifer_thickness', '潜水含水层厚度 H0≤0，请核对含水层厚度与坑外水位');
    if (sw >= H0 - 1e-9) warnings.push('设计降深 sw=' + fx(sw, 2) + ' m 已达到/超过含水层厚度 H0=' + fx(H0, 2) + ' m，降水后含水层可能疏干，请复核。');
    results.push(result('DEW.H0', '潜水含水层厚度 H0', +H0.toFixed(3), 'm', '8.3.15',
      'H0=含水层厚度−坑外水位埋深=' + (aqThk > 0 ? fx(aqThk, 2) : fx(profDepth, 2)) + '−' + fx(waterOut, 2) + '=' + fx(H0, 2) + ' m', '中间量'));

    // ---------- 影响半径 R（8.3.1/8.3.2） ----------
    const swR = Math.max(sw, 10.0);
    let R, fR;
    if (confined) { R = 10 * swR * Math.sqrt(k); fR = '8.3.2'; }
    else { R = 2 * swR * Math.sqrt(k * H0); fR = '8.3.1'; }
    const rSubst = confined
      ? 'R=10·sw·√k=10×' + fx(swR, 2) + '×√' + fx(k, 3) + '=' + fx(R, 2) + ' m'
      : 'R=2·sw·√(k·H0)=2×' + fx(swR, 2) + '×√(' + fx(k, 3) + '×' + fx(H0, 2) + ')=' + fx(R, 2) + ' m';
    results.push(result('DEW.R', '降水影响半径 R', +R.toFixed(2), 'm', fR, rSubst + (sw < 10 ? '（sw<10 m，按 8.3.1 取 sw=10 m）' : ''), '中间量'));

    // ---------- 基坑涌水量 Q ----------
    const lR = Math.log(1 + R / r0);
    const lgR = Math.log10((R + r0) / r0);
    const M = aqThk > 0 ? aqThk : H0;
    let Q, fQ, qSubst, qType = '';
    if (method === 'closed') {
      if (!num(mu) || mu <= 0) return fail('water.mu', '封闭型降水需要给水度 μ（water.mu，8.3.5）');
      Q = A * mu * sw;
      fQ = '8.3.5';
      qSubst = 'Q=A·μ·s0=' + fx(A, 1) + '×' + fx(mu, 3) + '×' + fx(sw, 2) + '=' + fx(Q, 1) + ' m³/d';
      qType = '封闭型';
    } else if (method === 'semi') {
      Q = 1.366 * k * (2 * H0 - sw) * sw / lgR;
      fQ = '8.3.13';
      qSubst = 'Q=1.366k(2H0−s)s/lg[(R+r0)/r0]=1.366×' + fx(k, 3) + '×(2×' + fx(H0, 2) + '−' + fx(sw, 2) + ')×' + fx(sw, 2) + '/lg(' + fx((R + r0) / r0, 3) + ')=' + fx(Q, 1) + ' m³/d';
      qType = '半封闭型';
    } else if (confined) {
      if (complete) {
        Q = 2 * Math.PI * k * M * sw / lR;
        fQ = '8.3.18';
        qSubst = 'Q=2πk·M·s0/ln(1+R/r0)=2π×' + fx(k, 3) + '×' + fx(M, 2) + '×' + fx(sw, 2) + '/ln(' + fx(1 + R / r0, 3) + ')=' + fx(Q, 1) + ' m³/d';
        qType = '承压完整井';
      } else {
        if (!(filterLen > 0)) return fail('scheme.dewatering.filter_len', '承压非完整井需要滤管进水长度 l（8.3.19）');
        const lf = Math.min(filterLen, M);
        Q = 2 * Math.PI * k * M * sw / (lR + (M - lf) / lf * Math.log(1 + 0.2 * M / r0));
        fQ = '8.3.19';
        qSubst = 'Q=2πkMs0/[ln(1+R/r0)+(M−l)/l·ln(1+0.2M/r0)]=2π×' + fx(k, 3) + '×' + fx(M, 2) + '×' + fx(sw, 2) + '/[' + fx(lR, 3) + '+(' + fx(M, 2) + '−' + fx(lf, 2) + ')/' + fx(lf, 2) + '×' + fx(Math.log(1 + 0.2 * M / r0), 3) + ']=' + fx(Q, 1) + ' m³/d';
        qType = '承压非完整井';
      }
    } else {
      if (complete) {
        Q = Math.PI * k * (2 * H0 - sw) * sw / lR;
        fQ = '8.3.15';
        qSubst = 'Q=πk(2H0−s0)s0/ln(1+R/r0)=π×' + fx(k, 3) + '×(2×' + fx(H0, 2) + '−' + fx(sw, 2) + ')×' + fx(sw, 2) + '/ln(' + fx(1 + R / r0, 3) + ')=' + fx(Q, 1) + ' m³/d';
        qType = '潜水完整井';
      } else {
        if (!(filterLen > 0)) return fail('scheme.dewatering.filter_len', '潜水非完整井需要滤管进水长度 l（8.3.16）');
        const hAfter = H0 - sw;
        const hm = (H0 + hAfter) / 2;
        const lf = Math.min(filterLen, H0);
        Q = Math.PI * k * (H0 * H0 - hAfter * hAfter) / (lR + (hm - lf) / lf * Math.log(1 + 0.2 * hm / r0));
        fQ = '8.3.16';
        qSubst = 'Q=πk(H0²−h²)/[ln(1+R/r0)+(hm−l)/l·ln(1+0.2hm/r0)]，h=H0−s=' + fx(hAfter, 2) + ' m，hm=(H0+h)/2=' + fx(hm, 2) + ' m → ' + fx(Q, 1) + ' m³/d';
        qType = '潜水非完整井';
      }
    }
    results.push(result('DEW.Q', '基坑总涌水量 Q', +Q.toFixed(1), 'm³/d', fQ, qSubst, '中间量'));

    // ---------- 单井出水能力（8.3.6/8.3.21） ----------
    let q1, fQ1, q1Subst;
    if (wellQ > 0) {
      q1 = wellQ; fQ1 = '8.3.21';
      q1Subst = '单井出水量取方案值 q=' + fx(wellQ, 1) + ' m³/d（' + wellTypeName(method, well) + '）';
    } else {
      if (!(wellR > 0) || !(filterLen > 0)) return fail('scheme.dewatering.well_r/filter_len', '未给单井出水量 well_q，需填过滤器半径 well_r 与滤管长度 filter_len 才能按 8.3.21 计算');
      q1 = 120 * Math.PI * wellR * filterLen * cbrt(k);
      fQ1 = '8.3.21';
      q1Subst = 'q=120π·rs·l·∛k=120π×' + fx(wellR, 3) + '×' + fx(filterLen, 2) + '×∛' + fx(k, 3) + '=' + fx(q1, 1) + ' m³/d';
    }
    results.push(result('DEW.q_well', '单井出水能力 q', +q1.toFixed(1), 'm³/d', fQ1, q1Subst, '中间量'));

    // ---------- 井数（8.3.7 / 8.3.22） ----------
    let nReq, fN, nSubst;
    if (method === 'closed') {
      nReq = Q / q1;
      fN = '8.3.7';
      nSubst = 'n≥Q/qmax=' + fx(Q, 1) + '/' + fx(q1, 1) + '=' + fx(nReq, 2) + ' 口';
    } else if (method === 'semi') {
      nReq = Q / q1;
      fN = '8.3.14';
      nSubst = 'n=Q/qw=' + fx(Q, 1) + '/' + fx(q1, 1) + '=' + fx(nReq, 2) + ' 口';
    } else {
      nReq = 1.1 * Q / q1;
      fN = '8.3.22';
      nSubst = 'n=1.1Q/q=1.1×' + fx(Q, 1) + '/' + fx(q1, 1) + '=' + fx(nReq, 2) + ' 口';
    }
    results.push(result('DEW.n_req', '计算所需井点数量 n（未取整）', +nReq.toFixed(3), '口', fN, nSubst, '中间量'));
    // 取整：向上取整；环状闭合布置按长边两排对称 → 取偶数（教材例 6：8.415 → 9 → 取 10）
    let n = Math.ceil(nReq - 1e-9);
    let nRound = '向上取整 n=' + n;
    if (layout === 'ring' && n % 2 === 1) { n += 1; nRound += '，环状闭合布置按两排对称取偶数 n=' + n; }
    results.push(result('DEW.n', '布置井点数量 n', n, '口', '8.3.7', nSubst + '；' + nRound + '（8.3.7/8.3.22 取整）', '设计值'));
    const spacing = n > 0 ? perimeter / n : 0;
    results.push(result('DEW.spacing', '井点沿基坑周边平均间距', +spacing.toFixed(2), 'm', '8.3.22',
      '周边长 2(l+b)=' + fx(perimeter, 1) + ' m，间距=' + fx(perimeter, 1) + '/' + n + '=' + fx(spacing, 2) + ' m', '构造值'));

    // ---------- 井管埋深（8.3.20） ----------
    const H1 = H;                                   // 井管埋设面（地表）至基坑底距离
    const Lc = r0;                                  // 井点管至基坑中心水平距离（环状取 r0）
    const Hreq = H1 + hGap + iSlope * Lc;
    const Hwell = Math.ceil(Hreq * 1000) / 1000;    // 取至 mm
    results.push(result('DEW.H_well_req', '井管埋设深度要求（8.3.20 右端）', +Hreq.toFixed(3), 'm', '8.3.20',
      'H≥H1+h+iL=' + fx(H1, 2) + '+' + fx(hGap, 2) + '+' + fx(iSlope, 3) + '×' + fx(Lc, 3) + '=' + fx(Hreq, 3) + ' m', '中间量'));
    results.push(result('DEW.H_well', '井管埋设深度（采用值）', +Hwell.toFixed(3), 'm', '8.3.20',
      '取 H=' + fx(Hwell, 3) + ' m（不小于 8.3.20 要求 ' + fx(Hreq, 3) + ' m）', '构造值'));
    if (Hwell > profDepth - waterOut + 1e-9 && profDepth > 0) warnings.push('井管埋深 ' + fx(Hwell, 2) + ' m 已超过含水层底界（剖面总深 ' + fx(profDepth, 2) + ' m）；请核对含水层厚度或改用多级井点。');

    // ---------- 降水类型（数值码，便于结果表统一为数值；文字见 tables.dewType） ----------
    const typeCode = method === 'closed' ? 1 : (method === 'semi' ? 2 : 3);
    results.push(result('DEW.type', '降水类型码（1 封闭型/2 半封闭型/3 敞开型）', typeCode, '—', fQ, '降水类型：' + wellTypeName(method, well) + '（8.3.2~8.3.4）', '中间量'));
    if (method === 'closed') {
      results.push(result('DEW.s0', '封闭型基坑水位降深 s0', +sw.toFixed(3), 'm', '8.3.5', 's0=sw=' + fx(sw, 2) + ' m（8.3.5 中 s0 为基坑水位降深）', '中间量'));
      results.push(result('DEW.mu', '含水层给水度 μ', +mu, '—', '8.3.5', 'μ=' + fx(mu, 3) + '（表 8.3.4，由勘察/设计给定）', '构造值'));
    }

    tables.dew = {
      method: method, methodName: wellTypeName(method, well), qType: qType,
      A: +A.toFixed(2), length: length, width: width, perimeter: +perimeter.toFixed(2),
      r0: +r0.toFixed(3), R: +R.toFixed(2), sw: +sw.toFixed(3), H0: +H0.toFixed(2),
      Q: +Q.toFixed(1), q_well: +q1.toFixed(1), n_req: +nReq.toFixed(3), n: n,
      H_well: +Hwell.toFixed(3), H_well_req: +Hreq.toFixed(3), spacing: +spacing.toFixed(2),
      complete: !!complete, layout: layout, k: k, mu: num(mu) ? mu : 0
    };

    // ---------- 守恒/一致性断言 ----------
    checks.push({ rule: 'CONS-01', item_code: 'DEW.Q', passed: Q > 0, detail: '涌水量 Q=' + fx(Q, 1) + ' m³/d > 0，计算式 ' + fQ + '（' + qType + '）' });
    checks.push({ rule: 'CONS-01', item_code: 'DEW.n', passed: n >= nReq - 1e-9, detail: '布置 ' + n + ' 口 ≥ 计算所需 ' + fx(nReq, 2) + ' 口（' + qType + '）' });
    checks.push({ rule: 'CONS-04', item_code: 'DEW.H_well', passed: Hwell >= Hreq - 1e-6, detail: '井管埋深 ' + fx(Hwell, 3) + ' m ≥ 8.3.20 要求 ' + fx(Hreq, 3) + ' m；长度 m、涌水量 m³/d、渗透系数 m/d' });
    return out;
  }

  JK.calc.dew = {
    id: SCRIPT_ID, version: SCRIPT_VERSION, module: 'DEW', script_version: SCRIPT_VERSION,
    run: run
  };
})();
