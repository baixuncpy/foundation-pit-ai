/* 基坑计算 AI 工具 —— SCR-REB-01 桩身配筋（圆形截面钢筋混凝土灌注桩）
 * 依据：《土木工程毕业设计指导书——基坑工程方向》式 4.1.15～4.1.23 及 GB 50010—2010：
 *   4.1.15  M = γ0·γF·Mk（γF=1.25）
 *   4.1.16  M ≤ (2/3)fc·A·r·sin³(πα)/π + fy·As·rs·(sinπα+sinπαt)/π
 *   4.1.17  α·fc·A·(1−sin2πα/(2πα)) + (α−αt)·fy·As = 0     （α 由本式数值解出）
 *   4.1.18  αt = 1.25−2α；α>0.625 时取 αt=0
 *   4.1.19  V = γ0·γF·Vk
 *   4.1.20  V ≤ Vc = 0.7·ft·b·h0               （b=1.76r，h0=1.6r）
 *   4.1.21  nAsv/s = (V−0.7ft·b·h0)/(fyv·h0)
 *   4.1.22  ρsv = nAsv/(b·s)
 *   4.1.23  ρsv ≥ 0.24·ft/fyv
 * 说明：
 *  - Mk/Vk 取自 SCR-INT-01（优先用 prior 中已算结果，否则直接调用），保证与内力模块同源；
 *  - α 用精确解方程（不是原书例1 的 α=0.32：该值与式4.1.17、As=5090 mm² 不自洽）；
 *  - 原书例1 纵筋 20Φ18 按本工具复算 Mu≈480 kN·m < M≈988 kN·m，不满足；REB.As_req 给出按
 *    Mu≥M 反算的最小纵筋面积建议，tables.rebarOptions 给出 Φ18/20/22/25/28 根数建议；
 *  - 判定类结果按 1/0 数值输出（unit='判定'），详细原因放 checks[]（与 R-GN-01 兼容）。
 * 纯函数：不读写 DOM / localStorage / 网络。
 */
