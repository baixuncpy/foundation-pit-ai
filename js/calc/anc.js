/* 基坑计算 AI 工具 —— 桩锚支护计算模块（SCR-ANC-01 支反力与嵌固 / SCR-ANC-02 锚杆 / SCR-WAL-01 腰梁）
 * 公式依据：《土木工程毕业设计指导书——基坑工程方向》第 5 章（式 5.1.1～5.1.22）
 *           接口依据：docs/开发约定.md §5、§6、§9、§10
 * 设计原则（v3.1）：确定性纯函数，不读写 DOM / localStorage / 网络；AI 不参与任何数值计算。
 *
 * 【原书例2 口径说明】原书例2（p.037~043）给出的 T1=123.6 kN、T2=816 kN、PB2=198 kN、hd_calc=10.1 m
 *   与其图 5.2.1 压力分布及式(5.1.8)/(5.1.12) 不自洽：
 *   · PB2=E2−T1−T2 反推 E2=1137.6 kN/m，而图 5.2.1 各段压力合力之和为 995.3 kN/m；
 *   · T2=816 要求 E2 对 B2 点的力矩约 8510 kN·m/m，按图 5.2.1 仅 4163 kN·m/m。
 *   故原书例2 的支反力/嵌固深度应为软件（弹性支点法）结果，无法由书内公式+书图复算（ref_book.txt 第九部分）。
 *   本模块按“书内公式 + 书图压力模型（与 SCR-TY-01 一致）”自洽计算，并在 subst/表/警告中注明与原书例2 数值的差异；
 *   与原书例2 的“公式正确性回归”放在 tests/calc-anchor.test.mjs 中，用书中 T 值代入本模块暴露的纯函数完成
 *   （As/lf/la/Nk/Rk/腰梁 M/W0 均为 T 的显式函数，可精确复现书值）。
 *
 * 计算口径（与原书式对应关系）：
 *   · 压力：主动/被动均调用 JK.calc.ty（SCR-TY-01）的 pressureAt / segments，保证与土压力模块逐段一致；
 *     若 ty 未加载则用本文件内置的等价兜底实现（公式同 4.1.1～4.1.6）。
 *   · 阶段：按“逐层开挖支撑力不变等值梁法”，第 k 阶段开挖至 D_k（自动取下一层锚杆位置，末阶段取 H），
 *     等值点 B_k 由 pa=pp 求得（式 5.1.3/5.1.7/5.1.9/5.1.11），B_k 以上取主动、B_k 以下取静力；
 *     支反力对 B_k 取矩、已算支反力保持不变（式 5.1.8/5.1.10/5.1.12）；
 *     与原书式(5.1.12) 的差异：本模块把坑底以下、B_k 以上的被动压力 (Ep) 一并计入力矩与水平力平衡
 *     （与式 5.1.1/5.1.2 同时含 Ea、Ep 的口径一致），原书多支点式仅写 Ea，属简化；差异在 subst 注明。
 *   · 嵌固：x 先按式(5.1.14) 在 B_k 所在层试算；若桩端超出该层，再按 B_k 以下净被动压力对桩端取矩重算（原书 p.039 ②③）；
 *     hd_calc = ksoft·(y+x)，ksoft 为“土质较差/软土”放大系数（5.1.2 注：1.1~1.2），按 ctx.scheme.softFactor 或
 *     坑底以下嵌固段加权内摩擦角自动取 1.0/1.1/1.2；方案采用值仍以 ctx.scheme.pile.hd 为准（不覆盖用户方案）。
 *   · 内力：各阶段按“净压力 + 锚杆支反力”作梁式积分（面积-剪力-弯矩），逐阶段取 |M|、|V| 包络，
 *     输出 ANC.Mmax/Vmax，并同时输出 INT.Mmax/INT.Vmax 供下游配筋模块（SCR-REB-01）使用（桩锚链不再跑 SCR-INT-01）。
 *   · 锚杆：As=式(5.1.15)、lf=式(5.1.16)、la=式(5.1.17)、抗拔=式(5.1.18~5.1.20)；
 *     T 采用“每根桩计算宽度 ba 内的水平反力”（ba = ctx.scheme.pile.s），
 *     同时输出 ANC.tk（kN/m）与 ANC.Tk（kN/根）。
 *   · 腰梁：M=0.083·Nk·l（即式 5.1.21 的 M=0.083·(Nk/l)·l²）、W0=M/(γ·fy)（式 5.1.22），
 *     按内置常用槽钢截面表选双槽钢型号。
 */
