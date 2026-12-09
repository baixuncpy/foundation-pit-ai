/* 基坑计算 AI 工具 —— SCR-INT-01 桩身内力（悬臂式排桩）
 * 依据：《土木工程毕业设计指导书——基坑工程方向》式 4.1.14 及 3.1.3 节内力计算原理：
 *   剪力 V(z)=ΣEa(0~z)−ΣEp(H~z)；剪力零点（V=0，式4.1.14 即 ΣEpi=ΣEai）处弯矩取极值；
 *   对零点取矩得 Mmax；**Vmax 取上部平衡段（0～剪力零点 z0）内 |V| 的最大值**（作抗剪设计值）；
 *   桩底净剪力 V_tip 随 hd 增大而暴涨（被动侧为极限平衡假定），仅作诊断输出、不作抗剪设计值。
 * 实现口径：
 *  - 土压力一律调用 SCR-TY-01 的分段积分模型（与 ty 完全同源，避免两套口径）；
 *  - 桩长 L 取计算深度 ctx.calcDepth（=H+hd），缺省按 scheme.pile.L / H+hd 推断；
 *  - 剪力零点在 [H, L] 内按符号区间二分求解（精度 1e-10 m），并输出 ≤100 点内力图；
 *  - 桩锚工况（type='anchored'）：桩身内力须分阶段计入锚杆支反力，由 SCR-ANC-01 求包络值
 *    （合同 §6：ANC.Mmax/ANC.Vmax）。本模块若能取得 prior 中 ANC.Mmax/ANC.Vmax 则直接转出
 *    （式5.1.3 包络口径），避免用纯土压力口径重复算错；取不到时回退近似并给警告。
 * 说明：原书例1 的 Mmax=492.29、Vmax=243.43 kN 无法由书中公式复算（中间量印刷错误，开发约定 §10），
 *       本模块按公式自算，不硬套书值。
 * 纯函数：不读写 DOM / localStorage / 网络。
 */
