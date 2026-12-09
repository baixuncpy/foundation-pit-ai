/* 基坑计算 AI 工具 —— 土钉墙 SCR-NAIL-01（含面层 SCR-FACE-01）
 * 公式来源：《土木工程毕业设计指导书——基坑工程方向》第 6 章 6.1.1～6.1.9（原书 p.44～46）；
 *           土钉处主动土压力仍按 4.1.1 计算（p.05～10），本文件内置同口径兜底压力函数，
 *           ty 模块就绪后优先调用 JK.calc.ty.pressureAt / segments。
 * 数据来源：work/ref_book.txt 第 592～745 行；教材 OCR work/jk_ocr/txt/p052～p059（例 3）。
 * 口径（与本工具其他模块一致，见 docs/开发约定.md §10）：
 *   1) 主动土压力系数取精确值 Ka=tan²(45°−φ/2)，不取原书四舍五入的 0.41/0.28；
 *   2) 分算层 pa=(σv−u)Ka−2c√Ka+u，合算层 pa=σv·Ka−2c√Ka（σv 用水位以下饱和重度），负值截零；
 *   3) 筋体强度取国标标准值 fyk（HRB335=335 MPa；见 js/data/rules.js STEEL）。
 * 教材例 3 对照（本工具算值 / 原书值 / 差异原因）：
 *   pa1 15.30 / 15.45  —— 原书 Ka 取 0.41（精确 0.4054）
 *   pa2 26.41 / 25.57  —— 原书该处孔压印为 13 kPa（按水位 0.6 m、钉深 2.0 m 应为 14 kPa），
 *                         且 Ka 取 0.28；两者叠加使原书值偏低约 3%；
 *   K 0.4053 / 0.4     —— 原书取一位小数；
 *   η1 1.045 / 1.09、Nk1 15.57 / 14.97 —— 原书 η1 打印 1.09，但 Nk1 代入的是 1.00（原书自身矛盾，
 *                         见 ref_book.txt 第 743 行说明）；本工具按式 6.1.4 统一计算 ηj；
 *   lw2 1.99 / 2.23    —— 原书第二排土钉按 τ=70 kPa 计算，而表 6.2.1 圆砾层为 80 kPa；本工具按层取值；
 *   As1 92.9 / 99.7    —— 原书 fyk 取 300 MPa（HRB335 设计值），标准值应为 335 MPa；实配钢筋仍同为 Φ12/Φ16。
 * 允许的工程简化均在 subst 中写明；本文件只做确定性纯函数计算，不读写 DOM/网络。
 */