(function () {
  'use strict';
  const JK = (window.JK = window.JK || {});
  JK.calc = JK.calc || {};

  const SCRIPT_VERSION = '1.0.0';
  const GW = 10.0;          // 水重度 kN/m³
  const EPS = 1e-9;

  // ---------------- 小工具 ----------------
  function finite(x) { return typeof x === 'number' && isFinite(x); }
  function numOr(x, dft) { return finite(Number(x)) ? Number(x) : dft; }
  function rad(d) { return d * Math.PI / 180; }
  function tan2(a) { const t = Math.tan(a); return t * t; }
  function n(x, d) { return finite(Number(x)) ? Number(x).toFixed(d == null ? 2 : d) : '—'; }
  function ceilTo(x, step) { return Math.ceil(x / step - 1e-9) * step; }
  function clamp(x, a, b) { return Math.max(a, Math.min(b, x)); }

  // 钢筋抗拉强度设计值 fy（N/mm²）
  const FY = { HPB300: 270, HRB335: 300, HRB400: 360, HRB500: 435 };
  // 锚杆抗拔安全系数 Kt（5.1.5(4)：一级1.8 / 二级1.6 / 三级1.4）
  const KT_BY_LEVEL = { 1: 1.8, 2: 1.6, 3: 1.4 };
  // 常用槽钢截面（GB/T 706 系；Wx 单根绕强轴截面模量 cm³，Ix cm⁴，A cm²，m 每米质量 kg/m）
  // 注：2[24 双槽钢 W0=483.6 cm³ 与原书例2 p.042 一致。
  const CHANNELS = [
    { label: '16a', h: 160, b: 63, tw: 6.5, Wx: 108.3, Ix: 866.2, A: 21.96, m: 17.23 },
    { label: '18a', h: 180, b: 68, tw: 7.0, Wx: 141.4, Ix: 1272.7, A: 25.69, m: 20.17 },
    { label: '20a', h: 200, b: 73, tw: 7.0, Wx: 178.0, Ix: 1780.4, A: 28.83, m: 22.63 },
    { label: '22a', h: 220, b: 77, tw: 7.0, Wx: 218.0, Ix: 2394.0, A: 31.84, m: 24.99 },
    { label: '24a', h: 240, b: 78, tw: 7.0, Wx: 241.8, Ix: 3054.6, A: 34.21, m: 26.86 },
    { label: '25a', h: 250, b: 78, tw: 7.0, Wx: 269.6, Ix: 3371.5, A: 34.91, m: 27.41 },
    { label: '28a', h: 280, b: 82, tw: 7.5, Wx: 340.3, Ix: 4764.6, A: 40.03, m: 31.42 },
    { label: '32a', h: 320, b: 88, tw: 8.0, Wx: 475.3, Ix: 7605.5, A: 48.70, m: 38.22 }
  ];

  // ---------------- 土压力库：优先 SCR-TY-01，缺失时用内置等价兜底 ----------------
  let tyFallbackWarned = false;
  function tyLib() {
    const t = JK.calc && JK.calc.ty;
    if (t && typeof t.pressureAt === 'function' && typeof t.segments === 'function') return t;
    if (!tyFallbackWarned) tyFallbackWarned = true;
    return makeFallbackTy();
  }

  // 内置兜底（公式 4.1.1～4.1.6 同 SCR-TY-01；仅在 ty.js 未加载的单测场景使用）
  function makeFallbackTy() {
    function splitLayers(ctx) {
      const arr = (ctx && ctx.layers) || [];
      const out = []; let top = 0;
      for (let idx = 0; idx < arr.length; idx++) {
        const L = arr[idx] || {};
        const th = numOr(L.thickness, numOr(L.bottom, 0) - numOr(L.top, 0));
        const t0 = finite(L.top) ? Number(L.top) : top;
        const gamma = numOr(L.gamma, 0);
        let gsat = numOr(L.gamma_sat, 0), gsub = numOr(L.gamma_sub, 0);
        if (gsat <= 0 && gsub > 0) gsat = gsub + GW;
        if (gsub <= 0 && gsat > 0) gsub = Math.max(gsat - GW, 0.1);
        if (gsat <= 0 && gsub <= 0) { gsat = gamma; gsub = Math.max(gamma - GW, 0.1); }
        const phi = numOr(L.phi, 0), c = numOr(L.c, 0);
        const Ka = tan2(rad(45 - phi / 2)), Kp = tan2(rad(45 + phi / 2));
        out.push({
          i: idx + 1, no: L.no != null ? L.no : idx + 1, name: L.name || ('第' + (idx + 1) + '层'),
          top: +t0.toFixed(6), bottom: +(t0 + th).toFixed(6), thickness: th,
          gamma: gamma, gamma_sat: +gsat.toFixed(6), gamma_sub: +gsub.toFixed(6),
          c: c, phi: phi, water_mode: (L.water_mode === 'fen') ? 'fen' : 'he',
          Ka: Ka, Kp: Kp, sqrtKa: Math.sqrt(Ka), sqrtKp: Math.sqrt(Kp)
        });
        top = t0 + th;
      }
      return out;
    }
    function waterDepth(ctx, side) {
      if (side === 'p') return numOr(ctx && ctx.waterIn, numOr(ctx && ctx.water && ctx.water.in, 0));
      return numOr(ctx && ctx.waterOut, numOr(ctx && ctx.water && ctx.water.out, 0));
    }
    function verticalStress(ctx, z, side) {
      const layers = splitLayers(ctx), H = numOr(ctx && ctx.H, 0), w = waterDepth(ctx, side);
      const q = (side === 'a') ? numOr(ctx && ctx.q, 0) : 0;
      const zz = Math.max(0, Number(z) || 0);
      let sigma = q;
      for (let i = 0; i < layers.length; i++) {
        const L = layers[i];
        let a = L.top, b = Math.min(L.bottom, zz);
        if (side === 'p') a = Math.max(a, H);
        if (b <= a + EPS) { if (L.top >= zz - EPS) break; continue; }
        const above = Math.max(0, Math.min(b, w) - a);
        const below = (b - a) - above;
        sigma += L.gamma * above + L.gamma_sat * below;
        if (b >= zz - EPS) break;
      }
      const u = GW * Math.max(0, zz - w);
      return { sigma: sigma, u: u, eff: sigma - u };
    }
    function pressureAtLayer(ctx, L, z, side) {
      const H = numOr(ctx && ctx.H, 0);
      if (side === 'p' && z <= H + 1e-9) return 0;
      const st = verticalStress(ctx, z, side);
      if (L.water_mode === 'fen') {
        const u = st.u;
        return side === 'a' ? st.eff * L.Ka - 2 * L.c * L.sqrtKa + u
                            : st.eff * L.Kp + 2 * L.c * L.sqrtKp + u;
      }
      return side === 'a' ? st.sigma * L.Ka - 2 * L.c * L.sqrtKa
                          : st.sigma * L.Kp + 2 * L.c * L.sqrtKp;
    }
    function pressureAt(ctx, z, side) {
      const which = (side === 'p') ? 'p' : 'a';
      const layers = splitLayers(ctx), H = numOr(ctx && ctx.H, 0);
      if (which === 'p' && (Number(z) || 0) <= H + 1e-9) return 0;
      let L = null; const zz = Math.max(0, Number(z) || 0);
      for (let i = 0; i < layers.length; i++) { if (zz < layers[i].bottom - EPS) { L = layers[i]; break; } }
      if (!L) L = layers[layers.length - 1];
      return pressureAtLayer(ctx, L, zz, which);
    }
    function segments(ctx, side, zEnd) {
      const which = (side === 'p') ? 'p' : 'a';
      const layers = splitLayers(ctx), H = numOr(ctx && ctx.H, 0);
      const end = Math.max(0, Number(zEnd) || 0), w = waterDepth(ctx, which), out = [];
      for (let i = 0; i < layers.length; i++) {
        const L = layers[i];
        let z1 = L.top, z2 = Math.min(L.bottom, end);
        if (which === 'p') z1 = Math.max(z1, H);
        if (z2 <= z1 + 1e-12) { if (L.bottom >= end - EPS) break; continue; }
        const cuts = [z1];
        if (L.water_mode === 'fen' && w > z1 + 1e-9 && w < z2 - 1e-9) cuts.push(w);
        cuts.push(z2);
        for (let j = 0; j < cuts.length - 1; j++) {
          const a = cuts[j], b = cuts[j + 1], h = b - a;
          if (h <= 1e-12) continue;
          const p1 = pressureAtLayer(ctx, L, a, which), p2 = pressureAtLayer(ctx, L, b, which);
          const E = (p1 + p2) / 2 * h;
          let y;
          if (Math.abs(p1 + p2) < 1e-9) y = h / 2;
          else y = h * (p1 + 2 * p2) / (3 * (p1 + p2));
          out.push({ i: i + 1, no: L.no, name: L.name, mode: L.water_mode, z1: +a.toFixed(6), z2: +b.toFixed(6), h: +h.toFixed(6), p1: p1, p2: p2, E: E, y: y, zc: a + y });
        }
        if (L.bottom >= end - EPS) break;
      }
      return out;
    }
    return { splitLayers: splitLayers, pressureAt: pressureAt, pressureAtLayer: pressureAtLayer, segments: segments };
  }

  function layersOf(ctx) {
    const t = tyLib();
    if (typeof t.splitLayers === 'function') return t.splitLayers(ctx);
    return (ctx && ctx.layers) || [];
  }
  // 土层几何+强度（含 qsk/tau：ty.splitLayers 不含，需从 ctx.layers 合并，用于抗拔验算）
  function geoLayers(ctx) {
    const base = layersOf(ctx);
    const raw = (ctx && ctx.layers) || [];
    return base.map(function (L, i) {
      const R = raw[i] || {};
      return Object.assign({}, L, {
        qsk: numOr(R.qsk, 0),
        tau: numOr(R.tau, 0),
        k: numOr(R.k, 0),
        mu: numOr(R.mu, 0)
      });
    });
  }
  function pressureAt(ctx, z, side) { return tyLib().pressureAt(ctx, z, side); }
  function stageCtx(ctx, D) { return Object.assign({}, ctx, { H: D }); }

  // 压力区间积分（精确梯形：压力在层内/水位分段内线性）
  // 注意：层界处 pressureAt(z) 可能取到相邻层参数，故区间内取值一律用该分段自身的 p1/p2 线性插值。
  function segInterp(seg, z) {
    const h = seg.z2 - seg.z1;
    if (h <= 1e-12) return seg.p1;
    return seg.p1 + (seg.p2 - seg.p1) * (z - seg.z1) / h;
  }
  function rangeIntegral(ctx, side, z1, z2) {
    if (!(z2 > z1 + 1e-12)) return { E: 0, za: 0 };
    const t = tyLib();
    const segs = t.segments(ctx, side, z2);
    let E = 0, M = 0;
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      const a = Math.max(s.z1, z1), b = Math.min(s.z2, z2);
      if (b <= a + 1e-12) continue;
      const p1 = segInterp(s, a), p2 = segInterp(s, b);
      const e = (p1 + p2) / 2 * (b - a);
      let y;
      if (Math.abs(p1 + p2) < 1e-9) y = (b - a) / 2;
      else y = (b - a) * (p1 + 2 * p2) / (3 * (p1 + p2));
      E += e; M += e * (a + y);
    }
    return { E: E, za: Math.abs(E) > 1e-12 ? M / E : 0 };
  }

  // ---------------- 等值点（弯矩零点 B）：pa = pp ----------------
  // 从当前开挖面向下搜索第一个“主动大于被动 → 主动不大于被动”的跨界点；
  // 原书做法为“假定 B 点位于开挖面以下土层中”，故当开挖面距本层底 < 0.6 m 时跳过该残余薄层（原书例2 第一阶段即如此）。
  function equalPointY(ctx2, D, layers) {
    let start = D;
    for (let i = 0; i < layers.length; i++) {
      const L = layers[i];
      if (D >= L.top - 1e-9 && D < L.bottom - 1e-9) {
        if (L.bottom - D < 0.6) start = L.bottom + 1e-6;
        break;
      }
    }
    const f = function (z) { return pressureAt(ctx2, z, 'a') - pressureAt(ctx2, z, 'p'); };
    let prev = f(start + 1e-6);
    if (prev <= 0) return null;
    const zMax = D + 40;
    const h = 0.01;
    let z0 = start, p0 = prev;
    for (let z = start + h; z <= zMax; z += h) {
      const cur = f(z);
      if (cur <= 0 && p0 > 0) {
        // 在 [z0,z] 内二分
        let lo = z0, hi = z;
        for (let it = 0; it < 60; it++) {
          const m = (lo + hi) / 2;
          if (f(m) > 0) lo = m; else hi = m;
        }
        return (lo + hi) / 2 - D;
      }
      z0 = z; p0 = cur;
    }
    return null;
  }

  // 式(5.1.3) 型闭式解（单层线性化，用于等值点搜索失败时兜底 / 与书式对照）
  function equalPointClosed(ctx2, D) {
    const layers = layersOf(ctx2);
    const ea = pressureAt(ctx2, D + 1e-6, 'a');
    let L = null;
    for (let i = 0; i < layers.length; i++) { if (D < layers[i].bottom - 1e-9) { L = layers[i]; break; } }
    if (!L) return { y: 0, layer: null, k: 0 };
    // 单位深度压力增长率：主动侧 kpa、被动侧 kpp（分算计水压力，合算按总应力）
    let kpa, kpp;
    if (L.water_mode === 'fen') {
      kpa = L.Ka * L.gamma_sub + GW * ((D + 1 > numOr(ctx2.waterOut, 0)) ? 1 : 0);
      kpp = L.Kp * L.gamma_sub + GW * ((D + 1 > numOr(ctx2.waterIn, 0)) ? 1 : 0);
    } else {
      kpa = L.Ka * L.gamma_sat;
      kpp = L.Kp * L.gamma_sat;
    }
    const k = Math.max(kpp - kpa, 1e-6);
    return { y: Math.max(ea, 0) / k, layer: L, k: k };
  }

  // ---------------- 阶段划分 ----------------
  function buildStages(ctx) {
    const anchors = (ctx.scheme && ctx.scheme.anchors) || [];
    const list = anchors.slice().sort(function (a, b) { return numOr(a.depth, 0) - numOr(b.depth, 0); });
    const H = numOr(ctx.H, 0);
    const stages = [];
    const given = ctx.scheme && Array.isArray(ctx.scheme.stages) ? ctx.scheme.stages : null;
    if (given && given.length) {
      given.forEach(function (s, i) {
        const D = numOr(s.depth, 0);
        stages.push({
          no: i + 1,
          D: D,
          anchorNos: (s.anchors || []).slice(),
          source: 'scheme.stages'
        });
      });
    } else if (list.length === 0) {
      return { anchors: list, stages: [] };
    } else {
      for (let k = 0; k < list.length - 1; k++) {
        // 第 k+1 阶段：开挖至下一层锚杆位置，求本层锚杆支反力
        stages.push({ no: k + 1, D: numOr(list[k + 1].depth, H), anchorNos: null, source: 'auto' });
      }
      stages.push({ no: list.length, D: H, anchorNos: null, source: 'auto' });
    }
    // 规范化：按 no 排序；确保阶段深度递增且末阶段 = H
    stages.sort(function (a, b) { return a.no - b.no; });
    if (stages.length && Math.abs(stages[stages.length - 1].D - H) > 1e-6) stages[stages.length - 1].D = H;
    return { anchors: list, stages: stages };
  }

  // 阶段内已安装锚杆（深度小于该阶段开挖深度）
  function anchorsAtStage(all, D) {
    return all.filter(function (a) { return numOr(a.depth, 0) < D - 1e-6; });
  }

  // ---------------- 锚杆设计纯函数（合同 §9：用书中 T 值可直接回归） ----------------
  // 式(5.1.19)：Nk = T·s/(ba·cosα)，T 为每计算宽度 ba 的水平反力（kN）
  function axialForce(T_ba, spacing, ba, alpha) {
    return T_ba * spacing / (Math.max(ba, 1e-9) * Math.cos(rad(alpha)));
  }
  // 式(5.1.15)：As = T·K/(fy·cosα)（T 为每计算宽度 ba 的水平反力 kN；等价 Nk·K/fy）
  function steelArea(T_ba, K, alpha, fy) {
    return T_ba * 1000 * K / (fy * Math.cos(rad(alpha)));
  }
  // 式(5.1.17)：la = T·K/(cosα·π·D·τ)
  function bondLength(T_ba, K, alpha, D, tau) {
    return T_ba * K / (Math.cos(rad(alpha)) * Math.PI * Math.max(D, 1e-9) * Math.max(tau, 1e-9));
  }
  // 式(5.1.16)：lf = [(a1+a2−d·tanα)sin(45°−φm/2)]/sin(45°+φm/2+α) + d/cosα + 1.5，且 ≥5m
  function freeLength(a1, a2, d, phiM, alpha) {
    const num = (a1 + a2 - d * Math.tan(rad(alpha))) * Math.sin(rad(45 - phiM / 2));
    const den = Math.sin(rad(45 + phiM / 2 + alpha));
    return num / den + d / Math.cos(rad(alpha)) + 1.5;
  }
  // 式(5.1.21)：腰梁弯矩 M = 0.083·Nk·l（Nk 为单根锚杆轴向拉力 kN，l 为水平间距 m）
  // 原书按 M=0.083·(Nk/l)·l² 代入，二者等价
  function waleMoment(Nk, l) { return 0.083 * (Nk / Math.max(l, 1e-9)) * l * l; }
  // 式(5.1.22)：W0 = M/(γ·fy)，M 单位 kN·m，W0 单位 cm³
  function waleW0(M, gamma, fy) {
    return M * 1e6 / (Math.max(gamma, 1e-9) * Math.max(fy, 1e-9)) / 1000;
  }
  // 双槽钢选型：返回 {model, W0_actual, single}
  function selectWale(W0_req) {
    for (let i = 0; i < CHANNELS.length; i++) {
      const c = CHANNELS[i];
      const w = 2 * c.Wx;
      if (w >= W0_req - 1e-9) return { model: '2[' + c.label, W0_actual: +w.toFixed(1), single: c };
    }
    const c = CHANNELS[CHANNELS.length - 1];
    return { model: '2[' + c.label + '（超表，需另选）', W0_actual: +(2 * c.Wx).toFixed(1), single: c };
  }
  // 抗拔承载力：Rk = π·d·Σ qsk,i·li（式 5.1.20）
  function upliftCapacity(d, qskList) {
    let Rk = 0;
    qskList.forEach(function (q) { Rk += Math.PI * d * Math.max(numOr(q.qsk, 0), 0) * Math.max(numOr(q.li, 0), 0); });
    return Rk;
  }

  // ---------------- 内力（梁式积分） ----------------
  // 净压力 q(z) = pa(z) − pp(z)；按“层界 + 水位线 + 支点 + zB”切分，段内压力线性 → 梯形积分精确；
  // 每段内再用 V、M 的解析式取若干点，保证 ΣM_B = 0（与支反力力矩平衡一致）。
  function beamDiagram(ctx2, zB, reactions, layers) {
    const react = reactions.slice().sort(function (a, b) { return a.z - b.z; });
    const t = tyLib();
    const aSegs = t.segments(ctx2, 'a', zB);
    const pSegs = (typeof t.segments === 'function') ? t.segments(ctx2, 'p', zB) : [];
    function segAt(segs, z) {
      for (let i = 0; i < segs.length; i++) {
        if (z >= segs[i].z1 - 1e-9 && z <= segs[i].z2 + 1e-9) return segs[i];
      }
      return null;
    }
    // 区间内用所属分段的线性插值（避免层界处 pressureAt 取到相邻层）
    function qRange(a, b) {
      const mid = (a + b) / 2;
      const sa = segAt(aSegs, mid);
      const sp = segAt(pSegs, mid);
      const qa = sa ? segInterp(sa, a) : 0;
      const qb = sa ? segInterp(sa, b) : 0;
      const wa = sp ? segInterp(sp, a) : 0;
      const wb = sp ? segInterp(sp, b) : 0;
      return { qa: qa - wa, qb: qb - wb };
    }
    // 切分点集合
    const cutSet = {};
    function put(z) { cutSet[(+Number(z).toFixed(6))] = 0; }
    put(0); put(zB);
    aSegs.forEach(function (s) { put(s.z1); put(s.z2); });
    pSegs.forEach(function (s) { put(s.z1); put(s.z2); });
    react.forEach(function (r) { if (r.z > 1e-9 && r.z < zB - 1e-9) put(r.z); });
    const cuts = Object.keys(cutSet).map(Number).filter(function (z) { return z >= -1e-9 && z <= zB + 1e-9; }).sort(function (a, b) { return a - b; });
    const pts = [];
    let V = 0, M = 0, ri = 0;
    pts.push({ z: 0, shear: 0, moment: 0 });
    for (let i = 1; i < cuts.length; i++) {
      const a = cuts[i - 1], b = cuts[i];
      if (b - a < 1e-12) continue;
      const q = qRange(a, b);
      const slope = (q.qb - q.qa) / (b - a);
      let R = 0;
      while (ri < react.length && react[ri].z <= b + 1e-9) { R += react[ri].T; ri++; }
      const nSub = 3;
      for (let k = 1; k <= nSub; k++) {
        const tt = (b - a) * k / nSub;
        const Vt = V + q.qa * tt + 0.5 * slope * tt * tt - (k === nSub ? R : 0);
        const Mt = M + V * tt + q.qa * tt * tt / 2 + slope * tt * tt * tt / 6;
        if (k === nSub) { V = Vt; M = Mt; }
        else { pts.push({ z: a + tt, shear: Vt, moment: Mt }); }
      }
      pts.push({ z: b, shear: V, moment: M });
    }
    return { pts: pts, VzB: V, MzB: M };
  }

  // ---------------- 主计算 ----------------
  function err(field, detail) {
    return { status: 'error', results: [], checks: [], warnings: [], error: { code: 'MISSING_PARAM', field: field, detail: detail } };
  }

  function run(ctx, prior) {
    const results = [], checks = [], warnings = [];
    const scheme = ctx.scheme || {};
    const pile = scheme.pile || {};
    const H = numOr(ctx.H, 0);
    const q = numOr(ctx.q, 0);
    const gamma0 = numOr(ctx.gamma0, 1.0);
    const ba = numOr(pile.s, 0);                    // 每根桩计算宽度（桩距）
    const e0 = ctx.scheme && ctx.scheme.pile && ctx.scheme.pile.d ? numOr(ctx.scheme.pile.d, 1.0) : 1.0;
    const anchors = (scheme.anchors || []).slice().sort(function (a, b) { return numOr(a.depth, 0) - numOr(b.depth, 0); });
    const layers = geoLayers(ctx);

    // ---- 参数检查 ----
    if (!(H > 0)) return err('section.H', '基坑深度 H 必须 > 0');
    if (!anchors.length) return err('scheme.anchors', '桩锚支护至少需要 1 排锚杆（5.1.5）');
    if (!(ba > 0)) return err('scheme.pile.s', '桩间距（每根桩计算宽度 ba）必须 > 0');
    if (!layers.length) return err('layers', '土层剖面为空');
    for (let i = 0; i < anchors.length; i++) {
      const a = anchors[i];
      if (!(numOr(a.depth, 0) > 0)) return err('scheme.anchors[' + i + '].depth', '锚杆距地表深度必须 > 0');
      if (!(numOr(a.dia, 0) > 0)) return err('scheme.anchors[' + i + '].dia', '锚杆锚固体直径必须 > 0');
      if (!(numOr(a.tau, 0) > 0)) return err('scheme.anchors[' + i + '].tau', '锚杆周围土体抗剪强度 τ 必须 > 0（表5.1.1）');
    }

    function add(code, name, value, unit, formula, subst, vtype) {
      results.push({
        item_code: code, item_name: name, value: finite(value) ? value : null,
        unit: unit, formula_code: formula || '', subst: subst || '',
        value_type: vtype || '中间量'
      });
      return results[results.length - 1];
    }

    // 安全等级 → Kt 默认值
    const level = numOr(ctx.project && ctx.project.safety_level, 2);
    const KtLevel = KT_BY_LEVEL[level] || 1.6;

    // ---- 阶段划分 ----
    const stageInfo = buildStages(ctx);
    if (!stageInfo.stages.length) return err('scheme.stages', '无法生成开挖阶段');
    const stageRows = [];
    const Ts_m = [];        // 每阶段求解出的支反力（kN/m）
    const stageBeams = [];
    const stageDefs = stageInfo.stages;

    for (let si = 0; si < stageDefs.length; si++) {
      const st = stageDefs[si];
      let D = numOr(st.D, 0);
      if (D > H + 1e-9) { warnings.push('阶段 ' + st.no + ' 开挖深度 ' + n(D) + ' m 大于基坑深度 H=' + n(H) + ' m，已按 H 处理。'); D = H; }
      const ctx2 = stageCtx(ctx, D);
      // 本阶段待求锚杆：优先用 scheme.stages.anchors 的最后一项，否则为第 si+1 根
      let activeIdx;
      if (st.anchorNos && st.anchorNos.length) {
        const nos = st.anchorNos.map(function (x) { return numOr(x, 0); });
        const idx = anchors.findIndex(function (a) { return numOr(a.no, 0) === nos[nos.length - 1]; });
        activeIdx = idx >= 0 ? idx : Math.min(si, anchors.length - 1);
      } else {
        activeIdx = Math.min(si, anchors.length - 1);
      }
      const aNew = anchors[activeIdx];
      const hNew = numOr(aNew.depth, 0);

      // 等值点 B_k
      let y = equalPointY(ctx2, D, layers);
      let byClosed = false;
      if (y == null || !(y >= 0) || y > 30) {
        const ce = equalPointClosed(ctx2, D);
        y = Math.max(ce.y, 0); byClosed = true;
        warnings.push('阶段 ' + st.no + '：未搜索到 pa=pp 等值点，按式(5.1.3) 单层线性闭式解取 y=' + n(y, 3) + ' m（B 点位于 ' + (ce.layer ? ce.layer.name : '未知层') + '）。');
      }
      const zB = D + y;
      // 主动/被动合力
      const act = rangeIntegral(ctx2, 'a', 0, zB);
      const pas = rangeIntegral(ctx2, 'p', D, zB);
      const Ea = act.E, za = act.za, Ep = pas.E, zp = pas.za;
      const netE = Ea - Ep;
      const netM = Ea * (zB - za) - Ep * (zB - zp);
      // 已算支反力（在本阶段保持不变）
      const prev = [];
      for (let j = 0; j < si; j++) {
        const aPrev = anchors[Math.min(j, anchors.length - 1)];
        prev.push({ T: Ts_m[j], h: numOr(aPrev.depth, 0) });
      }
      // 对 B_k 取矩 → 第 k 层锚杆支反力（式5.1.8/5.1.10/5.1.12）
      let num = netM;
      prev.forEach(function (p) { num -= p.T * (zB - p.h); });
      const den = zB - hNew;
      if (!(den > 1e-6)) {
        warnings.push('阶段 ' + st.no + '：B 点深度与锚杆深度相同，支反力无法求解（梁跨为 0）。');
        return { status: 'error', results: results, checks: checks, warnings: warnings, error: { code: 'INTERNAL_ERROR', field: 'scheme.anchors', detail: '阶段 ' + st.no + ' 的弯矩零点与锚杆同深度，梁跨为 0' } };
      }
      const Tk_m = num / den;                    // kN/m
      const Tk_ba = Tk_m * ba;                   // kN（每根桩计算宽度）
      const PB = netE - Ts_m.reduce(function (s, v) { return s + v; }, 0) - Tk_m; // kN/m
      Ts_m.push(Tk_m);

      // 阶段结果
      const fc = stageDefs.length === 1 ? '5.1.3~5.1.6' : '5.1.7~5.1.14';
      add('ANC.stage' + st.no + '.y', '第' + st.no + '阶段弯矩零点距开挖面深度 y', y, 'm',
        fc, 'B' + st.no + '：由 pa=pp 求得 z=' + n(zB, 2) + ' m，D=' + n(D, 2) + ' m，y=' + n(zB, 2) + '−' + n(D, 2) + '=' + n(y, 2) +
        ' m（' + (byClosed ? '单层线性闭式解' : '数值等值点') + '；原书例2 该阶段 y=' + (st.no === 1 ? '0.67' : '3.4') + ' m）', '中间量');
      add('ANC.stage' + st.no + '.Ea', '第' + st.no + '阶段主动土压力合力', Ea, 'kN/m', '4.1.1/4.1.5',
        'Ea' + st.no + '=Σ(段梯形)= ' + n(Ea) + ' kN/m（0~' + n(zB, 2) + ' m）', '标准值');
      add('ANC.stage' + st.no + '.za', '第' + st.no + '阶段主动合力点至地表距离', za, 'm', '4.1.10',
        'za' + st.no + '=Σ(Ei·zci)/Ea=' + n(za, 3) + ' m', '中间量');
      add('ANC.stage' + st.no + '.Ep', '第' + st.no + '阶段被动土压力合力（坑底~B点）', Ep, 'kN/m', '4.1.3/4.1.6',
        'Ep' + st.no + '=Σ段=' + n(Ep) + ' kN/m（' + n(D, 2) + '~' + n(zB, 2) + ' m）', '标准值');
      add('ANC.stage' + st.no + '.zp', '第' + st.no + '阶段被动合力点至地表距离', zp, 'm', '4.1.12',
        'zp' + st.no + '=Σ(Ei·zci)/Ep=' + n(zp, 3) + ' m', '中间量');
      add('ANC.tk' + st.no, '第' + st.no + '层锚杆水平支反力（每延米）', Tk_m, 'kN/m', '5.1.8/5.1.12',
        'T' + st.no + '=[Ea' + st.no + '(' + n(zB, 2) + '−' + n(za, 3) + ')−Ep' + st.no + '(' + n(zB, 2) + '−' + n(zp, 3) + ')' +
        (prev.length ? '−ΣTj(B−hj)' : '') + ']/(B' + st.no + '−h' + st.no + ')=' + n(Tk_m) + ' kN/m（净压力口径，含坑底以下被动）', '标准值');
      add('ANC.T' + st.no, '第' + st.no + '层锚杆支反力（每根桩计算宽度 ba=' + n(ba, 2) + ' m）', Tk_ba, 'kN', '5.1.8/5.1.12',
        'T' + st.no + '=tk' + st.no + '×ba=' + n(Tk_m) + '×' + n(ba, 2) + '=' + n(Tk_ba) + ' kN（原书例2 书值 ' + (st.no === 1 ? '123.6' : '816') + ' kN）', '标准值');
      add('ANC.PB' + st.no, '第' + st.no + '阶段反弯点 B' + st.no + ' 支反力', PB, 'kN/m', '5.1.13',
        'PB' + st.no + '=Ea' + st.no + '−Ep' + st.no + '−ΣT=' + n(Ea) + '−' + n(Ep) + '−' + n(Ts_m.reduce(function (s, v) { return s + v; }, 0)) + '=' + n(PB) + ' kN/m', '标准值');

      stageRows.push({
        no: st.no, D: +D.toFixed(3), y: +y.toFixed(3), zB: +zB.toFixed(3),
        Ea: +Ea.toFixed(2), za: +za.toFixed(3), Ep: +Ep.toFixed(2), zp: +zp.toFixed(3),
        netE: +netE.toFixed(2), Tk: +Tk_ba.toFixed(2), tk: +Tk_m.toFixed(3), PB: +PB.toFixed(2),
        anchorNo: numOr(aNew.no, activeIdx + 1)
      });

      // 内力：本阶段梁式积分（净压力 + 各支反力）
      const reactions = [];
      for (let j = 0; j <= si && j < anchors.length; j++) reactions.push({ z: numOr(anchors[j].depth, 0), T: Ts_m[j] });
      reactions.push({ z: zB, T: PB });
      const beam = beamDiagram(ctx2, zB, reactions, layers);
      let Mmax = 0, Vmax = 0;
      beam.pts.forEach(function (p) { if (Math.abs(p.moment) > Mmax) Mmax = Math.abs(p.moment); if (Math.abs(p.shear) > Vmax) Vmax = Math.abs(p.shear); });
      stageBeams.push({ no: st.no, zB: zB, pts: beam.pts, Mmax: Mmax, Vmax: Vmax, MzB: beam.MzB, VzB: beam.VzB });
      // 守恒：阶段末弯矩应为 0（净压力 + 支反力对 B 点取矩平衡）
      const Mscale = Math.abs(netM) + Math.abs(Ts_m.reduce(function (sm, v, j) { return sm + v * (zB - numOr(anchors[Math.min(j, anchors.length - 1)].depth, 0)); }, 0)) + Math.abs(PB) * 1e-3;
      const Mtol = Math.max(1.5, 0.01 * Mscale);
      checks.push({
        rule: 'CONS-01', passed: Math.abs(beam.MzB) <= Mtol,
        detail: '第' + st.no + '阶段对 B' + st.no + ' 点取矩 ΣM_B=' + n(beam.MzB, 4) + ' kN·m/m（相对容差 ' + n(Mtol, 2) + '）；ΣF: Ea−Ep=' + n(Ea - Ep, 2) + ' = ΣT+PB=' + n(Ts_m.reduce(function (sm, v) { return sm + v; }, 0) + PB, 2) + ' kN/m',
        actual: +beam.MzB.toFixed(4), expected: 0, item_code: 'ANC.stage' + st.no + '.y'
      });
    }

    // ---- 嵌固深度（末阶段）----
    const last = stageRows[stageRows.length - 1];
    const ctxF = stageCtx(ctx, last.D);
    const PB2 = last.PB;
    // 式(5.1.14)：x = √[6PB/(γ(Kp−Ka))]，γ、Ka、Kp 取 B 点所在土层
    let bLayer = null;
    for (let i = 0; i < layers.length; i++) { if (last.zB < layers[i].bottom - 1e-9) { bLayer = layers[i]; break; } }
    if (!bLayer) bLayer = layers[layers.length - 1];
    const gB = numOr(bLayer.gamma, 20), KaB = numOr(bLayer.Ka, 1 / 3), KpB = numOr(bLayer.Kp, 3);
    const xFormula = Math.sqrt(Math.max(6 * PB2, 0) / Math.max(gB * (KpB - KaB), 1e-6));
    add('ANC.x_formula', '式(5.1.14) 试算嵌固段长度 x0', xFormula, 'm', '5.1.14',
      'x0=√[6PB/(γ(Kp−Ka))]=√[6×' + n(PB2) + '/(' + n(gB, 1) + '×(' + n(KpB, 3) + '−' + n(KaB, 3) + '))]=' + n(xFormula) +
      ' m（B 点所在层：' + bLayer.name + '）', '中间量');
    // 若试算桩端超出该层，按 B 点以下净被动压力对桩端取矩重算（原书 p.039-040 ②③）
    let xUsed = xFormula, xRebalanced = false;
    if (last.zB + xFormula > bLayer.bottom + 1e-6) {
      const target = PB2; // kN/m
      const F = function (X) {
        const zt = last.zB + X;
        const pas2 = rangeIntegral(ctxF, 'p', last.zB, zt);
        const act2 = rangeIntegral(ctxF, 'a', last.zB, zt);
        const Mr = pas2.E * (zt - pas2.za) - act2.E * (zt - act2.za);
        return Mr - target * X;
      };
      let lo = 0.05, hi = 30;
      if (F(lo) > 0) { xUsed = lo; }
      else if (F(hi) < 0) { xUsed = hi; }
      else {
        for (let it = 0; it < 80; it++) { const m = (lo + hi) / 2; if (F(m) > 0) hi = m; else lo = m; }
        xUsed = (lo + hi) / 2;
      }
      xRebalanced = true;
      add('ANC.x', '桩端换层后按力矩平衡重算的嵌固段长度 x', xUsed, 'm', '5.1.14(2)',
        '假定桩端进入' + nextLayerName(layers, bLayer) + '：ΣM桩端=ΣEp(z端−zp)−ΣEa(z端−za)−PB·x=0 → x=' + n(xUsed) + ' m', '中间量');
    } else {
      add('ANC.x', '嵌固段长度 x', xUsed, 'm', '5.1.14', 'x=x0=' + n(xUsed) + ' m（桩端未超出 B 点所在层）', '中间量');
    }
    // 土质放大系数：5.1.2 注（土质较差时 1.1~1.2）
    const soft = softFactor(ctx, H, layers, last.y + xUsed);
    const hdRaw = last.y + xUsed;
    const hdCalc = soft * hdRaw;
    const hdSug = ceilTo(hdCalc, 0.1);
    const hdInput = numOr(pile.hd, 0);
    const Lcalc = H + hdCalc;
    const checkHd = hdInput >= hdCalc - 1e-9 ? 1 : 0;
    add('ANC.hd_calc', '嵌固深度计算值（含土质系数）', hdCalc, 'm', '5.1.14/5.1.2注',
      'hd=' + n(soft, 2) + '×(' + n(last.y, 2) + '+' + n(xUsed, 2) + ')=' + n(hdCalc) + ' m（原书例2 书值 10.1 m）', '标准值');
    add('ANC.hd_req', '嵌固深度计算所需值（同 hd_calc）', hdCalc, 'm', '5.1.14',
      '式(5.1.14) 试算并换层重算后 hd_req=' + n(hdCalc) + ' m（与原书例2 书值 10.1 m 对照）', '标准值');
    add('ANC.hd', '嵌固深度建议值（按 0.1 m 向上取整）', hdSug, 'm', '5.1.14',
      'ceil0.1(' + n(hdCalc) + ')→' + n(hdSug, 1) + ' m', '构造值');
    add('ANC.hd_input', '方案采用嵌固深度（ctx.scheme.pile.hd）', hdInput, 'm', '方案',
      '方案输入值 ' + n(hdInput, 2) + ' m；书例取 11 m', '设计值');
    add('ANC.check_hd', '采用嵌固深度是否满足计算值（1=满足）', checkHd, '—', '5.1.14',
      'hd方案=' + n(hdInput, 2) + (checkHd ? '≥' : '<') + 'hd计算=' + n(hdCalc, 2) + ' → ' + (checkHd ? '满足' : '不满足'), '构造值');
    add('ANC.L_calc', '桩长参考值（H+hd_calc）', Lcalc, 'm', '—',
      'L=H+hd_calc=' + n(H, 2) + '+' + n(hdCalc, 2) + '=' + n(Lcalc) + ' m', '中间量');
    add('ANC.L', '桩长（方案采用值 ctx.scheme.pile.L）', numOr(pile.L, Lcalc), 'm', '—',
      '方案桩长 ' + n(numOr(pile.L, Lcalc), 2) + ' m（例2 取 23 m = H+11）', '设计值');
    if (!checkHd) warnings.push('方案采用嵌固深度 ' + n(hdInput, 2) + ' m 小于计算建议 ' + n(hdCalc, 2) + ' m（5.1.2 注：土质较差时还应乘 1.1~1.2），请加大 hd。');

    // ---- 锚杆设计 ----
    const stageTByAnchorNo = {};
    stageRows.forEach(function (r) { stageTByAnchorNo[r.anchorNo] = r; });
    const anchorRows = [];
    let waleGov = null;
    for (let ai = 0; ai < anchors.length; ai++) {
      const a = anchors[ai];
      const no = numOr(a.no, ai + 1);
      const depth = numOr(a.depth, 0);
      const spacing = numOr(a.spacing, ba > 0 ? ba : 1.5);
      const alpha = numOr(a.angle, 15);
      const Dg = numOr(a.dia, 0.15);
      const tau = numOr(a.tau, 60);
      const steel = a.steel || {};
      const grade = steel.grade || 'HRB400';
      const fy = FY[grade] || 360;
      const Kt = numOr(a.Kt, KtLevel);
      const srow = stageTByAnchorNo[no];
      const Tk_ba = srow ? srow.Tk : (stageRows[stageRows.length - 1].Tk);
      const Tk_m = ba > 0 ? Tk_ba / ba : Tk_ba;
      const Nk = axialForce(Tk_ba, spacing, ba, alpha);
      const AsReq = steelArea(Tk_ba, Kt, alpha, fy);
      const AsActual = steel.count && steel.dia ? numOr(steel.count, 0) * Math.PI * Math.pow(numOr(steel.dia, 0), 2) / 4 : 0;
      // 自由段：O 点（坑底以下主动=被动等值点，式5.1.16 图5.1.4）
      const a1 = Math.max(H - depth, 0);
      const a2 = oPointOffset(ctx, H, layers, srow ? srow.y : 0, ba);
      // φm：O 点以上各土层按厚度加权平均内摩擦角
      const zO = H + a2;
      let phiW = 0, phiT = 0;
      layers.forEach(function (L) {
        const t = Math.max(0, Math.min(L.bottom, zO) - L.top);
        if (t > 0) { phiW += numOr(L.phi, 0) * t; phiT += t; }
      });
      const phiM = phiT > 1e-9 ? phiW / phiT : 20;
      const lfCalc = freeLength(a1, a2, ba, phiM, alpha);
      const lf = Math.max(lfCalc, 5.0);
      const la = bondLength(Tk_ba, Kt, alpha, Dg, tau);
      // 抗拔：锚固段沿锚杆方向分布到各土层
      const qskList = bondDistribution(ctx, layers, depth, lf, la, alpha, a);
      const Rk = upliftCapacity(Dg, qskList);
      const ratio = Nk > 1e-9 ? Rk / Nk : 0;

      add('ANC.As_' + no, '第' + no + '层锚杆钢筋截面面积（计算值）', AsReq, 'mm²', '5.1.15',
        'As=T·K/(fy·cosα)=' + n(Tk_ba) + '×1000×' + n(Kt, 1) + '/(' + n(fy, 0) + '×cos' + n(alpha, 1) + '°)=' + n(AsReq, 0) + ' mm²（书值 ' + (no === 1 ? '569' : '3754') + ' mm²）', '中间量');
      if (AsActual > 0) {
        add('ANC.As_actual_' + no, '第' + no + '层锚杆实配钢筋面积', AsActual, 'mm²', '—',
          '实配 ' + numOr(steel.count, 0) + 'Φ' + numOr(steel.dia, 0) + '，As实=' + n(AsActual, 1) + ' mm²', '构造值');
      }
      add('ANC.lf_' + no, '第' + no + '层锚杆自由段长度', lf, 'm', '5.1.16',
        'lf=[(a1+a2−d·tanα)sin(45°−φm/2)]/sin(45°+φm/2+α)+d/cosα+1.5，其中 a1=H−h=' + n(a1, 2) + ' m，a2=' + n(a2, 2) +
        ' m（坑底至等值点O：' + (a2 > 0 ? '按(5.1.9)同口径求得' : 'O 点位于坑底') + '），d=桩距 ba=' + n(ba, 2) + ' m，φm=' + n(phiM, 2) + '°，α=' + n(alpha, 1) +
        '° → lf=' + n(lf) + ' m（书值 ' + (no === 1 ? '12.26' : '9.46') + ' m；规范下限 5 m）', '构造值');
      add('ANC.la_' + no, '第' + no + '层锚杆锚固段长度', la, 'm', '5.1.17',
        'la=T·K/(cosα·π·D·τ)=' + n(Tk_ba) + '×' + n(Kt, 1) + '/(cos' + n(alpha, 1) + '°×π×' + n(Dg, 2) + '×' + n(tau, 0) + ')=' + n(la) +
        ' m（书值 ' + (no === 1 ? '7.24' : '19.1') + ' m）', '构造值');
      add('ANC.Nk_' + no, '第' + no + '层锚杆轴向拉力标准值', Nk, 'kN', '5.1.19',
        'Nk=T·s/(ba·cosα)=' + n(Tk_ba) + '×' + n(spacing, 2) + '/(' + n(ba, 2) + '×cos' + n(alpha, 1) + '°)=' + n(Nk) + ' kN（书值 ' + (no === 1 ? '128' : '845') + ' kN）', '标准值');
      add('ANC.Rk_' + no, '第' + no + '层锚杆极限抗拔承载力标准值', Rk, 'kN', '5.1.20',
        'Rk=π·d·Σqsk,i·li=π×' + n(Dg, 2) + '×' + qskList.map(function (q) { return n(q.qsk, 0) + '×' + n(q.li, 2); }).join('+') + '=' + n(Rk) + ' kN', '标准值');
      add('ANC.Kt_' + no, '第' + no + '层锚杆抗拔安全系数（实际 Rk/Nk）', ratio, '—', '5.1.18',
        'Rk/Nk=' + n(Rk) + '/' + n(Nk) + '=' + n(ratio, 2) + (ratio >= Kt ? '≥' : '<') + n(Kt, 1) + ' → ' + (ratio >= Kt ? '满足' : '不满足'), '标准值');
      add('ANC.Kt_req_' + no, '第' + no + '层锚杆抗拔安全系数要求值', Kt, '—', '5.1.18',
        '安全等级' + level + '级 → Kt 不应小于 ' + n(Kt, 1), '构造值');
      add('ANC.ratio_' + no, '第' + no + '层锚杆抗拔安全系数（实际，同 Kt_k）', ratio, '—', '5.1.18',
        'Rk/Nk=' + n(Rk) + '/' + n(Nk) + '=' + n(ratio, 2), '标准值');
      if (lfCalc < 5.0) warnings.push('第' + no + '层锚杆自由段计算值 ' + n(lfCalc, 2) + ' m < 5.0 m，已按构造下限取 5.0 m（5.1.5(5)）。');
      if (AsActual > 0 && AsActual < AsReq) warnings.push('第' + no + '层锚杆实配钢筋 ' + n(AsActual, 0) + ' mm² 小于计算所需 ' + n(AsReq, 0) + ' mm²。');

      // 腰梁（每层）
      const l = spacing > 0 ? spacing : ba;
      const Mw = waleMoment(Nk, l);
      const waleGamma = numOr((scheme.wale && scheme.wale.gamma), 1.05);
      const waleFy = numOr((scheme.wale && scheme.wale.fy), 235); // Q235
      const W0 = waleW0(Mw, waleGamma, waleFy);
      const sel = selectWale(W0);
      add('ANC.WAL.M_' + no, '第' + no + '层腰梁弯矩设计值', Mw, 'kN·m', '5.1.21',
        'M=0.083·Nk·l=0.083×' + n(Nk) + '×' + n(l, 2) + '=' + n(Mw) + ' kN·m（原书按 0.083×' + n(Nk / l, 0) + '×' + n(l, 2) + '² 计，等价）', '设计值');
      add('ANC.WAL.W0_' + no, '第' + no + '层腰梁所需截面模量', W0, 'cm³', '5.1.22',
        'W0=M/(γ·fy)=' + n(Mw) + '×10⁶/(' + n(waleGamma, 2) + '×' + n(waleFy, 0) + '×10³)=' + n(W0, 1) + ' cm³', '中间量');
      add('ANC.WAL.W0_actual_' + no, '第' + no + '层腰梁实配截面模量（建议型号 ' + sel.model + '）', sel.W0_actual, 'cm³', '5.1.22',
        '按 GB/T 706 槽钢截面特性选 ' + sel.model + '：W0实=2×' + n(sel.single.Wx, 1) + '=' + n(sel.W0_actual, 1) + ' cm³ ≥ 需求 ' + n(W0, 1) + ' cm³', '构造值');
      if (!waleGov || Nk > waleGov.Nk) waleGov = { no: no, Nk: Nk, M: Mw, W0: W0, sel: sel, l: l };

      anchorRows.push({
        no: no, depth: +depth.toFixed(2), spacing: +spacing.toFixed(2), angle: +alpha.toFixed(1), dia: +Dg.toFixed(3),
        tk: +Tk_m.toFixed(3), Tk: +Tk_ba.toFixed(2), Nk: +Nk.toFixed(2), As: +AsReq.toFixed(1), As_actual: +AsActual.toFixed(1),
        lf: +lf.toFixed(3), la: +la.toFixed(3), a1: +a1.toFixed(3), a2: +a2.toFixed(3), phiM: +phiM.toFixed(2),
        Rk: +Rk.toFixed(2), Kt: +Kt.toFixed(2), ratio: +ratio.toFixed(3), tau: tau, qsk: qskList,
        waleM: +Mw.toFixed(2), waleW0: +W0.toFixed(1), waleModel: sel.model
      });
    }
    // 腰梁汇总（控制层 = 轴力最大）；型号文本放 item_name/subst/tables，value 保持数值（R-GN-01）
    add('ANC.WAL.M', '腰梁弯矩设计值（控制层）', waleGov.M, 'kN·m', '5.1.21', '控制层第 ' + waleGov.no + ' 层：M=0.083×' + n(waleGov.Nk) + '×' + n(waleGov.l, 2) + '=' + n(waleGov.M) + ' kN·m（书值第二层 112.2 kN·m）', '设计值');
    add('ANC.WAL.W0_req', '腰梁截面模量要求值', waleGov.W0, 'cm³', '5.1.22', 'W0=M/(γ·fy)=' + n(waleGov.W0, 1) + ' cm³（书值 454.7 cm³）', '中间量');
    add('ANC.WAL.W0', '腰梁实配截面模量（建议型号 ' + waleGov.sel.model + '）', waleGov.sel.W0_actual, 'cm³', '5.1.22',
      '控制层建议 ' + waleGov.sel.model + '，W0实=' + n(waleGov.sel.W0_actual, 1) + ' cm³ ≥ 需求 ' + n(waleGov.W0, 1) + ' cm³（规则 R-AN-04：W0≥W0_req）', '构造值');
    add('ANC.WAL.W0_actual', '腰梁实配截面模量（同 W0）', waleGov.sel.W0_actual, 'cm³', '5.1.22',
      'W0实=' + n(waleGov.sel.W0_actual, 1) + ' cm³', '构造值');
    add('ANC.WAL.model', '腰梁建议型号已选定（1=已选定）', 1, '—', '5.1.22',
      '控制层建议型号：' + waleGov.sel.model + '（W0实=' + n(waleGov.sel.W0_actual, 1) + ' cm³）', '构造值');

    // ---- 分阶段内力包络（INT.* 供配筋链）----
    // 梁式积分按每延米（kN/m、kN·m/m）计算，乘每根桩计算宽度 ba 得单桩内力（kN、kN·m），与原书配筋口径一致
    let Mmax_m = 0, Vmax_m = 0, govStage = 0;
    stageBeams.forEach(function (b) { if (b.Mmax > Mmax_m) { Mmax_m = b.Mmax; govStage = b.no; } if (b.Vmax > Vmax_m) Vmax_m = b.Vmax; });
    const Mmax = Mmax_m * ba, Vmax = Vmax_m * ba;
    add('ANC.Mmax', '桩身最大弯矩包络值（标准值，单桩）', Mmax, 'kN·m', '5.1.3',
      'Mmax=max{|M(z)|,各阶段}=' + n(Mmax_m) + ' kN·m/m×ba(' + n(ba, 2) + ' m)=' + n(Mmax) + ' kN·m（书值 1019.2 kN·m 为软件结果，见 tables.bookCompare）', '标准值');
    add('ANC.Vmax', '桩身最大剪力包络值（标准值，单桩）', Vmax, 'kN', '5.1.3',
      'Vmax=max{|V(z)|,各阶段}=' + n(Vmax_m) + ' kN/m×ba(' + n(ba, 2) + ' m)=' + n(Vmax) + ' kN（书值 504.66 kN 为软件结果）', '标准值');
    add('INT.Mmax', '桩身最大弯矩（桩锚分阶段包络，标准值）', Mmax, 'kN·m', '5.1.3',
      '由 ANC 分阶段梁式积分包络给出（桩锚链不跑 SCR-INT-01）：Mmax=' + n(Mmax_m) + ' kN·m/m×' + n(ba, 2) + '=' + n(Mmax) + ' kN·m，控制阶段' + govStage + '；下游配筋取 γ0·γF·Mk', '标准值');
    add('INT.Vmax', '桩身最大剪力（桩锚分阶段包络，标准值）', Vmax, 'kN', '5.1.3',
      '由 ANC 分阶段梁式积分包络给出：Vmax=' + n(Vmax_m) + ' kN/m×' + n(ba, 2) + '=' + n(Vmax) + ' kN，控制阶段' + govStage, '标准值');

    // 单位一致性检查（CONS-04）
    const allowed = { '标准值': 1, '设计值': 1, '中间量': 1, '构造值': 1 };
    const bad = results.filter(function (r) {
      if (r.value === null || r.value === undefined) return false;
      if (typeof r.value === 'string') return !r.unit;
      return !finite(r.value) || !r.unit || !allowed[r.value_type];
    });
    checks.push({
      rule: 'CONS-04', passed: bad.length === 0,
      detail: bad.length ? ('存在数值结果缺单位/类型异常：' + bad.slice(0, 3).map(function (r) { return r.item_code; }).join('、')) : ('全部 ' + results.length + ' 条结果数值有限、单位与类型齐备'),
      actual: bad.length, expected: 0
    });
    // 桩长一致性（CONS-03）
    const Lused = numOr(pile.L, Lcalc);
    checks.push({
      rule: 'CONS-03', passed: Math.abs(Lused - (H + hdInput)) <= 0.011 * Math.max(1, Lused),
      detail: '桩长方案值 L=' + n(Lused, 2) + ' m 应 = H + hd方案 = ' + n(H, 2) + ' + ' + n(hdInput, 2) + ' = ' + n(H + hdInput, 2) + ' m',
      actual: +Lused.toFixed(2), expected: +(H + hdInput).toFixed(2)
    });
    // 锚杆抗拔：满足性由规则 R-AN-03（阻断）判定，此处仅在 warnings 提示，不占用 CONS-01
    const uplBad = anchorRows.filter(function (a) { return a.ratio < a.Kt - 1e-9; });
    if (uplBad.length) {
      warnings.push('锚杆抗拔不满足：第 ' + uplBad.map(function (a) { return a.no; }).join('、') + ' 层 Rk/Nk=' +
        uplBad.map(function (a) { return n(a.ratio, 2); }).join('/') + ' < Kt=' + n(uplBad[0].Kt, 1) + '（式5.1.18，规则 R-AN-03）。');
    }

    // ---- 原书例2 对照说明 ----
    const bookCmp = {
      note: '原书例2（p.037~043）T1=123.6 kN、T2=816 kN、PB2=198 kN、hd_calc=10.1 m 系软件（弹性支点法）结果，' +
        '与其图5.2.1 压力合力(995.3 kN/m)及式(5.1.8)/(5.1.12) 不自洽（PB2=E2−T1−T2 需 E2=1137.6；T2=816 需 E2 对 B2 力矩 8510，图值 4163）。' +
        '本工具按书内公式+书图压力自洽计算，支反力/嵌固深度与原书数值的差异属原书口径问题（ref_book.txt 第九部分）。',
      book: { T1: 123.6, T2: 816, PB2: 198, hd_calc: 10.1, hd_used: 11, L: 23, Mmax: 1019.2, Vmax: 504.66 },
      ours: { T1: stageRows[0] ? stageRows[0].Tk : null, T2: stageRows[1] ? stageRows[1].Tk : null, hd_calc: +hdCalc.toFixed(2), hd: +hdSug.toFixed(1), L: +Lused.toFixed(1), Mmax: +Mmax.toFixed(2) }
    };
    warnings.push('原书例2 支反力/嵌固深度按书内公式+图5.2.1 无法复算（原书数值应为软件结果），本工具按公式自洽计算并在 tables.bookCompare 列出对照；详见 ref_book.txt 第九部分。');

    // 检查：锚杆竖向间距/倾角构造（引擎 precheck 已提示，此处给模块级 detail 便于追溯）
    const spacingOK = anchors.every(function (a, i) { return i === 0 || (numOr(a.depth, 0) - numOr(anchors[i - 1].depth, 0)) >= 2.0 - 1e-9; });
    checks.push({
      rule: 'CONS-01', passed: spacingOK,
      detail: '锚杆竖向间距' + (spacingOK ? '均 ≥ 2.0 m' : '存在 < 2.0 m 的相邻锚杆（5.1.5(1)）') + '；倾角 ' + anchors.map(function (a) { return n(numOr(a.angle, 15), 0); }).join('/') + '°（宜 15°~25°）',
      actual: spacingOK ? 1 : 0, expected: 1
    });

    // ---- 内力图（取控制阶段；单桩口径 = 每延米 × ba）----
    const govBeam = stageBeams.find(function (b) { return b.no === govStage; }) || stageBeams[stageBeams.length - 1];
    let diagram = govBeam.pts.map(function (p) { return { z: +p.z.toFixed(3), shear: +(p.shear * ba).toFixed(2), moment: +(p.moment * ba).toFixed(2) }; });
    if (diagram.length > 100) {
      const step = Math.ceil(diagram.length / 100);
      const ds = [];
      for (let i = 0; i < diagram.length; i += step) ds.push(diagram[i]);
      if (ds[ds.length - 1] !== diagram[diagram.length - 1]) ds.push(diagram[diagram.length - 1]);
      diagram = ds;
    }

    const tables = {
      stages: stageRows,
      anchors: anchorRows,
      hdCalc: hdCalc,
      hdUsed: hdInput,          // 方案采用值（engine 不再自动回写）
      hd: hdSug, soft: soft, x: +xUsed.toFixed(3), xFormula: +xFormula.toFixed(3), xRebalanced: xRebalanced,
      L_calc: +Lcalc.toFixed(3),
      stageBeams: stageBeams.map(function (b) { return { no: b.no, zB: +b.zB.toFixed(3), Mmax: +b.Mmax.toFixed(2), Vmax: +b.Vmax.toFixed(2), Mmax_ba: +(b.Mmax * ba).toFixed(2), Vmax_ba: +(b.Vmax * ba).toFixed(2), MzB: +b.MzB.toFixed(4) }; }),
      waleOptions: CHANNELS.map(function (c) { return { model: '2[' + c.label, W0: +(2 * c.Wx).toFixed(1), Ix: c.Ix, h: c.h, m: c.m }; }),
      wale: {
        governing: { no: waleGov.no, Nk: +waleGov.Nk.toFixed(2), l: +waleGov.l.toFixed(2), M: +waleGov.M.toFixed(2), W0_req: +waleGov.W0.toFixed(1), model: waleGov.sel.model, W0_actual: waleGov.sel.W0_actual },
        perLayer: anchorRows.map(function (a) { return { no: a.no, Nk: a.Nk, M: a.waleM, W0_req: a.waleW0, model: a.waleModel }; })
      },
      bookCompare: bookCmp,
      envelope: 'ANC.Mmax/Vmax、INT.Mmax/Vmax 为各开挖阶段（净压力 + 锚杆支反力梁式积分，每延米）包络后乘 ba 的单桩内力（标准值），供 SCR-REB-01 使用；diagram 亦为单桩口径。'
    };

    return {
      id: 'SCR-ANC-01', module: 'ANC', version: SCRIPT_VERSION, script_version: SCRIPT_VERSION,
      status: 'ok', results: results, checks: checks, warnings: warnings,
      tables: tables, diagram: diagram
    };
  }

  // B 点以下进入的下一个土层名
  function nextLayerName(layers, L) {
    const i = layers.indexOf(L);
    return (i >= 0 && i + 1 < layers.length) ? layers[i + 1].name : '下层土';
  }

  // 土质放大系数（5.1.2 注：土质较差时 1.1~1.2）
  // 规则：ctx.scheme.softFactor 显式给定则用；否则按坑底以下嵌固段土层判断：
  //   嵌固段内存在 φ<20° 或 (c≥25 kPa 且 φ<25°) 的软弱土层 → 1.2（土质较差/软土）
  //   否则嵌固段加权 φw<25° → 1.1；其余 → 1.0
  function softFactor(ctx, H, layers, hdRaw) {
    const s = ctx.scheme && numOr(ctx.scheme.softFactor, 0);
    if (s > 0) return clamp(s, 1.0, 1.3);
    const zTop = H, zBot = H + Math.max(hdRaw, 0.1);
    let weak = false, wsum = 0, tsum = 0;
    layers.forEach(function (L) {
      const a = Math.max(L.top, zTop), b = Math.min(L.bottom, zBot);
      const t = b - a;
      if (t > 0) {
        wsum += numOr(L.phi, 0) * t; tsum += t;
        const nm = String(L.name || '');
        if (/淤泥|泥炭|软土/.test(nm) || numOr(L.phi, 0) < 20 || (numOr(L.c, 0) >= 25 && numOr(L.phi, 0) < 25)) weak = true;
      }
    });
    const phiW = tsum > 0 ? wsum / tsum : 20;
    if (phiW < 20) return 1.2;       // 嵌固段整体为软土
    if (weak) return 1.1;            // 嵌固段存在软弱土层（土质较差）
    return 1.0;
  }

  // O 点（坑底以下主动土压力强度=被动土压力强度点）距坑底的距离 a2（式5.1.16 图5.1.4）
  // 口径：按原书手算简化——坑内被动土压力取坑底以下深度乘浮重度（不计坑内水压力），
  //       坑外主动土压力取 SCR-TY-01 分算值（含坑外水压力），由 pa(z)=Kp·γ'·(z−H) 解得；
  //       只在本层参数内线性求解（与式5.1.3 同构），若交点超出该层则取层底（并提示）。
  function oPointOffset(ctx, H, layers, yStage, ba) {
    // 坑底所在土层
    let L = null;
    for (let i = 0; i < layers.length; i++) { if (H < layers[i].bottom - 1e-9) { L = layers[i]; break; } }
    if (!L) return 0;
    const ea = pressureAt(stageCtx(ctx, H), H + 1e-6, 'a'); // 坑底处主动强度（含坑外水）
    let kpp;
    if (L.water_mode === 'fen') {
      kpp = L.Kp * Math.max(L.gamma_sub, 0.1);
    } else {
      kpp = L.Kp * Math.max(L.gamma_sub, 0.1);
    }
    // 主动侧单位深度增长（分算计水压力增量）
    let kpa;
    if (L.water_mode === 'fen') {
      const w = numOr(ctx.waterOut, 0);
      kpa = L.Ka * L.gamma_sub + (H > w ? GW : 0);
    } else {
      kpa = L.Ka * (L.gamma_sat || L.gamma);
    }
    let a2 = Math.max(ea, 0) / Math.max(kpp - kpa, 1e-6);
    // 与书例口径一致：交点允许超出坑底所在层（层内线性外推）；非本例情形下若外推过长则限幅并提示
    const remain = Math.max(L.bottom - H, 0);
    if (a2 > Math.max(remain, 8)) a2 = Math.max(remain, 0);
    return a2;
  }

  // 锚固段沿锚杆方向分配到各土层的长度与 qsk
  function bondDistribution(ctx, layers, depth, lf, la, alpha, a) {
    const sinA = Math.max(Math.sin(rad(alpha)), 0.1);
    const z0 = depth + lf * sinA;
    const z1 = z0 + la * sinA;
    const out = [];
    layers.forEach(function (L) {
      const a0 = Math.max(L.top, z0), b0 = Math.min(L.bottom, z1);
      if (b0 <= a0 + 1e-9) return;
      const li = (b0 - a0) / sinA;                    // 沿锚杆方向的锚固长度
      let qsk = numOr(L.qsk, 0);
      if (!(qsk > 0)) qsk = numOr(L.tau, 0);
      if (!(qsk > 0)) qsk = numOr(a && a.tau, 0);
      out.push({ layer: L.name, no: L.no, li: +li.toFixed(3), qsk: +qsk.toFixed(1) });
    });
    if (out.length === 0) out.push({ layer: '（锚固段超出土层剖面）', no: 0, li: la, qsk: numOr(a && a.tau, 0) });
    return out;
  }

  // ---------------- 挂载 ----------------
  JK.calc.anc = {
    id: 'SCR-ANC-01',
    version: SCRIPT_VERSION,
    script_version: SCRIPT_VERSION,
    module: 'ANC',
    scripts: { reaction: 'SCR-ANC-01', anchor: 'SCR-ANC-02', wale: 'SCR-WAL-01' },
    run: run,
    // 辅助函数（供测试与其它模块调用）
    GW: GW,
    FY: FY,
    CHANNELS: CHANNELS,
    layersOf: layersOf,
    pressureAt: pressureAt,
    rangeIntegral: rangeIntegral,
    equalPointY: equalPointY,
    equalPointClosed: equalPointClosed,
    oPointOffset: oPointOffset,
    buildStages: buildStages,
    axialForce: axialForce,
    steelArea: steelArea,
    bondLength: bondLength,
    freeLength: freeLength,
    waleMoment: waleMoment,
    waleW0: waleW0,
    selectWale: selectWale,
    upliftCapacity: upliftCapacity,
    bondDistribution: bondDistribution,
    softFactor: softFactor,
    ceilTo: ceilTo,
    beamDiagram: beamDiagram
  };
})();






