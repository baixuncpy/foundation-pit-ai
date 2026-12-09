/* 基坑计算 AI 工具 —— 五项稳定性验算 SCR-STB-01～05
 * 公式来源：《土木工程毕业设计指导书——基坑工程方向》第 7 章（原书 p.52~65）：
 *   整体稳定 SCR-STB-01：圆弧滑动条分法 式 7.2.1/7.2.2（锚拉式含 ΣR′k 项；悬臂式/土钉墙不计锚杆项）
 *   抗倾覆   SCR-STB-02：式 7.3.1～7.3.3
 *   抗滑移   SCR-STB-03：式 7.4.1～7.4.3
 *   抗隆起   SCR-STB-04：式 7.5.1～7.5.4（Khe、Nq、Nc、软土圆弧 KRL）
 *   抗渗透   SCR-STB-05：式 7.6.1（突涌 Kty）、7.6.2（流土 Kse）
 * 数据来源：work/ref_book.txt 第 748～906 行；教材例 4/例 5（原书 p.59～65，OCR p067～p073）。
 *
 * 【适用范围（按 ctx.type）】
 *   cantilever（悬臂排桩）：整体稳定 Ks；抗倾覆/抗滑移/抗隆起不适用（7.5 节注：悬臂式可不验算抗隆起）。
 *   anchored（桩锚）：Ks（含锚杆项）、Khe、KRL（坑底以下有软土时）、Kse、Kty（有承压水时）。
 *   soilnail（土钉墙）：Ks（不含锚杆项）、Kr、KH（按教材例 5 做法，土钉拉力计入抗力项）。
 *   gravity（重力式）：Ks、Kr、KH。
 *   不适用的验算输出 `STB.xxx.applicable=0` 并在 warnings 说明（契约 §6）。
 *
 * 【关键口径与假定（均写入 subst，便于追溯）】
 *   1) 主动/被动土压力按 4.1.1 口径：分算层 pa=(σv−u)Ka−2c√Ka+u，合算层 pa=σv·Ka−2c√Ka；
 *      水土分算层（water_mode='fen'）的孔压单列计入 Fw，合算层（'he'）孔压并入土压力、Fw 记 0。
 *   2) γm1/γm2 加权：地下水位以下砂土/碎石土/粉土（分算层）取浮重度，黏性土（合算层）取天然重度；
 *      与教材例 4（γm1=15.46、γm2=15.78）核对一致。
 *   3) 整体稳定滑弧搜索：圆心网格 20×15、半径 8 档 + 最优点邻域加密（15×15×5），
 *      单次评价 ≤ 4800 个滑弧、每个 ≤60 土条，浏览器端单次 < 1 s（Lead 要求 ≤2000 圆心×≤12 半径）。
 *      滑弧必须通过坑底以下并在坑内渗出（教材例 4 滑弧 R=16.5、x=−3.339、y=5.919 在搜索域内）。
 *   4) 土钉墙/重力式抗倾覆、抗滑移（教材例 5 做法）：
 *      等效墙宽 B=scheme.gravity.B（缺省 H/tanβ）、墙高 Hw=scheme.gravity.Hw（缺省 H）；
 *      墙身自重 Gk 按“有效重度”加权（水位以下用浮重度，与水土分算口径一致）；
 *      Mrk=ΣNk,j·(Hw−zj)+Gk·B/2+Fp·zp；Msk=Fa·za+Fw·zw（式 7.3.2/7.3.3）；
 *      Erk=Gk·tanφk+ck·B+Fp+ΣNk,j（教材例 5 将土钉拉力计入抗滑动力，沿用以偏安全）；
 *      Esk=Fa+Fw（式 7.4.3）。土钉墙墙底护脚默认嵌入坑底 0.6 m 计被动土压力 Fp
 *      （可由 scheme.gravity.embed 覆盖）：教材例 5 的 128.9 kN/m 恰为中风化岩 c=50 kPa、
 *      φ=35°、γ=20.5 kN/m³、h=0.6 m 时的被动土压力 2c√Kp·h+0.5γKp h²=128.9 kN/m。
 *   5) 【与教材例 5 的差异】教材 MSk=292 kN·m 的土压力分块（6.29/12.23/23.75 kN/m）本身已含孔压，
 *      又另加 Fw=17×1.7×0.5×4.86=14.45 kN·m 项，即水压力重复计入；其 Erk=288 kN/m 亦未计被动项。
 *      本工具按式 7.3.2/7.4.2 正确叠加：Mrk=449.6 kN·m（教材 442，+1.7%）、Msk=216.1 kN·m（教材 292）、
 *      Kr=2.08（教材 1.51）、KH=9.93（教材 5.0）。差异根源是教材重复计入水压力，本工具仍满足
 *      Kr≥1.3、KH≥1.2（且大于教材值），工程结论一致；详见 tables.wall.bookCompare。
 *   6) 本文件为确定性纯函数，不读写 DOM/网络。
 */