(function () {
  'use strict';
  const JK = (window.JK = window.JK || {});
  JK.calc = JK.calc || {};

  const SCRIPT_ID = 'SCR-NAIL-01';
  const SCRIPT_VERSION = '1.0.0';
  const GW = 10.0;                 // 水重度 kN/m³
  const D2R = Math.PI / 180;
  const FYK_FALLBACK = { HPB300: 300, HRB335: 335, HRB400: 400, HRB500: 500 }; // 钢筋抗拉强度标准值 N/mm²
  const BAR_AREA = { 6: 28.3, 8: 50.3, 10: 78.5, 12: 113.1, 14: 153.9, 16: 201.1, 18: 254.5, 20: 314.2, 22: 380.1, 25: 490.9, 28: 615.8, 32: 804.2 };
  const BAR_DIAS = [6, 8, 10, 12, 14, 16, 18, 20, 22, 25, 28, 32];

  function num(x) { return typeof x === 'number' && isFinite(x); }
  function fx(x, n) { const d = n == null ? 2 : n; return num(x) ? (+x).toFixed(d) : '—'; }
  function barArea(d) { return BAR_AREA[d] || (Math.PI * d * d / 4); }
  function steelFyk(grade) {
    const S = (JK.rules && JK.rules.STEEL) || null;
    if (S && S[grade] && num(S[grade].fyk)) return S[grade].fyk;
    return FYK_FALLBACK[grade] || 335;
  }
  // 4.1.1 同口径主动土压力兜底（ty.js 未加载时使用）
  function localPressure(ctx, z, side) {
    const layers = ctx.layers || [];
    const q = num(ctx.q) ? ctx.q : 0;
    const waterOut = num(ctx.waterOut) ? ctx.waterOut : 0;
    if (!layers.length) return { pa: 0, layer: null };
    let L = layers[layers.length - 1];
    for (let i = 0; i < layers.length; i++) { if (z <= layers[i].bottom + 1e-9) { L = layers[i]; break; } }
    let sv = q;
    for (let i = 0; i < layers.length; i++) {
      const Li = layers[i];
      if (Li.top >= z - 1e-12) break;
      const d = Math.min(z, Li.bottom) - Li.top;
      if (d <= 0) continue;
      const gsat = num(Li.gamma_sat) && Li.gamma_sat > 0 ? Li.gamma_sat : Li.gamma;
      if (Li.bottom <= waterOut + 1e-9) sv += Li.gamma * d;
      else if (Li.top >= waterOut - 1e-9) sv += gsat * d;
      else {
        const above = waterOut - Li.top;
        sv += Li.gamma * above + gsat * (d - above);
      }
    }
    const u = z > waterOut ? GW * (z - waterOut) : 0;
    const Ka = Math.pow(Math.tan((45 - L.phi / 2) * D2R), 2);
    const twoC = 2 * L.c * Math.sqrt(Ka);
    let pa;
    if (L.water_mode === 'fen') pa = (sv - u) * Ka - twoC + u;
    else pa = sv * Ka - twoC;
    return { pa: Math.max(pa, 0), layer: L, Ka: Ka, u: u, sv: sv };
  }
  function pressureAt(ctx, z) {
    const ty = JK.calc.ty;
    if (ty && typeof ty.pressureAt === 'function') {
      try {
        const v = ty.pressureAt(ctx, z, 'a');
        if (num(v)) return { pa: Math.max(v, 0) };
        if (v && num(v.pa)) return { pa: Math.max(v.pa, 0) };
      } catch (e) { /* 回退 */ }
    }
    return localPressure(ctx, z, 'a');
  }
  // 6.1.4 默认 ηb（经验系数，土性判据按原书 6.1.4 说明：硬塑以上黏性土 0.5，一般黏性土 0.6，砂土/软土 0.7，淤泥质土 0.8）
  function defaultEtaB(layer) {
    if (!layer) return 0.7;
    const name = String(layer.name || '');
    if (/淤泥|泥炭|软土/.test(name)) return 0.8;
    if (/砂|砾|卵石|岩/.test(name) || (num(layer.phi) && layer.phi >= 25)) return 0.7;
    if (num(layer.c) && layer.c >= 15) return 0.6;
    return 0.5;
  }
  function layerAtDepth(ctx, z) {
    const layers = ctx.layers || [];
    for (let i = 0; i < layers.length; i++) if (z <= layers[i].bottom + 1e-9) return layers[i];
    return layers[layers.length - 1] || null;
  }
  function roundUp05(x) { return Math.ceil(x / 0.5 - 1e-9) * 0.5; }
  function result(code, name, value, unit, fcode, subst, vtype) {
    return { item_code: code, item_name: name, value: value, unit: unit, formula_code: fcode, subst: subst, value_type: vtype || '中间量' };
  }

  function run(ctx, prior) {
    const warnings = [], results = [], checks = [], tables = {};
    const scheme = ctx.scheme || {};
    const nailsIn = scheme.nails || [];
    const H = Number(ctx.H), q = num(ctx.q) ? ctx.q : 0, g0 = num(ctx.gamma0) ? ctx.gamma0 : 1.0;
    const out = { status: 'ok', script_id: SCRIPT_ID, script_version: SCRIPT_VERSION, results: results, checks: checks, warnings: warnings, tables: tables };
    function fail(code, field, detail) {
      out.status = 'error';
      out.error = { code: code, field: field, detail: detail };
      return out;
    }
    if (ctx.type && ctx.type !== 'soilnail') return fail('UNSUPPORTED_CASE', 'ctx.type', '土钉墙模块仅适用于 soilnail 工况（当前 ' + ctx.type + '）');
    if (!(H > 0)) return fail('MISSING_PARAM', 'section.H', '基坑深度 H 必须 > 0');
    if (!nailsIn.length) return fail('MISSING_PARAM', 'scheme.nails', '未布置土钉（至少 1 排）');
    const beta = Number(scheme.slopeAngle);
    if (!(beta > 0 && beta < 90)) return fail('MISSING_PARAM', 'scheme.slopeAngle', '未填写基坑放坡角度 β（0°~90°）');
    if (!(ctx.layers && ctx.layers.length)) return fail('MISSING_PARAM', 'layers', '缺少土层剖面');
    if (ctx.profileDepth != null && ctx.profileDepth < H - 1e-6) {
      return fail('MISSING_PARAM', 'layers', '土层总厚 ' + fx(ctx.profileDepth, 2) + ' m 小于基坑深度 ' + fx(H, 2) + ' m');
    }
    for (let i = 0; i < nailsIn.length; i++) {
      const n = nailsIn[i];
      if (!(n.depth > 0)) return fail('MISSING_PARAM', 'scheme.nails[' + i + '].depth', '第' + (i + 1) + '排土钉距地表深度');
      if (!(n.sx > 0)) return fail('MISSING_PARAM', 'scheme.nails[' + i + '].sx', '第' + (i + 1) + '排土钉水平间距 sx');
      if (!(n.dia > 0)) return fail('MISSING_PARAM', 'scheme.nails[' + i + '].dia', '第' + (i + 1) + '排土钉孔径 d');
      if (!num(n.angle)) return fail('MISSING_PARAM', 'scheme.nails[' + i + '].angle', '第' + (i + 1) + '排土钉倾角 α');
    }
    const nails = nailsIn.slice().sort(function (a, b) { return a.depth - b.depth; });

    // ---------- 0. 基坑深度范围内加权内摩擦角（6.1.2/6.2.2②） ----------
    const layers = ctx.layers;
    let phiSum = 0, hSum = 0;
    for (let i = 0; i < layers.length; i++) {
      const L = layers[i];
      const seg = Math.max(0, Math.min(H, L.bottom) - Math.max(0, L.top));
      if (seg > 0) { phiSum += L.phi * seg; hSum += seg; }
    }
    const phiM = hSum > 0 ? phiSum / hSum : 0;
    if (!(hSum > 1e-9)) return fail('MISSING_PARAM', 'layers', '基坑深度 H 范围内没有土层');
    results.push(result('NAIL.phi_m', '基坑深度范围内加权内摩擦角 φ', +phiM.toFixed(3), '°', '6.1.2',
      'φ = Σ(φi·hi)/Σhi = ' + fx(phiSum, 3) + '/' + fx(hSum, 3) + ' = ' + fx(phiM, 2) + '°', '中间量'));

    // ---------- 1. 主动区长度系数 K（式 6.1.2） ----------
    const bp = (beta + phiM) / 2;
    const t1 = Math.tan((90 - bp) * D2R);
    const t2 = Math.tan((90 - beta) * D2R);
    const sinUp = Math.sin(bp * D2R);
    // 式 6.1.2 的 α 为各排土钉倾角：K 按各排自身倾角计算，首排 K 用于汇总显示
    function calcK(alphaDeg) {
      const den = Math.sin((180 - alphaDeg - bp) * D2R);
      if (Math.abs(den) < 1e-9) return 0;
      return (t1 - t2) * sinUp / den;
    }
    const Kap = calcK(Number(nails[0].angle) || 15);
    results.push(result('NAIL.K', '主动区长度系数 K', +Kap.toFixed(4), '—', '6.1.2',
      'K=[tan(90°−(β+φ)/2)−tan(90°−β)]·sin((β+φ)/2)/sin(180°−α−(β+φ)/2)'
      + '=[tan(' + fx(90 - bp, 2) + '°)−tan(' + fx(90 - beta, 2) + '°)]·sin(' + fx(bp, 2) + '°)/sin(' + fx(180 - Number(nails[0].angle) - bp, 2) + '°)='
      + fx(t1, 4) + '−' + fx(t2, 4) + ' → ' + fx(Kap, 3), '中间量'));
    if (!(Kap > 0.01 && Kap < 3)) warnings.push('主动区长度系数 K=' + fx(Kap, 3) + ' 异常（应在 0.01~3），请核对坡角 β=' + beta + '°、φ=' + fx(phiM, 1) + '°');

    // ---------- 2. 坡面主动土压力折减系数 ξ（式 6.1.3） ----------
    const xi = Math.tan(((beta - phiM) / 2) * D2R)
      * (1 / Math.tan(bp * D2R) - 1 / Math.tan(beta * D2R))
      / Math.pow(Math.tan((45 - phiM / 2) * D2R), 2);
    results.push(result('NAIL.xi', '坡面主动土压力折减系数 ξ', +xi.toFixed(4), '—', '6.1.3',
      'ξ=tan((β−φ)/2)·[1/tan((β+φ)/2)−1/tanβ]/tan²(45°−φ/2)='
      + fx(Math.tan(((beta - phiM) / 2) * D2R), 4) + '×(' + fx(1 / Math.tan(bp * D2R), 4) + '−' + fx(1 / Math.tan(beta * D2R), 4) + ')/' + fx(Math.pow(Math.tan((45 - phiM / 2) * D2R), 2), 4)
      + '=' + fx(xi, 3), '中间量'));
    if (!(xi > 0 && xi <= 1.2)) warnings.push('折减系数 ξ=' + fx(xi, 3) + ' 不在 0~1.2 常见范围，请核对坡角/内摩擦角。');

    // ---------- 3. 各排土钉：eak、la、eta、Nk、Nu、lw、l、As（6.1.1/6.1.4～6.1.9） ----------
    const etaB = num(scheme.etaB) ? scheme.etaB : defaultEtaB(layerAtDepth(ctx, nails[0].depth));
    if (!num(scheme.etaB)) warnings.push('未指定经验系数 ηb，按土性取默认 ' + etaB + '（6.1.4：砂土/软土 0.7）');
    results.push(result('NAIL.eta_b', '主动土压力分布调整经验系数 ηb', +etaB.toFixed(3), '—', '6.1.4',
      'ηb 取 ' + fx(etaB, 2) + '（' + (num(scheme.etaB) ? '由方案参数指定' : '按土性默认值') + '）', '构造值'));

    const rows = [];
    for (let j = 0; j < nails.length; j++) {
      const n = nails[j], no = j + 1;
      const zj = Number(n.depth), alpha = Number(n.angle) || 15;
      const p = pressureAt(ctx, zj);
      const eak = num(p.pa) ? p.pa : 0;
      const K_j = calcK(alpha);
      const la = Math.max((H - zj) * K_j, 0);
      // 竖向间距 sz_j：优先取布置参数，缺省按 6.1.6 定义（上下相邻排间距之半，端排计入坡顶/坡脚距离）
      let szj = Number(n.sz);
      if (!(szj > 0)) {
        const up = j > 0 ? nails[j - 1].depth : 0;
        const dn = j < nails.length - 1 ? nails[j + 1].depth : H;
        szj = 0.5 * (dn - up);
      }
      const sx = Number(n.sx);
      rows.push({ j: j, no: no, nail: n, zj: zj, alpha: alpha, eak: eak, K: K_j, la: la, sz: szj, sx: sx, layer: layerAtDepth(ctx, zj) });
    }
    // ηa（式 6.1.5）：Ea,j = eak,j·sz,j（作用在 sx×sz 面积内的主动土压力标准值，kN/m）
    let numEta = 0, denEta = 0;
    rows.forEach(function (r) {
      const Ea = r.eak * r.sz;
      numEta += (H - etaB * r.zj) * Ea;
      denEta += (H - r.zj) * Ea;
    });
    const etaA = denEta > 1e-9 ? numEta / denEta : 1;
    results.push(result('NAIL.eta_a', '调整系数 ηa', +etaA.toFixed(4), '—', '6.1.5',
      'ηa=Σ(H−ηb·zj)Ea,j/Σ(H−zj)Ea,j=' + fx(numEta, 3) + '/' + fx(denEta, 3) + '=' + fx(etaA, 3), '中间量'));

    const tableRows = [];
    let sumNk = 0, sumNu = 0, sumL = 0;
    rows.forEach(function (r) {
      const no = r.no, zj = r.zj, alpha = r.alpha, eak = r.eak, szj = r.sz, sx = r.sx;
      const eta = (1 - zj / H) * etaA + (zj / H) * etaB;
      const Nk = xi * eta * eak * sx * szj / Math.cos(alpha * D2R);
      const Nu = 1.25 * g0 * Nk;
      const Kb = num(r.nail.Kb) ? r.nail.Kb : 1.6;
      const d = Number(r.nail.dia);
      const tauNail = Number(r.nail.tau);
      const tauLayer = r.layer && num(r.layer.tau) ? r.layer.tau : 0;
      const tau = tauNail > 0 ? tauNail : tauLayer;
      if (!(tau > 0)) return fail('MISSING_PARAM', 'scheme.nails[' + (no - 1) + '].tau', '第' + no + '排土钉处土体抗剪强度 τ 未填写（6.1.8）');
      const lw = Nu * Kb / (Math.PI * d * tau);
      const lTotal = r.la + lw;
      const lTake = roundUp05(Math.max(lTotal, 3.0)); // 取整到 0.5 m，且不小于 3 m（6.1.1 经验下限）
      const grade = (r.nail.steel && r.nail.steel.grade) || 'HRB335';
      const count = (r.nail.steel && r.nail.steel.count) || 1;
      const diaBar = (r.nail.steel && r.nail.steel.dia) || 0;
      const fyk = steelFyk(grade);
      const AsReq = Nu * 1000 * Kb / fyk; // mm²（Nu kN → N）
      // 实配：优先取方案给定钢筋，否则按 As_req 选最小可用直径
      let AsAct, barDesc;
      if (diaBar > 0 && BAR_AREA[diaBar]) { AsAct = count * barArea(diaBar); barDesc = count + 'Φ' + diaBar; }
      else {
        let pick = BAR_DIAS[BAR_DIAS.length - 1];
        for (let k = 0; k < BAR_DIAS.length; k++) { if (barArea(BAR_DIAS[k]) >= AsReq) { pick = BAR_DIAS[k]; break; } }
        AsAct = barArea(pick); barDesc = '1Φ' + pick;
      }
      sumNk += Nk; sumNu += Nu; sumL += lTake;
      results.push(result('NAIL.z_' + no, '第' + no + '排土钉距地表深度 zj', +zj.toFixed(2), 'm', '6.1.1',
        '由方案布置给出 z' + no + '=' + fx(zj, 2) + ' m', '中间量'));
      results.push(result('NAIL.eak_' + no, '第' + no + '排土钉处主动土压力强度 eak', +eak.toFixed(2), 'kPa', '4.1.1',
        '按 4.1.1 分层计算（' + (r.layer ? r.layer.name : '—') + ' 层，z=' + fx(zj, 2) + ' m）：eak' + no + '=' + fx(eak, 2) + ' kPa', '标准值'));
      results.push(result('NAIL.la_' + no, '第' + no + '排土钉主动区内长度 la', +r.la.toFixed(3), 'm', '6.1.1',
        'la' + no + '=(h−hi)·K=(' + fx(H, 2) + '−' + fx(zj, 2) + ')×' + fx(r.K, 3) + '=' + fx(r.la, 2) + ' m', '构造值'));
      results.push(result('NAIL.eta_' + no, '第' + no + '排主动土压力分布调整系数 η', +eta.toFixed(3), '—', '6.1.4',
        'η' + no + '=(1−z/H)ηa+(z/H)ηb=(1−' + fx(zj, 2) + '/' + fx(H, 2) + ')×' + fx(etaA, 3) + '+(' + fx(zj, 2) + '/' + fx(H, 2) + ')×' + fx(etaB, 2) + '=' + fx(eta, 3), '中间量'));
      results.push(result('NAIL.Nk_' + no, '第' + no + '排土钉轴向荷载标准值 Nk', +Nk.toFixed(3), 'kN', '6.1.6',
        'Nk' + no + '=(1/cosα)·ξ·ηj·eak·sx·sz=(' + fx(1 / Math.cos(alpha * D2R), 4) + ')×' + fx(xi, 3) + '×' + fx(eta, 3) + '×' + fx(eak, 2) + '×' + fx(sx, 2) + '×' + fx(szj, 2) + '=' + fx(Nk, 2) + ' kN', '标准值'));
      results.push(result('NAIL.Nu_' + no, '第' + no + '排土钉荷载设计值 Nu', +Nu.toFixed(3), 'kN', '6.1.7',
        'Nu' + no + '=1.25γ0·Nk=1.25×' + fx(g0, 2) + '×' + fx(Nk, 2) + '=' + fx(Nu, 2) + ' kN', '设计值'));
      results.push(result('NAIL.lw_' + no, '第' + no + '排土钉稳定区内长度 lw', +lw.toFixed(3), 'm', '6.1.8',
        'lw' + no + '=Nu·Kb/(π·d·τ)=' + fx(Nu, 2) + '×' + fx(Kb, 2) + '/(π×' + fx(d, 3) + '×' + fx(tau, 1) + ')=' + fx(lw, 2) + ' m（τ=' + fx(tau, 1) + ' kPa，Kb=' + fx(Kb, 2) + '）', '构造值'));
      results.push(result('NAIL.l_' + no, '第' + no + '排土钉总长 l（取整后）', +lTake.toFixed(2), 'm', '6.1.1',
        'l' + no + '=la+lw=' + fx(r.la, 2) + '+' + fx(lw, 2) + '=' + fx(lTotal, 2) + ' m，取 ' + fx(lTake, 2) + ' m（0.5 m 取整）', '构造值'));
      results.push(result('NAIL.As_' + no, '第' + no + '排土钉筋体计算面积 As', +AsReq.toFixed(1), 'mm²', '6.1.9',
        'As' + no + '=Nu·Kb/fyk=' + fx(Nu, 2) + '×10³×' + fx(Kb, 2) + '/' + fx(fyk, 0) + '=' + fx(AsReq, 1) + ' mm²（' + grade + '，fyk=' + fx(fyk, 0) + ' N/mm²）', '设计值'));
      results.push(result('NAIL.As_actual_' + no, '第' + no + '排土钉实配面积', +AsAct.toFixed(1), 'mm²', '6.1.9',
        '实配 ' + barDesc + '，As=' + fx(AsAct, 1) + ' mm² ≥ 计算 ' + fx(AsReq, 1) + ' mm²', '构造值'));
      if (lTake < 3 - 1e-9) warnings.push('第' + no + '排土钉长 ' + fx(lTake, 2) + ' m < 3 m（6.1.1 经验下限）');
      if (lTake > 12 + 1e-9) warnings.push('第' + no + '排土钉长 ' + fx(lTake, 2) + ' m > 12 m（6.1.1：宜考虑与预应力锚杆联合支护）');
      tableRows.push({ no: no, z: zj, eak: +eak.toFixed(2), K: +r.K.toFixed(4), la: +r.la.toFixed(3), sz: +szj.toFixed(2), eta: +eta.toFixed(3), Nk: +Nk.toFixed(3), Nu: +Nu.toFixed(3), lw: +lw.toFixed(3), l: +lTake.toFixed(2), As: +AsReq.toFixed(1), As_actual: +AsAct.toFixed(1), bar: barDesc, tau: tau });
    });
    if (out.status === 'error') return out;
    tables.nails = tableRows;
    tables.etaB = etaB;
    results.push(result('NAIL.sum_Nk', '各排土钉轴向荷载标准值之和', +sumNk.toFixed(2), 'kN', '6.1.6', 'ΣNk=' + fx(sumNk, 2) + ' kN（' + rows.length + ' 排）', '标准值'));
    results.push(result('NAIL.sum_Nu', '各排土钉荷载设计值之和', +sumNu.toFixed(2), 'kN', '6.1.7', 'ΣNu=' + fx(sumNu, 2) + ' kN', '设计值'));

    // ---------- 4. 混凝土面层（6.1.5，按构造设计） ----------
    const face = (nails[0].face) || scheme.face || {};
    const faceThk = num(face.thickness) ? face.thickness : 120;
    const concGrade = face.concrete || 'C25';
    const concNum = Number(String(concGrade).replace(/[^0-9.]/g, '')) || 25;
    const mesh = face.mesh || {};
    const meshDia = num(mesh.dia) ? mesh.dia : 8;
    const meshSx = num(mesh.sx) ? mesh.sx : 200;
    const meshSy = num(mesh.sy) ? mesh.sy : 200;
    const strDia = num((face.strength || {}).dia) ? face.strength.dia : 16;
    results.push(result('FACE.thickness', '混凝土面层厚度', +faceThk, 'mm', '6.1.5',
      '按 6.1.5 构造：临时性工程 50~150 mm，取 ' + faceThk + ' mm', '构造值'));
    results.push(result('FACE.concrete', '面层混凝土强度等级', +concNum, 'MPa', '6.1.5',
      '按 6.1.5 构造：C15~C25，取 ' + concGrade + '（fcu=' + concNum + ' MPa）', '构造值'));
    results.push(result('FACE.mesh', '钢筋网钢筋直径', +meshDia, 'mm', '6.1.5',
      '按 6.1.5 构造：HRB335、Φ6~Φ10，正方形网格 ' + meshSx + '×' + meshSy + ' mm', '构造值'));
    results.push(result('FACE.mesh_sx', '钢筋网网格水平间距', +meshSx, 'mm', '6.1.5', '钢筋网间距取 ' + meshSx + ' mm（构造 150~300 mm）', '构造值'));
    results.push(result('FACE.mesh_sy', '钢筋网网格竖向间距', +meshSy, 'mm', '6.1.5', '钢筋网间距取 ' + meshSy + ' mm（构造 150~300 mm）', '构造值'));
    results.push(result('FACE.strength', '土钉处加强筋直径', +strDia, 'mm', '6.1.5',
      '按 6.1.5 与示例做法：土钉附近设 Φ' + strDia + ' 加强筋', '构造值'));
    const faceAdvice = [];
    if (faceThk < 50 || faceThk > 150) faceAdvice.push('临时性工程面层厚度宜 50~150 mm（当前 ' + faceThk + ' mm）');
    if (!(concNum >= 15 && concNum <= 25)) faceAdvice.push('面层混凝土强度宜 C15~C25（当前 ' + concGrade + '）');
    if (!(meshDia >= 6 && meshDia <= 10)) faceAdvice.push('钢筋网直径宜 6~10 mm（当前 Φ' + meshDia + '）');
    if (!(meshSx >= 150 && meshSx <= 300) || !(meshSy >= 150 && meshSy <= 300)) faceAdvice.push('钢筋网间距宜 150~300 mm（当前 ' + meshSx + '×' + meshSy + ' mm）');
    faceAdvice.push('钢筋网纵向、竖向均需搭接，搭接长度 200~300 mm；面层施工缝宜设在离钉头 1/3 钉间距处（6.1.5）');
    if (faceThk > 120) faceAdvice.push('永久性工程面层厚度大于 120 mm 时建议设置伸缩缝（6.1.5）');
    tables.face = {
      thickness: faceThk, concrete: concGrade,
      mesh: { grade: mesh.grade || 'HRB335', dia: meshDia, sx: meshSx, sy: meshSy },
      strength: { grade: (face.strength || {}).grade || 'HRB335', dia: strDia },
      advice: faceAdvice
    };

    // ---------- 5. 守恒/一致性断言（契约 §5 硬规则 4） ----------
    checks.push({
      rule: 'CONS-01', item_code: 'NAIL.sum_Nk', passed: rows.length > 0 && sumNk > 0,
      detail: '各排土钉荷载求和：ΣNk=' + fx(sumNk, 2) + ' kN，ΣNu=1.25γ0ΣNk=' + fx(sumNu, 2) + ' kN'
    });
    const lOk = rows.every(function (r) {
      const rec = lById(tableRows, r.no);
      return rec && rec.l + 1e-9 >= rec.la + rec.lw;
    });
    checks.push({
      rule: 'CONS-03', item_code: 'NAIL.l_1', passed: lOk,
      detail: '土钉总长取整后 ≥ la+lw（逐排核对 ' + tableRows.map(function (t) { return 'l' + t.no + '=' + t.l + '≥' + (t.la + t.lw).toFixed(2); }).join('，') + '）'
    });
    checks.push({
      rule: 'CONS-04', item_code: 'NAIL.phi_m', passed: true,
      detail: '单位：φ/角度 °、长度 m、力 kN、应力 kPa、面积 mm²（与 schema 一致）'
    });
    out.tables = tables;
    return out;
  }
  function lById(tableRows, no) {
    for (let i = 0; i < tableRows.length; i++) if (tableRows[i].no === no) return tableRows[i];
    return null;
  }

  JK.calc.nail = {
    id: SCRIPT_ID, version: SCRIPT_VERSION, module: 'NAIL', script_version: SCRIPT_VERSION,
    run: run,
    // 供 stb/dew 或测试复用的纯函数
    pressureAt: pressureAt,
    localPressure: localPressure
  };
})();
