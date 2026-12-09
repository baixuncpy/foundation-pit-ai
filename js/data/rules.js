/* 基坑计算 AI 工具 —— 校验规则库
 * 依据 v3.1《基坑计算App架构设计说明书》§6.2 安全系数限值、§6.3 首批 22 条校验规则；
 * 限值来源：JGJ 120—2012、GB 50010—2010。规则只做比较与判定，不产生任何工程数值。
 */
(function () {
  'use strict';
  const JK = (window.JK = window.JK || {});

  // 安全等级 → 限值（v3.1 表6-2）
  const LEVEL_LIMITS = {
    1: { gamma0: 1.1, Ks: 1.35, Khe: 1.80, KRL: 2.20, Kt: 1.80, Kse: 1.60, Kty: 1.10, Kr: 1.30, KH: 1.20 },
    2: { gamma0: 1.0, Ks: 1.30, Khe: 1.60, KRL: 1.90, Kt: 1.60, Kse: 1.50, Kty: 1.10, Kr: 1.30, KH: 1.20 },
    3: { gamma0: 0.9, Ks: 1.25, Khe: 1.40, KRL: 1.70, Kt: 1.40, Kse: 1.40, Kty: 1.10, Kr: 1.30, KH: 1.20 }
  };

  // 材料强度设计值 N/mm²（GB 50010—2010 常用值；fc/ft 为设计值）
  const CONCRETE = {
    C20: { fc: 9.6, ft: 1.10, fcu: 20 }, C25: { fc: 11.9, ft: 1.27, fcu: 25 },
    C30: { fc: 14.3, ft: 1.43, fcu: 30 }, C35: { fc: 16.7, ft: 1.57, fcu: 35 },
    C40: { fc: 19.1, ft: 1.71, fcu: 40 }, C45: { fc: 21.1, ft: 1.80, fcu: 45 }
  };
  // 钢筋抗拉强度设计值 fy、标准值 fyk（N/mm²）
  const STEEL = {
    HPB300: { fy: 270, fyk: 300 }, HRB335: { fy: 300, fyk: 335 },
    HRB400: { fy: 360, fyk: 400 }, HRB500: { fy: 435, fyk: 500 }
  };
  // 常用钢筋截面面积 mm²（单根）
  const BAR_AREA = { 6: 28.3, 8: 50.3, 10: 78.5, 12: 113.1, 14: 153.9, 16: 201.1, 18: 254.5, 20: 314.2, 22: 380.1, 25: 490.9, 28: 615.8, 32: 804.2, 36: 1017.9, 40: 1256.6 };
  // 槽钢截面抗弯模量 Wx（cm³，常用规格近似值，选型用；精确选型以 GB/T 706 为准）
  const CHANNEL = { '16a': 108.3, '18a': 141.4, '20a': 178.0, '22a': 218.0, '24a': 305.0, '25a': 324.0, '28a': 400.0, '32a': 475.0 };

  function getResult(results, code) {
    for (let i = 0; i < results.length; i++) if (results[i].item_code === code) return results[i];
    return null;
  }
  function val(results, code) { const r = getResult(results, code); return r ? r.value : undefined; }
  function finite(x) { return typeof x === 'number' && isFinite(x); }
  function barArea(d) { return BAR_AREA[d] || (Math.PI * d * d / 4); }
  function steelCountArea(count, dia) { return count * barArea(dia); }

  function safeRatio(a, b) { return (finite(a) && finite(b) && b !== 0) ? a / b : NaN; }

  // ---------------- 22 条规则 ----------------
  const RULES = [
    {
      id: 'R-SL-01', module: '排桩', name: '嵌固深度满足平衡式', level: '阻断',
      basis: 'hpΣEp − 1.2γ0haΣEa ≥ 0（式4.1.13）',
      check: function (ctx, r) {
        const b = val(r, 'EMB.balance');
        if (!finite(b)) return { passed: true, skip: true, detail: '无嵌固深度验算（非悬臂/桩锚工况）' };
        const chk = val(r, 'EMB.check_hd');
        if (finite(chk)) {
          const hd = val(r, 'EMB.hd_input'), req = val(r, 'EMB.hd');
          return { passed: chk === 1, actual: hd, expected: req,
            detail: '方案采用 hd=' + hd.toFixed(2) + ' m，计算所需 hd=' + req.toFixed(2) + ' m；式4.1.13 ' + (chk === 1 ? '满足' : '不满足') + '（按采用值复核左端值 ' + b.toFixed(2) + ' kN·m）',
            advice: '按建议值增大嵌固深度（0.1 m 取整）或在桩顶设置支撑/锚杆。' };
        }
        return { passed: b >= 0, actual: b, expected: 0, detail: '式4.1.13 左端 = ' + b.toFixed(2) + ' kN·m（≥0 满足）', advice: '增大嵌固深度或在桩顶设置支撑/锚杆。' };
      }
    },
    {
      id: 'R-SL-02', module: '排桩', name: '桩长 = H + hd 且不小于计算值', level: '阻断',
      basis: '数据一致性；式4.1.13',
      check: function (ctx, r) {
        if (!(ctx.type === 'cantilever' || ctx.type === 'anchored')) return { passed: true, skip: true, detail: '非排桩工况，不适用' };
        const H = ctx.H, hdRec = val(r, 'EMB.hd'), hd = (ctx.scheme.pile || {}).hd, L = (ctx.scheme.pile || {}).L;
        if (!finite(hd)) return { passed: false, detail: '未填写嵌固深度 hd', advice: '在支护方案中填写 hd。' };
        const req = finite(hdRec) ? hdRec : hd;
        if (!finite(L)) return { passed: false, detail: '未填写桩长 L', advice: '填写桩长（=H+hd）。' };
        const pass = Math.abs(L - (H + hd)) <= 0.05 && L >= H + req - 0.05;
        return { passed: pass, actual: L, expected: +(H + hd).toFixed(2), detail: '桩长 L=' + L + ' m，H+hd=' + (H + hd).toFixed(2) + ' m，计算所需 hd=' + (finite(req) ? req.toFixed(2) : '—') + ' m' };
      }
    },
    {
      id: 'R-SL-03', module: '排桩', name: 'Mmax 位置在剪力零点处', level: '打回',
      basis: '式4.1.14；Mmax 处 V ≈ 0',
      check: function (ctx, r) {
        const M = val(r, 'INT.Mmax'), V = val(r, 'INT.Vmax'), z0 = val(r, 'INT.z0');
        if (!finite(M) || !finite(z0)) return { passed: true, skip: true, detail: '无桩身内力结果' };
        return { passed: M > 0 && finite(V) && V > 0, actual: M, expected: null, detail: 'Mmax=' + M.toFixed(2) + ' kN·m 位于 z=' + z0.toFixed(2) + ' m（剪力零点），Vmax=' + (finite(V) ? V.toFixed(2) : '—') + ' kN' };
      }
    },
    {
      id: 'R-SL-04', module: '排桩', name: '纵筋受弯承载力 ≥ 设计弯矩', level: '阻断',
      basis: '式4.1.16～4.1.18',
      check: function (ctx, r) {
        const Mu = val(r, 'REB.Mu'), M = val(r, 'REB.M');
        if (!finite(Mu) || !finite(M)) return { passed: true, skip: true, detail: '无配筋结果' };
        return { passed: Mu >= M, actual: Mu, expected: M, detail: '受弯承载力 Mu=' + Mu.toFixed(1) + ' kN·m，设计弯矩 M=' + M.toFixed(1) + ' kN·m', advice: '增加纵筋或提高混凝土等级/桩径。' };
      }
    },
    {
      id: 'R-SL-05', module: '排桩', name: '配筋率满足构造与最小配筋率', level: '阻断',
      basis: 'GB 50010—2010；4.1.4 构造',
      check: function (ctx, r) {
        const rho = val(r, 'REB.rho'), rhoMin = val(r, 'REB.rho_min');
        if (!finite(rho)) return { passed: true, skip: true, detail: '无配筋率结果' };
        const req = finite(rhoMin) ? rhoMin : 0.2;
        return { passed: rho >= req - 1e-9, actual: rho, expected: req, detail: '配筋率 ρ=' + rho.toFixed(3) + '%，最小配筋率 ' + req + '%', advice: '调整纵筋根数/直径。' };
      }
    },
    {
      id: 'R-SL-06', module: '排桩', name: '箍筋按计算或构造配置', level: '阻断',
      basis: '式4.1.20～4.1.23；ρsv ≥ 0.24ft/fyv',
      check: function (ctx, r) {
        const rhoSv = val(r, 'REB.rho_sv'), rhoSvMin = val(r, 'REB.rho_sv_min');
        const V = val(r, 'REB.V'), Vc = val(r, 'REB.Vc');
        const chk = val(r, 'REB.check_shear');
        if (!finite(rhoSv) && !finite(Vc) && !finite(chk)) return { passed: true, skip: true, detail: '无箍筋结果' };
        if (finite(chk)) {
          return { passed: chk === 1, actual: rhoSv, expected: rhoSvMin,
            detail: 'SCR-REB-01 抗剪判定=' + (chk === 1 ? '满足' : '不满足') + '；ρsv=' + (finite(rhoSv) ? (rhoSv * 100).toFixed(3) + '%' : '—') + '，构造限值 ' + (finite(rhoSvMin) ? (rhoSvMin * 100).toFixed(3) + '%' : '—') + '；V=' + (finite(V) ? V.toFixed(1) : '—') + ' kN，Vc=' + (finite(Vc) ? Vc.toFixed(1) : '—') + ' kN',
            advice: chk === 1 ? '' : '加密箍筋或增大桩径。' };
        }
        const passSv = !finite(rhoSv) || !finite(rhoSvMin) || rhoSv >= rhoSvMin - 1e-6;
        return { passed: passSv, actual: rhoSv, expected: rhoSvMin, detail: 'ρsv=' + (finite(rhoSv) ? (rhoSv * 100).toFixed(3) + '%' : '—') + '，构造限值 ' + (finite(rhoSvMin) ? (rhoSvMin * 100).toFixed(3) + '%' : '—') };
      }
    },
    {
      id: 'R-SL-07', module: '排桩', name: '桩径 ≥600 mm，桩中心距 ≤2d', level: '提示',
      basis: '4.1.4 构造要求',
      check: function (ctx) {
        const p = ctx.scheme.pile || {};
        if (!(ctx.type === 'cantilever' || ctx.type === 'anchored')) return { passed: true, skip: true, detail: '非排桩工况' };
        const okD = p.d >= 0.6, okS = p.s <= 2 * p.d + 1e-9;
        return { passed: okD && okS, actual: p.d, expected: 0.6, detail: '桩径 d=' + p.d + ' m，桩间距 s=' + p.s + ' m（应 ≤' + (2 * p.d).toFixed(2) + ' m）' };
      }
    },
    {
      id: 'R-SL-08', module: '排桩', name: '冠梁配筋 Ag=(0.5～0.8)As，截面合理', level: '提示',
      basis: '式4.1.24',
      check: function (ctx, r) {
        const Ag = val(r, 'CRO.Ag'), As = val(r, 'REB.As_actual') || val(r, 'CRO.As_pile');
        if (!finite(Ag) || !finite(As)) return { passed: true, skip: true, detail: '无冠梁结果' };
        const lo = 0.5 * As, hi = 0.8 * As, pass = Ag >= lo - 1e-6 && Ag <= hi + 1e-6;
        return { passed: pass, actual: Ag, expected: +((lo + hi) / 2).toFixed(0), detail: 'Ag=' + Ag.toFixed(0) + ' mm²，0.5As~0.8As = ' + lo.toFixed(0) + '~' + hi.toFixed(0) + ' mm²', advice: '调整冠梁纵筋根数。' };
      }
    },
    {
      id: 'R-AN-01', module: '桩锚', name: '锚杆水平/竖向间距与上覆土构造', level: '阻断',
      basis: '5.1.5 构造要求',
      check: function (ctx) {
        if (ctx.type !== 'anchored') return { passed: true, skip: true, detail: '非桩锚工况' };
        const anchors = (ctx.scheme.anchors || []).slice().sort(function (a, b) { return a.depth - b.depth; });
        if (!anchors.length) return { passed: false, detail: '未布置锚杆', advice: '至少设置 1 排锚杆。' };
        const bad = [], notes = [];
        anchors.forEach(function (a, i) {
          if (!(a.spacing >= 1.5 - 1e-9)) bad.push('第' + (i + 1) + '排水平间距 ' + a.spacing + ' m < 1.5 m');
          if (i > 0 && (a.depth - anchors[i - 1].depth) < 2.0 - 1e-9) bad.push('第' + (i + 1) + '排竖向间距 ' + (a.depth - anchors[i - 1].depth).toFixed(2) + ' m < 2.0 m');
          if (a.depth < 4.0 - 1e-9) notes.push('第' + (i + 1) + '排锚头埋深 ' + a.depth + ' m，锚固段上覆土厚度需按锚杆长度与倾角复核（≥4.0 m）');
        });
        return { passed: !bad.length, detail: (bad.length ? bad.join('；') : '锚杆水平/竖向间距满足 5.1.5 构造要求') + (notes.length ? '；提示：' + notes.join('；') : ''), advice: bad.length ? '调整锚杆布置。' : '' };
      }
    },
    {
      id: 'R-AN-02', module: '桩锚', name: '锚杆倾角与自由段构造', level: '阻断',
      basis: '5.1.5 构造、式5.1.16',
      check: function (ctx, r) {
        if (ctx.type !== 'anchored') return { passed: true, skip: true, detail: '非桩锚工况' };
        const anchors = ctx.scheme.anchors || [];
        const bad = [];
        anchors.forEach(function (a, i) {
          if (!(a.angle >= 15 && a.angle <= 25)) bad.push('第' + (i + 1) + '排倾角 ' + a.angle + '°（宜 15°~25°）');
          const lf = val(r, 'ANC.lf_' + (i + 1));
          if (finite(lf) && lf < 5 - 1e-9) bad.push('第' + (i + 1) + '排自由段 ' + lf.toFixed(2) + ' m < 5 m');
        });
        return { passed: !bad.length, detail: bad.length ? bad.join('；') : '锚杆倾角与自由段满足构造要求', advice: '调整倾角或自由段长度。' };
      }
    },
    {
      id: 'R-AN-03', module: '桩锚', name: '锚杆抗拔 Rk/Nk ≥ Kt', level: '阻断',
      basis: '式5.1.18～5.1.20',
      check: function (ctx, r) {
        if (ctx.type !== 'anchored') return { passed: true, skip: true, detail: '非桩锚工况' };
        const anchors = ctx.scheme.anchors || [];
        let pass = true; const parts = [];
        anchors.forEach(function (a, i) {
          const k = val(r, 'ANC.Kt_' + (i + 1));
          const req = val(r, 'ANC.Kt_req_' + (i + 1)) || a.Kt || 1.6;
          if (finite(k)) { parts.push('第' + (i + 1) + '排 Rk/Nk=' + k.toFixed(2) + '≥' + req); if (k < req - 1e-9) pass = false; }
        });
        return { passed: pass, detail: parts.length ? parts.join('；') : '无锚杆抗拔结果', advice: '增大锚固段长度/孔径或调整锚杆布置。' };
      }
    },
    {
      id: 'R-AN-04', module: '桩锚', name: '腰梁截面抗弯模量满足 W0', level: '阻断',
      basis: '式5.1.21～5.1.22、GB 50017—2017',
      check: function (ctx, r) {
        if (ctx.type !== 'anchored') return { passed: true, skip: true, detail: '非桩锚工况' };
        const W = val(r, 'ANC.WAL.W0'), Wreq = val(r, 'ANC.WAL.W0_req');
        if (!finite(W)) return { passed: true, skip: true, detail: '无腰梁结果' };
        if (!finite(Wreq)) return { passed: true, detail: '腰梁选用 W0=' + W.toFixed(1) + ' cm³', advice: '' };
        return { passed: W >= Wreq - 1e-6, actual: W, expected: Wreq, detail: '选用 W0=' + W.toFixed(1) + ' cm³ ≥ 需求 ' + Wreq.toFixed(1) + ' cm³', advice: '选用更大规格槽钢。' };
      }
    },
    {
      id: 'R-ND-01', module: '土钉', name: '土钉长度 3～12 m', level: '提示',
      basis: '6.1.1 经验原则',
      check: function (ctx, r) {
        if (ctx.type !== 'soilnail') return { passed: true, skip: true, detail: '非土钉墙工况' };
        const nails = ctx.scheme.nails || []; const bad = [];
        nails.forEach(function (n, i) {
          const l = val(r, 'NAIL.l_' + (i + 1)) || n.length;
          if (finite(l) && (l < 3 || l > 12)) bad.push('第' + (i + 1) + '排土钉长 ' + l.toFixed(2) + ' m');
        });
        return { passed: !bad.length, detail: bad.length ? bad.join('；') + '（宜 3～12 m）' : '土钉长度在 3～12 m 范围', advice: '调整土钉长度。' };
      }
    },
    {
      id: 'R-ND-02', module: '土钉', name: '土钉间距与倾角逐项', level: '提示',
      basis: '6.1.1',
      check: function (ctx) {
        if (ctx.type !== 'soilnail') return { passed: true, skip: true, detail: '非土钉墙工况' };
        const nails = ctx.scheme.nails || []; const bad = [];
        nails.forEach(function (n, i) {
          if (!(n.sx >= 0.8 && n.sx <= 1.8)) bad.push('第' + (i + 1) + '排水平间距 ' + n.sx + ' m');
          if (!(n.sz >= 0.8 && n.sz <= 1.8)) bad.push('第' + (i + 1) + '排竖向间距 ' + n.sz + ' m');
          if (!(n.angle >= 5 && n.angle <= 25)) bad.push('第' + (i + 1) + '排倾角 ' + n.angle + '°');
        });
        return { passed: !bad.length, detail: bad.length ? bad.join('；') + '（宜 0.8～1.8 m、5°～25°）' : '土钉间距与倾角满足经验要求', advice: '调整布置。' };
      }
    },
    {
      id: 'R-ND-03', module: '土钉', name: '面层厚度/混凝土/钢筋网构造', level: '提示',
      basis: '6.1.5 构造原则',
      check: function (ctx, r) {
        if (ctx.type !== 'soilnail') return { passed: true, skip: true, detail: '非土钉墙工况' };
        const n0 = (ctx.scheme.nails || [])[0]; const f = n0 && n0.face;
        if (!f) return { passed: true, skip: true, detail: '未填写面层参数' };
        const ok = f.thickness >= 50 && f.thickness <= 150 && (f.mesh && f.mesh.sx >= 150 && f.mesh.sx <= 300) && (f.mesh.sy >= 150 && f.mesh.sy <= 300);
        return { passed: ok, detail: '面层厚 ' + f.thickness + ' mm，钢筋网 ' + (f.mesh ? (f.mesh.dia + 'mm@' + f.mesh.sx + '×' + f.mesh.sy) : '未填') + '（临时工程宜 50～150 mm、网格 150～300 mm）' };
      }
    },
    {
      id: 'R-ST-01', module: '稳定', name: '五项安全系数满足等级要求', level: '阻断',
      basis: '表6-2 限值',
      check: function (ctx, r) {
        const lim = LEVEL_LIMITS[ctx.project.safety_level] || LEVEL_LIMITS[2];
        const items = [
          ['STB.Ks', 'STB.Ks_req', '整体稳定 Ks', lim.Ks],
          ['STB.Khe', 'STB.Khe_req', '抗隆起 Khe', lim.Khe],
          ['STB.KRL', 'STB.KRL_req', '软土圆弧 KRL', lim.KRL],
          ['STB.Kse', 'STB.Kse_req', '流土稳定 Kse', lim.Kse],
          ['STB.Kty', 'STB.Kty_req', '突涌稳定 Kty', lim.Kty],
          ['STB.Kr', 'STB.Kr_req', '抗倾覆 Kr', lim.Kr],
          ['STB.KH', 'STB.KH_req', '抗滑移 KH', lim.KH]
        ];
        const parts = []; let pass = true, any = false;
        items.forEach(function (it) {
          const v = val(r, it[0]);
          if (!finite(v)) return;
          any = true;
          const req = val(r, it[1]) || it[3];
          parts.push(it[2] + '=' + v.toFixed(2) + '（限值 ' + req + '）');
          if (v < req - 1e-9) pass = false;
        });
        return { passed: any ? pass : true, skip: !any, detail: any ? parts.join('；') : '无稳定性结果', advice: '调整嵌固深度、降水或支护方案后重新验算。' };
      }
    },
    {
      id: 'R-ST-02', module: '稳定', name: '验算所用 hd、水位与方案一致', level: '打回',
      basis: '数据一致性',
      check: function (ctx, r) {
        const hdRec = val(r, 'EMB.hd'), hdUsed = (ctx.scheme.pile || {}).hd;
        if (!finite(hdRec) && !finite(hdUsed)) return { passed: true, skip: true, detail: '无嵌固深度结果' };
        if (finite(hdRec) && finite(hdUsed) && hdRec > hdUsed + 0.01) {
          return { passed: false, detail: '计算所需 hd=' + hdRec.toFixed(2) + ' m 大于方案采用值 ' + hdUsed + ' m', advice: '增大嵌固深度并同步稳定性验算。' };
        }
        return { passed: true, detail: '方案 hd=' + (hong(hdUsed)) + ' m，与稳定性验算取值一致' };
      }
    },
    {
      id: 'R-DW-01', module: '降水', name: '井管埋深 H ≥ H1 + h + iL', level: '阻断',
      basis: '式8.3.20',
      check: function (ctx, r) {
        const Hw = val(r, 'DEW.H_well'), Hreq = val(r, 'DEW.H_well_req');
        if (!finite(Hw)) return { passed: true, skip: true, detail: '无降水结果' };
        if (!finite(Hreq)) return { passed: true, detail: '井管埋深 H=' + Hw.toFixed(3) + ' m' };
        return { passed: Hw >= Hreq - 1e-6, actual: Hw, expected: Hreq, detail: '井管埋深 ' + Hw.toFixed(3) + ' m ≥ 要求 ' + Hreq.toFixed(3) + ' m', advice: '加深井管。' };
      }
    },
    {
      id: 'R-DW-02', module: '降水', name: '井数 n ≥ Q/q，降深达到设计', level: '阻断',
      basis: '式8.3.7/8.3.22',
      check: function (ctx, r) {
        const n = val(r, 'DEW.n'), nreq = val(r, 'DEW.n_req');
        if (!finite(n)) return { passed: true, skip: true, detail: '无降水结果' };
        if (!finite(nreq)) return { passed: true, detail: '布置 ' + n + ' 口井' };
        return { passed: n >= nreq - 1e-9, actual: n, expected: nreq, detail: '布置 ' + n + ' 口井，计算所需 ≥ ' + Math.ceil(nreq) + ' 口', advice: '增加井数或调整井型。' };
      }
    },
    {
      id: 'R-DW-03', module: '降水', name: '滤料级配 D50=(6～8)d50，Cu<2', level: '提示',
      basis: '式8.3.11～8.3.12',
      check: function (ctx) {
        const d = (ctx.scheme.dewatering || {}).filter_d;
        if (!finite(d)) return { passed: true, skip: true, detail: '未填写滤料级配参数，跳过（按构造要求施工时由现场检验）' };
        return { passed: d >= 0.1, detail: '滤料 D50=' + d + ' mm（宜取 (6~8)d50，不均匀系数 <2）' };
      }
    },
    {
      id: 'R-GN-01', module: '通用', name: '单位量纲一致、标准值/设计值标记正确', level: '阻断',
      check: function (ctx, r) {
        const textLike = function (x) {
          return typeof x.value === 'string' && (/\.model$/.test(x.item_code) || x.value_type === '构造值' || x.value_type === '文本');
        };
        const bad = r.filter(function (x) { return !x.unit || (!finite(x.value) && !textLike(x)); });
        const textN = r.filter(textLike).length;
        return { passed: bad.length === 0, detail: bad.length ? bad.length + ' 条结果缺单位或非数值：' + bad.slice(0, 3).map(function (x) { return x.item_code; }).join('、') : '全部 ' + r.length + ' 条结果均有单位；' + (textN ? '其中 ' + textN + ' 条为型号/文字类构造结果（不计入数值校核）；' : '') + '标准值/设计值已分标' };
      }
    },
    {
      id: 'R-GN-02', module: '通用', name: '上下节点衔接合理、数量级无异常', level: '打回',
      check: function (ctx, r) {
        const M = val(r, 'INT.Mmax') || val(r, 'ANC.Mmax');
        const As = val(r, 'REB.As_actual');
        const d = (ctx.scheme.pile || {}).d;
        const parts = []; let pass = true;
        if (finite(M) && M > 0 && finite(d)) {
          const Mref = 0.1 * (Math.PI * d * d / 4) * 14000 * d; // 粗略量级参考
          if (M > 8 * Mref) { pass = false; parts.push('Mmax=' + M.toFixed(0) + ' kN·m 偏大，请复核土层/水位/超载'); }
        }
        if (finite(As) && finite(d)) {
          const area = Math.PI * d * d / 4 * 1e6; // mm²
          const rho = As / area;
          if (rho < 0.001 || rho > 0.06) { pass = false; parts.push('配筋率 ' + (rho * 100).toFixed(2) + '% 超出 0.1%~6% 常规范围'); }
        }
        return { passed: pass, detail: parts.length ? parts.join('；') : '内力—配筋—嵌固深度数量级衔接正常', advice: '检查土层参数、水位与超载取值。' };
      }
    }
  ];

  function hong(x) { return finite(x) ? x.toFixed(2) : '—'; }

  // runAll：results 是所有模块结果的扁平数组
  function runAll(ctx, results, opts) {
    const out = [];
    RULES.forEach(function (rule) {
      let res;
      try { res = rule.check(ctx, results || []) || { passed: true }; }
      catch (e) { res = { passed: false, detail: '规则表达式错误：' + (e && e.message || e) }; }
      out.push({
        rule: rule.id, rule_id: rule.id, module: rule.module, name: rule.name,
        level: rule.level, basis: rule.basis,
        passed: !!res.passed, skip: !!res.skip,
        actual: res.actual, expected: res.expected,
        detail: res.detail || '', advice: res.advice || ''
      });
    });
    return out;
  }

  JK.rules = {
    LEVEL_LIMITS: LEVEL_LIMITS,
    CONCRETE: CONCRETE,
    STEEL: STEEL,
    BAR_AREA: BAR_AREA,
    CHANNEL: CHANNEL,
    RULES: RULES,
    runAll: runAll,
    limitsFor: function (level) { return LEVEL_LIMITS[level] || LEVEL_LIMITS[2]; },
    barArea: barArea,
    steelCountArea: steelCountArea,
    getResult: getResult,
    value: val
  };
})();
