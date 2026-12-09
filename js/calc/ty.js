/* 基坑计算 AI 工具 —— SCR-TY-01 土压力计算
 * 依据：JGJ 120—2012 朗肯土压力；《土木工程毕业设计指导书——基坑工程方向》第4章
 *       式 4.1.1～4.1.12（主动/被动强度、水土分算静水压力、三角形/梯形合力与作用点）。
 * 实现口径（与 work/proto/ex1_proto3.py 已验证原型一致）：
 *  - 土压力系数用精确值 Ka=tan²(45°−φ/2)、Kp=tan²(45°+φ/2)，不采用原书四舍五入值（开发约定 §10）；
 *  - 主动侧水位取坑外水位 waterOut；被动侧水位取坑内降水后水位 waterIn，被动侧自坑底 H 起算（坑底以上为 0）；
 *  - 合算层(he)：用总应力（水位以下用饱和重度 γsat），式 4.1.1/4.1.3；
 *    分算层(fen)：用有效应力（水位以下用浮重度 γsub），叠加静水压力 u=γw·h_w，式 4.1.5/4.1.6；
 *  - 层间界面处分别取上、下两层强度（界面处压力可不连续），按层内梯形/三角形公式积分；
 *  - 分层内若跨“分算层水位线”，在该处再切子段后分别积分，避免折点误差（结果与原书分段一致）。
 * 纯函数：不读写 DOM / localStorage / 网络。同输入同输出。
 * 导出辅助函数（供 emb/int 等模块调用）：splitLayers / layerAt / ka / kp / pressureAt / segments / total。
 */