(function () {
  'use strict';
  const SCRIPT_VERSION = '1.0.0';
  const GAMMA_F = 1.25;   // 结构承载能力极限状态综合分项系数（≥1.25，式4.1.15/4.1.19）
  const RHO_MIN_MAIN = 0.4;    // 纵筋最小配筋率 %（灌注排桩构造取用值，可在结果中调整说明）
  const RHO_MAX_MAIN = 6.0;    // 纵筋最大配筋率 %（R-GN-02 量级校核上限）
  const MIN_BARS = 6;          // 式4.1.16 适用条件：纵筋不少于 6 根
  const OPT_DIAS = [18, 20, 22, 25, 28];
  const EPS = 1e-12;
  const JK = (window.JK = window.JK || {});
  JK.calc = JK.calc || {};

  // 与 js/data/rules.js 保持一致的常用材料值（rules.js 未加载时兜底）
  const FALLBACK = {
    CONCRETE: {
      C20: { fc: 9.6, ft: 1.10 }, C25: { fc: 11.9, ft: 1.27 }, C30: { fc: 14.3, ft: 1.43 },
      C35: { fc: 16.7, ft: 1.57 }, C40: { fc: 19.1, ft: 1.71 }, C45: { fc: 21.1, ft: 1.80 }
    },
    STEEL: { HPB300: { fy: 270 }, HRB335: { fy: 300 }, HRB400: { fy: 360 }, HRB500: { fy: 435 } },
    BAR_AREA: { 6: 28.3, 8: 50.3, 10: 78.5, 12: 113.1, 14: 153.9, 16: 201.1, 18: 254.5, 20: 314.2, 22: 380.1, 25: 490.9, 28: 615.8, 32: 804.2, 36: 1017.9, 40: 1256.6 }
  };
  function matTables() {
    const r = window.JK && window.JK.rules;
    return {
      CONCRETE: (r && r.CONCRETE) || FALLBACK.CONCRETE,
      STEEL: (r && r.STEEL) || FALLBACK.STEEL,
      BAR_AREA: (r && r.BAR_AREA) || FALLBACK.BAR_AREA
    };
  }
  function barArea(dia) {
    const M = matTables();
    return M.BAR_AREA[dia] || (Math.PI * dia * dia / 4);
  }

  function finite(x) { return typeof x === 'number' && isFinite(x); }
  function n(x, d) {
    if (!finite(x)) return String(x);
    const p = Math.pow(10, d == null ? 2 : d);
    return String(Math.round(x * p) / p);
  }
  function numOr(x, dft) { return finite(Number(x)) ? Number(x) : dft; }
  function findValue(res, code) {
    for (let i = 0; i < (res.results || []).length; i++) if (res.results[i].item_code === code) return res.results[i].value;
    return undefined;
  }
  function makeError(field, detail) {
    return {
      status: 'error', results: [], checks: [], warnings: [],
      error: { code: 'MISSING_PARAM', field: field, detail: detail },
      script_version: SCRIPT_VERSION, id: 'SCR-REB-01', version: SCRIPT_VERSION, module: 'REB'
    };
  }

  // ---------------- 圆形截面正截面受弯：式4.1.17/4.1.18/4.1.16 ----------------
  // 单位：fc/fy —— kN/m²；A/As —— m²；r/rs —— m；返回 α（rad/2π 比值）
  function alphaOf(As, fc, A, fy) {
    if (!(As > EPS) || !(fc > 0) || !(A > 0) || !(fy > 0)) return 0;
    function alphaT(a) { return (a > 0.625) ? 0 : (1.25 - 2 * a); }
    function f(a) {
      const x = 2 * Math.PI * a;
      const s = Math.abs(x) < 1e-12 ? 1 : Math.sin(x) / x;
      return a * fc * A * (1 - s) + (a - alphaT(a)) * fy * As; // kN
    }
    let lo = 1e-12, hi = 0.4166666; // 纯弯 N=0 时解必在 1.25/3 以内
    let flo = f(lo), fhi = f(hi);
    if (flo >= 0) return 0;
    if (fhi <= 0) return hi;
    for (let k = 0; k < 90; k++) {
      const mid = (lo + hi) / 2, fm = f(mid);
      if (fm > 0) { hi = mid; fhi = fm; } else { lo = mid; flo = fm; }
    }
    return (lo + hi) / 2;
  }
  // 单位同上，返回 kN·m
  function muOf(As, fc, fy, A, r, rs) {
    if (!(As > EPS)) return 0;
    const a = alphaOf(As, fc, A, fy);
    const at = (a > 0.625) ? 0 : (1.25 - 2 * a);
    const t1 = (2 / 3) * fc * A * r * Math.pow(Math.sin(Math.PI * a), 3) / Math.PI;
    const t2 = fy * As * rs * (Math.sin(Math.PI * a) + Math.sin(Math.PI * at)) / Math.PI;
    return t1 + t2;
  }
  // 按 Mu≥M 反算最小 As（m²）
  function asForMu(M, fc, fy, A, r, rs, AsMax) {
    if (!(M > 0)) return 0;
    if (muOf(AsMax, fc, fy, A, r, rs) < M) return AsMax;
    let lo = 0, hi = AsMax;
    for (let k = 0; k < 90; k++) {
      const mid = (lo + hi) / 2;
      if (muOf(mid, fc, fy, A, r, rs) >= M) hi = mid; else lo = mid;
    }
    return hi;
  }

  // 内力来源：桩锚优先取 SCR-ANC-01 阶段法包络（ANC.Mmax/ANC.Vmax）；否则取 prior 的 INT.* 或直接调用 SCR-INT-01
  function intValues(ctx, prior) {
    const get = (prior && typeof prior.get === 'function') ? function (code) { return prior.get(code); } : function () { return undefined; };
    let Mmax = get('INT.Mmax'), Vmax = get('INT.Vmax'), L = get('INT.L');
    if (ctx.type === 'anchored') {
      const aM = Number(get('ANC.Mmax')), aV = Number(get('ANC.Vmax')), aL = Number(get('ANC.L'));
      if (finite(aM) && finite(aV)) return { Mmax: aM, Vmax: Math.abs(aV), L: finite(aL) ? aL : L, source: 'ANC' };
      if (JK.calc.anc && typeof JK.calc.anc.run === 'function') {
        try {
          const ar = JK.calc.anc.run(ctx, prior);
          if (ar && ar.status === 'ok') {
            const wrap = { results: ar.results || [] };
            const m2 = findValue(wrap, 'ANC.Mmax'), v2 = findValue(wrap, 'ANC.Vmax'), l2 = findValue(wrap, 'ANC.L');
            if (finite(m2) && finite(v2)) return { Mmax: m2, Vmax: Math.abs(v2), L: finite(l2) ? l2 : L, source: 'ANC' };
          }
        } catch (e) { /* 回退 INT */ }
      }
    }
    if (!finite(Mmax) || !finite(Vmax)) {
      if (!JK.calc.int || typeof JK.calc.int.run !== 'function') return { error: 'SCR-INT-01 未加载，无法取得桩身内力。' };
      const r = JK.calc.int.run(ctx, prior);
      if (!r || r.status !== 'ok') return { error: 'SCR-INT-01 执行失败：' + JSON.stringify((r && r.error) || {}) };
      Mmax = findValue(r, 'INT.Mmax'); Vmax = findValue(r, 'INT.Vmax'); L = findValue(r, 'INT.L');
    }
    return { Mmax: Mmax, Vmax: Vmax, L: L, source: 'INT' };
  }

  function run(ctx, prior) {
    if (!ctx || typeof ctx !== 'object') return makeError('ctx', '未提供计算上下文 ctx。');
    const H = Number(ctx.H);
    if (!finite(H) || H <= 0) return makeError('section.H', '基坑开挖深度 H 缺失或 ≤0。');
    const pile = (ctx.scheme && ctx.scheme.pile) || {};
    const d = Number(pile.d);
    if (!finite(d) || d <= 0) return makeError('scheme.pile.d', '桩径 d 缺失或 ≤0。');
    if (!ctx.layers || !ctx.layers.length) return makeError('layers', '土层剖面缺失（至少 1 层土）。');
    const gamma0 = numOr(ctx.gamma0, 1.0);

    const results = [], checks = [], warnings = [];
    function add(code, name, value, unit, formula, subst, vtype) {
      results.push({ item_code: code, item_name: name, value: value, unit: unit, formula_code: formula || '', subst: subst || '', value_type: vtype || '中间量' });
    }

    const iv = intValues(ctx, prior);
    if (iv.error) return makeError('JK.calc.int', iv.error);
    const Mmax = Number(iv.Mmax), Vmax = Math.abs(Number(iv.Vmax));
    const momentSource = (iv.source === 'ANC') ? 'ANC.Mmax（桩锚阶段法包络）' : 'INT.Mmax';
    const shearSource = (iv.source === 'ANC') ? 'ANC.Vmax（桩锚阶段法包络）' : 'INT.Vmax';
    if (iv.source === 'ANC') warnings.push('桩锚支护：弯矩/剪力标准值取 ANC 阶段法包络值（ANC.Mmax/ANC.Vmax，式5.1.3），未按纯土压力口径复算。');
    else if (ctx.type === 'anchored') warnings.push('桩锚支护未取得 ANC 阶段法包络内力（ANC.Mmax/ANC.Vmax），配筋按纯土压力近似内力计算，结果仅供参照，请先运行 SCR-ANC-01。');

    // ---------------- 材料与几何 ----------------
    const mats = matTables();
    const concreteName = pile.concrete || 'C30';
    const steelName = pile.steel || 'HRB335';
    const concrete = mats.CONCRETE[concreteName];
    const steel = mats.STEEL[steelName];
    if (!concrete) return makeError('scheme.pile.concrete', '未识别的混凝土强度等级：' + concreteName + '（支持 ' + Object.keys(mats.CONCRETE).join('/') + '）。');
    if (!steel) return makeError('scheme.pile.steel', '未识别的钢筋牌号：' + steelName + '（支持 ' + Object.keys(mats.STEEL).join('/') + '）。');
    const cover = numOr(pile.cover, 50); // mm
    const main = pile.main || {};
    const stir = pile.stirrup || {};
    const mainGrade = main.grade || steelName;
    const mainSteel = mats.STEEL[mainGrade] || steel;
    const stirGrade = stir.grade || steelName;
    const stirSteel = mats.STEEL[stirGrade] || steel;
    const fyMain = mainSteel.fy * 1000;   // kN/m²
    const fyv = stirSteel.fy * 1000;      // kN/m²
    const fc = concrete.fc * 1000;        // kN/m²
    const ft = concrete.ft * 1000;        // kN/m²
    const r = d / 2;                      // m
    const A_m2 = Math.PI * r * r;         // m²
    const A_mm2 = A_m2 * 1e6;             // mm²

    const mainCount = numOr(main.count, 0);
    const mainDia = numOr(main.dia, 0);
    const AsActual = (mainCount > 0 && mainDia > 0) ? mainCount * barArea(mainDia) : 0; // mm²
    const As_m2 = AsActual / 1e6;
    const rs = (mainDia > 0) ? (r - cover / 1000 - mainDia / 1000 / 2) : (r - cover / 1000); // m
    if (!(rs > 0)) return makeError('scheme.pile.cover', '保护层 + 纵筋半径大于桩半径，几何不合理。');

    // ---------------- 设计内力（式4.1.15/4.1.19） ----------------
    const Mk = Mmax;
    const Md = gamma0 * GAMMA_F * Mk;
    const Vk = Vmax;
    const Vd = gamma0 * GAMMA_F * Vk;

    // ---------------- 纵筋：α 解方程、受弯承载力、最小所需 As ----------------
    const alpha = alphaOf(As_m2, fc, A_m2, fyMain);
    const alphaT = (alpha > 0.625) ? 0 : (1.25 - 2 * alpha);
    const Mu = muOf(As_m2, fc, fyMain, A_m2, r, rs);
    // 式4.1.17 残差（kN）
    let resid = 0;
    if (As_m2 > EPS) {
      const x = 2 * Math.PI * alpha;
      const s = Math.abs(x) < 1e-12 ? 1 : Math.sin(x) / x;
      resid = alpha * fc * A_m2 * (1 - s) + (alpha - alphaT) * fyMain * As_m2;
    }
    const AsMax_m2 = RHO_MAX_MAIN / 100 * A_m2;
    let AsReqBend_m2 = asForMu(Md, fc, fyMain, A_m2, r, rs, AsMax_m2);
    let AsReq_mm2 = Math.ceil(AsReqBend_m2 * 1e6 - 1e-6);
    if (AsReq_mm2 < 1) AsReq_mm2 = 0;
    // 建议值 = max(受弯所需, 最小配筋率所需)
    const AsMin_mm2 = Math.ceil(RHO_MIN_MAIN / 100 * A_mm2 - 1e-6);
    if (AsReq_mm2 < AsMin_mm2) AsReq_mm2 = AsMin_mm2;
    const AsReq_m2 = AsReq_mm2 / 1e6;
    const MuReq = muOf(AsReqBend_m2, fc, fyMain, A_m2, r, rs);
    const rho = AsActual / A_mm2 * 100; // %
    const rhoMin = RHO_MIN_MAIN;
    if (AsReqBend_m2 >= AsMax_m2 - 1e-12 && MuReq < Md) warnings.push('按 Mu≥M 反算所需纵筋已超过 ' + RHO_MAX_MAIN + '% 配筋率上限，仍不满足；建议增大桩径 d 或提高混凝土等级。');

    // ---------------- 箍筋（式4.1.20～4.1.23） ----------------
    const bEq = 1.76 * r;          // m
    const h0 = 1.6 * r;            // m
    const Vc = 0.7 * ft * bEq * h0; // kN（ft 以 kN/m²）
    const Asv_s_req = (Vd > Vc) ? (Vd - Vc) / (fyv * h0) * 1000 : 0; // mm²/mm
    const legs = Math.max(1, Math.round(numOr(stir.legs, 2)));
    const svDia = numOr(stir.dia, 0);
    const svS = numOr(stir.spacing, 0); // mm
    const Asv_bar = svDia > 0 ? barArea(svDia) : 0; // mm²（单肢）
    const nAsv = legs * Asv_bar;    // mm²
    const Asv_s_prov = (svS > 0) ? nAsv / svS : 0;  // mm²/mm
    const rhoSv = (svS > 0 && bEq > 0) ? nAsv / (bEq * 1000 * svS) : 0;
    const rhoSvMin = 0.24 * concrete.ft / stirSteel.fy;
    const checkBend = (Mu >= Md - 1e-9) ? 1 : 0;
    const checkShear = (Vd <= Vc + 1e-9) ? 1 : ((Asv_s_prov >= Asv_s_req - 1e-9) ? 1 : 0);
    const checkConstruct = ((mainCount >= MIN_BARS) && (rho >= rhoMin - 1e-9) && (rhoSv >= rhoSvMin - 1e-9) && (svS > 0 && svS <= 300) && (svDia > 0) && (d >= 0.6)) ? 1 : 0;

    // ---------------- 结果项 ----------------
    add('REB.Mk', '桩身弯矩标准值 Mk', Mk, 'kN·m', '4.1.15', 'Mk=' + momentSource + '=' + n(Mk, 2) + ' kN·m', '标准值');
    add('REB.M', '弯矩设计值 M', Md, 'kN·m', '4.1.15', 'M=γ0·γF·Mk=' + n(gamma0, 2) + '×' + n(GAMMA_F, 2) + '×' + n(Mk, 2) + '=' + n(Md, 2), '设计值');
    add('REB.Vk', '桩身剪力标准值 Vk', Vk, 'kN', '4.1.19', 'Vk=' + shearSource + '=' + n(Vk, 2) + ' kN', '标准值');
    add('REB.V', '剪力设计值 V', Vd, 'kN', '4.1.19', 'V=γ0·γF·Vk=' + n(gamma0, 2) + '×' + n(GAMMA_F, 2) + '×' + n(Vk, 2) + '=' + n(Vd, 2), '设计值');
    add('REB.d', '桩径 d', d, 'm', '—', 'd=' + n(d, 3) + ' m，r=' + n(r, 3) + ' m', '构造值');
    add('REB.A', '桩身截面面积 A', A_mm2, 'mm²', '—', 'A=πd²/4=π×' + n(d, 3) + '²/4=' + n(A_mm2, 0) + ' mm²', '构造值');
    add('REB.r', '桩身半径 r', r, 'm', '—', 'r=d/2=' + n(r, 3) + ' m', '中间量');
    add('REB.rs', '纵筋重心所在圆周半径 rs', rs, 'm', '—', 'rs=r−c−d_s/2=' + n(r, 3) + '−' + n(cover / 1000, 3) + '−' + n(mainDia / 1000 / 2, 3) + '=' + n(rs, 4) + ' m', '中间量');
    add('REB.n_main', '纵筋根数', mainCount, '根', '—', '方案实配 ' + mainCount + 'Φ' + (mainDia || '—'), '构造值');
    add('REB.dia_main', '纵筋直径', mainDia, 'mm', '—', '纵筋直径 ' + (mainDia || '—') + ' mm', '构造值');
    add('REB.As_actual', '实配纵筋面积 As', AsActual, 'mm²', '—', 'As=' + mainCount + '×' + n(barArea(mainDia || 0), 1) + '=' + n(AsActual, 0) + ' mm²', '构造值');
    add('REB.alpha', '受压区圆心角比值 α', alpha, '—', '4.1.17',
      'α 由式4.1.17 数值解：α·fc·A·(1−sin2πα/(2πα))+(α−αt)·fy·As=0 → α=' + n(alpha, 4), '中间量');
    add('REB.alpha_t', '受拉钢筋面积比值 αt', alphaT, '—', '4.1.18',
      (alpha > 0.625 ? 'α>0.625，取 αt=0' : 'αt=1.25−2α=1.25−2×' + n(alpha, 4) + '=' + n(alphaT, 4)), '中间量');
    add('REB.Mu', '正截面受弯承载力 Mu', Mu, 'kN·m', '4.1.16',
      'Mu=(2/3)fc·A·r·sin³(πα)/π+fy·As·rs·(sinπα+sinπαt)/π=' + n(Mu, 2) + ' kN·m', '设计值');
    add('REB.As_req', '按 Mu≥M 反算的最小纵筋面积建议值', AsReq_mm2, 'mm²', '4.1.16/4.1.17',
      'Mu(As_req)≥M 的最小 As=max(受弯所需 ' + n(AsReqBend_m2 * 1e6, 0) + ', 最小配筋率所需 ' + n(AsMin_mm2, 0) + ')=' + n(AsReq_mm2, 0) + ' mm²', '设计值');
    add('REB.rho', '纵筋配筋率 ρ', rho, '%', '—', 'ρ=As/A=' + n(AsActual, 0) + '/' + n(A_mm2, 0) + '=' + n(rho, 3) + '%', '构造值');
    add('REB.rho_min', '纵筋最小配筋率 ρmin', rhoMin, '%', '—', '灌注排桩纵筋最小配筋率取用值 ' + n(rhoMin, 2) + '%', '构造值');
    add('REB.Vc', '混凝土受剪承载力 Vc', Vc, 'kN', '4.1.20',
      'Vc=0.7·ft·b·h0=0.7×' + n(concrete.ft, 2) + '×10³×' + n(bEq, 3) + '×' + n(h0, 3) + '=' + n(Vc, 2), '设计值');
    add('REB.Asv_s_req', '按计算需要的箍筋面积比 nAsv/s', Asv_s_req, 'mm²/mm', '4.1.21',
      Vd > Vc ? '(V−Vc)/(fyv·h0)=' + n(Asv_s_req, 4) + ' mm²/mm（需按计算配箍）' : 'V≤Vc，按计算配箍量为 0（按构造配置）', '设计值');
    add('REB.Asv_s_prov', '实配箍筋面积比 nAsv/s', Asv_s_prov, 'mm²/mm', '4.1.21',
      'nAsv/s=' + legs + '×' + n(Asv_bar, 1) + '/' + n(svS, 0) + '=' + n(Asv_s_prov, 4), '构造值');
    add('REB.rho_sv', '箍筋配筋率 ρsv', rhoSv, '—', '4.1.22',
      'ρsv=nAsv/(b·s)=' + n(nAsv, 1) + '/(' + n(bEq * 1000, 0) + '×' + n(svS, 0) + ')=' + n(rhoSv, 5), '构造值');
    add('REB.rho_sv_min', '箍筋最小配筋率 ρsv,min', rhoSvMin, '—', '4.1.23',
      'ρsv,min=0.24ft/fyv=0.24×' + n(concrete.ft, 2) + '/' + n(stirSteel.fy, 0) + '=' + n(rhoSvMin, 5), '构造值');
    add('REB.check_bend', '受弯承载力判定（1=满足）', checkBend, '判定', '4.1.16',
      (checkBend ? '1=满足' : '0=不满足') + '：Mu=' + n(Mu, 2) + ' kN·m vs M=' + n(Md, 2) + ' kN·m', '构造值');
    add('REB.check_shear', '受剪承载力判定（1=满足）', checkShear, '判定', '4.1.20/4.1.21',
      (checkShear ? '1=满足' : '0=不满足') + '：V=' + n(Vd, 2) + ' kN，Vc=' + n(Vc, 2) + ' kN，需 nAsv/s=' + n(Asv_s_req, 4) + '，实配 ' + n(Asv_s_prov, 4) + ' mm²/mm', '构造值');
    add('REB.check_construct', '配筋构造判定（1=满足）', checkConstruct, '判定', '4.1.22/4.1.23',
      (checkConstruct ? '1=满足' : '0=不满足') + '：纵筋≥' + MIN_BARS + '根(实' + mainCount + ')、ρ≥' + n(rhoMin, 2) + '%(实' + n(rho, 3) + '%)、ρsv≥' + n(rhoSvMin, 5) + '(实' + n(rhoSv, 5) + ')、d≥0.6m' + (d >= 0.6 ? '(实' + n(d, 2) + ')' : '(实' + n(d, 2) + ' 不足)'), '构造值');
    add('REB.fc', '混凝土轴心抗压强度设计值 fc', concrete.fc, 'N/mm²', '4.1.16', concreteName + '：fc=' + concrete.fc + ' N/mm²', '设计值');
    add('REB.ft', '混凝土轴心抗拉强度设计值 ft', concrete.ft, 'N/mm²', '4.1.20', concreteName + '：ft=' + concrete.ft + ' N/mm²', '设计值');
    add('REB.fy', '纵筋抗拉强度设计值 fy', mainSteel.fy, 'N/mm²', '4.1.16', mainGrade + '：fy=' + mainSteel.fy + ' N/mm²', '设计值');
    add('REB.fyv', '箍筋抗拉强度设计值 fyv', stirSteel.fy, 'N/mm²', '4.1.21', stirGrade + '：fyv=' + stirSteel.fy + ' N/mm²', '设计值');
    add('REB.n_legs', '箍筋肢数 n', legs, '肢', '—', '实配 ' + legs + ' 肢箍', '构造值');
    if (svDia > 0 && svS > 0) {
      add('REB.stirrup', '实配箍筋规格', svDia, 'mm', '—', 'Φ' + svDia + '@' + svS + '（' + legs + '肢）', '构造值');
    }

    // ---------------- 纵筋方案建议（按 Mu≥M 推荐根数） ----------------
    const rebarOptions = OPT_DIAS.map(function (dia) {
      const area = barArea(dia);
      let cnt = Math.ceil(Math.max(AsReq_mm2, AsMin_mm2) / area - 1e-9);
      if (cnt < MIN_BARS) cnt = MIN_BARS;
      const asProv = cnt * area;             // mm²
      const muProv = muOf(asProv / 1e6, fc, fyMain, A_m2, r, rs);
      return {
        dia: dia, area: +area.toFixed(1), count: cnt,
        As: +asProv.toFixed(0), Mu: +muProv.toFixed(1),
        rho: +(asProv / A_mm2 * 100).toFixed(3),
        ok: (muProv >= Md && asProv / A_mm2 * 100 <= RHO_MAX_MAIN) ? 1 : 0
      };
    });

    // ---------------- 检查/警告 ----------------
    checks.push({
      rule: 'CONS-01', passed: Math.abs(Md - gamma0 * GAMMA_F * Mk) <= 1e-9 * Math.max(1, Md) && Math.abs(Vd - gamma0 * GAMMA_F * Vk) <= 1e-9 * Math.max(1, Vd),
      detail: '设计值换算：M=' + n(Md, 2) + '=1.25×' + n(gamma0, 2) + '×' + n(Mk, 2) + '；V=' + n(Vd, 2) + '=1.25×' + n(gamma0, 2) + '×' + n(Vk, 2)
    });
    checks.push({
      rule: 'CONS-02', passed: Math.abs(resid) <= 1e-6 * Math.max(1, fyMain * As_m2),
      detail: '式4.1.17 平衡残差=' + resid.toExponential(3) + ' kN（应≈0）；α=' + n(alpha, 5) + '，αt=' + n(alphaT, 5)
    });
    const asReqOk = (AsReq_mm2 <= 0) ? true : (muOf(AsReq_m2, fc, fyMain, A_m2, r, rs) >= Md - 1e-6 * Math.max(1, Md));
    checks.push({
      rule: 'CONS-03', passed: asReqOk,
      detail: 'As_req 校核：Mu(As_req=' + n(AsReq_mm2, 0) + ' mm²)=' + n(muOf(AsReq_m2, fc, fyMain, A_m2, r, rs), 2) + ' ≥ M=' + n(Md, 2) + ' kN·m'
    });
    const bad = results.filter(function (r) { return !finite(r.value) || !r.unit; });
    checks.push({
      rule: 'CONS-04', passed: bad.length === 0,
      detail: bad.length ? ('存在 ' + bad.length + ' 条非有限值或缺单位结果：' + bad.slice(0, 3).map(function (r) { return r.item_code; }).join('、')) : ('全部 ' + results.length + ' 条结果均为有限数值且单位非空')
    });

    if (mainCount <= 0 || mainDia <= 0) warnings.push('未填写纵筋配置（scheme.pile.main），实配面积按 0 计；已给出 As_req 建议值。');
    if (checkBend === 0) warnings.push('纵筋受弯承载力不足：Mu=' + n(Mu, 2) + ' < M=' + n(Md, 2) + ' kN·m；建议纵筋面积 ≥' + n(AsReq_mm2, 0) + ' mm²（ρ=' + n(AsReq_mm2 / A_mm2 * 100, 2) + '%），可参考 tables.rebarOptions 选配，或增大桩径/提高混凝土等级。');
    if (checkShear === 0) warnings.push('箍筋抗剪不足：V=' + n(Vd, 2) + ' kN > Vc=' + n(Vc, 2) + ' kN，需 nAsv/s≥' + n(Asv_s_req, 4) + ' mm²/mm（实配 ' + n(Asv_s_prov, 4) + '）；可减小间距或加大箍筋直径。' + (Asv_s_req > 0 && nAsv > 0 ? ' 参考间距 s≤' + n(nAsv / Asv_s_req, 0) + ' mm。' : ''));
    if (rhoSv < rhoSvMin - 1e-9) warnings.push('箍筋配筋率 ρsv=' + n(rhoSv, 5) + ' 小于构造限值 ' + n(rhoSvMin, 5) + '（式4.1.23）。');
    if (mainCount > 0 && mainCount < MIN_BARS) warnings.push('纵筋仅 ' + mainCount + ' 根，少于式4.1.16 适用条件（不少于 6 根）。');
    if (rho > RHO_MAX_MAIN) warnings.push('纵筋配筋率 ρ=' + n(rho, 2) + '% 超过 ' + RHO_MAX_MAIN + '% 常规上限，请复核截面尺寸。');
    if (d < 0.6) warnings.push('桩径 d=' + n(d, 2) + ' m < 0.6 m，不满足悬臂式排桩灌注桩构造要求（3.1.4）。');

    return {
      status: 'ok',
      results: results,
      checks: checks,
      warnings: warnings,
      error: null,
      script_version: SCRIPT_VERSION,
      id: 'SCR-REB-01',
      version: SCRIPT_VERSION,
      module: 'REB',
      tables: {
        rebarOptions: rebarOptions,
        main: { count: mainCount, dia: mainDia, area: AsActual, grade: mainGrade },
        stirrup: { legs: legs, dia: svDia, spacing: svS, Asv: nAsv, Asv_s_prov: Asv_s_prov },
        As_req: AsReq_mm2,
        As_req_bend: +(AsReqBend_m2 * 1e6).toFixed(0),
        alpha: alpha, alpha_t: alphaT, Mu: Mu, M: Md,
        check: { bend: checkBend, shear: checkShear, construct: checkConstruct },
        gammaF: GAMMA_F
      }
    };
  }

  JK.calc.reb = {
    id: 'SCR-REB-01', version: SCRIPT_VERSION, script_version: SCRIPT_VERSION, module: 'REB',
    run: run,
    // 供测试/其他模块使用的纯函数
    alphaOf: alphaOf, muOf: muOf, asForMu: asForMu, barArea: barArea,
    RHO_MIN_MAIN: RHO_MIN_MAIN, RHO_MAX_MAIN: RHO_MAX_MAIN, GAMMA_F: GAMMA_F
  };
})();