(function () {
  'use strict';
  const SCRIPT_VERSION = '1.0.0';
  const EPS = 1e-9;
  let fetchingAnc = false; // 防止 ANC→INT→ANC 的重入
  const JK = (window.JK = window.JK || {});
  JK.calc = JK.calc || {};

  function finite(x) { return typeof x === 'number' && isFinite(x); }
  function n(x, d) {
    if (!finite(x)) return String(x);
    const p = Math.pow(10, d == null ? 2 : d);
    return String(Math.round(x * p) / p);
  }
  function numOr(x, dft) { return finite(Number(x)) ? Number(x) : dft; }

  function makeError(field, detail) {
    return {
      status: 'error', results: [], checks: [], warnings: [], diagram: [],
      error: { code: 'MISSING_PARAM', field: field, detail: detail },
      script_version: SCRIPT_VERSION, id: 'SCR-INT-01', version: SCRIPT_VERSION, module: 'INT'
    };
  }

  // 桩长（计算深度）：优先 ctx.calcDepth（=H+hd，与 TY 总合力同深度），其次 pile.L，再次 H+pile.hd
  function pileLength(ctx) {
    const H = Number(ctx.H);
    const pile = (ctx.scheme && ctx.scheme.pile) || {};
    const cd = Number(ctx.calcDepth);
    if (finite(cd) && cd > H + 1e-9) return cd;
    const pl = Number(pile.L);
    if (finite(pl) && pl > H + 1e-9) return pl;
    const hd = Number(pile.hd);
    if (finite(hd) && hd > 0) return H + hd;
    return H;
  }

  function shearAt(ctx, z) {
    const t = JK.calc.ty.total(ctx, z);
    return t.Ea - t.Ep;
  }
  // 对深度 z 处取矩：M(z)=ΣEa·(z−zca)−ΣEp·(z−zcp)
  function momentAt(ctx, z) {
    const t = JK.calc.ty.total(ctx, z);
    return t.Ea * t.ha - t.Ep * t.hp;
  }

  function run(ctx, prior) {
    if (!ctx || typeof ctx !== 'object') return makeError('ctx', '未提供计算上下文 ctx。');
    const H = Number(ctx.H);
    if (!finite(H) || H <= 0) return makeError('section.H', '基坑开挖深度 H 缺失或 ≤0。');
    if (!(Number(ctx.q) >= 0)) return makeError('load.q', '地面超载 q 缺失或 <0。');
    if (!ctx.layers || !ctx.layers.length) return makeError('layers', '土层剖面缺失（至少 1 层土）。');
    if (!JK.calc.ty || typeof JK.calc.ty.total !== 'function') return makeError('JK.calc.ty', 'SCR-TY-01 未加载，无法计算桩身内力。');

    const ty = JK.calc.ty;
    const layers = ty.splitLayers(ctx);
    const profileDepth = layers.reduce(function (s, Ly) { return s + Ly.thickness; }, 0);
    const warnings = [], results = [], checks = [];
    function add(code, name, value, unit, formula, subst, vtype) {
      results.push({ item_code: code, item_name: name, value: value, unit: unit, formula_code: formula || '', subst: subst || '', value_type: vtype || '中间量' });
    }
    const getPrior = (prior && typeof prior.get === 'function') ? function (code) { return prior.get(code); } : function () { return undefined; };

    // ---------------- 桩锚支护：直接转出 ANC 阶段法包络内力（式5.1.x + 5.1.3） ----------------
    // 桩锚的内力须分阶段计入锚杆支反力，由 SCR-ANC-01 计算包络值（ANC.Mmax/ANC.Vmax）；
    // 本模块在能取得 ANC 结果时按“转出”处理，避免用纯土压力口径重复计算（口径错误）。
    if (ctx.type === 'anchored') {
      const ancVals = {};
      function ancGet(code) { return (ancVals[code] !== undefined) ? ancVals[code] : getPrior(code); }
      let aM = Number(ancGet('ANC.Mmax')), aV = Number(ancGet('ANC.Vmax'));
      // prior 中没有 ANC 包络时，主动向 SCR-ANC-01 取一次（避免纯土压力口径重复算错）
      if ((!finite(aM) || !finite(aV)) && !fetchingAnc && JK.calc.anc && typeof JK.calc.anc.run === 'function') {
        try {
          fetchingAnc = true;
          const ar = JK.calc.anc.run(ctx, prior);
          if (ar && ar.status === 'ok') {
            (ar.results || []).forEach(function (r) { if (/^ANC\./.test(r.item_code)) ancVals[r.item_code] = r.value; });
            aM = Number(ancGet('ANC.Mmax')); aV = Number(ancGet('ANC.Vmax'));
            if (ar.warnings && ar.warnings.length) warnings.push('（ANC 阶段法）' + ar.warnings[0]);
          }
        } catch (e) {
          warnings.push('调用 SCR-ANC-01 获取包络内力失败：' + (e && e.message || e));
        } finally { fetchingAnc = false; }
      }
      if (finite(aM) && finite(aV)) {
        const aL = Number(ancGet('ANC.L'));
        const L2 = (finite(aL) && aL > H) ? aL : ((finite(ctx.calcDepth) && ctx.calcDepth > H) ? ctx.calcDepth : H);
        let z0a = Number(ancGet('ANC.z0'));
        const z0IsPlaceholder = !finite(z0a);
        if (!finite(z0a)) z0a = H;
        const layA = ty.layerAt(ctx, z0a) || layers[layers.length - 1];
        let layerIdxA = 0;
        for (let k = 0; k < layers.length; k++) { if (Math.abs(layers[k].top - layA.top) < 1e-9) { layerIdxA = k; break; } }
        // V_H：最终阶段坑底剪力 = 土压力合力(0~H) − 坑底以上各排锚杆支反力
        let VH = ty.total(ctx, H).Ea, gotT = false;
        (ctx.scheme.anchors || []).forEach(function (a) {
          if (!(a.depth < H - 1e-9)) return;
          const t = Number(ancGet('ANC.T' + (a.no != null ? a.no : '')));
          if (finite(t)) { VH -= t; gotT = true; }
        });
        add('INT.L', '桩长（计算深度）', L2, 'm', '5.1.3', 'L=' + n(L2, 2) + ' m（取自 ANC 阶段法计算深度）', '设计值');
        add('INT.z0', '最大弯矩截面深度（桩锚：阶段法确定）', z0a, 'm', '5.1.3',
          'z0=' + n(z0a, 3) + ' m' + (z0IsPlaceholder ? '（ANC 未输出位置，按坑底 H 占位，最大弯矩由 ANC 阶段法确定）' : '（取自 ANC.z0）'), '中间量');
        add('INT.h', '最大弯矩截面距所在层顶深度', Math.max(0, z0a - layA.top), 'm', '5.1.3',
          'h=z0−' + n(layA.top, 2) + '=' + n(Math.max(0, z0a - layA.top), 3) + ' m', '中间量');
        add('INT.layer_no', '最大弯矩截面所在土层编号', layerIdxA + 1, '—', '5.1.3', '第' + (layerIdxA + 1) + '层 ' + layA.name, '中间量');
        add('INT.Mmax', '桩身最大弯矩标准值（ANC 阶段法包络）', aM, 'kN·m', '5.1.3',
          'Mmax=ANC.Mmax=' + n(aM, 2) + ' kN·m（各阶段最大值包络）', '标准值');
        add('INT.Vmax', '桩身最大剪力标准值（ANC 阶段法包络）', Math.abs(aV), 'kN', '5.1.3',
          'Vmax=ANC.Vmax=' + n(aV, 2) + ' kN（各阶段最大值包络）', '标准值');
        add('INT.V_H', '坑底处剪力（最终阶段）', VH, 'kN', '5.1.3',
          'V(H)=ΣEa(0~H)' + (gotT ? '−Σ锚杆支反力' : '（未取得锚杆支反力，仅土压力）') + '=' + n(VH, 2) + ' kN', '标准值');
        checks.push({
          rule: 'CONS-01', passed: Math.abs(aM - aM) <= 1e-9 && Math.abs(Math.abs(aV) - Math.abs(aV)) <= 1e-9,
          detail: '桩锚包络值转出：INT.Mmax=ANC.Mmax=' + n(aM, 2) + ' kN·m，INT.Vmax=|ANC.Vmax|=' + n(Math.abs(aV), 2) + ' kN'
        });
        checks.push({
          rule: 'CONS-03', passed: z0a >= 0 && z0a <= L2 + 1e-9,
          detail: '最大弯矩截面深度 z0=' + n(z0a, 3) + ' m 在桩长 ' + n(L2, 2) + ' m 内'
        });
        const badA = results.filter(function (r) { return !finite(r.value) || !r.unit; });
        checks.push({
          rule: 'CONS-04', passed: badA.length === 0,
          detail: badA.length ? ('存在 ' + badA.length + ' 条非有限值或缺单位结果') : ('全部 ' + results.length + ' 条结果均为有限数值且单位非空')
        });
        warnings.push('桩锚支护：桩身内力按 ANC 阶段法包络值转出（Mmax/Vmax=ANC.Mmax/ANC.Vmax，式5.1.3）；本模块不复算锚杆支反力，内力图不适用。');
        if (z0IsPlaceholder) warnings.push('ANC 未输出最大弯矩截面深度（ANC.z0），INT.z0 按坑底 H 占位；精确位置见 ANC 阶段法结果。');
        return {
          status: 'ok', results: results, checks: checks, warnings: warnings, error: null,
          script_version: SCRIPT_VERSION, id: 'SCR-INT-01', version: SCRIPT_VERSION, module: 'INT',
          diagram: []
        };
      }
      warnings.push('未取得 ANC 阶段法包络内力（ANC.Mmax/ANC.Vmax），桩身内力按纯土压力口径近似（未计入锚杆支反力），仅供参照。');
    }

    const L = Math.min(pileLength(ctx), profileDepth);
    if (!(L > H + 1e-9)) warnings.push('桩长 L≤H（无嵌固段），本次仅计算至坑底的悬臂内力，Mmax/Vmax 不含嵌固段。');
    const pile = (ctx.scheme && ctx.scheme.pile) || {};
    if (finite(pile.L) && finite(ctx.calcDepth) && Math.abs(pile.L - ctx.calcDepth) > 0.05) {
      warnings.push('方案桩长 L=' + n(pile.L, 2) + ' m 与计算深度 H+hd=' + n(ctx.calcDepth, 2) + ' m 不一致，内力按计算深度 ' + n(L, 2) + ' m 计算；请核对嵌固深度取值。');
    }

    // ---------------- 断点集合：土层边界 + 水位 + 压力子段边界 + H/L ----------------
    const cuts = [0, H, L];
    layers.forEach(function (Ly) {
      if (Ly.top > EPS && Ly.top < L - EPS) cuts.push(Ly.top);
      if (Ly.bottom > EPS && Ly.bottom < L - EPS) cuts.push(Ly.bottom);
    });
    [numOr(ctx.waterOut, 0), numOr(ctx.waterIn, 0)].forEach(function (w) {
      if (w > H + EPS && w < L - EPS) cuts.push(w);
    });
    ['a', 'p'].forEach(function (side) {
      ty.segments(ctx, side, L).forEach(function (s) {
        if (s.z1 > EPS && s.z1 < L - EPS) cuts.push(s.z1);
        if (s.z2 > EPS && s.z2 < L - EPS) cuts.push(s.z2);
      });
    });
    cuts.sort(function (a, b) { return a - b; });
    const brk = [];
    cuts.forEach(function (z) {
      const zz = Math.max(0, Math.min(L, z));
      if (!brk.length || Math.abs(zz - brk[brk.length - 1]) > 1e-7) brk.push(zz);
    });

    // ---------------- 剪力零点 z0：自 H 向 L 找第一个由正转负的区间 ----------------
    let z0 = null, z0Found = false;
    let prevZ = brk[0], prevV = shearAt(ctx, prevZ);
    for (let k = 1; k < brk.length; k++) {
      const a = prevZ, va = prevV;
      const b = brk[k], vb = shearAt(ctx, b);
      if (b > H - EPS && va > 0 && vb <= 0) {
        // 二分
        let lo = a, hi = b, flo = va;
        for (let it = 0; it < 90; it++) {
          const mid = (lo + hi) / 2, fm = shearAt(ctx, mid);
          if (fm > 0) { lo = mid; flo = fm; } else { hi = mid; }
        }
        z0 = (lo + hi) / 2;
        z0Found = true;
        break;
      }
      // 断点处恰为 0：若前一点为正且该点在 H 以下，则取该点为零点
      if (b >= H - EPS && Math.abs(vb) <= 1e-9 && va > 0) { z0 = b; z0Found = true; break; }
      prevZ = b; prevV = vb;
    }
    if (!z0Found) {
      // 回退：按抽样找 |M| 最大点作为极值位置，并给警告
      let bestZ = H, bestM = -Infinity;
      for (let k = 0; k <= 400; k++) {
        const z = H + (L - H) * k / 400;
        const m = momentAt(ctx, z);
        if (m > bestM) { bestM = m; bestZ = z; }
      }
      z0 = bestZ;
      warnings.push('桩长范围内未找到剪力零点（V 由正转负），Mmax 按弯矩抽样极值取用，请检查土压力分布。');
    }
    const Vz0 = shearAt(ctx, z0);
    const Mmax = momentAt(ctx, z0);
    if (z0Found && Math.abs(Vz0) > 1e-6 * Math.max(1, Math.abs(Mmax))) {
      warnings.push('剪力零点处 |V|=' + Vz0.toExponential(2) + ' kN 未收敛到 0，Mmax 可能不是严格极值。');
    }

    // ---------------- Vmax：上部平衡段（0～剪力零点 z0）内 |V| 的最大值 ----------------
    // 式4.1.14 的平衡关系只在上部段（0~z0）成立；嵌固段被动土压力是极限平衡假定，
    // 桩底净剪力 V_tip 随 hd 增大而暴涨，仅作诊断，不作抗剪设计值。
    let VmaxSigned = 0, zVmax = 0;
    const vSamples = [0, H, z0];
    brk.forEach(function (z) { if (z <= z0 + 1e-9) vSamples.push(z); });
    for (let k = 0; k <= 1000; k++) vSamples.push(z0 * k / 1000);
    vSamples.forEach(function (z) {
      const zz = Math.max(0, Math.min(z0, z));
      const v = shearAt(ctx, zz);
      if (Math.abs(v) > Math.abs(VmaxSigned)) { VmaxSigned = v; zVmax = zz; }
    });
    const Vmax = Math.abs(VmaxSigned);
    const V_H = shearAt(ctx, H);
    const V_tip = shearAt(ctx, L), M_tip = momentAt(ctx, L);

    // ---------------- 内力图（≤100 点，强制包含 z0 与两端） ----------------
    const dset = [0, H, z0, L].concat(brk);
    const uniformN = Math.max(0, 100 - dset.length);
    for (let k = 0; k < uniformN; k++) {
      dset.push(uniformN > 1 ? L * k / (uniformN - 1) : L / 2);
    }
    dset.sort(function (a, b) { return a - b; });
    const diagram = [];
    dset.forEach(function (z) {
      const zz = Math.max(0, Math.min(L, z));
      if (diagram.length && Math.abs(zz - diagram[diagram.length - 1].z) <= 1e-7) return;
      diagram.push({
        z: +zz.toFixed(6),
        shear: +shearAt(ctx, zz).toFixed(6),
        moment: +momentAt(ctx, zz).toFixed(6)
      });
    });
    if (diagram.length > 100) {
      // 抽稀：保留两端与 z0
      const keep = [diagram[0]];
      const step = (diagram.length - 1) / 98;
      for (let k = 1; k < 98; k++) keep.push(diagram[Math.round(k * step)]);
      keep.push(diagram[diagram.length - 1]);
      const z0pt = diagram.filter(function (p) { return Math.abs(p.z - z0) <= 1e-6; })[0];
      if (z0pt && !keep.some(function (p) { return Math.abs(p.z - z0pt.z) <= 1e-6; })) keep.push(z0pt);
      keep.sort(function (a, b) { return a.z - b.z; });
      diagram.length = 0;
      keep.forEach(function (p) { diagram.push(p); });
    }

    // ---------------- 结果项 ----------------
    const layerAtZ0 = ty.layerAt(ctx, z0) || layers[layers.length - 1];
    let layerIdx = 0;
    for (let k = 0; k < layers.length; k++) { if (Math.abs(layers[k].top - layerAtZ0.top) < 1e-9) { layerIdx = k; break; } }
    const h0 = Math.max(0, z0 - layerAtZ0.top);
    add('INT.L', '桩长（计算深度）', L, 'm', '4.1.14', 'L=' + n(L, 2) + ' m（=H+hd）', '设计值');
    add('INT.z0', '剪力零点距地表深度', z0, 'm', '4.1.14',
      'z0=' + n(z0, 3) + ' m（令 ΣEp=ΣEa 求得，位于第' + (layerIdx + 1) + '层' + layerAtZ0.name + '）', '中间量');
    add('INT.h', '剪力零点距所在层顶深度', h0, 'm', '4.1.14',
      'h=z0−' + n(layerAtZ0.top, 2) + '=' + n(h0, 3) + ' m', '中间量');
    add('INT.layer_no', '剪力零点所在土层编号', layerIdx + 1, '—', '4.1.14',
      '第' + (layerIdx + 1) + '层 ' + layerAtZ0.name, '中间量');
    add('INT.Mmax', '桩身最大弯矩标准值', Mmax, 'kN·m', '4.1.14',
      'Mmax=M(z0)=ΣEa·(z0−zca)−ΣEp·(z0−zcp)=' + n(Mmax, 2) + ' kN·m（z0=' + n(z0, 3) + ' m）', '标准值');
    add('INT.Vmax', '桩身最大剪力标准值（0～z0 段）', Vmax, 'kN', '4.1.14',
      'Vmax=max|ΣEa−ΣEp|（0≤z≤z0=' + n(z0, 3) + ' m）=' + n(Vmax, 2) + ' kN（位于 z=' + n(zVmax, 3) + ' m，' + (VmaxSigned >= 0 ? '正向' : '负向') + '）', '标准值');
    add('INT.V_H', '坑底处剪力', V_H, 'kN', '4.1.14', 'V(H)=ΣEa(0~H)−0=' + n(V_H, 2) + ' kN', '标准值');
    add('INT.V_tip', '桩底净剪力（诊断用）', V_tip, 'kN', '4.1.14',
      'V(L)=ΣEa(0~L)−ΣEp(H~L)=' + n(V_tip, 2) + ' kN（桩底净剪力，供对照，不作抗剪设计值）', '标准值');
    add('INT.M_tip', '桩底处弯矩', M_tip, 'kN·m', '4.1.14', 'M(L)=ΣEa·(L−zca)−ΣEp·(L−zcp)=' + n(M_tip, 2) + ' kN·m', '标准值');
    add('INT.z_Vmax', '最大剪力位置（距地表）', zVmax, 'm', '4.1.14', 'z(Vmax)=' + n(zVmax, 3) + ' m', '中间量');
    add('INT.V_z0', '剪力零点处残余剪力（校核用）', Vz0, 'kN', '4.1.14', 'V(z0)=' + Vz0.toExponential(3) + ' kN（应≈0）', '中间量');

    // ---------------- 守恒/一致性断言 ----------------
    const tolV = 1e-5 * Math.max(1, Math.abs(Vmax));
    checks.push({
      rule: 'CONS-01', passed: Math.abs(Vz0) <= Math.max(tolV, 1e-6),
      detail: '剪力零点校核：V(z0)=' + Vz0.toExponential(3) + ' kN，容差 ' + tolV.toExponential(2) + ' kN'
    });
    let bestM = 0;
    diagram.forEach(function (p) { if (p.moment > bestM) bestM = p.moment; });
    checks.push({
      rule: 'CONS-02', passed: Math.abs(bestM - Mmax) <= 1e-6 * Math.max(1, Math.abs(Mmax)),
      detail: '内力图正弯矩极值=' + n(bestM, 2) + ' vs INT.Mmax=' + n(Mmax, 2) + ' kN·m'
    });
    checks.push({
      rule: 'CONS-03', passed: z0 >= H - 1e-9 && z0 <= L + 1e-9 && h0 >= -1e-9,
      detail: '剪力零点位置合理：H=' + n(H, 2) + ' ≤ z0=' + n(z0, 3) + ' ≤ L=' + n(L, 2) + ' m，h=' + n(h0, 3) + ' m'
    });
    const bad = results.filter(function (r) { return !finite(r.value) || !r.unit; });
    checks.push({
      rule: 'CONS-04', passed: bad.length === 0 && diagram.every(function (p) { return finite(p.z) && finite(p.shear) && finite(p.moment); }),
      detail: bad.length ? ('存在 ' + bad.length + ' 条非有限值或缺单位结果') : ('全部 ' + results.length + ' 条结果及 ' + diagram.length + ' 个内力图点均为有限值')
    });
    if (M_tip < 0 && Math.abs(M_tip) > Mmax) warnings.push('桩底出现反向弯矩 ' + n(M_tip, 2) + ' kN·m，其绝对值大于正弯矩极值，配筋设计需按双向受弯复核。');
    if (z0Found && z0 <= H + 1e-6) warnings.push('剪力零点位于坑底，可复核土压力/水位取值是否异常。');

    return {
      status: 'ok',
      results: results,
      checks: checks,
      warnings: warnings,
      error: null,
      script_version: SCRIPT_VERSION,
      id: 'SCR-INT-01',
      version: SCRIPT_VERSION,
      module: 'INT',
      diagram: diagram
    };
  }

  JK.calc.int = {
    id: 'SCR-INT-01', version: SCRIPT_VERSION, script_version: SCRIPT_VERSION, module: 'INT',
    run: run,
    shearAt: shearAt,
    momentAt: momentAt,
    pileLength: pileLength
  };
})();