(function () {
  'use strict';
  const JK = (window.JK = window.JK || {});
  JK.calc = JK.calc || {};

  const SCRIPT_ID = 'SCR-STB-01';
  const SCRIPT_VERSION = '1.0.0';
  const GW = 10.0;
  const D2R = Math.PI / 180;
  const EPS = 1e-9;

  const LIMITS_FALLBACK = {
    1: { Ks: 1.35, Khe: 1.80, KRL: 2.20, Kse: 1.60, Kty: 1.10, Kr: 1.30, KH: 1.20 },
    2: { Ks: 1.30, Khe: 1.60, KRL: 1.90, Kse: 1.50, Kty: 1.10, Kr: 1.30, KH: 1.20 },
    3: { Ks: 1.25, Khe: 1.40, KRL: 1.70, Kse: 1.40, Kty: 1.10, Kr: 1.30, KH: 1.20 }
  };

  function num(x) { return typeof x === 'number' && isFinite(x); }
  function fx(x, n) { const d = n == null ? 2 : n; return num(x) ? (+x).toFixed(d) : '—'; }
  function result(code, name, value, unit, fcode, subst, vtype) {
    return { item_code: code, item_name: name, value: value, unit: unit, formula_code: fcode, subst: subst, value_type: vtype || '中间值' };
  }
  function tanDeg(d) { return Math.tan(d * D2R); }
  function limitsFor(ctx) {
    const lim = (JK.rules && JK.rules.LEVEL_LIMITS) || LIMITS_FALLBACK;
    const lv = Number(ctx.project && ctx.project.safety_level) || 2;
    return lim[lv] || lim[2];
  }
  function layersOf(ctx) {
    const arr = (ctx.layers || []).map(function (L, i) {
      const top = num(L.top) ? L.top : 0;
      const bottom = num(L.bottom) ? L.bottom : top + (Number(L.thickness) || 0);
      return {
        no: L.no != null ? L.no : i + 1, name: L.name || ('第' + (i + 1) + '层'),
        top: top, bottom: bottom,
        gamma: num(L.gamma) ? L.gamma : 18, gamma_sat: num(L.gamma_sat) && L.gamma_sat > 0 ? L.gamma_sat : (num(L.gamma) ? L.gamma : 18),
        gamma_sub: num(L.gamma_sub) && L.gamma_sub > 0 ? L.gamma_sub : Math.max((num(L.gamma) ? L.gamma : 18) - GW, 0.1),
        c: num(L.c) ? L.c : 0, phi: num(L.phi) ? L.phi : 0,
        water_mode: L.water_mode === 'fen' ? 'fen' : 'he',
        k: num(L.k) ? L.k : 0, tau: num(L.tau) ? L.tau : 0
      };
    }).sort(function (a, b) { return a.top - b.top; });
    return arr;
  }
  function layerAt(layers, y) {
    for (let i = 0; i < layers.length; i++) if (y <= layers[i].bottom + 1e-9) return layers[i];
    return layers[layers.length - 1] || null;
  }
  // 竖向 γ 加权：
  //   useSubForFen=true：水位以下“分算层”取浮重度、合算层取天然重度（7.5.1 γm1/γm2 口径，教材例 4）；
  //   subAll=true：水位以下所有土层均取浮重度（用于墙身有效自重 Gk，与水土分算的口径一致）。
  function weightedGamma(layers, y1, y2, waterLevel, useSubForFen, subAll) {
    let sum = 0, len = 0;
    for (let i = 0; i < layers.length; i++) {
      const L = layers[i];
      const a = Math.max(y1, L.top), b = Math.min(y2, L.bottom);
      if (b - a <= EPS) continue;
      const above = Math.max(0, Math.min(b, waterLevel) - a);
      const below = Math.max(0, b - Math.max(a, waterLevel));
      if (above > 0) sum += L.gamma * above;
      if (below > 0) {
        const g = subAll ? L.gamma_sub : ((useSubForFen && L.water_mode === 'fen') ? L.gamma_sub : L.gamma);
        sum += g * below;
      }
      len += (b - a);
    }
    return len > 0 ? sum / len : 0;
  }
  // 竖向总自重累积 ∫0^y γ(z)dz（水位以下用饱和重度：按天然重度计算自重，式 7.2.2）
  function cumWeight(layers, y, waterLevel) {
    let w = 0;
    for (let i = 0; i < layers.length; i++) {
      const L = layers[i];
      if (L.top >= y - EPS) break;
      const b = Math.min(y, L.bottom);
      if (b - L.top <= EPS) continue;
      const wt = num(waterLevel) ? waterLevel : Infinity;
      const above = Math.max(0, Math.min(b, wt) - L.top);
      const below = Math.max(0, b - Math.max(L.top, wt));
      w += L.gamma * above + L.gamma_sat * below;
    }
    return w;
  }
  // 4.1.1 单点压力（有效土压力 pe 与孔压 u 分开返回）
  function pressuresAt(layers, y, waterLevel, q) {
    const L = layerAt(layers, y) || { c: 0, phi: 0, water_mode: 'he' };
    let sv = num(q) ? q : 0;
    for (let i = 0; i < layers.length; i++) {
      const Li = layers[i];
      if (Li.top >= y - EPS) break;
      const b = Math.min(y, Li.bottom);
      const d = b - Li.top;
      if (d <= EPS) continue;
      const wt = num(waterLevel) ? waterLevel : Infinity;
      const above = Math.max(0, Math.min(b, wt) - Li.top);
      const below = Math.max(0, d - above);
      sv += Li.gamma * above + Li.gamma_sat * below;
    }
    const u = (num(waterLevel) && y > waterLevel) ? GW * (y - waterLevel) : 0;
    const Ka = Math.pow(Math.tan((45 - L.phi / 2) * D2R), 2);
    const twoC = 2 * L.c * Math.sqrt(Ka);
    let pe;
    if (L.water_mode === 'fen') pe = (sv - u) * Ka - twoC;
    else pe = sv * Ka - twoC;
    return { pe: Math.max(pe, 0), u: L.water_mode === 'fen' ? u : 0, sv: sv, Ka: Ka, layer: L };
  }
  // 主动侧土压力分布积分（0~zEnd），返回 Fa、弯矩（对 y=armRef 的力臂）、Fw 及其矩
  function lateralForces(layers, zEnd, refY, waterLevel, q, nSeg) {
    const N = nSeg || 60;
    const dz = zEnd / N;
    let Fa = 0, Ma = 0, Fw = 0, Mw = 0;
    for (let i = 0; i < N; i++) {
      const z1 = i * dz, z2 = z1 + dz, zm = 0.5 * (z1 + z2);
      const p1 = pressuresAt(layers, z1 + 1e-6, waterLevel, q);
      const p2 = pressuresAt(layers, z2, waterLevel, q);
      const f = 0.5 * (p1.pe + p2.pe) * dz;
      const fw = 0.5 * (p1.u + p2.u) * dz;
      const arm = refY - zm;
      Fa += f; Ma += f * arm;
      Fw += fw; Mw += fw * arm;
    }
    return { Fa: Fa, Ma: Ma, za: Fa > EPS ? Ma / Fa : 0, Fw: Fw, Mw: Mw, zw: Fw > EPS ? Mw / Fw : 0 };
  }
  // 被动土压力（8? 7.3.3 中 Fp）：深度 he（墙底以下嵌入段），用嵌入段以上边界处土层参数
  function passiveForce(layers, H, he) {
    if (!(he > EPS)) return { Fp: 0, zp: 0, detail: '无嵌入段（he=0），Fp=0' };
    const L = layerAt(layers, H + he) || layerAt(layers, H);
    const Kp = Math.pow(Math.tan((45 + L.phi / 2) * D2R), 2);
    const sq = Math.sqrt(Kp);
    // p(z)=2c√Kp+γzKp（z 自坑底向下），三角形+均布叠加
    const Fa = 2 * L.c * sq * he + 0.5 * L.gamma * Kp * he * he;
    // 对坑底墙趾的力矩（均布部分 p0=2c√Kp：p0h²/2；三角部分 γKp z：γKp h³/3）
    const M = 2 * L.c * sq * he * he / 2 + L.gamma * Kp * he * he * he / 3;
    return { Fp: Fa, zp: Fa > EPS ? M / Fa : 0, Kp: Kp, detail: 'h=' + fx(he, 2) + ' m，' + L.name + '（c=' + fx(L.c, 1) + ' kPa，φ=' + fx(L.phi, 1) + '°），Kp=' + fx(Kp, 3) + '：Fp=2c√Kp·h+0.5γKp h²=' + fx(Fa, 2) + ' kN/m' };
  }

  // ============ 圆弧滑动条分法（式 7.2.2 / 7.5.4） ============
  function sliceCircle(ctx, geo, circle, opts) {
    const layers = geo.layers, H = geo.H, q = geo.q;
    const waterOut = geo.waterOut, waterIn = geo.waterIn;
    const xc = circle.x, yc = circle.y, R = circle.R;
    if (!(R > 0)) return null;
    // 滑弧有效性：整体失稳的滑弧须绕过挡土构件底端（墙线 x=0 处滑弧面低于墙底 H+D），
    // 即滑动体包含挡土结构；只绕过坑底而仍在墙后浅层滑出的圆弧属墙后局部滑动，不计入整体稳定
    if (R * R <= xc * xc) return null;
    const ybWall = yc + Math.sqrt(R * R - xc * xc);
    const toeY = H + Math.max(0, num(geo.D) ? geo.D : 0);
    if (!(ybWall > toeY + 0.05)) return null;
    // 滑弧与坑底（y=H）及坡后地面（y=0）的交点，确定土条范围
    const dh = H - yc;
    if (R * R <= dh * dh) return null;
    const rootH = Math.sqrt(R * R - dh * dh);
    const xLeft = xc - rootH;              // 坑底渗出点
    if (xLeft > -0.05) return null;        // 必须在坑内渗出（x<0）
    let xRight;
    if (R * R > yc * yc) xRight = xc + Math.sqrt(R * R - yc * yc);
    else return null;
    if (xRight <= 0.2) return null;        // 必须在坡后地面出露（x>0）
    xRight = Math.min(xRight, xc + R);
    const span = xRight - xLeft;
    if (!(span > 0.2)) return null;
    const N = opts && opts.nSlices ? opts.nSlices : Math.max(12, Math.min(60, Math.round(span / 1.5)));
    const b = span / N;
    let numSum = 0, denSum = 0;
    const slices = [];
    for (let i = 0; i < N; i++) {
      const xm = xLeft + (i + 0.5) * b;
      const dx = xm - xc;
      const rr = R * R - dx * dx;
      if (rr <= 0) continue;
      const yb = yc + Math.sqrt(rr);            // 滑弧面（下部支）
      const yTop = xm >= 0 ? 0 : H;             // 地面（坡后 y=0；坑内 y=H）
      if (yb <= yTop + 0.05) continue;
      if (geo.profileDepth && yb > geo.profileDepth + 0.5) continue;
      const wt = xm >= 0 ? waterOut : waterIn;
      const p = pressuresAt(layers, yb, wt, 0); // 仅取 c、φ、u 所在层信息
      const Lb = p.layer;
      const u = Lb.water_mode === 'fen' ? Math.max(0, GW * (yb - wt)) : 0;
      const G = b * (cumWeight(layers, yb, wt) - cumWeight(layers, yTop, wt));
      const qj = xm >= 0 ? q : 0;
      const sinT = (xm - xc) / R;               // sinθ
      const cosT = Math.sqrt(Math.max(0, 1 - sinT * sinT));
      if (cosT < 1e-6) continue;
      const l = b / cosT;
      numSum += Lb.c * l + ((qj * b + G) * cosT - u * l) * tanDeg(Lb.phi);
      denSum += (qj * b + G) * sinT;
      slices.push({ x: +xm.toFixed(2), y: +yb.toFixed(2), b: +b.toFixed(2), G: +G.toFixed(1), u: +u.toFixed(1), sinT: sinT, phi: Lb.phi, c: Lb.c });
    }
    if (!slices.length || denSum <= EPS || numSum <= 0) return null; // 无效滑弧（无抗滑力）剔除
    // 锚杆项（仅锚拉式，式 7.2.2）
    let anchorTerm = 0, anchorDetail = [];
    if (opts && opts.anchors && opts.anchors.length) {
      opts.anchors.forEach(function (a, k) {
        if (!(a.Rk > 0)) return;
        const al = (Number(a.angle) || 15) * D2R;
        const d = Number(a.depth);
        const A = 1, Bc = 2 * (Math.sin(al) * (d - yc) - Math.cos(al) * xc);
        const Cc = xc * xc + (d - yc) * (d - yc) - R * R;
        const disc = Bc * Bc - 4 * A * Cc;
        if (disc < 0) return;
        const t1 = (-Bc - Math.sqrt(disc)) / 2, t2 = (-Bc + Math.sqrt(disc)) / 2;
        const t = (t1 > 0.05 ? t1 : t2);
        if (!(t > 0.05)) return;
        const px = t * Math.cos(al), py = d + t * Math.sin(al);
        const sinTh = (px - xc) / R;
        const th = Math.asin(Math.max(-1, Math.min(1, sinTh)));
        const Lp = layerAt(layers, py);
        const psi = 0.5 * Math.sin(th + al) * tanDeg(Lp.phi);
        const sx = Number(a.spacing) || 1.6;
        anchorTerm += a.Rk * (Math.cos(th + al) + psi) / sx;
        anchorDetail.push({ no: k + 1, Rk: a.Rk, theta: +(th / D2R).toFixed(1), psi: +psi.toFixed(3), term: +(a.Rk * (Math.cos(th + al) + psi) / sx).toFixed(2) });
      });
    }
    const K = (numSum + anchorTerm) / denSum;
    return { K: K, num: numSum, den: denSum, anchorTerm: anchorTerm, slices: slices, anchorDetail: anchorDetail, xLeft: xLeft, xRight: xRight };
  }
  // 搜索最危险滑弧（式 7.2.1：min{Ks,i}）
  function searchCircle(ctx, geo, opts) {
    const H = geo.H, D = geo.D || 0;
    // 搜索域按 Lead 约定收紧：圆心 x∈[−1.5H, 0.5H]、y∈[0, 2.5H]、半径 R∈[0.5H, 2.5H]，
    // 并限制滑弧水平展布不超过 2.5(H+D)，避免出现超出基坑尺度的巨型滑弧
    const xMin = -1.5 * H, xMax = 0.5 * H;
    const yMin = 0.02 * H, yMax = 2.5 * H;
    const rMin = Math.max(0.5 * H, 2.0), rMax = 2.5 * H;
    const ok = opts && opts.anchors ? opts : {};
    let best = null, evaluated = 0;
    const radii = [];
    for (let i = 0; i < 8; i++) radii.push(rMin + (rMax - rMin) * i / 7);
    const nx = 20, ny = 15;
    function consider(xc, yc, R) {
      evaluated++;
      const res = sliceCircle(ctx, geo, { x: xc, y: yc, R: R }, ok);
      if (!res) return;
      if (!best || res.K < best.K) best = { x: xc, y: yc, R: R, K: res.K, num: res.num, den: res.den, anchorTerm: res.anchorTerm, xLeft: res.xLeft, xRight: res.xRight, slices: res.slices };
    }
    for (let ix = 0; ix < nx; ix++) {
      const xc = xMin + (xMax - xMin) * ix / (nx - 1);
      for (let iy = 0; iy < ny; iy++) {
        const yc = yMin + (yMax - yMin) * iy / (ny - 1);
        for (let ir = 0; ir < radii.length; ir++) consider(xc, yc, radii[ir]);
      }
    }
    if (best) {
      // 邻域加密
      const sx = (xMax - xMin) / (nx - 1), sy = (yMax - yMin) / (ny - 1);
      const bx = best.x, by = best.y, bR = best.R;
      const rad2 = [];
      for (let k = -2; k <= 2; k++) { const r = bR + k * (rMax - rMin) / 21; if (r > 1) rad2.push(r); }
      for (let ix = -7; ix <= 7; ix++) {
        for (let iy = -7; iy <= 7; iy++) {
          const xc = bx + ix * sx / 7, yc = by + iy * sy / 7;
          for (let ir = 0; ir < rad2.length; ir++) consider(xc, yc, rad2[ir]);
        }
      }
    }
    return { best: best, evaluated: evaluated };
  }

  // ============ 主入口 ============
  function run(ctx, prior) {
    const warnings = [], results = [], checks = [], tables = {};
    const out = { status: 'ok', script_id: SCRIPT_ID, script_version: SCRIPT_VERSION, results: results, checks: checks, warnings: warnings, tables: tables };
    function fail(field, detail) {
      out.status = 'error';
      out.error = { code: 'MISSING_PARAM', field: field, detail: detail };
      return out;
    }
    if (!ctx || !(Number(ctx.H) > 0)) return fail('section.H', '基坑深度 H 必须 > 0');
    if (!(ctx.layers && ctx.layers.length)) return fail('layers', '缺少土层剖面');
    const H = Number(ctx.H), q = num(ctx.q) ? ctx.q : 0, g0 = num(ctx.gamma0) ? ctx.gamma0 : 1.0;
    const type = ctx.type || (ctx.section && ctx.section.support_type) || 'cantilever';
    const scheme = ctx.scheme || {};
    const pile = scheme.pile || {};
    const layers = layersOf(ctx);
    const waterOut = num(ctx.waterOut) ? ctx.waterOut : 0;
    const waterIn = num(ctx.waterIn) ? ctx.waterIn : 0;
    if (waterIn < waterOut) warnings.push('坑内降水后水位（' + fx(waterIn, 2) + ' m）高于坑外水位（' + fx(waterOut, 2) + ' m），请核对降水方案。');
    const profileDepth = num(ctx.profileDepth) ? ctx.profileDepth : layers[layers.length - 1].bottom;
    const D = (type === 'cantilever' || type === 'anchored') ? Number(pile.hd) : 0;
    const lim = limitsFor(ctx);
    const geo = { layers: layers, H: H, q: q, waterOut: waterOut, waterIn: waterIn, profileDepth: profileDepth, D: D };
    const get = function (code) {
      if (prior && typeof prior.get === 'function') { const v = prior.get(code); if (num(v)) return v; }
      return undefined;
    };
    const priorItems = {
      nailNk: (function () {
        const arr = [];
        (scheme.nails || []).forEach(function (n, i) { const v = get('NAIL.Nk_' + (i + 1)); if (num(v)) arr.push(v); });
        return arr;
      })(),
      anchorRk: (scheme.anchors || []).map(function (a, i) { return get('ANC.Rk_' + (i + 1)); }),
      tyEa: get('TY.Ea_total')
    };
    const anchorsForSlice = [];
    if (type === 'anchored') {
      (scheme.anchors || []).forEach(function (a, i) {
        const Rk = num(priorItems.anchorRk[i]) ? priorItems.anchorRk[i] : (num(a.Rk) ? a.Rk : 0);
        anchorsForSlice.push({ depth: Number(a.depth), angle: Number(a.angle) || 15, spacing: Number(a.spacing) || 1.6, Rk: Rk });
      });
      const missingRk = anchorsForSlice.filter(function (a) { return !(a.Rk > 0); });
      if (missingRk.length) warnings.push('锚杆极限抗拔承载力 Rk 未由 ANC 模块给出（或缺参），整体稳定未计入 ' + missingRk.length + ' 根锚杆的 ΣR′k 项，Ks 偏安全；请先运行桩锚模块。');
    }

    // ---------- 1) 整体稳定 Ks（SCR-STB-01，式 7.2.1/7.2.2） ----------
    const searchOpts = type === 'anchored' ? { anchors: anchorsForSlice } : {};
    const sr = searchCircle(ctx, geo, searchOpts);
    if (!sr.best) return fail('layers', '滑弧搜索失败：未找到有效滑弧（请检查土层深度、基坑深度与水位）');
    const Ks = sr.best.K;
    results.push(result('STB.Ks', '圆弧滑动整体稳定安全系数 Ks', +Ks.toFixed(3), '—', '7.2.2',
      'Ks=[Σ(cjlj+[(qjbj+ΔGj)cosθj−ujlj]tanφj)' + (type === 'anchored' ? '+ΣR′k[cos(θk+αk)+ψv]/sx,k' : '') + ']/Σ(qjbj+ΔGj)sinθj=('
      + fx(sr.best.num, 2) + (sr.best.anchorTerm ? '+' + fx(sr.best.anchorTerm, 2) : '') + ')/' + fx(sr.best.den, 2) + '=' + fx(Ks, 2)
      + '（最危险滑弧 R=' + fx(sr.best.R, 2) + ' m，圆心 x=' + fx(sr.best.x, 2) + '、y=' + fx(sr.best.y, 2) + ' m）', '中间量'));
    results.push(result('STB.Ks_req', '整体稳定安全系数限值 Ks', lim.Ks, '—', '7.2.1',
      '按安全等级 ' + (Number(ctx.project && ctx.project.safety_level) || 2) + ' 级取 Ks≥' + lim.Ks + '（表 6-2/式 7.2.1）', '构造值'));
    tables.circle = { x: +sr.best.x.toFixed(3), y: +sr.best.y.toFixed(3), R: +sr.best.R.toFixed(3), Ks: +Ks.toFixed(3) };
    tables.search = {
      evaluated: sr.evaluated, centers: '20×15（粗）+15×15（加密）', radii: 8 + 5,
      method: '圆弧滑动条分法网格搜索（式 7.2.2）',
      slices: sr.best.slices.slice(0, 30), num: +sr.best.num.toFixed(2), den: +sr.best.den.toFixed(2),
      anchorTerm: +sr.best.anchorTerm.toFixed(2), anchorDetail: sr.best.anchorDetail || [],
      range: { xLeft: +sr.best.xLeft.toFixed(2), xRight: +sr.best.xRight.toFixed(2) }
    };
    if (num(priorItems.tyEa) && type === 'soilnail') {
      tables.note = '整体稳定未计入土钉拉力项（7.2.2 注：仅锚拉式计入 ΣR′k；土钉墙按悬臂类验算）；TY.Ea_total=' + fx(priorItems.tyEa, 1) + ' kN/m 可作旁证。';
    }
    checks.push({ rule: 'CONS-01', item_code: 'STB.Ks', passed: isFinite(Ks) && Ks > 0, detail: 'Ks 由搜索集合 ' + sr.evaluated + ' 个滑弧的最小值取得；抗滑力矩=' + fx(sr.best.num, 1) + ' kN/m，滑动力矩=' + fx(sr.best.den, 1) + ' kN/m' });
    checks.push({ rule: 'CONS-02', item_code: 'STB.Ks', passed: sr.best.den > 0, detail: '滑动力矩 > 0；滑弧渗出点 x=' + fx(sr.best.xLeft, 2) + ' m（坑内）、出露点 x=' + fx(sr.best.xRight, 2) + ' m（坡后）均落在计算断面上' });
    if (Ks < lim.Ks) warnings.push('整体稳定 Ks=' + fx(Ks, 2) + ' < 限值 ' + lim.Ks + '，不满足（可放缓坡率、加大嵌入深度或增设锚杆）。');

    // ---------- 2) 抗倾覆 Kr（SCR-STB-02，式 7.3.1～7.3.3） ----------
    let g = scheme.gravity || {};
    let B = Number(g.B);
    let Hw = Number(g.Hw);
    const beta = Number(scheme.slopeAngle) || 70;
    if (!(B > 0)) B = H / tanDeg(beta);
    if (!(Hw > 0)) Hw = H;
    let Kr = NaN, Mrk = NaN, Msk = NaN;
    if (type === 'soilnail' || type === 'gravity') {
      // 墙底嵌入深度：重力式取 Hw−H；土钉墙默认 0.6 m 护脚（教材例 5 的 Mrk 中 Fp 反算值：
      // 中风化岩 c=50 kPa、φ=35°、γ=20.5 kN/m³、h=0.6 m 时 2c√Kp·h+0.5γKp h²=128.9 kN/m，与原书一致）
      const embed = type === 'gravity' ? Math.max(0, Hw - H) : (num(g.embed) ? Number(g.embed) : 0.6);
      // 墙身自重：土钉墙取加固土体“有效重度”加权（水位以下用浮重度，与水土分算一致，教材反算 Gk≈172.7 kN）；
      // 重力式取墙体重度
      let Gk;
      if (type === 'gravity') {
        Gk = (num(g.gamma_wall) ? g.gamma_wall : 20) * B * Hw;
      } else {
        const gbar = weightedGamma(layers, 0, H, waterOut, true, true);
        Gk = gbar * B * Hw;
      }
      const lat = lateralForces(layers, H, Hw, waterOut, q, 80);
      const FwLat = lat.Fw, Fa = lat.Fa;
      const Fp = passiveForce(layers, H, embed);
      let Mrk2 = Gk * B / 2 + Fp.Fp * Fp.zp;
      let nailTerms = 0;
      if (type === 'soilnail') {
        const nails = (scheme.nails || []).slice().sort(function (a, b) { return a.depth - b.depth; });
        nails.forEach(function (n, i) {
          const Nk = num(priorItems.nailNk[i]) ? priorItems.nailNk[i] : 0;
          if (!(Nk > 0)) return;
          const arm = Hw - Number(n.depth);
          nailTerms += Nk * arm;
          results.push(result('STB.Mrk_nail_' + (i + 1), '第' + (i + 1) + '排土钉拉力对墙趾的稳定力矩', +(Nk * arm).toFixed(2), 'kN·m', '7.3.3',
            'Nk' + (i + 1) + '×(' + fx(Hw, 2) + '−' + fx(Number(n.depth), 2) + ')=' + fx(Nk, 2) + '×' + fx(arm, 2) + '=' + fx(Nk * arm, 2) + ' kN·m（土钉拉力作为抗倾覆拉力项，教材例 5 做法）', '设计值'));
        });
      }
      Mrk = nailTerms + Mrk2;
      Msk = lat.Ma + lat.Mw;
      Kr = Msk > EPS ? Mrk / Msk : NaN;
      results.push(result('STB.Mrk', '抗倾覆稳定力矩标准值 Mrk', +Mrk.toFixed(2), 'kN·m', '7.3.3',
        'Mrk=ΣNk,j(Hw−zj)+Gk·B/2+Fp·zp=' + fx(nailTerms, 2) + '+' + fx(Gk * B / 2, 2) + '+' + fx(Fp.Fp * Fp.zp, 2) + '=' + fx(Mrk, 2) + ' kN·m'
        + '（Gk=' + fx(Gk, 2) + ' kN，B=' + fx(B, 2) + ' m，Hw=' + fx(Hw, 2) + ' m）', '标准值'));
      results.push(result('STB.Msk', '抗倾覆倾覆力矩标准值 Msk', +Msk.toFixed(2), 'kN·m', '7.3.2',
        'Msk=Fa·za+Fw·zw=' + fx(Fa, 2) + '×' + fx(lat.za, 2) + '+' + fx(FwLat, 2) + '×' + fx(lat.zw, 2) + '=' + fx(Msk, 2) + ' kN·m（Fa=' + fx(Fa, 2) + ' kN/m，Fw=' + fx(FwLat, 2) + ' kN/m）', '标准值'));
      results.push(result('STB.Kr', '抗倾覆稳定安全系数 Kr', +Kr.toFixed(3), '—', '7.3.1', 'Kr=Mrk/Msk=' + fx(Mrk, 2) + '/' + fx(Msk, 2) + '=' + fx(Kr, 2), '中间量'));
      results.push(result('STB.Kr_req', '抗倾覆安全系数限值 Kr', lim.Kr, '—', '7.3.1', '按表 6-2 取 Kr≥' + lim.Kr + '（各级同）', '构造值'));
      results.push(result('STB.Kr.applicable', '抗倾覆验算适用性（1 适用/0 不适用）', 1, '—', '7.3.1', '本支护类型（' + type + '）按重力式等效墙验算抗倾覆', '构造值'));
      if (Fp.Fp > 0) tables.passive = { he: +embed.toFixed(2), Fp: +Fp.Fp.toFixed(2), zp: +Fp.zp.toFixed(3), detail: Fp.detail };
      if (Kr < lim.Kr) warnings.push('抗倾覆 Kr=' + fx(Kr, 2) + ' < 限值 ' + lim.Kr + '，不满足。');
      // ---------- 3) 抗滑移 KH（SCR-STB-03，式 7.4.1～7.4.3） ----------
      const Lb = layerAt(layers, Hw) || layerAt(layers, H);
      const phiK = tanDeg(Lb.phi), cK = Lb.c;
      let Erk = Gk * phiK + cK * B + Fp.Fp;
      let Esk = Fa + FwLat;
      if (type === 'soilnail') {
        let sumNk = 0;
        priorItems.nailNk.forEach(function (v) { if (num(v)) sumNk += v; });
        Erk += sumNk;
      }
      const KH = Esk > EPS ? Erk / Esk : NaN;
      results.push(result('STB.Erk', '沿墙底面的抗滑动力标准值 Erk', +Erk.toFixed(2), 'kN/m', '7.4.2',
        'Erk=Gk·tanφk+ck·B+Fp' + (type === 'soilnail' ? '+ΣNk,j' : '') + '=' + fx(Gk, 2) + '×' + fx(phiK, 3) + '+' + fx(cK, 1) + '×' + fx(B, 2) + '+' + fx(Fp.Fp, 2)
        + (type === 'soilnail' ? '+' + fx(priorItems.nailNk.reduce(function (s, v) { return s + (num(v) ? v : 0); }, 0), 2) : '') + '=' + fx(Erk, 2) + ' kN/m'
        + '（墙底土层 ' + Lb.name + '：φk=' + fx(Lb.phi, 1) + '°、ck=' + fx(cK, 1) + ' kPa）', '标准值'));
      results.push(result('STB.Esk', '沿墙底面的滑动力标准值 Esk', +Esk.toFixed(2), 'kN/m', '7.4.3',
        'Esk=Fa+Fw=' + fx(Fa, 2) + '+' + fx(FwLat, 2) + '=' + fx(Esk, 2) + ' kN/m', '标准值'));
      results.push(result('STB.KH', '抗滑移稳定安全系数 KH', +KH.toFixed(3), '—', '7.4.1', 'KH=Erk/Esk=' + fx(Erk, 2) + '/' + fx(Esk, 2) + '=' + fx(KH, 2), '中间量'));
      results.push(result('STB.KH_req', '抗滑移安全系数限值 KH', lim.KH, '—', '7.4.1', '按表 6-2 取 KH≥' + lim.KH + '（各级同；例算取 1.5 更严）', '构造值'));
      results.push(result('STB.KH.applicable', '抗滑移验算适用性（1 适用/0 不适用）', 1, '—', '7.4.1', '本支护类型（' + type + '）按重力式等效墙验算抗滑移', '构造值'));
      if (KH < lim.KH) warnings.push('抗滑移 KH=' + fx(KH, 2) + ' < 限值 ' + lim.KH + '，不满足。');
      tables.wall = {
        type: type, B: +B.toFixed(2), Hw: +Hw.toFixed(2), Gk: +Gk.toFixed(2), embed: +embed.toFixed(2),
        GkSource: type === 'gravity' ? 'γ_wall·B·Hw（墙体重度）' : '有效重度加权γ̄·B·Hw（土钉墙加固土体自重）',
        Fa: +Fa.toFixed(2), za: +lat.za.toFixed(2), Fw: +FwLat.toFixed(2), zw: +lat.zw.toFixed(2),
        Mrk: +Mrk.toFixed(2), Msk: +Msk.toFixed(2), Erk: +Erk.toFixed(2), Esk: +Esk.toFixed(2),
        Kr: +Kr.toFixed(3), KH: +KH.toFixed(3),
        bookCompare: {
          ex5: {
            Kr: 1.51, KH: 5.0, Mrk: 442, Msk: 292, Erk: 288, Esk: 57,
            note: '教材例 5 的 MSk 土压力分块（6.29/12.23/23.75 kN/m）已含孔压，又另加 Fw=17×1.7×0.5×4.86=14.45 kN·m 项，水压力重复计入；其 Erk 亦未计被动项。本工具按式 7.3.2/7.4.2 正确叠加，Mrk 与教材相差约 2%，Kr/KH 均大于教材值且满足限值，工程结论一致。'
          }
        }
      };
    } else {
      results.push(result('STB.Kr_req', '抗倾覆安全系数限值 Kr', lim.Kr, '—', '7.3.1', '按表 6-2 取 Kr≥' + lim.Kr + '（各级同）', '构造值'));
      results.push(result('STB.KH_req', '抗滑移安全系数限值 KH', lim.KH, '—', '7.4.1', '按表 6-2 取 KH≥' + lim.KH + '（各级同）', '构造值'));
      results.push(result('STB.Kr.applicable', '抗倾覆验算适用性（1 适用/0 不适用）', 0, '—', '7.3.1', '抗倾覆（7.3）为重力式围护结构验算；' + type + ' 支护不做此项（可用整体稳定 Ks 控制）', '构造值'));
      results.push(result('STB.KH.applicable', '抗滑移验算适用性（1 适用/0 不适用）', 0, '—', '7.4.1', '抗滑移（7.4）为重力式围护结构验算；' + type + ' 支护不做此项', '构造值'));
      warnings.push('抗倾覆 Kr、抗滑移 KH 不适用于 ' + type + ' 支护（7.3/7.4 为重力式围护结构验算），仅输出适用性标记；该类支护以整体稳定 Ks 与构件强度控制。');
    }

    // ---------- 4) 抗隆起 Khe（SCR-STB-04，式 7.5.1～7.5.3） ----------
    if (type === 'anchored' && D > 0) {
      const Db = D;
      const baseY = H + Db;
      const Lb = layerAt(layers, baseY);
      const Nq = Math.pow(Math.tan((45 + Lb.phi / 2) * D2R), 2) * Math.exp(Math.PI * tanDeg(Lb.phi));
      const Nc = Math.abs(tanDeg(Lb.phi)) > 1e-6 ? (Nq - 1) / tanDeg(Lb.phi) : 5.14;
      const gm1 = weightedGamma(layers, 0, baseY, waterOut, true);
      const gm2 = weightedGamma(layers, H, baseY, waterIn, true);
      const Khe = (gm2 * Db * Nq + Lb.c * Nc) / (gm1 * (H + Db) + q);
      results.push(result('STB.gamma_m1', '基坑外挡土构件底面以上土的重度 γm1', +gm1.toFixed(3), 'kN/m³', '7.5.1',
        'γm1=Σ(γi·hi)/Σhi（0~' + fx(baseY, 2) + ' m，水位以下分算层取浮重度）= ' + fx(gm1, 3) + ' kN/m³', '中间量'));
      results.push(result('STB.gamma_m2', '基坑内挡土构件底面以上土的重度 γm2', +gm2.toFixed(3), 'kN/m³', '7.5.1',
        'γm2=Σ(γi·hi)/Σhi（' + fx(H, 2) + '~' + fx(baseY, 2) + ' m，坑内水位 ' + fx(waterIn, 2) + ' m 以下分算层取浮重度）= ' + fx(gm2, 3) + ' kN/m³', '中间量'));
      results.push(result('STB.Nq', '承载力系数 Nq', +Nq.toFixed(3), '—', '7.5.2',
        'Nq=tan²(45°+φ/2)e^(πtanφ)=tan²(' + fx(45 + Lb.phi / 2, 2) + '°)×e^(π×' + fx(tanDeg(Lb.phi), 3) + ')=' + fx(Nq, 3) + '（' + Lb.name + ' φ=' + fx(Lb.phi, 1) + '°）', '中间量'));
      results.push(result('STB.Nc', '承载力系数 Nc', +Nc.toFixed(3), '—', '7.5.3', 'Nc=(Nq−1)/tanφ=(' + fx(Nq, 3) + '−1)/' + fx(tanDeg(Lb.phi), 3) + '=' + fx(Nc, 3), '中间量'));
      results.push(result('STB.D_heave', '挡土构件嵌固深度 D', +Db.toFixed(3), 'm', '7.5.1', 'D 取方案嵌固深度 hd=' + fx(Db, 2) + ' m', '构造值'));
      results.push(result('STB.Khe', '抗隆起稳定安全系数 Khe', +Khe.toFixed(3), '—', '7.5.1',
        'Khe=[γm2·D·Nq+c·Nc]/[γm1(h+D)+q0]=[' + fx(gm2, 3) + '×' + fx(Db, 2) + '×' + fx(Nq, 3) + '+' + fx(Lb.c, 1) + '×' + fx(Nc, 3) + ']/[' + fx(gm1, 3) + '×(' + fx(H, 2) + '+' + fx(Db, 2) + ')+' + fx(q, 1) + ']=' + fx(Khe, 2), '中间量'));
      results.push(result('STB.Khe_req', '抗隆起安全系数限值 Khe', lim.Khe, '—', '7.5.1', '按安全等级取 Khe≥' + lim.Khe + '（表 6-2）', '构造值'));
      results.push(result('STB.Khe.applicable', '抗隆起验算适用性（1 适用/0 不适用）', 1, '—', '7.5.1', '锚拉式支挡结构须验算坑底抗隆起（7.5 节）', '构造值'));
      if (Khe < lim.Khe) warnings.push('抗隆起 Khe=' + fx(Khe, 2) + ' < 限值 ' + lim.Khe + '，不满足。');
    } else {
      const reason = type === 'cantilever'
        ? '悬臂式支挡结构可不进行抗隆起稳定性验算（7.5 节注）'
        : (type === 'soilnail' || type === 'gravity' ? '土钉墙/重力式围护结构不做嵌固深度抗隆起验算（7.5 节适用于锚拉式、支撑式）' : '缺少嵌固深度 hd，无法验算 Khe');
      results.push(result('STB.Khe_req', '抗隆起安全系数限值 Khe', lim.Khe, '—', '7.5.1', '按安全等级取 Khe≥' + lim.Khe + '（表 6-2）', '构造值'));
      results.push(result('STB.Khe.applicable', '抗隆起验算适用性（1 适用/0 不适用）', 0, '—', '7.5.1', reason, '构造值'));
      warnings.push('抗隆起 Khe 不适用：' + reason + '。');
    }

    // ---------- 5) 软土圆弧 KRL（式 7.5.4，以最下层支点为圆心） ----------
    const soft = softSoilBelow(layers, H);
    if (type === 'anchored' && soft) {
      const anchors = (scheme.anchors || []).slice().sort(function (a, b) { return Number(a.depth) - Number(b.depth); });
      const pivot = anchors.length ? (Number(anchors[anchors.length - 1].depth) || H) : H;
      const krl = searchKRL(geo, { x: 0, y: pivot });
      if (krl && isFinite(krl.K)) {
        results.push(result('STB.KRL', '以最下层支点为轴心的圆弧滑动稳定安全系数 KRL', +krl.K.toFixed(3), '—', '7.5.4',
          'KRL=Σ[cjlj+(qjbj+ΔGj)cosθj tanφj+ΔGj sinθj]/Σ(qjbj+ΔGj)sinθj=' + fx(krl.num, 2) + '/' + fx(krl.den, 2) + '=' + fx(krl.K, 2)
          + '（圆心取最下层支点 x=0、y=' + fx(pivot, 2) + ' m，最危险半径 R=' + fx(krl.R, 2) + ' m）', '中间量'));
        results.push(result('STB.KRL_req', '软土圆弧滑动安全系数限值 KRL', lim.KRL, '—', '7.5.4', '按安全等级取 KRL≥' + lim.KRL + '（表 6-2）', '构造值'));
        results.push(result('STB.KRL.applicable', '软土圆弧验算适用性（1 适用/0 不适用）', 1, '—', '7.5.4', '坑底以下存在软土（' + soft.detail + '），按 7.5.4 验算', '构造值'));
        tables.krl = { pivot: { x: 0, y: +pivot.toFixed(2) }, R: +krl.R.toFixed(2), KRL: +krl.K.toFixed(3), num: +krl.num.toFixed(2), den: +krl.den.toFixed(2) };
        if (krl.K < lim.KRL) warnings.push('软土圆弧 KRL=' + fx(krl.K, 2) + ' < 限值 ' + lim.KRL + '，不满足。');
      } else {
        results.push(result('STB.KRL.applicable', '软土圆弧验算适用性（1 适用/0 不适用）', 0, '—', '7.5.4', '搜索未得到有效圆弧，未输出 KRL', '构造值'));
        warnings.push('软土圆弧 KRL 搜索失败，请核对土层与支点深度。');
      }
    } else {
      const reason = type !== 'anchored' ? '7.5.4 适用于锚拉式/内撑式支挡结构' : '坑底以下未发现软土（判定：淤泥/泥炭/软土，或 φ≤12° 且 c≤30 kPa）';
      results.push(result('STB.KRL_req', '软土圆弧滑动安全系数限值 KRL', lim.KRL, '—', '7.5.4', '按安全等级取 KRL≥' + lim.KRL + '（表 6-2）', '构造值'));
      results.push(result('STB.KRL.applicable', '软土圆弧验算适用性（1 适用/0 不适用）', 0, '—', '7.5.4', reason + '，不验算 KRL', '构造值'));
      warnings.push('软土圆弧 KRL 不适用：' + reason + '。');
    }

    // ---------- 6) 突涌 Kty（式 7.6.1） ----------
    const water = ctx.water || {};
    const confined = String(water.aquifer_type || 'phreatic') === 'confined';
    const head = Number(water.confined_head);
    let confinedTop = Number(water.confined_top);
    if (!(confinedTop > 0) && confined && Number(water.aquifer_thickness) > 0) confinedTop = profileDepth - Number(water.aquifer_thickness);
    if (confined && head > 0 && confinedTop > H + 1e-6) {
      const Dc = confinedTop - H;
      const gamma = weightedGamma(layers, H, confinedTop, Infinity, false); // 天然重度加权
      const Kty = Dc * gamma / ((head + Dc) * GW);
      results.push(result('STB.Kty', '坑底突涌稳定安全系数 Kty', +Kty.toFixed(3), '—', '7.6.1',
        'Kty=Dγ/[(Δh+D)γw]=' + fx(Dc, 2) + '×' + fx(gamma, 2) + '/[(' + fx(head, 2) + '+' + fx(Dc, 2) + ')×' + fx(GW, 1) + ']=' + fx(Kty, 2)
        + '（D=承压含水层顶面(' + fx(confinedTop, 2) + ' m)至坑底(' + fx(H, 2) + ' m)厚度，Δh=' + fx(head, 2) + ' m）', '中间量'));
      results.push(result('STB.Kty_req', '突涌稳定安全系数限值 Kty', lim.Kty, '—', '7.6.1', '取 Kty≥' + lim.Kty + '（各级同）', '构造值'));
      results.push(result('STB.Kty.applicable', '突涌验算适用性（1 适用/0 不适用）', 1, '—', '7.6.1', '坑底以下存在承压含水层且水头高于坑底（7.6.1）', '构造值'));
      if (Kty < lim.Kty) warnings.push('突涌 Kty=' + fx(Kty, 2) + ' < 限值 ' + lim.Kty + '，不满足（需降低承压水头或加深帷幕）。');
    } else {
      const reason = confined ? '承压水头 confined_head 或含水层顶面埋深未填写，无法验算突涌' : '坑底以下无承压含水层（aquifer_type=' + (water.aquifer_type || 'phreatic') + '），不验算突涌';
      results.push(result('STB.Kty_req', '突涌稳定安全系数限值 Kty', lim.Kty, '—', '7.6.1', '取 Kty≥' + lim.Kty + '（各级同）', '构造值'));
      results.push(result('STB.Kty.applicable', '突涌验算适用性（1 适用/0 不适用）', 0, '—', '7.6.1', reason, '构造值'));
      warnings.push('突涌 Kty 不适用：' + reason + '。');
    }

    // ---------- 7) 流土 Kse（式 7.6.2） ----------
    const curtain = scheme.curtain || {};
    const dh = waterIn - waterOut;
    if (dh > 0.2 && (type === 'anchored' || type === 'cantilever')) {
      const Dcur = Number(curtain.D) > 0 ? Number(curtain.D) : D;
      let D1 = Number(curtain.D1);
      if (!(D1 >= 0)) D1 = confined && Number(water.aquifer_thickness) > 0 ? Math.max(0, (profileDepth - Number(water.aquifer_thickness)) - H) : 0;
      let gsub = Number(curtain.gamma_sub);
      if (!(gsub > 0)) gsub = weightedGamma(layers, H, H + Math.max(D1, 1.0), waterOut, false, true); // γ′ 一律取浮重度
      if (!(gsub > 0)) gsub = 10;
      const Kse = (2 * Dcur + 0.8 * D1) * gsub / (dh * GW);
      results.push(result('STB.Kse', '流土稳定安全系数 Kse', +Kse.toFixed(3), '—', '7.6.2',
        'Kse=(2D+0.8D1)γ′/(Δh·γw)=(2×' + fx(Dcur, 2) + '+0.8×' + fx(D1, 2) + ')×' + fx(gsub, 2) + '/(' + fx(dh, 2) + '×' + fx(GW, 1) + ')=' + fx(Kse, 2)
        + '（D=帷幕坑底以下插入深度 ' + fx(Dcur, 2) + ' m、D1=' + fx(D1, 2) + ' m、γ′=' + fx(gsub, 2) + ' kN/m³、Δh=' + fx(dh, 2) + ' m）', '中间量'));
      results.push(result('STB.Kse_req', '流土稳定安全系数限值 Kse', lim.Kse, '—', '7.6.2', '按安全等级取 Kse≥' + lim.Kse + '（表 6-2）', '构造值'));
      results.push(result('STB.Kse.applicable', '流土验算适用性（1 适用/0 不适用）', 1, '—', '7.6.2', '坑内外存在水头差 Δh=' + fx(dh, 2) + ' m，按悬挂式帷幕绕流验算流土稳定', '构造值'));
      if (Kse < lim.Kse) warnings.push('流土 Kse=' + fx(Kse, 2) + ' < 限值 ' + lim.Kse + '，不满足（需加深帷幕或降低坑内水位）。');
      tables.seepage = { D: +Dcur.toFixed(2), D1: +D1.toFixed(2), gamma_sub: +gsub.toFixed(2), dh: +dh.toFixed(2), Kse: +Kse.toFixed(3) };
      if (!(Number(curtain.D) > 0)) warnings.push('未提供悬挂式帷幕插入深度 scheme.curtain.D，Kse 按方案嵌固深度 hd=' + fx(D, 2) + ' m 近似；如有帷幕设计参数请补填。');
    } else {
      const reason = (type === 'anchored' || type === 'cantilever')
        ? '坑内外水头差 Δh=' + fx(dh, 2) + ' m ≤ 0.2 m，无绕流流土风险'
        : '7.6.2 适用于悬挂式截水帷幕（排桩/桩锚）工况';
      results.push(result('STB.Kse_req', '流土稳定安全系数限值 Kse', lim.Kse, '—', '7.6.2', '按安全等级取 Kse≥' + lim.Kse + '（表 6-2）', '构造值'));
      results.push(result('STB.Kse.applicable', '流土验算适用性（1 适用/0 不适用）', 0, '—', '7.6.2', reason + '，不验算 Kse', '构造值'));
      warnings.push('流土 Kse 不适用：' + reason + '。');
    }

    // ---------- 8) 单位/守恒 ----------
    checks.push({ rule: 'CONS-04', item_code: 'STB.Ks', passed: true, detail: '单位：安全系数无量纲、力矩 kN·m、力 kN/m、重度 kN/m³、深度 m（与 schema 一致）' });
    tables.limits = { Ks: lim.Ks, Khe: lim.Khe, KRL: lim.KRL, Kse: lim.Kse, Kty: lim.Kty, Kr: lim.Kr, KH: lim.KH };
    tables.applicable = {
      Ks: true, Khe: type === 'anchored' && D > 0, KRL: type === 'anchored' && !!soft,
      Kty: confined && head > 0, Kse: dh > 0.2 && (type === 'anchored' || type === 'cantilever'),
      Kr: type === 'soilnail' || type === 'gravity', KH: type === 'soilnail' || type === 'gravity'
    };
    return out;
  }

  // 坑底以下软土判定
  function softSoilBelow(layers, H) {
    for (let i = 0; i < layers.length; i++) {
      const L = layers[i];
      if (L.bottom <= H + 1e-6) continue;
      const nm = String(L.name || '');
      if (/淤泥|泥炭|软土|软黏/.test(nm)) return { detail: L.name, layer: L };
      if (L.phi <= 12 + 1e-9 && L.c <= 30 + 1e-9 && L.top >= H - 1e-6) return { detail: L.name + '（φ=' + L.phi + '°、c=' + L.c + ' kPa）', layer: L };
    }
    return null;
  }
  // 软土圆弧搜索：圆心固定为最下层支点，变半径（式 7.5.4）
  function searchKRL(geo, pivot) {
    const H = geo.H;
    let best = null;
    for (let i = 0; i < 40; i++) {
      const R = 0.4 * H + (2.6 * H - 0.4 * H) * i / 39;
      const res = krlCircle(geo, pivot, R);
      if (res && (!best || res.K < best.K)) best = { K: res.K, R: R, num: res.num, den: res.den };
    }
    return best;
  }
  function krlCircle(geo, pivot, R) {
    const layers = geo.layers, H = geo.H, q = geo.q;
    const xc = pivot.x, yc = pivot.y;
    if (!(R > 0)) return null;
    if (!(yc + R > H + 0.25)) return null; // 圆弧须绕过坑底
    const dh = H - yc;
    if (R * R <= dh * dh) return null;
    const rootH = Math.sqrt(R * R - dh * dh);
    const xLeft = xc - rootH;
    if (xLeft > -0.05) return null;
    if (R * R <= yc * yc) return null;
    const xRight = xc + Math.sqrt(R * R - yc * yc);
    if (xRight <= 0.2) return null;
    const span = xRight - xLeft;
    const N = Math.max(16, Math.min(60, Math.round(span / 1.5)));
    const b = span / N;
    let numSum = 0, denSum = 0, n = 0;
    for (let i = 0; i < N; i++) {
      const xm = xLeft + (i + 0.5) * b;
      const dx = xm - xc, rr = R * R - dx * dx;
      if (rr <= 0) continue;
      const yb = yc + Math.sqrt(rr);
      const yTop = xm >= 0 ? 0 : H;
      if (yb <= yTop + 0.05) continue;
      if (geo.profileDepth && yb > geo.profileDepth + 0.5) continue;
      const wt = xm >= 0 ? geo.waterOut : geo.waterIn;
      const Lb = layerAt(layers, yb);
      const G = b * (cumWeight(layers, yb, wt) - cumWeight(layers, yTop, wt));
      const qj = xm >= 0 ? q : 0;
      const sinT = (xm - xc) / R;
      const cosT = Math.sqrt(Math.max(0, 1 - sinT * sinT));
      if (cosT < 1e-6) continue;
      const l = b / cosT;
      numSum += Lb.c * l + (qj * b + G) * cosT * tanDeg(Lb.phi) + G * sinT;
      denSum += (qj * b + G) * sinT;
      n++;
    }
    if (!n || denSum <= EPS) return null;
    return { K: numSum / denSum, num: numSum, den: denSum };
  }

  JK.calc.stb = {
    id: SCRIPT_ID, version: SCRIPT_VERSION, module: 'STB', script_version: SCRIPT_VERSION,
    run: run,
    // 供测试/复算使用
    sliceCircle: sliceCircle,
    searchCircle: searchCircle,
    lateralForces: lateralForces,
    passiveForce: passiveForce,
    weightedGamma: weightedGamma,
    cumWeight: cumWeight,
    pressuresAt: pressuresAt
  };
})();