(function () {
  'use strict';
  const SCRIPT_VERSION = '1.0.0';
  const GW = 10.0; // 水的重度 kN/m³
  const EPS = 1e-9;
  const JK = (window.JK = window.JK || {});
  JK.calc = JK.calc || {};

  // ---------------- 小工具 ----------------
  function finite(x) { return typeof x === 'number' && isFinite(x); }
  function rad(deg) { return deg * Math.PI / 180; }
  function tan2(a) { const t = Math.tan(a); return t * t; }
  function n(x, d) {
    if (!finite(x)) return String(x);
    const p = Math.pow(10, d == null ? 2 : d);
    return String(Math.round(x * p) / p);
  }
  function numOr(x, dft) { return finite(Number(x)) ? Number(x) : dft; }

  // ---------------- 土层归一化：补 top/bottom，推断饱和/浮重度，计算 Ka/Kp ----------------
  function splitLayers(ctx) {
    const arr = (ctx && ctx.layers) || [];
    const out = [];
    let top = 0;
    for (let idx = 0; idx < arr.length; idx++) {
      const L = arr[idx] || {};
      const th = numOr(L.thickness, numOr(L.bottom, 0) - numOr(L.top, 0));
      const t0 = finite(L.top) ? Number(L.top) : top;
      const gamma = numOr(L.gamma, 0);
      let gsat = numOr(L.gamma_sat, 0);
      let gsub = numOr(L.gamma_sub, 0);
      if (gsat <= 0 && gsub > 0) gsat = gsub + GW;
      if (gsub <= 0 && gsat > 0) gsub = Math.max(gsat - GW, 0.1);
      if (gsat <= 0 && gsub <= 0) { gsat = gamma; gsub = Math.max(gamma - GW, 0.1); }
      const phi = numOr(L.phi, 0);
      const c = numOr(L.c, 0);
      const Ka = tan2(rad(45 - phi / 2));
      const Kp = tan2(rad(45 + phi / 2));
      out.push({
        i: idx + 1,
        no: L.no != null ? L.no : idx + 1,
        name: L.name || ('第' + (idx + 1) + '层'),
        top: +t0.toFixed(6),
        bottom: +(t0 + th).toFixed(6),
        thickness: th,
        gamma: gamma,
        gamma_sat: +gsat.toFixed(6),
        gamma_sub: +gsub.toFixed(6),
        c: c,
        phi: phi,
        water_mode: (L.water_mode === 'fen') ? 'fen' : 'he',
        Ka: Ka, Kp: Kp,
        sqrtKa: Math.sqrt(Ka), sqrtKp: Math.sqrt(Kp)
      });
      top = t0 + th;
    }
    return out;
  }

  function ka(ctx, layer) { return (layer && finite(layer.Ka)) ? layer.Ka : tan2(rad(45 - numOr(layer && layer.phi, 0) / 2)); }
  function kp(ctx, layer) { return (layer && finite(layer.Kp)) ? layer.Kp : tan2(rad(45 + numOr(layer && layer.phi, 0) / 2)); }

  function layerAt(ctx, z) {
    const layers = splitLayers(ctx);
    if (!layers.length) return null;
    const zz = Math.max(0, Number(z) || 0);
    for (let i = 0; i < layers.length; i++) {
      if (zz < layers[i].bottom - EPS) return layers[i];
    }
    return layers[layers.length - 1];
  }

  function waterDepth(ctx, side) {
    if (side === 'p') return numOr(ctx && ctx.waterIn, numOr(ctx && ctx.water && ctx.water.in, 0));
    return numOr(ctx && ctx.waterOut, numOr(ctx && ctx.water && ctx.water.out, 0));
  }

  // ---------------- 竖向应力：主动侧自地表起算（含超载 q）；被动侧自坑底 H 起算（不计 q） ----------------
  // 返回 {sigma:总应力, u:静水压力, eff:有效应力}
  function verticalStress(ctx, z, side) {
    const layers = splitLayers(ctx);
    const H = numOr(ctx && ctx.H, 0);
    const w = waterDepth(ctx, side);
    const q = (side === 'a') ? numOr(ctx && ctx.q, 0) : 0;
    const zz = Math.max(0, Number(z) || 0);
    let sigma = q;
    for (let i = 0; i < layers.length; i++) {
      const L = layers[i];
      let a = L.top, b = Math.min(L.bottom, zz);
      if (side === 'p') { a = Math.max(a, H); }
      if (b <= a + EPS) { if (L.top >= zz - EPS) break; continue; }
      // 在该层内按水位线 w 分两段：水上用天然重度，水下用饱和度（总应力口径）
      const above = Math.max(0, Math.min(b, w) - a);
      const below = (b - a) - above;
      sigma += L.gamma * above + L.gamma_sat * below;
      if (b >= zz - EPS) break;
    }
    const u = GW * Math.max(0, zz - w);
    return { sigma: sigma, u: u, eff: sigma - u };
  }

  // ---------------- 单层某深度处压力强度（式 4.1.1/4.1.3 或 4.1.5/4.1.6） ----------------
  function pressureAtLayer(ctx, L, z, side) {
    const H = numOr(ctx && ctx.H, 0);
    if (side === 'p' && z <= H + 1e-9) return 0; // 被动侧自坑底起算，坑底以上为 0
    const st = verticalStress(ctx, z, side);
    if (L.water_mode === 'fen') {
      const u = st.u;
      return side === 'a'
        ? (st.sigma - u) * L.Ka - 2 * L.c * L.sqrtKa + u   // 式 4.1.5
        : (st.sigma - u) * L.Kp + 2 * L.c * L.sqrtKp + u;  // 式 4.1.6
    }
    return side === 'a'
      ? st.sigma * L.Ka - 2 * L.c * L.sqrtKa               // 式 4.1.1
      : st.sigma * L.Kp + 2 * L.c * L.sqrtKp;              // 式 4.1.3
  }

  // 导出：某深度 z、某侧（'a'/'p'）的压力强度（kPa）
  function pressureAt(ctx, z, side) {
    const which = (side === 'p') ? 'p' : 'a';
    const layers = splitLayers(ctx);
    if (!layers.length) return 0;
    const H = numOr(ctx && ctx.H, 0);
    if (which === 'p' && (Number(z) || 0) <= H + 1e-9) return 0;
    let L = null;
    const zz = Math.max(0, Number(z) || 0);
    for (let i = 0; i < layers.length; i++) { if (zz < layers[i].bottom - EPS) { L = layers[i]; break; } }
    if (!L) L = layers[layers.length - 1];
    return pressureAtLayer(ctx, L, zz, which);
  }

  // ---------------- 压力分段：按土层边界 + 分算层水位线切分，逐段用梯形/三角形公式积分 ----------------
  // 返回 [{i,no,name,mode,z1,z2,h,p1,p2,E,y,zc,u1,u2}]
  //   E   —— 该段合力 kN/m（主动为推力，被动为抗力；按公式直接求和，不做截断）
  //   y   —— 合力点至该段顶面距离 m（式 4.1.10/4.1.12 的对偶形式）
  //   zc  —— 合力点深度 m = z1 + y
  function segments(ctx, side, zEnd) {
    const which = (side === 'p') ? 'p' : 'a';
    const layers = splitLayers(ctx);
    const H = numOr(ctx && ctx.H, 0);
    const end = Math.max(0, Number(zEnd) || 0);
    const w = waterDepth(ctx, which);
    const out = [];
    for (let i = 0; i < layers.length; i++) {
      const L = layers[i];
      let z1 = L.top, z2 = Math.min(L.bottom, end);
      if (which === 'p') z1 = Math.max(z1, H);
      if (z2 <= z1 + 1e-12) { if (L.bottom >= end - EPS) break; continue; }
      const cuts = [z1];
      if (L.water_mode === 'fen' && w > z1 + 1e-9 && w < z2 - 1e-9) cuts.push(w);
      cuts.push(z2);
      for (let j = 0; j < cuts.length - 1; j++) {
        const a = cuts[j], b = cuts[j + 1];
        const h = b - a;
        if (h <= 1e-12) continue;
        const p1 = pressureAtLayer(ctx, L, a, which);
        const p2 = pressureAtLayer(ctx, L, b, which);
        const E = (p1 + p2) / 2 * h;
        let y;
        if (Math.abs(p1 + p2) < 1e-9) y = h / 2;
        else y = h * (p1 + 2 * p2) / (3 * (p1 + p2)); // 至段顶距离（三角形/梯形，4.1.10/4.1.12 对偶）
        out.push({
          i: i + 1, no: L.no, name: L.name, mode: L.water_mode,
          z1: +a.toFixed(6), z2: +b.toFixed(6), h: +h.toFixed(6),
          p1: p1, p2: p2, E: E, y: y, zc: a + y,
          u1: GW * Math.max(0, a - w), u2: GW * Math.max(0, b - w)
        });
      }
      if (L.bottom >= end - EPS) break;
    }
    return out;
  }

  // ---------------- 合力汇总（至计算深度 zEnd；ha/hp 为合力点至桩底 zEnd 的距离） ----------------
  function total(ctx, zEnd) {
    const end = Number(zEnd) || 0;
    const sa = segments(ctx, 'a', end);
    const sp = segments(ctx, 'p', end);
    let Ea = 0, EaM = 0, Ep = 0, EpM = 0;
    for (let i = 0; i < sa.length; i++) { Ea += sa[i].E; EaM += sa[i].E * (end - sa[i].zc); }
    for (let i = 0; i < sp.length; i++) { Ep += sp[i].E; EpM += sp[i].E * (end - sp[i].zc); }
    return {
      zEnd: end, Ea: Ea, Ep: Ep,
      ha: Math.abs(Ea) > 1e-12 ? EaM / Ea : 0,
      hp: Math.abs(Ep) > 1e-12 ? EpM / Ep : 0,
      segmentsA: sa, segmentsP: sp
    };
  }

  // ---------------- 结果/检查构造 ----------------
  function makeError(field, detail) {
    return {
      status: 'error', results: [], checks: [], warnings: [],
      error: { code: 'MISSING_PARAM', field: field, detail: detail },
      script_version: SCRIPT_VERSION, id: 'SCR-TY-01', version: SCRIPT_VERSION, module: 'TY'
    };
  }

  // ---------------- 主计算 ----------------
  function run(ctx, prior) {
    if (!ctx || typeof ctx !== 'object') return makeError('ctx', '未提供计算上下文 ctx。');
    const H = Number(ctx.H);
    if (!finite(H) || H <= 0) return makeError('section.H', '基坑开挖深度 H 缺失或 ≤0。');
    const q = Number(ctx.q);
    if (!finite(q) || q < 0) return makeError('load.q', '地面超载 q 缺失或 <0。');
    const gamma0 = numOr(ctx.gamma0, 1.0);
    const rawLayers = ctx.layers;
    if (!rawLayers || !rawLayers.length) return makeError('layers', '土层剖面缺失（至少 1 层土）。');
    for (let i = 0; i < rawLayers.length; i++) {
      const L = rawLayers[i] || {};
      if (!(Number(L.thickness) > 0)) return makeError('layers[' + i + '].thickness', '第' + (i + 1) + '层土厚度缺失或 ≤0。');
      if (!(Number(L.gamma) > 0)) return makeError('layers[' + i + '].gamma', '第' + (i + 1) + '层土天然重度缺失或 ≤0。');
      if (!finite(Number(L.phi))) return makeError('layers[' + i + '].phi', '第' + (i + 1) + '层土内摩擦角 φ 缺失。');
    }
    const waterOut = waterDepth(ctx, 'a');
    const waterIn = waterDepth(ctx, 'p');

    const layers = splitLayers(ctx);
    const profileDepth = layers.reduce(function (s, L) { return s + L.thickness; }, 0);
    const warnings = [];
    const results = [];
    const checks = [];

    function add(code, name, value, unit, formula, subst, vtype) {
      results.push({
        item_code: code, item_name: name, value: value, unit: unit,
        formula_code: formula || '', subst: subst || '',
        value_type: vtype || '中间量'
      });
    }

    // 计算总深度：ctx.calcDepth（=H+hd）优先；否则按方案 hd 推断
    const pile = (ctx.scheme && ctx.scheme.pile) || {};
    let calcDepth = Number(ctx.calcDepth);
    if (!finite(calcDepth) || calcDepth <= 0) {
      const hd = Number(pile.hd);
      calcDepth = H + (finite(hd) && hd > 0 ? hd : 0);
      warnings.push('未提供 ctx.calcDepth，按 H+' + n(finite(hd) && hd > 0 ? hd : 0, 2) + '=' + n(calcDepth, 2) + ' m 作为土压力计算深度。');
    }
    if (calcDepth < H - 1e-9) { warnings.push('计算深度 ' + n(calcDepth, 2) + ' m 小于基坑深度 H，已按 H 计。'); calcDepth = H; }
    if (calcDepth > profileDepth + 1e-6) {
      warnings.push('计算深度 ' + n(calcDepth, 2) + ' m 超过土层总厚 ' + n(profileDepth, 2) + ' m，已截断至土层底面。');
      calcDepth = profileDepth;
    }
    if (calcDepth <= H + 1e-9) warnings.push('计算深度未超过坑底（无嵌固段），被动土压力为 0；嵌固深度需由 EMB 模块确定。');

    // ---- 水位项 ----
    add('TY.water_out', '坑外地下水位埋深', waterOut, 'm', '4.1.7', '坑外水位 waterOut=' + n(waterOut, 2) + ' m（主动侧静水压力 ua=γw·max(0,z−' + n(waterOut, 2) + ')）', '中间量');
    add('TY.water_in', '坑内降水后水位埋深', waterIn, 'm', '4.1.8', '坑内水位 waterIn=' + n(waterIn, 2) + ' m（被动侧静水压力 up=γw·max(0,z−' + n(waterIn, 2) + ')）；水位说明：坑外 ' + n(waterOut, 2) + ' m / 坑内 ' + n(waterIn, 2) + ' m', '中间量');

    // ---- 逐层：系数、强度、层合力及作用点 ----
    const sa = segments(ctx, 'a', calcDepth);
    const sp = segments(ctx, 'p', calcDepth);
    let sumEa = 0, sumEp = 0;

    for (let idx = 0; idx < layers.length; idx++) {
      const L = layers[idx];
      const Lc = 'TY.L' + (idx + 1) + '.';
      add(Lc + 'Ka', '第' + (idx + 1) + '层主动土压力系数 Ka', L.Ka, '—', '4.1.2',
        'Ka' + (idx + 1) + '=tan²(45°−' + n(L.phi, 1) + '°/2)=' + n(L.Ka, 4), '中间量');
      add(Lc + 'Kp', '第' + (idx + 1) + '层被动土压力系数 Kp', L.Kp, '—', '4.1.4',
        'Kp' + (idx + 1) + '=tan²(45°+' + n(L.phi, 1) + '°/2)=' + n(L.Kp, 4), '中间量');

      // 主动：层顶/层底强度（层间界面取本层强度）
      const za1 = L.top, za2 = Math.min(L.bottom, calcDepth);
      const hasA = za2 > za1 + 1e-12;
      const paTop = pressureAtLayer(ctx, L, za1, 'a');
      const paBot = hasA ? pressureAtLayer(ctx, L, za2, 'a') : paTop;
      const uaTop = GW * Math.max(0, za1 - waterOut);
      const uaBot = GW * Math.max(0, za2 - waterOut);
      add(Lc + 'pa_top', '第' + (idx + 1) + '层顶主动土压力强度', paTop, 'kPa', L.water_mode === 'fen' ? '4.1.5' : '4.1.1',
        'pa' + (idx + 1) + '上=' + (L.water_mode === 'fen'
          ? '(' + n(verticalStress(ctx, za1, 'a').eff, 2) + ')×' + n(L.Ka, 4) + '−2×' + n(L.c, 1) + '×' + n(L.sqrtKa, 4) + '+' + n(uaTop, 2) + '=' + n(paTop, 2)
          : n(verticalStress(ctx, za1, 'a').sigma, 2) + '×' + n(L.Ka, 4) + '−2×' + n(L.c, 1) + '×' + n(L.sqrtKa, 4) + '=' + n(paTop, 2)), '标准值');
      add(Lc + 'pa_bot', '第' + (idx + 1) + '层底主动土压力强度', paBot, 'kPa', L.water_mode === 'fen' ? '4.1.5' : '4.1.1',
        'pa' + (idx + 1) + '下=' + (L.water_mode === 'fen'
          ? '(' + n(verticalStress(ctx, za2, 'a').eff, 2) + ')×' + n(L.Ka, 4) + '−2×' + n(L.c, 1) + '×' + n(L.sqrtKa, 4) + '+' + n(uaBot, 2) + '=' + n(paBot, 2)
          : n(verticalStress(ctx, za2, 'a').sigma, 2) + '×' + n(L.Ka, 4) + '−2×' + n(L.c, 1) + '×' + n(L.sqrtKa, 4) + '=' + n(paBot, 2)), '标准值');
      add(Lc + 'u_top', '第' + (idx + 1) + '层顶静水压力（主动侧）', uaTop, 'kPa', '4.1.7',
        'ua=' + n(GW, 1) + '×max(0,' + n(za1, 2) + '−' + n(waterOut, 2) + ')=' + n(uaTop, 2), '中间量');
      add(Lc + 'u_bot', '第' + (idx + 1) + '层底静水压力（主动侧）', uaBot, 'kPa', '4.1.7',
        'ua=' + n(GW, 1) + '×max(0,' + n(za2, 2) + '−' + n(waterOut, 2) + ')=' + n(uaBot, 2), '中间量');

      // 主动层合力/作用点（按子段积分汇总；若跨水位线则另列子段项）
      const segA = sa.filter(function (s) { return s.i === idx + 1; });
      let Ea = 0, EaM = 0;
      segA.forEach(function (s) { Ea += s.E; EaM += s.E * s.zc; });
      const zcA = Math.abs(Ea) > 1e-12 ? EaM / Ea : za1;
      const ya = hasA ? (za2 - zcA) : 0; // 至计算段底面距离（与式4.1.10/4.1.12 的 ya 口径一致）
      add(Lc + 'Ea', '第' + (idx + 1) + '层主动土压力合力', Ea, 'kN/m', '4.1.9/4.1.11',
        'Ea' + (idx + 1) + '=Σ段合力=' + (segA.length ? segA.map(function (s) { return n(s.E, 2); }).join('+') : '0') + '=' + n(Ea, 2), '标准值');
      add(Lc + 'ya', '第' + (idx + 1) + '层主动合力点至层底距离', ya, 'm', '4.1.10/4.1.12',
        'ya' + (idx + 1) + '=' + n(hasA ? za2 : za1, 2) + '−' + n(zcA, 3) + '=' + n(ya, 3), '中间量');
      if (segA.length > 1) {
        segA.forEach(function (s, k) {
          add(Lc + 'Ea.' + (k + 1), '第' + (idx + 1) + '层主动土压力子段' + (k + 1) + '（' + n(s.z1, 2) + '~' + n(s.z2, 2) + 'm）', s.E, 'kN/m', '4.1.11',
            'Ea=' + n(s.p1, 2) + '~' + n(s.p2, 2) + ' 梯形：(' + n(s.p1, 2) + '+' + n(s.p2, 2) + ')/2×' + n(s.h, 2) + '=' + n(s.E, 2), '标准值');
        });
      }
      sumEa += Ea;

      // 被动：仅坑底以下计算（层顶取 max(层顶,H)）
      const zp1 = Math.max(L.top, H), zp2 = Math.min(L.bottom, calcDepth);
      const hasP = zp2 > zp1 + 1e-12;
      const ppTop = hasP ? pressureAtLayer(ctx, L, zp1, 'p') : 0;
      const ppBot = hasP ? pressureAtLayer(ctx, L, zp2, 'p') : 0;
      add(Lc + 'pp_top', '第' + (idx + 1) + '层顶被动土压力强度', ppTop, 'kPa', L.water_mode === 'fen' ? '4.1.6' : '4.1.3',
        hasP ? ('pp' + (idx + 1) + '上=' + n(ppTop, 2) + ' kPa（自坑底 ' + n(H, 2) + ' m 起算，深度 ' + n(zp1, 2) + ' m 处）') : '坑底以上或计算深度未及本层，取 0', '标准值');
      add(Lc + 'pp_bot', '第' + (idx + 1) + '层底被动土压力强度', ppBot, 'kPa', L.water_mode === 'fen' ? '4.1.6' : '4.1.3',
        hasP ? ('pp' + (idx + 1) + '下=' + n(ppBot, 2) + ' kPa（深度 ' + n(zp2, 2) + ' m 处）') : '坑底以上或计算深度未及本层，取 0', '标准值');

      const segP = sp.filter(function (s) { return s.i === idx + 1; });
      let Ep = 0, EpM = 0;
      segP.forEach(function (s) { Ep += s.E; EpM += s.E * s.zc; });
      const zcP = Math.abs(Ep) > 1e-12 ? EpM / Ep : zp1;
      const yp = hasP ? (zp2 - zcP) : 0;
      add(Lc + 'Ep', '第' + (idx + 1) + '层被动土压力合力', Ep, 'kN/m', '4.1.9/4.1.11',
        'Ep' + (idx + 1) + '=Σ段合力=' + (segP.length ? segP.map(function (s) { return n(s.E, 2); }).join('+') : '0') + '=' + n(Ep, 2), '标准值');
      add(Lc + 'yp', '第' + (idx + 1) + '层被动合力点至层底距离', yp, 'm', '4.1.10/4.1.12',
        'yp' + (idx + 1) + '=' + n(hasP ? zp2 : H, 2) + '−' + n(zcP, 3) + '=' + n(yp, 3), '中间量');
      if (segP.length > 1) {
        segP.forEach(function (s, k) {
          add(Lc + 'Ep.' + (k + 1), '第' + (idx + 1) + '层被动土压力子段' + (k + 1) + '（' + n(s.z1, 2) + '~' + n(s.z2, 2) + 'm）', s.E, 'kN/m', '4.1.11',
            'Ep=' + n(s.p1, 2) + '~' + n(s.p2, 2) + ' 梯形：(' + n(s.p1, 2) + '+' + n(s.p2, 2) + ')/2×' + n(s.h, 2) + '=' + n(s.E, 2), '标准值');
        });
      }
      sumEp += Ep;
    }

    // ---- 总合力与合力点（至桩底 = 计算深度） ----
    const tot = total(ctx, calcDepth);
    add('TY.calcDepth', '土压力计算深度（含嵌固段）', calcDepth, 'm', '—', '计算深度=' + n(calcDepth, 2) + ' m（=H+hd）', '中间量');
    add('TY.Ea_total', '主动土压力总合力（至计算深度）', tot.Ea, 'kN/m', '4.1.11',
      'ΣEai=' + n(tot.Ea, 2) + ' kN/m（共 ' + tot.segmentsA.length + ' 个压力段）', '标准值');
    add('TY.Ep_total', '被动土压力总合力（至计算深度）', tot.Ep, 'kN/m', '4.1.11',
      'ΣEpj=' + n(tot.Ep, 2) + ' kN/m（共 ' + tot.segmentsP.length + ' 个压力段）', '标准值');
    add('TY.ha', '主动合力点至桩底距离', tot.ha, 'm', '4.1.10/4.1.12', 'ha=Σ(Eai·(zEnd−zci))/ΣEai=' + n(tot.ha, 3) + ' m', '中间量');
    add('TY.hp', '被动合力点至桩底距离', tot.hp, 'm', '4.1.10/4.1.12', 'hp=Σ(Epj·(zEnd−zcj))/ΣEpj=' + n(tot.hp, 3) + ' m', '中间量');

    // ---------------- 守恒断言（开发约定 §5 硬规则 4） ----------------
    const tolerance = 1e-6;
    const dEa = Math.abs(sumEa - tot.Ea), dEp = Math.abs(sumEp - tot.Ep);
    checks.push({
      rule: 'CONS-01', passed: dEa <= tolerance * Math.max(1, Math.abs(tot.Ea)),
      detail: '主动合力守恒：Σ层合力 ' + n(sumEa, 4) + ' vs 总合力 ' + n(tot.Ea, 4) + ' kN/m，差 ' + dEa.toExponential(2)
    });
    checks.push({
      rule: 'CONS-01', passed: dEp <= tolerance * Math.max(1, Math.abs(tot.Ep)),
      detail: '被动合力守恒：Σ层合力 ' + n(sumEp, 4) + ' vs 总合力 ' + n(tot.Ep, 4) + ' kN/m，差 ' + dEp.toExponential(2)
    });
    // CONS-03：层厚和 = 土层总深；分层 top/bottom 连续
    let sumTh = 0, contErr = 0;
    layers.forEach(function (L, i) {
      sumTh += L.thickness;
      if (i > 0) contErr = Math.max(contErr, Math.abs(L.top - layers[i - 1].bottom));
    });
    const pd = Number(ctx.profileDepth);
    const pdErr = finite(pd) ? Math.abs(sumTh - pd) : 0;
    const sumOk = (sumTh - H) > -1e-6 && contErr <= 1e-6 && pdErr <= 1e-6;
    checks.push({
      rule: 'CONS-03', passed: sumOk,
      detail: '分层守恒：层厚和=' + n(sumTh, 3) + ' m' + (finite(pd) ? '，profileDepth=' + n(pd, 3) + ' m' : '') +
        '，层间错台=' + contErr.toExponential(1) + (sumTh < H ? '；土层总厚小于 H！' : '')
    });
    // CONS-04：单位一致、数值有限
    const allowedTypes = { '标准值': 1, '设计值': 1, '中间量': 1, '构造值': 1 };
    const bad = results.filter(function (r) { return !finite(r.value) || !r.unit || !allowedTypes[r.value_type]; });
    checks.push({
      rule: 'CONS-04', passed: bad.length === 0,
      detail: bad.length ? ('存在 ' + bad.length + ' 条结果数值非有限或缺单位/类型：' + bad.slice(0, 3).map(function (r) { return r.item_code; }).join('、')) : ('全部 ' + results.length + ' 条结果均为有限数值、单位非空、类型合法')
    });

    // ---------------- 警告 ----------------
    let negCount = 0;
    results.forEach(function (r) { if (/^TY\.L\d+\.(pa_top|pa_bot)$/.test(r.item_code) && r.value < 0) negCount++; });
    if (negCount) warnings.push('主动土压力强度出现 ' + negCount + ' 个负值（拉应力区），按朗肯公式保留、未截断；如需按“零压力区”处理请人工确认。');
    if (waterIn < H - 1e-9) warnings.push('坑内水位（' + n(waterIn, 2) + ' m）高于坑底（' + n(H, 2) + ' m）：被动侧静水压力自坑底即大于 0，请确认降水工况。');
    if (waterOut > profileDepth + 1e-9) warnings.push('坑外水位埋深大于土层总厚，主动侧全深度按天然重度计算。');
    if (ctx.type && /soilnail|gravity/.test(ctx.type) && !(calcDepth > H + 1e-9)) {
      warnings.push('当前支护类型（' + ctx.type + '）无嵌固段，本次仅输出至坑底的土压力。');
    }

    return {
      status: 'ok',
      results: results,
      checks: checks,
      warnings: warnings,
      error: null,
      script_version: SCRIPT_VERSION,
      id: 'SCR-TY-01',
      version: SCRIPT_VERSION,
      module: 'TY',
      tables: {
        segmentsA: tot.segmentsA.map(function (s) { return { i: s.i, z1: s.z1, z2: s.z2, p1: s.p1, p2: s.p2, E: s.E, zc: s.zc }; }),
        segmentsP: tot.segmentsP.map(function (s) { return { i: s.i, z1: s.z1, z2: s.z2, p1: s.p1, p2: s.p2, E: s.E, zc: s.zc }; })
      }
    };
  }

  JK.calc.ty = {
    id: 'SCR-TY-01', version: SCRIPT_VERSION, script_version: SCRIPT_VERSION, module: 'TY',
    GW: GW,
    run: run,
    // 辅助函数（emb/int/reb 及测试调用；均挂 JK.calc.ty 上）
    splitLayers: splitLayers,
    layerAt: layerAt,
    ka: ka,
    kp: kp,
    pressureAt: pressureAt,
    pressureAtLayer: pressureAtLayer,
    verticalStress: verticalStress,
    segments: segments,
    total: total,
    waterDepth: waterDepth
  };
})();
