/* 基坑计算 AI 工具 —— 计算书装配与导出（v3.1 §8.3 计算书章节结构）
 * ============================================================================
 * 职责：
 *   1. 从 JK.store.state.run（或显式传入的 run）装配计算书 HTML，章节固定为：
 *      封面 / 1 设计条件 / 2 土压力 / 3 嵌固深度 / 4 内力 / 5 桩身配筋与冠梁 /
 *      6 锚杆·土钉·面层 / 7 稳定性 / 8 地下水控制 / 9 结论 /
 *      附表A 参数摘要 / 附表B 结果汇总 / 附表C 公式索引 / 附表D 核验与追溯
 *   2. 正文与表格中的每个数值都来自 run.results（带 result_id 与 formula_code），
 *      AI 文字（AP-5）只能引用结果表数字，并在导出前做数字一致性检查。
 *   3. 导出 Word 可打开的 .doc（HTML + MS Word 命名空间 + Blob 下载）、打印、页面预览。
 *
 * 对外接口：
 *   JK.report.build([run, opts])   -> {ok, html, title, chapters, warnings, numberCheck, meta}
 *   JK.report.render([targetId])   -> 渲染到 #report-preview（默认），返回 build 结果
 *   JK.report.renderStatus([targetId]) -> 渲染导出前检查面板到 #report-status
 *   JK.report.exportWord([opts])   -> {ok, filename, bytes, warnings, numberCheck} / {ok:false,error}
 *   JK.report.print()              -> 调 window.print()
 *   JK.report.checkNumbers(text, run, opts) -> {total, matched, ignored, suspects, ok}
 *   JK.report.getFormulaCard(code) -> {code, name, expression, unit, page, clause, source}
 *   JK.report.getChapters()        -> 章节清单（供 UI 导航）
 *   JK.report.SECTIONS / VERSION / AI_MARK
 * ============================================================================
 */
(function () {
  'use strict';

  var root = (typeof window !== 'undefined') ? window : (typeof globalThis !== 'undefined' ? globalThis : this);
  var JK = (root.JK = root.JK || {});

  var VERSION = '1.0.0';
  var AI_MARK = 'AI 起草，需人工确认';
  var SECTIONS = [
    { no: 0, title: '封面', id: 'cover', kind: 'cover' },
    { no: 1, title: '设计条件', id: 'ch1', kind: 'param', modules: [] },
    { no: 2, title: '土压力', id: 'ch2', kind: 'module', modules: ['TY'] },
    { no: 3, title: '嵌固深度', id: 'ch3', kind: 'module', modules: ['EMB', 'ANC'] },
    { no: 4, title: '内力', id: 'ch4', kind: 'module', modules: ['INT', 'ANC'] },
    { no: 5, title: '桩身配筋与冠梁', id: 'ch5', kind: 'module', modules: ['REB', 'CRO'] },
    { no: 6, title: '锚杆 / 土钉 / 面层', id: 'ch6', kind: 'module', modules: ['ANC', 'NAIL', 'FACE'] },
    { no: 7, title: '稳定性验算', id: 'ch7', kind: 'module', modules: ['STB'] },
    { no: 8, title: '地下水控制', id: 'ch8', kind: 'module', modules: ['DEW'] },
    { no: 9, title: '结论', id: 'ch9', kind: 'conclusion' },
    { no: 10, title: '算例回归与电算互检', id: 'ch10', kind: 'benchmark' },
    { no: 'A', title: '附表A 参数摘要', id: 'apA', kind: 'appendix' },
    { no: 'B', title: '附表B 结果汇总', id: 'apB', kind: 'appendix' },
    { no: 'C', title: '附表C 公式索引', id: 'apC', kind: 'appendix' },
    { no: 'D', title: '附表D 核验与追溯', id: 'apD', kind: 'appendix' }
  ];

  var MODULE_NAMES = {
    TY: '土压力', EMB: '嵌固深度', INT: '桩身内力', REB: '桩身配筋', CRO: '冠梁',
    ANC: '桩锚支护', NAIL: '土钉墙', FACE: '面层', STB: '稳定性验算', DEW: '地下水控制'
  };
  var TYPE_NAMES = { cantilever: '悬臂式排桩', anchored: '桩锚支护', soilnail: '土钉墙', gravity: '重力式' };
  var STATUS_NAMES = { draft: '草稿', running: '计算中', verified: '已核验', manual: '待人工', failed: '失败', blocked: '待补参数', none: '尚未计算' };

  // 公式卡兜底（js/data/formulas.js 未加载时使用；正式运行时优先用知识库公式卡）
  var BUILTIN_FORMULAS = {
    '4.1.1': { name: '主动土压力强度（合算）', expr: 'pak = σak·Ka,i − 2ci√Ka,i', unit: 'kPa', page: 'p.11' },
    '4.1.2': { name: '主动土压力系数', expr: 'Ka,i = tan²(45° − φi/2)', unit: '—', page: 'p.11' },
    '4.1.4': { name: '被动土压力系数', expr: 'Kp,i = tan²(45° + φi/2)', unit: '—', page: 'p.11' },
    '4.1.9': { name: '三角形分布土压力合力', expr: 'Ea = ½·pa下·H', unit: 'kN/m', page: 'p.12' },
    '4.1.11': { name: '梯形分布土压力合力', expr: 'Ea = ½(pa上 + pa下)H', unit: 'kN/m', page: 'p.12' },
    '4.1.12': { name: '梯形分布作用点', expr: 'ya = (H/3)(2pa上 + pa下)/(pa上 + pa下)', unit: 'm', page: 'p.12' },
    '4.1.13': { name: '嵌固深度平衡条件', expr: 'hp·ΣEpj − 1.2γ0·ha·ΣEai ≥ 0', unit: 'kN·m/m', page: 'p.13' },
    '4.1.14': { name: '剪力零点条件', expr: 'ΣEpi = ΣEai', unit: 'kN/m', page: 'p.13' },
    '4.1.15': { name: '弯矩设计值', expr: 'M = γ0·γF·Mk（γF ≥ 1.25）', unit: 'kN·m', page: 'p.14' },
    '4.1.19': { name: '剪力设计值', expr: 'V = γ0·γF·Vk', unit: 'kN', page: 'p.15' },
    '4.1.20': { name: '斜截面抗剪判别', expr: 'V ≤ Vc = 0.7·ft·b·h0', unit: 'kN', page: 'p.15' },
    '4.1.24': { name: '冠梁配筋估算', expr: 'Ag = (0.5～0.8)As', unit: 'mm²', page: 'p.16' },
    '5.1.15': { name: '锚杆配筋面积', expr: 'As = T·K/(fy·cosα)', unit: 'mm²', page: 'p.30' },
    '5.1.16': { name: '锚杆自由段长度', expr: 'lf ≥ […]+ d/cosα + 1.5', unit: 'm', page: 'p.30' },
    '5.1.17': { name: '锚固段长度', expr: 'la = T·K/(cosα·π·D·τ)', unit: 'm', page: 'p.30' },
    '6.1.1': { name: '土钉主动区长度', expr: 'la = (h − hi)·K', unit: 'm', page: 'p.44' },
    '6.1.8': { name: '稳定区长度', expr: 'lw,j = Nu,j·Kb/(π·dj·τ)', unit: 'm', page: 'p.45' },
    '6.1.9': { name: '土钉筋体面积', expr: 'As,j = Nu,j·Kb/fyk', unit: 'mm²', page: 'p.46' },
    '7.2.1': { name: '整体稳定安全系数判定', expr: 'min{Ks,i} ≥ Ks', unit: '—', page: 'p.52' },
    '7.2.2': { name: '圆弧滑动条分法', expr: 'Ks,i = [Σ(cjlj + [(qjbj + ΔGj)cosθj − ujlj]tanφj) + Σ锚杆项]/Σ(qjbj + ΔGj)sinθj', unit: '—', page: 'p.52' },
    '7.3.1': { name: '抗倾覆稳定', expr: 'Kr = Mrk/Msk ≥ 1.3', unit: '—', page: 'p.54' },
    '7.4.1': { name: '抗滑移稳定', expr: 'KH = Erk/Esk ≥ 1.2', unit: '—', page: 'p.55' },
    '7.5.1': { name: '抗隆起稳定', expr: 'Khe = [γm2DNq + cNc]/[γm1(h + D) + q0] ≥ Khe', unit: '—', page: 'p.55' },
    '7.5.2': { name: '承载力系数 Nq', expr: 'Nq = tan²(45° + φ/2)·e^(π·tanφ)', unit: '—', page: 'p.55' },
    '7.6.1': { name: '坑底突涌稳定', expr: 'Kty = Dγ/[(Δh + D)γw] ≥ 1.1', unit: '—', page: 'p.58' },
    '7.6.2': { name: '流土稳定', expr: '(2D + 0.8D1)γ′/(Δh·γw) ≥ Kse', unit: '—', page: 'p.58' },
    '8.3.1': { name: '潜水含水层影响半径', expr: 'R = 2·sw·√(k·H)', unit: 'm', page: 'p.70' },
    '8.3.5': { name: '封闭型基坑涌水量', expr: 'Q = A·μ·s0', unit: 'm³/d', page: 'p.71' },
    '8.3.15': { name: '敞开型潜水完整井涌水量', expr: 'Q = πk(2H0 − s0)s0/ln(1 + R/r0)', unit: 'm³/d', page: 'p.73' },
    '8.3.20': { name: '井管埋设深度', expr: 'H ≥ H1 + h + i·L', unit: 'm', page: 'p.74' },
    '8.3.21': { name: '管井单井出水能力', expr: 'q = 120π·rs·l·∛k', unit: 'm³/d', page: 'p.74' }
  };

  // ==========================================================================
  // 基础工具
  // ==========================================================================
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function fmtNum(v) {
    if (typeof v !== 'number' || !isFinite(v)) return '—';
    var a = Math.abs(v);
    var d = a >= 1000 ? 1 : a >= 100 ? 2 : a >= 1 ? 3 : 4;
    var s = v.toFixed(d);
    if (s.indexOf('.') >= 0) s = s.replace(/0+$/, '').replace(/\.$/, '');
    return s === '-0' ? '0' : s;
  }
  function fmtVal(v, unit) {
    if (typeof v === 'number') return fmtNum(v);
    if (v == null) return '—';
    if (typeof v === 'boolean') return v ? '满足' : '不满足';
    return esc(String(v));
  }
  function nowISO() { return new Date().toISOString(); }
  function dateText() {
    var d = new Date();
    return d.getFullYear() + '年' + (d.getMonth() + 1) + '月' + d.getDate() + '日';
  }
  function fmtDateTime(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return esc(iso);
    var p = function (n) { return (n < 10 ? '0' : '') + n; };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }
  function moduleOf(r) {
    if (r && r.module) return String(r.module).toUpperCase();
    var p = String((r && r.item_code) || '').split('.')[0].toUpperCase();
    return p === 'WAL' ? 'ANC' : p;
  }
  function getRun(run) { return run || (JK.store && JK.store.state && JK.store.state.run) || null; }
  function getState() { return (JK.store && JK.store.state) || null; }
  function resultMap(run) {
    var m = {};
    ((run && run.results) || []).forEach(function (r) { if (r && r.item_code && !m[r.item_code]) m[r.item_code] = r; });
    return m;
  }
  function moduleResults(run, module) {
    return ((run && run.results) || []).filter(function (r) { return moduleOf(r) === module; });
  }
  function findResult(run, code) {
    var list = (run && run.results) || [];
    for (var i = 0; i < list.length; i++) if (list[i].item_code === code) return list[i];
    for (var j = 0; j < list.length; j++) if (String(list[j].item_code).indexOf(code + '.') === 0) return list[j];
    return null;
  }
  function cite(r, opts) {
    if (!r) return '';
    var parts = [];
    if (!opts || opts.formula !== false) { if (r.formula_code) parts.push('式' + r.formula_code); }
    if (!opts || opts.rid !== false) { if (r.result_id) parts.push('结果序号 ' + r.result_id); }
    return parts.length ? '（' + parts.join('，') + '）' : '';
  }
  /** 行内数值：value unit（式X，结果序号）—— 每个数字都带公式号与结果序号 */
  function inlineNum(run, code, opts) {
    var r = findResult(run, code);
    if (!r) return '—';
    return '<b class="jk-num">' + fmtVal(r.value, r.unit) + '</b>' + (r.unit ? ' ' + esc(r.unit) : '') + '<span class="jk-cite">' + esc(cite(r, opts)) + '</span>';
  }
  function plainInline(run, code) {
    var r = findResult(run, code);
    if (!r) return '—';
    return fmtVal(r.value, r.unit) + (r.unit ? ' ' + r.unit : '') + cite(r);
  }
  function checkPassText(conclusion) {
    if (conclusion === '通过') return '<span class="jk-ok">通过</span>';
    if (conclusion === '警告') return '<span class="jk-warn">警告</span>';
    return '<span class="jk-bad">不通过</span>';
  }
  function chapter(title, no, inner) {
    return '<section class="jk-chapter" id="jk-' + esc(no) + '"><h1>' + esc(no ? no + ' ' : '') + esc(title) + '</h1>' + inner + '</section>';
  }
  function subTitle(t) {
    // 章节号包进 .jk-secno，数字一致性检查时视为结构编号而非计算数值
    var s = String(t || '');
    var m = s.match(/^(\d+(?:\.\d+)*)\s+([\s\S]*)$/);
    if (m) return '<h2><span class="jk-secno">' + esc(m[1]) + '</span> ' + esc(m[2]) + '</h2>';
    return '<h2>' + esc(s) + '</h2>';
  }
  function p(html) { return '<p>' + html + '</p>'; }
  function table(headers, rows, cls) {
    var h = '<table class="jk-tbl ' + (cls || '') + '"><thead><tr>';
    headers.forEach(function (x) { h += '<th>' + x + '</th>'; });
    h += '</tr></thead><tbody>';
    rows.forEach(function (row) {
      h += '<tr>';
      row.forEach(function (cell) { h += '<td>' + cell + '</td>'; });
      h += '</tr>';
    });
    h += '</tbody></table>';
    return h;
  }
  function kvTable(rows) {
    var h = '<table class="jk-tbl jk-tbl-kv"><tbody>';
    rows.forEach(function (r) { h += '<tr><th>' + r[0] + '</th><td>' + (r[1] == null ? '—' : r[1]) + '</td></tr>'; });
    h += '</tbody></table>';
    return h;
  }

  function getFormulaCard(code) {
    if (!code) return null;
    var card = null;
    if (JK.data && JK.data.formulas) {
      if (typeof JK.data.formulas.get === 'function') card = JK.data.formulas.get(code);
      else if (JK.data.formulas.byCode) card = JK.data.formulas.byCode[code];
    }
    if (card) {
      return {
        code: card.code, name: card.name || '', module: card.module || '',
        expression: card.expr || card.expression || '', unit: card.unit || '',
        page: card.page || '', clause: card.norm || card.clause || 'JGJ 120—2012',
        source: '知识库公式卡'
      };
    }
    var b = BUILTIN_FORMULAS[code];
    if (b) {
      return { code: code, name: b.name, module: '', expression: b.expr, unit: b.unit, page: b.page, clause: 'JGJ 120—2012', source: '内置公式索引' };
    }
    return { code: code, name: '（公式卡未收录，请查原书）', module: '', expression: '', unit: '', page: '', clause: '', source: 'none' };
  }

  function trialTable(tbl) {
    if (!tbl) return '';
    var rows = Array.isArray(tbl) ? tbl : null;
    if (!rows && typeof tbl === 'object') {
      // 若为 {trial:[...]} 形式则取 trial
      var keys = Object.keys(tbl);
      for (var i = 0; i < keys.length; i++) { if (Array.isArray(tbl[keys[i]])) { rows = tbl[keys[i]]; break; } }
    }
    if (!rows || !rows.length) return '';
    var labels = {
      hd: '假定/采用 hd（m）', Ea: 'ΣEa（kN/m）', Ep: 'ΣEp（kN/m）', ha: 'ha（m）', hp: 'hp（m）',
      value: '式4.1.13 左端（kN·m/m）', check: '是否满足', hdUsed: '采用 hd（m）', z: 'z（m）',
      shear: '剪力 V（kN）', moment: '弯矩 M（kN·m）', y: 'y（m）', x: 'x（m）', Tk: 'Tk（kN）'
    };
    var cols = [];
    rows.forEach(function (row) { Object.keys(row).forEach(function (k) { if (cols.indexOf(k) < 0) cols.push(k); }); });
    var headers = cols.map(function (k) { return esc(labels[k] || k); });
    var body = rows.map(function (row) {
      return cols.map(function (k) { return fmtVal(row[k], ''); });
    });
    return table(headers, body, 'jk-tbl-trial');
  }

  // 三线表式：Word 里表现为细横线 + 表头上下线
  var DOC_CSS = [
    'body{font-family:"宋体",SimSun,serif;font-size:10.5pt;line-height:1.6;color:#000;}',
    '.jk-chapter{page-break-before:always;}',
    '.jk-cover{page-break-after:always;text-align:center;padding-top:60pt;}',
    '.jk-cover h1{font-family:"黑体",SimHei,sans-serif;font-size:24pt;letter-spacing:4pt;border:none;}',
    '.jk-cover .jk-cover-sub{font-size:14pt;margin:14pt 0;}',
    '.jk-cover .jk-cover-meta{margin-top:60pt;font-size:12pt;line-height:2.2;}',
    'h1{font-family:"黑体",SimHei,sans-serif;font-size:16pt;margin:18pt 0 10pt;border-bottom:1.5pt solid #000;padding-bottom:4pt;}',
    'h2{font-family:"黑体",SimHei,sans-serif;font-size:13pt;margin:14pt 0 8pt;}',
    'h3{font-family:"黑体",SimHei,sans-serif;font-size:11.5pt;margin:10pt 0 6pt;}',
    'p{margin:4pt 0;text-indent:2em;}',
    '.jk-num{font-weight:bold;}',
    '.jk-cite{font-size:9pt;color:#333;}',
    'table.jk-tbl{border-collapse:collapse;width:100%;margin:8pt 0 12pt;font-size:9.5pt;page-break-inside:auto;}',
    'table.jk-tbl th,table.jk-tbl td{border:none;border-bottom:0.75pt solid #444;padding:3pt 4pt;vertical-align:top;text-align:left;}',
    'table.jk-tbl thead th{border-top:1.5pt solid #000;border-bottom:0.75pt solid #000;background:#f2f2f2;font-family:"黑体",SimHei,sans-serif;}',
    'table.jk-tbl tbody tr:last-child td{border-bottom:1.5pt solid #000;}',
    'table.jk-tbl-kv th{width:30%;background:#f7f7f7;}',
    '.jk-ok{color:#0a6b2d;font-weight:bold;}',
    '.jk-warn{color:#9a6700;font-weight:bold;}',
    '.jk-bad{color:#b00020;font-weight:bold;}',
    '.jk-note{font-size:9pt;color:#444;background:#f7f7f7;padding:6pt 8pt;border-left:3pt solid #999;}',
    '.jk-ai{border:1pt dashed #666;background:#fafafa;padding:8pt;}',
    '.jk-sign{margin-top:36pt;}',
    '.jk-footnote{font-size:9pt;color:#555;}',
    '.jk-toc p{text-indent:0;margin:3pt 0;}'
  ].join('\n');

  // ==========================================================================
  // 数字一致性检查
  // ==========================================================================
  function collectAllowed(run, opts) {
    var vals = [];
    var snap = (run && run.snapshot) || null;
    var st = getState();
    (run && run.results ? run.results : []).forEach(function (r) {
      if (typeof r.value === 'number' && isFinite(r.value)) vals.push(r.value);
      if (r.subst) {
        String(r.subst).replace(/-?\d+(?:\.\d+)?/g, function (m) { var v = Number(m); if (isFinite(v)) vals.push(v); return m; });
      }
    });
    // 程序校验记录里的实际值/期望值同样可追溯到结果表
    (run && run.checks ? run.checks : []).forEach(function (c) {
      [c.actual_value, c.expected_value, c.tolerance].forEach(function (v) { if (typeof v === 'number' && isFinite(v)) vals.push(v); });
    });
    // 试算表/内力图/校验说明中的数字均为程序生成值，可追溯（供数字一致性检查豁免）
    function pushAny(o, depth) {
      if (o == null || depth > 5) return;
      if (typeof o === 'number' && isFinite(o)) { vals.push(o); return; }
      if (typeof o === 'string') {
        o.replace(/-?\d+(?:\.\d+)?/g, function (m) { var v = Number(m); if (isFinite(v)) vals.push(v); return m; });
        return;
      }
      if (Array.isArray(o)) { o.forEach(function (x) { pushAny(x, depth + 1); }); return; }
      if (typeof o === 'object') { Object.keys(o).forEach(function (k) { pushAny(o[k], depth + 1); }); }
    }
    if (run) { pushAny(run.tables, 0); pushAny(run.diagrams, 0); pushAny(run.warnings, 0); pushAny(run.message, 0); }
    (run && run.checks ? run.checks : []).forEach(function (c) { pushAny(c.basis, 0); pushAny(c.advice, 0); pushAny(c.detail, 0); });
    if (!opts || opts.includeParams !== false) {
      var ctx = null;
      try { ctx = (JK.store && typeof JK.store.ctx === 'function') ? JK.store.ctx() : null; } catch (e) { ctx = null; }
      if (ctx) {
        vals.push(ctx.H, ctx.q, ctx.gamma0, ctx.waterOut, ctx.waterIn);
        var layerSum = 0;
        (ctx.layers || []).forEach(function (L) {
          layerSum += Number(L.thickness) || 0;
          [L.thickness, L.gamma, L.gamma_sat, L.gamma_sub, L.c, L.phi, L.top, L.bottom, L.k, L.mu, L.tau, L.qsk].forEach(function (v) { vals.push(v); });
        });
        vals.push(+layerSum.toFixed(4));  // 附表A 中“土层总厚度”为程序求和值
      }
      function pushObj(o) {
        if (!o || typeof o !== 'object') return;
        Object.keys(o).forEach(function (k) {
          var v = o[k];
          if (typeof v === 'number' && isFinite(v)) vals.push(v);
          else if (Array.isArray(v)) v.forEach(function (x) { if (x && typeof x === 'object') pushObj(x); else if (typeof x === 'number' && isFinite(x)) vals.push(x); });
          else if (v && typeof v === 'object') pushObj(v);
        });
      }
      if (snap) { pushObj(snap.section); pushObj(snap.water); pushObj(snap.load); pushObj(snap.project); pushObj(snap.layers); pushObj(snap.scheme); }
      if (!snap && st) { pushObj(st.section); pushObj(st.water); pushObj(st.load); pushObj(st.project); pushObj(st.layers); pushObj(st.scheme); }
    }
    // 结构序号（1~200）与规范常用常数：报告中的章序号/表序号/条数等不是计算数值
    for (var i = 0; i <= 200; i++) vals.push(i);
    [0.5, 0.8, 1.25, 1.05, 0.24, 0.083, 0.625, 1.35, 2.2, 2000, 3000, 10000, 15000, 120000].forEach(function (v) { vals.push(v); });
    return vals;
  }

  function allowedMatch(v, allowed) {
    var av = Math.abs(v);
    for (var i = 0; i < allowed.length; i++) {
      var a = allowed[i];
      if (typeof a !== 'number' || !isFinite(a)) continue;
      var aa = Math.abs(a);
      if (aa === 0) { if (av < 1e-9) return true; continue; }
      if (Math.abs(av - aa) < 1e-9) return true;
      // 四舍五入变体（报告显示保留 0~4 位小数）
      for (var d = 0; d <= 4; d++) {
        if (Math.abs(av - Number(aa.toFixed(d))) < 1e-9) return true;
      }
      // 百分数形式：0.52 ↔ 52%
      if (aa > 0 && aa <= 1 && Math.abs(av - aa * 100) < 0.05) return true;
      if (aa >= 1 && Math.abs(av - aa / 100) < 0.005) return true;
    }
    return false;
  }

  /**
   * 提取文本中的数字并与结果表比对。
   * 忽略：公式号（4.1.13）、规范号（GB 50010—2010）、日期、结果/检查序号（R-xxx-1）、章节号（第3章/9.2）。
   */
  function checkNumbers(text, run, opts) {
    run = getRun(run);
    opts = opts || {};
    var raw = String(text == null ? '' : text);
    // 先剔除“外部引用区”（原书值/示例说明/章节号），这些不是本工具计算数值：
    //   .jk-tbl-book 整表（原书值对照）、.jk-quote 说明块、.jk-ext 行内引用、.jk-secno 章节号
    var plain = raw
      .replace(/<table[^>]*class="[^"]*jk-tbl-book[^"]*"[^>]*>[\s\S]*?<\/table>/gi, ' ')
      .replace(/<table[^>]*class="[^"]*jk-tbl-meta[^"]*"[^>]*>[\s\S]*?<\/table>/gi, ' ')
      .replace(/<div[^>]*class="[^"]*jk-quote[^"]*"[^>]*>[\s\S]*?<\/div>/gi, ' ')
      .replace(/<span[^>]*class="[^"]*jk-ext[^"]*"[^>]*>[\s\S]*?<\/span>/gi, ' ')
      .replace(/<span[^>]*class="[^"]*jk-secno[^"]*"[^>]*>[\s\S]*?<\/span>/gi, ' ')
      .replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');
    // 再退出“式4.1.13”“第3章”“规范号”“结果序号”等明显非计算数值的模式
    var cleaned = plain
      .replace(/(?:式|公式|见式|按式)\s*[（(]?[\d.]+[）)]?/g, ' ')
      .replace(/第\s*\d+(?:\.\d+)?\s*(?:章|节|条|款|层|页|步|排|根|口|项)/g, ' ')
      .replace(/§\s*\d+(?:\.\d+)*/g, ' ')
      .replace(/\d{4}\s*[-—年./]\s*\d{1,2}\s*[-—月./]\s*\d{1,2}\s*日?/g, ' ')
      .replace(/(?:JGJ|GB\/T|GB|CECS|CJJ|DB)\s*\d+[—\-]\d{4}/g, ' ')
      .replace(/[A-Za-z][A-Za-z0-9]*[-_][A-Za-z0-9_-]*\d[A-Za-z0-9_-]*/g, ' ');
    var allowed = collectAllowed(run, opts);
    var suspects = [], matched = 0, ignored = 0, total = 0;
    var re = /\d+(?:\.\d+)?/g, m;
    while ((m = re.exec(cleaned)) !== null) {
      total++;
      var v = Number(m[0]);
      var before = cleaned.slice(Math.max(0, m.index - 8), m.index);
      var after = cleaned.slice(m.index + m[0].length, m.index + m[0].length + 8);
      // 钢筋牌号/材料等级：C30、HRB335、Φ12 等（其数字由常数/参数覆盖，这里作忽略更稳）
      if (/[A-Za-zΦφ]$/.test(before) || /^(?:Φ|φ|[A-Za-z])/.test(after)) { ignored++; continue; }
      // 单位中的 2/3（kN/m2、m3/d 等）不是数值
      if (/^[\s]*(?:m2|m3|kN\/m2|kN\/m³|m³\/d|m²)/.test(after) && (v === 2 || v === 3)) { ignored++; continue; }
      // 数量统计（“共 202 条”“22 项校验”“校验条数 202”等）不是计算数值
      if (/^[\s]*(?:条|项|处|份|个|章|节|页|口|根|排|层)/.test(after)) { ignored++; continue; }
      if (/(?:条数|数量|条|项)\s*[\/]?\s*$/.test(cleaned.slice(Math.max(0, m.index - 16), m.index))) { ignored++; continue; }
      if (allowedMatch(v, allowed)) matched++;
      else suspects.push({ number: v, context: cleaned.slice(Math.max(0, m.index - 28), m.index + m[0].length + 28).replace(/\s+/g, ' ') });
    }
    return {
      total: total, matched: matched, ignored: ignored,
      suspects: suspects, ok: suspects.length === 0,
      allowed_count: allowed.length,
      checked_at: nowISO()
    };
  }

  // ==========================================================================
  // 计算书章节装配
  // ==========================================================================
  function coverChapter(run, state, meta) {
    var proj = (state && state.project) || (run && run.snapshot && run.snapshot.project) || {};
    var sec = (state && state.section) || (run && run.snapshot && run.snapshot.section) || {};
    var typeName = (run && run.support_type_name) || TYPE_NAMES[sec.support_type || (state && state.scheme && state.scheme.type)] || '—';
    var version = (run && run.versions) || { app: (JK.version || '1.0.0'), knowledge: 'KB-1.0' };
    return '<section class="jk-cover" id="jk-cover">' +
      '<h1>基坑支护设计计算书</h1>' +
      '<div class="jk-cover-sub">' + esc(proj.name || '未命名工程') + '</div>' +
      '<div class="jk-cover-sub">断面 ' + esc(sec.code || '1-1') + '　' + esc(typeName) + '</div>' +
      '<div class="jk-cover-meta">' +
      '<p>工程地点：' + esc(proj.location || '—') + '</p>' +
      '<p>计算人：________________　　校核人：________________</p>' +
      '<p>指导教师：________________　　日期：' + dateText() + '</p>' +
      '<p>程序版本：基坑计算 AI 工具 v' + esc(version.app || JK.version || '1.0.0') + '　　知识库版本：' + esc(version.knowledge || 'KB-1.0') + '</p>' +
      '</div>' +
      '<p class="jk-footnote">本计算书由程序按确定性计算模块生成；全部数值来自计算结果表，并附公式号与结果序号。' +
      'AI 仅参与文字起草与复核建议，不参与任何数值计算，相关段落已标注“' + AI_MARK + '”。</p>' +
      (meta && meta.preview ? '<p class="jk-footnote">（当前为网页预览，导出 Word 后为 A4 版式）</p>' : '') +
      '</section>';
  }

  function chapter1(run, state) {
    var snap = (run && run.snapshot) || {};
    var proj = snap.project || (state && state.project) || {};
    var sec = snap.section || (state && state.section) || {};
    var water = snap.water || (state && state.water) || {};
    var load = snap.load || (state && state.load) || {};
    var layers = snap.layers || (state && JK.store && typeof JK.store.normalizeLayers === 'function' ? JK.store.normalizeLayers(state) : (state && state.layers)) || [];
    var scheme = snap.scheme || (state && state.scheme) || {};
    var type = (run && run.support_type) || sec.support_type || scheme.type || 'cantilever';
    var typeName = (run && run.support_type_name) || TYPE_NAMES[type] || type;

    var h = p('本章列出计算所用的全部设计条件与参数，数据来自参数表与本项目参数快照（快照时间 ' + fmtDateTime((snap.ctx && snap.ctx.snapshotAt) || snap.at || (run && run.started_at)) + '）。参数取值以人工录入并经确认的数值为准。');
    h += subTitle('1.1 工程概况');
    h += kvTable([
      ['工程名称', esc(proj.name || '—')],
      ['工程地点', esc(proj.location || '—')],
      ['结构安全等级', esc(proj.safety_level || '—') + ' 级（γ0 = ' + fmtNum(proj.gamma0) + '）'],
      ['规范依据', esc(proj.norm_basis || 'JGJ 120—2012；GB 50010—2010')],
      ['设计阶段', esc(proj.design_stage || '毕业设计')],
      ['计算断面 / 支护类型', esc(sec.code || '1-1') + ' / ' + esc(typeName)],
      ['基坑深度 H', fmtNum(sec.H) + ' m'],
      ['地面标高 / 坑底标高', fmtNum(sec.ground_elev) + ' m / ' + fmtNum(sec.pit_bottom_elev) + ' m'],
      ['坑外地下水位埋深', fmtNum(water.out) + ' m'],
      ['坑内降水后水位埋深', fmtNum(sec.drawdown_level != null ? sec.drawdown_level : water.in) + ' m']
    ]);
    h += subTitle('1.2 超载与地下水条件');
    h += kvTable([
      ['地面超载 q', fmtNum(load.q) + ' kPa（' + esc(load.type || 'uniform') + '）'],
      ['超载宽度 / 距坑边距离', fmtNum(load.width) + ' m / ' + fmtNum(load.distance) + ' m'],
      ['含水层类型', esc(water.aquifer_type === 'confined' ? '承压水' : '潜水')],
      ['含水层厚度', fmtNum(water.aquifer_thickness) + ' m'],
      ['渗透系数 k', fmtNum(water.k) + ' m/d'],
      ['给水度 μ', fmtNum(water.mu)],
      ['承压水头', fmtNum(water.confined_head) + ' m']
    ]);
    h += subTitle('1.3 土层参数表');
    if (layers && layers.length) {
      h += table(['层号', '土层名称', '厚度(m)', '层顶(m)', '层底(m)', 'γ(kN/m³)', 'γsat(kN/m³)', 'γ′(kN/m³)', 'c(kPa)', 'φ(°)', '水土', 'τ(kPa)', 'qsk(kPa)'],
        layers.map(function (L) {
          return [fmtVal(L.no, ''), esc(L.name || ''), fmtNum(L.thickness), fmtNum(L.top), fmtNum(L.bottom), fmtNum(L.gamma), fmtNum(L.gamma_sat), fmtNum(L.gamma_sub), fmtNum(L.c), fmtNum(L.phi), (L.water_mode === 'fen' ? '分算' : '合算'), fmtNum(L.tau), fmtNum(L.qsk)];
        }), 'jk-tbl-layers');
    } else {
      h += p('（土层参数缺失）');
    }
    h += subTitle('1.4 支护方案参数');
    if (type === 'cantilever' || type === 'anchored') {
      var pile = scheme.pile || {};
      var main = pile.main || {}, stir = pile.stirrup || {}, stiff = pile.stiff || {}, crown = pile.crown || {};
      h += table(['参数', '取值'], [
        ['桩径 d', fmtNum(pile.d) + ' m'],
        ['桩间距 s', fmtNum(pile.s) + ' m'],
        ['初拟嵌固深度 hd', fmtNum(pile.hd) + ' m'],
        ['桩长 L', fmtNum(pile.L) + ' m'],
        ['混凝土 / 钢筋', esc(pile.concrete || '—') + ' / ' + esc(pile.steel || '—')],
        ['保护层厚度', fmtNum(pile.cover) + ' mm'],
        ['纵筋', (main.count != null ? main.count + 'Φ' + fmtVal(main.dia, '') : '—') + '（' + esc(main.grade || '') + '）'],
        ['箍筋', (stir.dia != null ? 'Φ' + stir.dia + '@' + stir.spacing : '—') + '（' + esc(stir.grade || '') + (stir.legs ? '，' + stir.legs + ' 肢' : '') + '）'],
        ['加强箍筋', (stiff.dia != null ? 'Φ' + stiff.dia + '@' + stiff.spacing : '—')],
        ['冠梁截面 b×h', fmtNum(crown.b != null ? crown.b : pile.crown && pile.crown.b) + ' × ' + fmtNum(crown.h != null ? crown.h : pile.crown && pile.crown.h) + ' m']
      ]);
    }
    if (type === 'anchored' && (scheme.anchors || []).length) {
      h += '<h3>锚杆布置</h3>' + table(['排号', '距地表深度(m)', '水平间距(m)', '倾角(°)', '孔径(m)', '自由段(m)', '锚固段(m)', '材料'],
        (scheme.anchors || []).map(function (a) {
          return [fmtVal(a.no, ''), fmtNum(a.depth), fmtNum(a.spacing), fmtNum(a.angle), fmtNum(a.dia), fmtNum(a.free), fmtNum(a.bond), (a.steel && a.steel.count ? a.steel.count + 'Φ' + a.steel.dia : '—')];
        }));
    }
    if (type === 'soilnail' && (scheme.nails || []).length) {
      h += '<h3>土钉布置</h3>' + table(['排号', '距地表深度(m)', '水平间距(m)', '竖向间距(m)', '倾角(°)', '孔径(m)', '长度(m)', '材料'],
        (scheme.nails || []).map(function (n) {
          return [fmtVal(n.no, ''), fmtNum(n.depth), fmtNum(n.sx), fmtNum(n.sz), fmtNum(n.angle), fmtNum(n.dia), fmtNum(n.length), (n.steel && n.steel.count ? n.steel.count + 'Φ' + n.steel.dia : '—')];
        }));
    }
    if (type === 'gravity') {
      var g = scheme.gravity || {};
      h += table(['参数', '取值'], [['墙底宽度 B', fmtNum(g.B) + ' m'], ['墙高 Hw', fmtNum(g.Hw) + ' m'], ['墙体重度 γw', fmtNum(g.gamma_wall) + ' kN/m³'], ['墙顶超载', fmtNum(g.zt) + ' kPa']]);
    }
    var dew = scheme.dewatering || {};
    h += subTitle('1.5 地下水控制方案（参数）');
    h += kvTable([
      ['降水方法 / 井型', esc(dew.method || 'open') + ' / ' + esc(dew.well_type || 'jet')],
      ['单井出水量', fmtNum(dew.well_q) + ' m³/d'],
      ['井半径 / 滤管长度', fmtNum(dew.well_r) + ' m / ' + fmtNum(dew.filter_len) + ' m'],
      ['布置形式 / 降水坡度 i', esc(dew.layout || 'ring') + ' / ' + fmtNum(dew.i)],
      ['坑底以下水位控制 h', fmtNum(dew.h) + ' m']
    ]);
    return chapter('设计条件', '1', h);
  }

  function moduleChapter(run, no, title, modules, narrate) {
    var inner = '';
    var hasAny = false;
    modules.forEach(function (mod) {
      var items = moduleResults(run, mod);
      if (!items.length) return;
      hasAny = true;
      var sub = MODULE_NAMES[mod] || mod;
      inner += subTitle(no + '.' + (modules.indexOf(mod) + 1) + ' ' + sub + '（' + mod + '）');
      if (narrate) inner += narrate(mod, items);
      inner += resultsTable(items);
      // 试算表
      var tbl = run.tables && run.tables[mod];
      if (tbl) {
        var t = trialTable(tbl);
        if (t) inner += '<h3>计算过程附表</h3>' + t;
      }
    });
    if (!hasAny) inner = p('本节不适用：当前支护类型（' + esc((run && run.support_type_name) || TYPE_NAMES[run && run.support_type] || '—') + '）不包含 ' + esc(title) + ' 相关计算模块。');
    return chapter(title, no, inner);
  }

  function resultsTable(items) {
    var headers = ['结果序号', '指标', '数值', '单位', '类型', '公式号', '代入式'];
    var rows = items.map(function (r) {
      return [
        esc(r.result_id || '—'), esc(r.item_name || r.item_code) + '<br><span class="jk-footnote">' + esc(r.item_code) + '</span>',
        '<b>' + fmtVal(r.value, r.unit) + '</b>', esc(r.unit || '—'), esc(r.value_type || '—'),
        r.formula_code ? ('式' + esc(r.formula_code)) : '—',
        '<span class="jk-footnote">' + esc(r.subst || '—') + '</span>'
      ];
    });
    return table(headers, rows, 'jk-tbl-results');
  }

  function narrateTY(run) {
    var ea = findResult(run, 'TY.Ea_total'), ep = findResult(run, 'TY.Ep_total');
    var h = p('土压力按朗肯土压力理论计算（JGJ 120—2012），地下水位以下按土层性质分别采用水土合算或水土分算；逐层计算层顶、层底压力强度，再按三角形或梯形分布求合力及作用点。');
    if (ea) h += p('坑外主动土压力合力 ΣEa = ' + inlineNum(run, 'TY.Ea_total') + '；' + (findResult(run, 'TY.ha') ? '合力作用点距桩底 ha = ' + inlineNum(run, 'TY.ha') + '；' : ''));
    if (ep) h += p('坑内被动土压力合力 ΣEp = ' + inlineNum(run, 'TY.Ep_total') + '；' + (findResult(run, 'TY.hp') ? '合力作用点距桩底 hp = ' + inlineNum(run, 'TY.hp') + '。' : ''));
    h += p('各层土压力强度、合力与作用点的完整计算过程见下表（代入式列可逐行核对）。');
    return h;
  }
  function narrateEMB(run) {
    var hd = findResult(run, 'EMB.hd'), hdr = findResult(run, 'EMB.hd_req'), L = findResult(run, 'EMB.L'), bal = findResult(run, 'EMB.balance'), ratio = findResult(run, 'EMB.ratio');
    var h = p('按式（4.1.13）hp·ΣEpj − 1.2γ0·ha·ΣEai ≥ 0 对嵌固深度 hd 试算，取满足平衡条件的最小值并向上取整。');
    if (hdr) h += p('试算得最小嵌固深度 hd,min = ' + inlineNum(run, 'EMB.hd_req') + '；');
    if (hd) h += p('实际采用嵌固深度 hd = ' + inlineNum(run, 'EMB.hd') + '；桩长 L = H + hd = ' + inlineNum(run, 'EMB.L') + '。');
    if (bal) h += p('平衡验算式左端值 hp·ΣEpj − 1.2γ0·ha·ΣEai = ' + inlineNum(run, 'EMB.balance') + '，' + (bal.value >= 0 ? '<span class="jk-ok">满足 ≥ 0</span>' : '<span class="jk-bad">不满足</span>') + '。');
    if (ratio) h += p('嵌固稳定比 hp·Ep/(γ0·ha·Ea) = ' + inlineNum(run, 'EMB.ratio') + '。');
    h += p('嵌固深度试算过程见本节附表；最终桩长应同时满足土层总厚度与构造要求。');
    return h;
  }
  function narrateINT(run) {
    var h = p('由剪力零点（ΣEpi = ΣEai，式4.1.14）确定最大弯矩截面：在桩长范围内令主动、被动土压力合力相等，解出零点深度，再对零点取矩得最大弯矩。');
    if (findResult(run, 'INT.z0')) h += p('剪力零点距地表 z0 = ' + inlineNum(run, 'INT.z0') + '，位于所在层顶以下 h = ' + inlineNum(run, 'INT.h') + ' 处。');
    if (findResult(run, 'INT.Mmax')) h += p('桩身最大弯矩标准值 Mmax = ' + inlineNum(run, 'INT.Mmax') + '；最大剪力标准值 Vmax = ' + inlineNum(run, 'INT.Vmax') + '；坑底处剪力 V_H = ' + inlineNum(run, 'INT.V_H') + '。');
    h += p('上述内力均为标准值，内力图可在「③ 计算与结果」页查看；设计值按式（4.1.15）/（4.1.19）乘 γ0·γF（γF=1.25）得到。');
    return h;
  }
  function narrateREB(run) {
    var h = p('桩身按圆形截面钢筋混凝土受弯构件设计：弯矩、剪力设计值按式（4.1.15）、（4.1.19）计算，纵筋按式（4.1.16）～（4.1.18）验算受弯承载力，箍筋按式（4.1.20）～（4.1.23）验算。');
    if (findResult(run, 'REB.M')) h += p('弯矩设计值 M = ' + inlineNum(run, 'REB.M') + '，剪力设计值 V = ' + inlineNum(run, 'REB.V') + '。');
    if (findResult(run, 'REB.As_actual')) h += p('实配纵筋面积 As = ' + inlineNum(run, 'REB.As_actual') + '，计算所需面积 As,req = ' + inlineNum(run, 'REB.As_req') + '；受压区圆心角比值 α = ' + inlineNum(run, 'REB.alpha') + '，αt = ' + inlineNum(run, 'REB.alpha_t') + '。');
    if (findResult(run, 'REB.Mu')) h += p('受弯承载力 Mu = ' + inlineNum(run, 'REB.Mu') + '，配筋率 ρ = ' + inlineNum(run, 'REB.rho') + '（最小配筋率 ρmin = ' + inlineNum(run, 'REB.rho_min') + '）。');
    if (findResult(run, 'REB.Vc')) h += p('混凝土受剪承载力 Vc = ' + inlineNum(run, 'REB.Vc') + '，需配箍筋面积 Asv/s = ' + inlineNum(run, 'REB.Asv_s_req') + '，实配配箍率 ρsv = ' + inlineNum(run, 'REB.rho_sv') + '（构造下限 ' + inlineNum(run, 'REB.rho_sv_min') + '）。');
    var checks = (run.checks || []).filter(function (c) { return /^R-SL-0[4568]$/.test(String(c.rule_id || '')); });
    if (checks.length) {
      h += '<h3>构造与承载力校核</h3>' + table(['规则', '结论', '说明'], checks.map(function (c) {
        return [esc(c.rule_id || ''), checkPassText(c.conclusion), esc(c.basis || '')];
      }));
    }
    if (findResult(run, 'CRO.Ag')) {
      h += subTitle('5.2 冠梁设计');
      h += p('冠梁配筋按式（4.1.24）Ag = (0.5～0.8)As 估算：冠梁截面 b×h = ' + inlineNum(run, 'CRO.b') + ' × ' + inlineNum(run, 'CRO.h') + ' m，实配 Ag = ' + inlineNum(run, 'CRO.Ag') + '，估算所需 Ag,req = ' + inlineNum(run, 'CRO.Ag_req') + '。');
    }
    return h;
  }
  function narrateANC(run) {
    var h = p('桩锚支护按逐层开挖、支撑力不变等值梁法分阶段计算锚杆支反力与嵌固深度（式5.1.1～5.1.14）；锚杆按轴心受拉设计并验算抗拔（式5.1.15～5.1.20），腰梁按无限跨梁选型（式5.1.21～5.1.22）。');
    var tItems = moduleResults(run, 'ANC').filter(function (r) { return /^ANC\.(Tk|hd|Mmax|Vmax)/.test(String(r.item_code)); });
    if (tItems.length) {
      h += p('主要支反力与嵌固结果：' + tItems.map(function (r) {
        return (r.item_name || r.item_code) + ' = ' + fmtVal(r.value, r.unit) + (r.unit ? ' ' + r.unit : '') + cite(r);
      }).join('；') + '。');
    }
    return h;
  }
  function narrateNAIL(run) {
    var h = p('土钉墙按放坡开挖计算：先按式（6.1.1）～（6.1.2）求主动区长度，再按式（6.1.3）～（6.1.5）求折减与调整系数，按式（6.1.6）～（6.1.8）求土钉荷载与稳定区长度，最后按式（6.1.9）配筋并做面层构造设计。');
    if (findResult(run, 'NAIL.K')) h += p('主动区长度系数 K = ' + inlineNum(run, 'NAIL.K') + '，加权内摩擦角 φm = ' + inlineNum(run, 'NAIL.phi_m') + '，主动土压力折减系数 ξ = ' + inlineNum(run, 'NAIL.xi') + '。');
    return h;
  }
  function narrateSTB(run) {
    var h = p('按 JGJ 120—2012 与第 7 章方法进行稳定性验算：整体稳定用圆弧滑动条分法搜索最危险滑弧（式7.2.1～7.2.2），并按结构类型验算抗倾覆（式7.3.1～7.3.3）、抗滑移（式7.4.1～7.4.3）、抗隆起（式7.5.1～7.5.4）与抗渗透（式7.6.1～7.6.2）。');
    var pairs = [
      { c: 'STB.Ks', q: 'STB.Ks_req', label: '整体稳定安全系数 Ks', f: '7.2.1' },
      { c: 'STB.Khe', q: 'STB.Khe_req', label: '抗隆起安全系数 Khe', f: '7.5.1' },
      { c: 'STB.Kty', q: 'STB.Kty_req', label: '抗突涌安全系数 Kty', f: '7.6.1' },
      { c: 'STB.Kse', q: 'STB.Kse_req', label: '流土稳定安全系数 Kse', f: '7.6.2' },
      { c: 'STB.Kr', q: 'STB.Kr_req', label: '抗倾覆安全系数 Kr', f: '7.3.1' },
      { c: 'STB.KH', q: 'STB.KH_req', label: '抗滑移安全系数 KH', f: '7.4.1' },
      { c: 'STB.KRL', q: 'STB.KRL_req', label: '软土圆弧滑动安全系数 KRL', f: '7.5.4' }
    ];
    var lines = [];
    pairs.forEach(function (it) {
      var r = findResult(run, it.c);
      if (!r) return;
      var q = findResult(run, it.q);
      var txt = it.label + ' = ' + '<b class="jk-num">' + fmtVal(r.value) + '</b>';
      if (q) txt += ' ≥ 限值 <b class="jk-num">' + fmtVal(q.value) + '</b>：' + (Number(r.value) >= Number(q.value) ? '<span class="jk-ok">满足</span>' : '<span class="jk-bad">不满足</span>');
      txt += '<span class="jk-cite">' + esc(cite(r)) + '</span>';
      lines.push(txt);
    });
    if (lines.length) h += p(lines.join('；<br>') + '。');
    return h;
  }
  function narrateDEW(run) {
    var h = p('地下水控制按第 8 章方法设计：先确定井管埋设深度，再计算影响半径与基坑涌水量，最后确定井数、单井出水量并验算降深（式8.3.1～8.3.22）。');
    if (findResult(run, 'DEW.R')) h += p('影响半径 R = ' + inlineNum(run, 'DEW.R') + '，基坑等效半径 r0 = ' + inlineNum(run, 'DEW.r0') + '，总涌水量 Q = ' + inlineNum(run, 'DEW.Q') + '。');
    if (findResult(run, 'DEW.H_well')) h += p('井管埋设深度 H = ' + inlineNum(run, 'DEW.H_well') + '，单井出水量 q = ' + inlineNum(run, 'DEW.q_well') + '，井数 n = ' + inlineNum(run, 'DEW.n') + ' 口。');
    return h;
  }

  function chapter9(run, opts) {
    var status = (run && run.status) || 'none';
    var stText = STATUS_NAMES[status] || status;
    var failed = ((run && run.checks) || []).filter(function (c) { return c && c.conclusion === '不通过'; });
    var warns = ((run && run.checks) || []).filter(function (c) { return c && c.conclusion === '警告'; });
    var w = ((run && run.warnings) || []).slice();
    var h = '';
    var aiTexts = opts && opts.aiTexts;
    if (aiTexts && aiTexts.ok) {
      h += '<div class="jk-ai">';
      if (aiTexts.abstract) h += p('<b>摘要：</b>' + esc(aiTexts.abstract) + ' <span class="jk-warn">【' + AI_MARK + '】</span>');
      (aiTexts.sections || []).forEach(function (s) {
        h += subTitle(s.title || '9 结论');
        h += p(esc(s.text || ''));
      });
      h += p('<span class="jk-warn">以上为 AI 起草文字（数字已做一致性检查，结果见附表D），正式提交前必须人工确认、补充工程判断并签字。</span>');
      h += '</div>';
    } else {
      h += subTitle('9.1 结论');
      h += p('本次计算运行状态为「' + esc(stText) + '」。' + conclusionText(run, status, failed));
      h += subTitle('9.2 方案合理性');
      h += p(conclusionSummary(run));
      h += subTitle('9.3 需注意事项');
      var notes = [];
      failed.slice(0, 8).forEach(function (c) { notes.push('校验不通过：' + (c.rule_id || '') + ' ' + (c.basis || '')); });
      warns.slice(0, 6).forEach(function (c) { notes.push('提示：' + (c.rule_id || '') + ' ' + (c.basis || '')); });
      w.slice(0, 8).forEach(function (x) { notes.push(String(x)); });
      var matchedBench = detectBenchmarks(run);
      if (matchedBench.length) {
        notes.push('本工程与教材算例（' + matchedBench.map(function (m) { var b = benchOf(m.id); return (b && b.title) || m.id; }).join('、') + '）参数匹配：原书值与本工具值对照、原书例1 中间量疑点说明见第 10 章「算例回归与电算互检」。');
      }
      if (!notes.length) notes.push('未见程序级告警；仍需按人工节点逐项确认参数来源与规范适用性。');
      h += '<ul>' + notes.map(function (n) { return '<li>' + esc(n) + '</li>'; }).join('') + '</ul>';
      h += p('本章为程序按结果表生成的结论（非 AI 起草）。正式提交前须由设计人、指导教师按人工节点确认并签字。');
    }
    h += '<div class="jk-sign">' +
      '<p>设计人（签字）：________________　　日期：____________</p>' +
      '<p>校核人（签字）：________________　　日期：____________</p>' +
      '<p>指导教师（签字）：________________　　日期：____________</p>' +
      '</div>';
    return chapter('结论', '9', h);
  }

  function conclusionText(run, status, failed) {
    if (status === 'verified') return '程序守恒断言与规则校验均已通过，计算结果可作为设计依据。';
    if (status === 'manual') return '计算已完成，但存在 ' + failed.length + ' 项校验不通过（见附表D），应按规范调整支护参数或补充验算后重新计算。';
    if (status === 'failed') return '计算未全部通过（部分模块执行失败），当前结果不能用于设计，请先排查参数与模块错误。';
    if (status === 'blocked') return '参数预检未通过，计算尚未启动，请按提示补齐参数后重新计算。';
    if (status === 'running') return '计算尚在进行中，请等待完成。';
    return '尚未进行计算，请先到「③ 计算与结果」执行计算。';
  }

  function conclusionSummary(run) {
    var sm = (run && run.summary) || {};
    var parts = [];
    function add(label, v, unit, code) {
      if (v == null || !isFinite(Number(v))) return;
      var r = code ? findResult(run, code) : null;
      parts.push(label + ' = <b class="jk-num">' + fmtNum(Number(v)) + '</b>' + (unit ? ' ' + unit : '') + (r ? '<span class="jk-cite">' + esc(cite(r)) + '</span>' : ''));
    }
    add('嵌固深度 hd', sm.hd, 'm', 'EMB.hd');
    add('桩长 L', sm.L, 'm', 'EMB.L');
    add('最大弯矩标准值 Mmax', sm.Mmax, 'kN·m', 'INT.Mmax');
    add('最大剪力标准值 Vmax', sm.Vmax, 'kN', 'INT.Vmax');
    add('整体稳定安全系数 Ks', sm.Ks, '', 'STB.Ks');
    add('抗隆起安全系数 Khe', sm.Khe, '', 'STB.Khe');
    add('流土稳定安全系数 Kse', sm.Kse, '', 'STB.Kse');
    add('涌水量 Q', sm.Q, 'm³/d', 'DEW.Q');
    add('降水井数 n', sm.nWell, '口', 'DEW.n');
    if (!parts.length) return '主要计算结果见第 2～8 章与附表B。';
    return '主要计算结果：' + parts.join('；') + '。各项与规范限值的对比见第 7 章及校验记录；本方案在计算假定范围内成立，超出假定需重新验算。';
  }

  // -------- 附表 --------
  function appendixA(run, state) {
    var snap = (run && run.snapshot) || {};
    var proj = snap.project || (state && state.project) || {};
    var sec = snap.section || (state && state.section) || {};
    var water = snap.water || (state && state.water) || {};
    var load = snap.load || (state && state.load) || {};
    var scheme = snap.scheme || (state && state.scheme) || {};
    var pile = scheme.pile || {};
    var h = p('本表为计算输入参数摘要，完整参数见第 1 章；所有参数均来自项目参数快照（可复算）。');
    h += kvTable([
      ['运行编号 run_id', esc((run && run.run_id) || '—')],
      ['参数快照时间', fmtDateTime((run && run.started_at) || snap.at)],
      ['基坑深度 H（m）', fmtNum(sec.H)],
      ['地面超载 q（kPa）', fmtNum(load.q)],
      ['坑外水位（m）/ 坑内水位（m）', fmtNum(water.out) + ' / ' + fmtNum(water.in)],
      ['渗透系数 k（m/d）/ 给水度 μ', fmtNum(water.k) + ' / ' + fmtNum(water.mu)],
      ['桩径 d（m）/ 桩间距 s（m）', fmtNum(pile.d) + ' / ' + fmtNum(pile.s)],
      ['嵌固深度 hd（m）/ 桩长 L（m）', fmtNum(pile.hd) + ' / ' + fmtNum(pile.L)],
      ['混凝土 / 钢筋', esc(pile.concrete || '—') + ' / ' + esc(pile.steel || '—')],
      ['结构安全等级 / γ0', esc((proj.safety_level != null ? proj.safety_level : '—')) + ' 级 / ' + fmtNum(proj.gamma0)],
      ['土层数 / 土层总厚度（m）', ((snap.layers || (state && state.layers) || []).length) + ' / ' + fmtNum(((snap.layers || (state && state.layers) || []).reduce(function (s, L) { return s + Number(L.thickness || 0); }, 0)))]
    ]);
    return chapter('附表A 参数摘要', '附表A', h);
  }

  function appendixB(run) {
    var results = (run && run.results) || [];
    var h = p('全部结果（共 ' + results.length + ' 条）按模块顺序列出，含结果序号、公式号与核验状态，可逐条回查。');
    if (!results.length) return chapter('附表B 结果汇总', '附表B', h + p('（无结果）'));
    var byModule = {};
    results.forEach(function (r) { var m = moduleOf(r); (byModule[m] = byModule[m] || []).push(r); });
    Object.keys(byModule).forEach(function (m) {
      h += subTitle(MODULE_NAMES[m] || m);
      h += table(['结果序号', 'item_code', '指标', '数值', '单位', '公式号', '类型', '核验状态'],
        byModule[m].map(function (r) {
          return [esc(r.result_id || ''), esc(r.item_code), esc(r.item_name || ''), '<b>' + fmtVal(r.value, r.unit) + '</b>', esc(r.unit || ''), esc(r.formula_code || ''), esc(r.value_type || ''), esc(r.verify_status || '')];
        }));
    });
    return chapter('附表B 结果汇总', '附表B', h);
  }

  function appendixC(run) {
    var codes = [];
    ((run && run.results) || []).forEach(function (r) { if (r.formula_code && codes.indexOf(r.formula_code) < 0) codes.push(r.formula_code); });
    var h = p('本表列出计算书中引用的公式编号与表达式，便于与参考书、规范条文逐条对照。');
    if (!codes.length) return chapter('附表C 公式索引', '附表C', h + p('（本次计算未引用公式编号）'));
    var rows = codes.map(function (code) {
      var card = getFormulaCard(code);
      return [esc('式' + code), esc(card.name), '<span class="jk-footnote">' + esc(card.expression || '—') + '</span>', esc(card.unit || '—'), esc(card.page || '—'), esc(card.clause || '—')];
    });
    h += table(['公式号', '名称', '表达式', '单位', '出处页码', '规范/文献'], rows, 'jk-tbl-book');
    h += p('<span class="jk-footnote">说明：公式编号沿用参考书（李明东、张京伍《土木工程毕业设计指导书——基坑工程方向》）；页码为原书书页，引用前请核对原文。</span>');
    return chapter('附表C 公式索引', '附表C', h);
  }

  function appendixD(run, opts, numberCheck) {
    var checks = (run && run.checks) || [];
    var h = p('本表记录程序核验结果、数字一致性检查与追溯信息。');
    // 核验汇总：22 条规则 + 守恒断言 + 独立路径
    var ruleTotal = (JK.rules && Array.isArray(JK.rules.RULES)) ? JK.rules.RULES.length : 22;
    var ruleChecks = checks.filter(function (c) { return String(c.check_type || '') === '规则校验'; });
    var consChecks = checks.filter(function (c) { return String(c.check_type || '') === '守恒断言'; });
    var indepChecks = checks.filter(function (c) { return String(c.check_type || '') === '独立路径'; });
    function countBy(list, conclusion) { return list.filter(function (c) { return c && c.conclusion === conclusion; }).length; }
    h += table(['核验类别', '总项数', '通过', '不通过', '警告', '说明'], [
      ['规则校验', String(ruleChecks.length), String(countBy(ruleChecks, '通过')), String(countBy(ruleChecks, '不通过')), String(countBy(ruleChecks, '警告')), '规则库共 ' + ruleTotal + ' 条（v3.1 §6.3）；未适用规则标记为跳过'],
      ['守恒断言', String(consChecks.length), String(countBy(consChecks, '通过')), String(countBy(consChecks, '不通过')), String(countBy(consChecks, '警告')), '合力=分力之和、层厚和=总深、桩长=H+hd、单位一致（§6.4）'],
      ['独立路径', String(indepChecks.length), String(countBy(indepChecks, '通过')), String(countBy(indepChecks, '不通过')), String(countBy(indepChecks, '警告')), '跨模块衔接一致性（容差 1%）'],
      ['合计', String(checks.length), String(countBy(checks, '通过')), String(countBy(checks, '不通过')), String(countBy(checks, '警告')), '逐条明细见 D.2']
    ], 'jk-tbl-check-summary');
    h += subTitle('D.1 数字一致性检查');
    h += kvTable([
      ['检查结论', numberCheck.ok ? '<span class="jk-ok">通过</span>' : '<span class="jk-bad">发现 ' + numberCheck.suspects.length + ' 处可疑数字</span>'],
      ['检查数字总数 / 匹配数', numberCheck.total + ' / ' + numberCheck.matched],
      ['豁免数字（公式号/序号/规范号等）', String(numberCheck.ignored)],
      ['检查时间', fmtDateTime(numberCheck.checked_at)]
    ]);
    if (!numberCheck.ok) {
      h += table(['可疑数字', '上下文'], numberCheck.suspects.slice(0, 20).map(function (s) {
        return ['<span class="jk-bad">' + fmtNum(s.number) + '</span>', esc(s.context || '')];
      }));
      h += p('<span class="jk-bad">存在结果表之外的数字，导出前必须核对：正文数字只能引用结果表。</span>');
    }
    if (opts && opts.aiTexts && opts.aiTexts.ok && opts.aiTexts.numberCheck) {
      var aiNc = opts.aiTexts.numberCheck;
      h += p('AI 起草文字的数字一致性：' + (aiNc.ok ? '<span class="jk-ok">通过</span>' : '<span class="jk-bad">未通过（' + aiNc.suspects.length + ' 处）</span>') + '（' + (opts.aiTexts.notice || '') + '）');
    }
    h += subTitle('D.2 校验记录（' + checks.length + ' 项）');
    if (checks.length) {
      h += table(['检查编号', '类型', '规则', '对象', '实际值', '期望/限值', '结论', '依据/说明'],
        checks.map(function (c) {
          return [esc(c.check_id || ''), esc(c.check_type || ''), esc(c.rule_id || ''), esc(c.item_code || c.module || ''),
            fmtVal(c.actual_value, ''), fmtVal(c.expected_value, ''), checkPassText(c.conclusion), esc(c.basis || c.detail || '')];
        }), 'jk-tbl-checks');
    } else {
      h += p('（无校验记录）');
    }
    h += subTitle('D.3 模块执行追溯');
    var trace = (run && run.trace) || [];
    if (trace.length) {
      h += table(['模块', '脚本号', '状态', '耗时(ms)', '输入摘要', '错误'],
        trace.map(function (t) {
          return [esc(t.module || ''), esc(t.script_id || ''), esc(t.status || ''), fmtVal(t.duration_ms, ''), esc(t.input_digest ? JSON.stringify(t.input_digest) : '—'), esc(t.error ? JSON.stringify(t.error) : '—')];
        }), 'jk-tbl-meta');
    }
    h += subTitle('D.4 版本与追溯说明');
    var aiVotes = (run && run.aiVotes) || [];
    var aiGroups = {};
    aiVotes.forEach(function (v) { var k = (v.module || '') + '@' + (v.at || ''); aiGroups[k] = (aiGroups[k] || 0) + 1; });
    h += kvTable([
      ['运行编号', esc((run && run.run_id) || '—')],
      ['开始 / 结束时间', fmtDateTime(run && run.started_at) + ' / ' + fmtDateTime(run && run.finished_at)],
      ['程序版本 / 知识库版本', esc((run && run.versions && run.versions.app) || (JK.version || '1.0.0')) + ' / ' + esc((run && run.versions && run.versions.knowledge) || 'KB-1.0')],
      ['结果条数 / 校验条数', ((run && run.results) || []).length + ' / ' + checks.length],
      ['AI 复核投票记录', String(Object.keys(aiGroups).length) + ' 组 / ' + aiVotes.length + ' 条（模型、温度、结论逐条记录）'],
      ['参数快照', (run && run.snapshot) ? '已保存（可复算）' : '缺失'],
      ['追溯链', '结果序号 → item_code → 公式号 → 脚本执行记录 → 参数快照 → 来源（参数表/人工确认）']
    ]);
    return chapter('附表D 核验与追溯', '附表D', h);
  }

  // ==========================================================================
  // 第10章 算例回归 / 电算互检（对照 JK.data.examples.benchmarks）
  // ==========================================================================
  function nearNum(a, b, tol) {
    if (typeof a !== 'number' || typeof b !== 'number' || !isFinite(a) || !isFinite(b)) return false;
    return Math.abs(a - b) <= Math.max(1e-9, Math.abs(b) * (tol == null ? 0.005 : tol));
  }
  function benchOf(id) {
    var ex = (JK.data && JK.data.examples) || null;
    if (!ex) return null;
    var b = (ex.benchmarks && ex.benchmarks[id]) || null;
    if (!b) return null;
    return b;
  }
  function matchExampleLevel(exId) {
    var ex = (JK.data && JK.data.examples && JK.data.examples[exId]) || null;
    var state = getState();
    var ctx = null;
    try { ctx = (JK.store && typeof JK.store.ctx === 'function') ? JK.store.ctx() : null; } catch (e) { ctx = null; }
    if (!ex || !ctx || exId.indexOf('ex') !== 0) return null;
    var exH = Number(ex.section && ex.section.H);
    if (!isFinite(exH) || !nearNum(ctx.H, exH, 0.005)) return null;
    var exLayers = ex.layers || [], cur = ctx.layers || [];
    if (exLayers.length === cur.length && exLayers.every(function (L, i) {
      return Math.abs(Number(L.thickness) - Number(cur[i].thickness)) <= 0.05 &&
        Math.abs(Number(L.gamma) - Number(cur[i].gamma)) <= 0.3;
    })) return 'full';
    return 'partial';
  }
  function matchDewExample() {
    var ctx = null;
    try { ctx = (JK.store && typeof JK.store.ctx === 'function') ? JK.store.ctx() : null; } catch (e) { ctx = null; }
    var state = getState();
    if (!ctx) return null;
    var name = String((state && state.project && state.project.name) || '');
    if (name.indexOf('例6') >= 0) return 'full';
    var w = ctx.water || {};
    if (nearNum(ctx.H, 12, 0.005) && nearNum(Number(w.k), 1, 0.001) && nearNum(Number(w.mu), 0.2, 0.001) && nearNum(Number(w.aquifer_thickness), 24, 0.05)) return 'full';
    if (nearNum(ctx.H, 12, 0.005) && nearNum(Number(w.k), 1, 0.001) && Number(w.aquifer_thickness) === 0) return 'partial';
    return null;
  }

  /** 候选 item_code 解析：支持精确、前缀、正则（"re:..."）。 */
  function findBenchItem(run, candidates) {
    for (var i = 0; i < candidates.length; i++) {
      var c = candidates[i];
      var r = null;
      if (c.indexOf('re:') === 0) {
        var re;
        try { re = new RegExp(c.slice(3)); } catch (e) { re = null; }
        if (!re) continue;
        r = ((run && run.results) || []).filter(function (x) { return re.test(String(x.item_code)); })[0] || null;
      } else {
        r = findResult(run, c);
        if (!r) {
          r = ((run && run.results) || []).filter(function (x) { return String(x.item_code).indexOf(c) === 0; })[0] || null;
        }
      }
      if (r) return r;
    }
    return null;
  }
  function stateText(key) {
    var state = getState();
    var pile = (state && state.scheme && state.scheme.pile) || {};
    if (key === 'main') return pile.main ? (pile.main.count + 'Φ' + pile.main.dia) : '—';
    if (key === 'stirrup') return pile.stirrup ? ('Φ' + pile.stirrup.dia + '@' + pile.stirrup.spacing) : '—';
    if (key === 'crown') return pile.crown ? (fmtNum(pile.crown.b) + '×' + fmtNum(pile.crown.h) + ' 配 ' + (pile.crown.main ? pile.crown.main.count + 'Φ' + pile.crown.main.dia : '—')) : '—';
    if (key === 'face') {
      var n = (state && state.scheme && state.scheme.nails && state.scheme.nails[0]) || null;
      var f = n && n.face;
      return f ? (f.thickness + 'mm ' + (f.concrete || '') + ' ' + (f.mesh ? 'Φ' + f.mesh.dia + '@' + f.mesh.sx + '×' + f.mesh.sy : '') + (f.strength ? ' + Φ' + f.strength.dia + '加强筋' : '')) : '—';
    }
    return '—';
  }

  var BENCH_ROWS = {
    ex1: [
      { label: '最小嵌固深度 hd,min', book: 4.48, unit: 'm', candidates: ['EMB.hd_req'], tol: 0.01 },
      { label: '采用嵌固深度 hd', book: 4.6, unit: 'm', candidates: ['EMB.hd'], tol: 0.01 },
      { label: '桩长 L', book: 10.0, unit: 'm', candidates: ['EMB.L'], tol: 0.01 },
      { label: '最大弯矩标准值 Mmax', book: 492.29, unit: 'kN·m', candidates: ['INT.Mmax'], tol: 0.02, note: '原书值与书中公式不自洽（见 10.4 说明）' },
      { label: '最大剪力标准值 Vmax', book: 243.43, unit: 'kN', candidates: ['INT.Vmax'], tol: 0.02, note: '原书值与书中公式不自洽（见 10.4 说明）' },
      { label: '桩身纵筋', book: '20Φ18', kind: 'text', stateKey: 'main' },
      { label: '桩身箍筋', book: 'Φ12@200', kind: 'text', stateKey: 'stirrup' },
      { label: '冠梁', book: '0.8×1.0 配 10Φ20', kind: 'text', stateKey: 'crown' }
    ],
    ex2: [
      { label: '第一层锚杆支反力 T1', book: 123.6, unit: 'kN', candidates: ['ANC.T1', 'ANC.Tk_1', 're:^ANC\\.Tk?_?1$', 're:^ANC\\.Tk$'], tol: 0.05 },
      { label: '第二层锚杆支反力 T2', book: 816, unit: 'kN', candidates: ['ANC.T2', 'ANC.Tk_2', 're:^ANC\\.Tk?_?2$'], tol: 0.05 },
      { label: '计算嵌固深度 hd', book: 10.1, unit: 'm', candidates: ['ANC.hd_req', 'ANC.hd'], tol: 0.05 },
      { label: '采用嵌固深度 hd', book: 11, unit: 'm', candidates: ['ANC.hd_input', 'ANC.hd', 'EMB.hd'], tol: 0.05 },
      { label: '桩长 L', book: 23, unit: 'm', candidates: ['ANC.L', 'EMB.L'], tol: 0.05 },
      { label: '最大弯矩标准值 Mmax', book: 1019.2, unit: 'kN·m', candidates: ['ANC.Mmax', 'INT.Mmax'], tol: 0.05 },
      { label: '最大剪力标准值 Vmax', book: 504.66, unit: 'kN', candidates: ['ANC.Vmax', 'INT.Vmax'], tol: 0.05 },
      { label: '第一层锚杆自由段 lf1', book: 12.26, unit: 'm', candidates: ['ANC.lf_1', 're:^ANC\\.lf.*1$'], tol: 0.05 },
      { label: '第二层锚杆自由段 lf2', book: 9.46, unit: 'm', candidates: ['ANC.lf_2', 're:^ANC\\.lf.*2$'], tol: 0.05 },
      { label: '第一层锚固段 la1', book: 7.24, unit: 'm', candidates: ['ANC.la_1', 're:^ANC\\.la.*1$'], tol: 0.05 },
      { label: '第二层锚固段 la2', book: 19.1, unit: 'm', candidates: ['ANC.la_2', 're:^ANC\\.la.*2$'], tol: 0.05 },
      { label: '第一层锚杆配筋 As1', book: 569, unit: 'mm²', candidates: ['ANC.As_1', 're:^ANC\\.As.*1$'], tol: 0.05 },
      { label: '第二层锚杆配筋 As2', book: 3754, unit: 'mm²', candidates: ['ANC.As_2', 're:^ANC\\.As.*2$'], tol: 0.05 },
      { label: '桩身纵筋', book: '16Φ28', kind: 'text', stateKey: 'main' },
      { label: '桩身箍筋', book: 'Φ12@150', kind: 'text', stateKey: 'stirrup' },
      { label: '冠梁', book: '1.2×1.0 配 16Φ22', kind: 'text', stateKey: 'crown' },
      { label: '腰梁选型', book: '2[24', kind: 'wale' }
    ],
    ex3: [
      { label: '第一层土钉处主动土压力 pa1', book: 15.45, unit: 'kPa', candidates: ['NAIL.pa_1', 'NAIL.eak_1', 're:^NAIL\\..*pa.*1$'], tol: 0.02 },
      { label: '第二层土钉处主动土压力 pa2', book: 25.57, unit: 'kPa', candidates: ['NAIL.pa_2', 'NAIL.eak_2', 're:^NAIL\\..*pa.*2$'], tol: 0.02 },
      { label: '加权内摩擦角 φm', book: 29.7, unit: '°', candidates: ['NAIL.phi_m', 're:^NAIL\\.phi'], tol: 0.02 },
      { label: '主动区长度系数 K', book: 0.4, unit: '', candidates: ['NAIL.K'], tol: 0.02 },
      { label: '折减系数 ξ', book: 0.52, unit: '', candidates: ['NAIL.xi'], tol: 0.02 },
      { label: '第一层调整系数 η1', book: 1.09, unit: '', candidates: ['NAIL.eta_1', 're:^NAIL\\.eta.*1$'], tol: 0.03 },
      { label: '第二层调整系数 η2', book: 0.99, unit: '', candidates: ['NAIL.eta_2', 're:^NAIL\\.eta.*2$'], tol: 0.03 },
      { label: '第一层土钉主动区长度 la1', book: 2.32, unit: 'm', candidates: ['NAIL.la_1', 're:^NAIL\\.la.*1$'], tol: 0.02 },
      { label: '第二层土钉主动区长度 la2', book: 1.84, unit: 'm', candidates: ['NAIL.la_2', 're:^NAIL\\.la.*2$'], tol: 0.02 },
      { label: '第一层土钉荷载 Nk1', book: 14.97, unit: 'kN', candidates: ['NAIL.Nk_1', 're:^NAIL\\.Nk.*1$'], tol: 0.03 },
      { label: '第二层土钉荷载 Nk2', book: 24.54, unit: 'kN', candidates: ['NAIL.Nk_2', 're:^NAIL\\.Nk.*2$'], tol: 0.03 },
      { label: '第一层稳定区长度 lw1', book: 1.36, unit: 'm', candidates: ['NAIL.lw_1', 're:^NAIL\\.lw.*1$'], tol: 0.03 },
      { label: '第二层稳定区长度 lw2', book: 2.23, unit: 'm', candidates: ['NAIL.lw_2', 're:^NAIL\\.lw.*2$'], tol: 0.03 },
      { label: '第一层土钉总长 l1', book: 4.0, unit: 'm', candidates: ['NAIL.l_1', 're:^NAIL\\.l_?1$'], tol: 0.03 },
      { label: '第二层土钉总长 l2', book: 4.5, unit: 'm', candidates: ['NAIL.l_2', 're:^NAIL\\.l_?2$'], tol: 0.03 },
      { label: '第一层土钉配筋 As1', book: 99.7, unit: 'mm²', candidates: ['NAIL.As_1', 're:^NAIL\\.As.*1$'], tol: 0.05 },
      { label: '第二层土钉配筋 As2', book: 163.7, unit: 'mm²', candidates: ['NAIL.As_2', 're:^NAIL\\.As.*2$'], tol: 0.05 },
      { label: '面层构造', book: '120mm C25 Φ8@200×200 + Φ16加强筋', kind: 'text', stateKey: 'face' }
    ],
    ex4: [
      { label: '整体稳定安全系数 Ks', book: 1.56, unit: '', candidates: ['STB.Ks'], tol: 0.02 },
      { label: '抗隆起安全系数 Khe', book: 3.79, unit: '', candidates: ['STB.Khe'], tol: 0.02 },
      { label: '流土稳定安全系数 Kse', book: 5.84, unit: '', candidates: ['STB.Kse'], tol: 0.02 },
      { label: '承载力系数 Nq', book: 5.798, unit: '', candidates: ['STB.Nq'], tol: 0.02 },
      { label: '承载力系数 Nc', book: 13.93, unit: '', candidates: ['STB.Nc'], tol: 0.02 },
      { label: '坑外加权平均重度 γm1', book: 15.46, unit: 'kN/m³', candidates: ['STB.gammaM1', 'STB.gM1', 're:^STB\\.gamma.*1$'], tol: 0.02 },
      { label: '坑内加权平均重度 γm2', book: 15.78, unit: 'kN/m³', candidates: ['STB.gammaM2', 'STB.gM2', 're:^STB\\.gamma.*2$'], tol: 0.02 }
    ],
    ex5: [
      { label: '抗倾覆安全系数 Kr', book: 1.51, unit: '', candidates: ['STB.Kr'], tol: 0.05 },
      { label: '抗滑移安全系数 KH', book: 5.0, unit: '', candidates: ['STB.KH'], tol: 0.05 }
    ],
    ex6: [
      { label: '基坑等效半径 r0', book: 29.86, unit: 'm', candidates: ['DEW.r0'], tol: 0.02 },
      { label: '降水影响半径 R', book: 103, unit: 'm', candidates: ['DEW.R'], tol: 0.02 },
      { label: '井管埋设深度 H', book: 15.486, unit: 'm', candidates: ['DEW.H_well', 'DEW.H'], tol: 0.02 },
      { label: '基坑总涌水量 Q', book: 765, unit: 'm³/d', candidates: ['DEW.Q'], tol: 0.02 },
      { label: '降水井数量 n', book: 10, unit: '口', candidates: ['DEW.n'], tol: 0.05 }
    ]
  };

  var BENCH_LAYER_CODES = {
    Ea: { 1: 83.84, 2: 17.64, 3: 130.12, 4: 62.89, 5: 54.62 },
    Ep: { 3: 8.19, 4: 89.71, 5: 598.52 }
  };

  function detectBenchmarks(run) {
    var out = [];
    var ex1 = matchExampleLevel('ex1');
    if (ex1) out.push({ id: 'ex1', level: ex1 });
    var ex2 = matchExampleLevel('ex2');
    if (ex2) out.push({ id: 'ex2', level: ex2 });
    var ex3 = matchExampleLevel('ex3');
    if (ex3) out.push({ id: 'ex3', level: ex3 });
    // 例4/例5 分别是对例2/例3的稳定性验算，参数一致时一并对照
    if (ex2) out.push({ id: 'ex4', level: ex2, derived: 'ex2' });
    if (ex3) out.push({ id: 'ex5', level: ex3, derived: 'ex3' });
    var ex6 = matchDewExample();
    if (ex6) out.push({ id: 'ex6', level: ex6 });
    // 只保留含 benchmarks 定义且当前运行有相应模块结果的项
    return out.filter(function (m) {
      if (!benchOf(m.id)) return false;
      var modules = ({ ex1: ['TY', 'EMB', 'INT', 'REB'], ex2: ['ANC', 'REB'], ex3: ['NAIL', 'FACE'], ex4: ['STB'], ex5: ['STB'], ex6: ['DEW'] })[m.id] || [];
      return modules.some(function (mod) { return moduleResults(run, mod).length > 0; });
    });
  }

  function benchRowHTML(run, row) {
    var book = row.book;
    if (row.kind === 'wale') {
      var w = run && run.tables && run.tables.ANC && run.tables.ANC.wale;
      var g = w && w.governing;
      var toolText = g && g.model ? (g.model + (g.W0_actual ? '（W0=' + g.W0_actual + ' cm³）' : '')) : '—';
      var modelOnly = g && g.model ? g.model : '';
      var same = modelOnly.replace(/\s/g, '') === String(book).replace(/\s/g, '');
      return [esc(row.label), esc(String(book)), esc(toolText), '—', same ? '<span class="jk-ok">一致</span>' : '<span class="jk-warn">差异，需人工核对</span>', g ? esc('tables.wale.governing') : '—'];
    }
    if (row.kind === 'text') {
      var toolText = row.stateKey ? stateText(row.stateKey) : '—';
      var r0 = row.candidates ? findBenchItem(run, row.candidates) : null;
      if (!row.stateKey && r0) toolText = String(r0.value);
      var same = String(toolText).replace(/\s/g, '') === String(book).replace(/\s/g, '');
      return [esc(row.label), esc(String(book)), esc(String(toolText)), '—', same ? '<span class="jk-ok">一致</span>' : '<span class="jk-warn">差异，需人工核对</span>', r0 ? esc((r0.formula_code ? '式' + r0.formula_code + '，' : '') + (r0.result_id || '')) : '—'];
    }
    var r = findBenchItem(run, row.candidates || []);
    if (!r) {
      return [esc(row.label), fmtVal(book) + (row.unit ? ' ' + esc(row.unit) : ''), '—', '—', '<span class="jk-warn">未找到对应结果</span>', '—'];
    }
    var tol = row.tol == null ? 0.05 : row.tol;
    var dev = (typeof book === 'number' && book !== 0) ? ((Number(r.value) - book) / Math.abs(book) * 100) : null;
    var devText = dev == null ? '—' : ((dev >= 0 ? '+' : '') + dev.toFixed(2) + '%');
    var judge;
    if (dev == null) judge = '<span class="jk-warn">无法比较</span>';
    else if (Math.abs(dev) <= tol * 100) judge = '<span class="jk-ok">一致（±' + (tol * 100).toFixed(1) + '% 内）</span>';
    else judge = '<span class="jk-warn">偏差较大，需人工核对</span>';
    var citeText = (r.formula_code ? '式' + r.formula_code + '，' : '') + (r.result_id || '');
    return [esc(row.label), fmtVal(book) + (row.unit ? ' ' + esc(row.unit) : ''), '<b>' + fmtVal(r.value) + '</b>' + (r.unit ? ' ' + esc(r.unit) : ''), devText, judge, esc(citeText || '—')];
  }

  function benchLayerTable(run) {
    var h = '';
    ['Ea', 'Ep'].forEach(function (kind) {
      var bookSet = BENCH_LAYER_CODES[kind];
      if (!bookSet) return;
      var rows = [];
      Object.keys(bookSet).forEach(function (layerNo) {
        var re = new RegExp('^TY\\.L' + layerNo + '\\.' + kind + '$');
        var r = ((run && run.results) || []).filter(function (x) { return re.test(String(x.item_code)); })[0] || null;
        var book = bookSet[layerNo];
        if (!r) {
          rows.push(['第' + layerNo + '层', fmtVal(book) + ' kN/m', '—', '—', '<span class="jk-warn">未找到</span>', '—']);
          return;
        }
        var dev = ((Number(r.value) - book) / Math.abs(book) * 100);
        var judge = Math.abs(dev) <= 1.0 ? '<span class="jk-ok">一致（±1% 内）</span>' : '<span class="jk-warn">偏差 ' + dev.toFixed(2) + '%</span>';
        rows.push(['第' + layerNo + '层', fmtVal(book) + ' kN/m', '<b>' + fmtVal(r.value) + '</b> kN/m', (dev >= 0 ? '+' : '') + dev.toFixed(2) + '%', judge, esc((r.formula_code ? '式' + r.formula_code + '，' : '') + (r.result_id || ''))]);
      });
      if (!rows.length) return;
      h += '<h3>分层' + (kind === 'Ea' ? '主动' : '被动') + '土压力合力对照（kN/m）</h3>';
      h += table(['土层', '原书值', '本工具值', '偏差', '判定', '结果序号 / 公式号'], rows, 'jk-tbl-book');
    });
    return h;
  }

  function chapter10(run) {
    var h = p('本章为「算例回归 / 电算互检」：当当前工程的基坑深度、土层参数与教材算例一致或接近时，程序自动列出「原书值 / 本工具值 / 偏差」，用于说明本工具的计算口径与原书的差异。偏差本身不判定对错——本工具采用精确土压力系数并按公式实现，与原书四舍五入或印刷取值不同属正常现象，最终以人工手算复核与规范条文为准。');
    var matched = detectBenchmarks(run);
    if (!matched.length) {
      h += p('当前工程参数与教材例 1～例 6 均不匹配（或对应模块尚未计算），本章不输出逐项对照。如需做回归对照，可在「① 工程与参数」载入示例工程（例1/例2/例3）后重新计算。');
    } else {
      h += p('自动匹配到 ' + matched.length + ' 个教材算例：' + matched.map(function (m) { var b = benchOf(m.id); return (b && b.title) || m.id; }).join('、') + '。');
      matched.forEach(function (m, idx) {
        var b = benchOf(m.id);
        if (!b) return;
        h += subTitle('10.' + (idx + 1) + ' ' + (b.title || m.id) + '（' + (b.page || '') + '）');
        h += p(m.level === 'full'
          ? '当前工程的基坑深度与土层厚度/重度与该算例一致，逐项对照如下（数据可逐条回查结果序号）。'
          : '当前工程仅基坑深度/支护类型与该算例匹配，土层或桩型已修改；以下对照仅供参考，不能作为正式回归结论，修改处需重新手算核对。');
        var rows = (BENCH_ROWS[m.id] || []).map(function (row) { return benchRowHTML(run, row); });
        if (rows.length) h += table(['对照项', '原书值', '本工具值', '偏差', '判定', '结果序号 / 公式号'], rows, 'jk-tbl-book');
        if (m.id === 'ex1') h += benchLayerTable(run);
        if (b.note) h += p('<span class="jk-footnote jk-ext">原书口径说明：' + esc(b.note) + '</span>');
      });
    }
    // 原书例1 疑点说明：作为正式交代，始终列出（整块为外部引用，不参与数字一致性检查）
    h += '<div class="jk-quote">';
    h += subTitle('10.' + (matched.length + 1) + ' 原书例1 中间量疑点说明（引用前核对）');
    h += p('原书例1（5.4 m 悬臂排桩，p.16～26）有两处中间量与其自身公式不自洽：');
    h += '<ul>' +
      '<li>第 5 层底主动土压力强度 pa5下：原书印为 <b>36.62 kPa</b>（原书 p.20），按式（4.1.1）～（4.1.6）代入应为 <b>32.63 kPa</b>；</li>' +
      '<li>O 点（剪力零点）被动土压力强度：原书印为 <b>162.13 kPa</b>（原书 p.24），按式（4.1.3）/（4.1.6）应为 <b>233.35 + 49.2h</b> 形式（随深度 h 变化），二者不能同时自洽。</li>' +
      '</ul>';
    h += p('因此原书表末 Mmax = 492.29 kN·m、Vmax = 243.43 kN（原书 p.25）<b>无法由书中公式复算</b>；书内 p.33 配筋计算又代入了 492.49 kN·m，前后相差 0.20 kN·m。本工具按公式正确计算（系数取精确 tan² 值，不采用原书四舍五入的 0.7/0.61 等），故本工具 Mmax、Vmax 与书值存在差异，这是口径差异而非算错，已在第 10 章逐项列出。论文引用时建议：数值统一取一种口径，并注明“按原书第×页”或“按本工具计算”；若需与书值严格一致，应同时采用原书的四舍五入取值并在文中说明。');
    h += p('<span class="jk-footnote">依据：李明东、张京伍《土木工程毕业设计指导书——基坑工程方向》式（4.1.1）～（4.1.14）及 p.20、p.24、p.25；JGJ 120—2012。本工具不代替手算复核，算例回归结果供教学对照使用。</span>');
    h += '</div>';
    return chapter('算例回归与电算互检', '10', h);
  }


  function build(run, opts) {
    opts = opts || {};
    run = getRun(run);
    var state = getState();
    if (!run) {
      var notice = '<section class="jk-chapter"><h1>计算书</h1>' +
        '<div class="jk-note"><p><b>尚未进行计算，无法生成计算书。</b></p>' +
        '<p>请按以下步骤操作：① 在「① 工程与参数」录入或载入示例工程 → ② 在「② 支护方案」确认支护参数 → ③ 在「③ 计算与结果」点击「开始计算」→ ④ 回到本页预览并导出。</p>' +
        '<p>计算与导出为离线功能，不需要 API Key。</p></div></section>';
      return {
        ok: false,
        error: { code: 'NO_RESULT', message: '尚未计算，无法生成计算书' },
        html: notice, title: '基坑支护设计计算书', chapters: [], meta: {},
        warnings: ['尚未计算'], numberCheck: { total: 0, matched: 0, ignored: 0, suspects: [], ok: true }
      };
    }
    var meta = {
      project: (state && state.project && state.project.name) || (run.snapshot && run.snapshot.project && run.snapshot.project.name) || '未命名工程',
      run_id: run.run_id, status: run.status, generated_at: nowISO(),
      version: (run.versions && run.versions.app) || (JK.version || '1.0.0'),
      knowledge: (run.versions && run.versions.knowledge) || 'KB-1.0'
    };
    var aiTexts = opts.aiTexts || null;
    var chapters = [
      { id: 'cover', no: '', title: '封面', html: coverChapter(run, state, { preview: !!opts.preview }) },
      { id: 'ch1', no: '1', title: '设计条件', html: chapter1(run, state) },
      { id: 'ch2', no: '2', title: '土压力', html: moduleChapter(run, '2', '土压力', ['TY'], function () { return narrateTY(run); }) },
      { id: 'ch3', no: '3', title: '嵌固深度', html: moduleChapter(run, '3', '嵌固深度', ['EMB'], function () { return narrateEMB(run); }) },
      { id: 'ch4', no: '4', title: '内力', html: moduleChapter(run, '4', '内力', ['INT'], function () { return narrateINT(run); }) },
      { id: 'ch5', no: '5', title: '桩身配筋与冠梁', html: moduleChapter(run, '5', '桩身配筋与冠梁', ['REB', 'CRO'], function (mod) { return mod === 'REB' ? narrateREB(run) : ''; }) },
      { id: 'ch6', no: '6', title: '锚杆 / 土钉 / 面层', html: moduleChapter(run, '6', '锚杆 / 土钉 / 面层', ['ANC', 'NAIL', 'FACE'], function (mod) { return mod === 'ANC' ? narrateANC(run) : (mod === 'NAIL' ? narrateNAIL(run) : ''); }) },
      { id: 'ch7', no: '7', title: '稳定性验算', html: moduleChapter(run, '7', '稳定性验算', ['STB'], function () { return narrateSTB(run); }) },
      { id: 'ch8', no: '8', title: '地下水控制', html: moduleChapter(run, '8', '地下水控制', ['DEW'], function () { return narrateDEW(run); }) },
      { id: 'ch9', no: '9', title: '结论', html: chapter9(run, { aiTexts: aiTexts }) },
      { id: 'ch10', no: '10', title: '算例回归与电算互检', html: chapter10(run) },
      { id: 'apA', no: '附表A', title: '参数摘要', html: appendixA(run, state) },
      { id: 'apB', no: '附表B', title: '结果汇总', html: appendixB(run) },
      { id: 'apC', no: '附表C', title: '公式索引', html: appendixC(run) },
      { id: 'apD', no: '附表D', title: '核验与追溯', html: appendixD(run, { aiTexts: aiTexts }, { total: 0, matched: 0, ignored: 0, suspects: [], ok: true }) }
    ];

    var body = chapters.map(function (c) { return c.html; }).join('\n');
    // 数字一致性检查：正文 + AI 文字 + 附表（全部数字应可追溯到结果表/参数表）
    var plainForCheck = body;
    if (aiTexts && aiTexts.ok) {
      plainForCheck += '\n' + (aiTexts.abstract || '') + '\n' + (aiTexts.sections || []).map(function (s) { return s.text || ''; }).join('\n');
    }
    var numberCheck = checkNumbers(plainForCheck, run, { includeParams: true });
    // 用真实检查结果重渲染附表D
    chapters[chapters.length - 1].html = appendixD(run, { aiTexts: aiTexts }, numberCheck);

    var warnings = [];
    if (run.status === 'manual' || run.status === 'failed' || run.status === 'blocked') {
      warnings.push('运行状态为「' + (STATUS_NAMES[run.status] || run.status) + '」，正式提交前需人工处理校验不通过项。');
    }
    if (!numberCheck.ok) warnings.push('数字一致性检查发现 ' + numberCheck.suspects.length + ' 处可疑数字（见附表D）。');
    if (aiTexts && aiTexts.ok && aiTexts.needs_rewrite) warnings.push('AI 起草文字存在结果表之外的数字，需人工修改。');
    var aiWarnGroups = {};
    (run.aiVotes || []).forEach(function (v) {
      if (!v) return;
      var k = (v.module || '') + '@' + (v.at || '');
      if (v.final_verdict && v.final_verdict !== 'pass') aiWarnGroups[k] = 1;
    });
    var aiWarn = Object.keys(aiWarnGroups).length;
    if (aiWarn) warnings.push('有 ' + aiWarn + ' 组 AI 复核记录未通过/待人工（见附表D），正式提交前需人工确认。');

    var html = '<div class="jk-report-body">' + chapters[0].html + chapters.slice(1).map(function (c) { return c.html; }).join('\n') + '</div>';
    return {
      ok: true,
      html: html, body: chapters.map(function (c) { return c.html; }).join('\n'),
      title: '基坑支护设计计算书', chapters: chapters, meta: meta,
      warnings: warnings, numberCheck: numberCheck,
      stats: { results: (run.results || []).length, checks: (run.checks || []).length, modules: Object.keys((function () { var m = {}; (run.results || []).forEach(function (r) { m[moduleOf(r)] = 1; }); return m; })()) }
    };
  }

  // ==========================================================================
  // 预览 / 导出 Word / 打印
  // ==========================================================================
  function ensurePreviewStyle() {
    try {
      var doc = root.document;
      if (!doc || !doc.head) return;
      if (doc.getElementById('jk-report-style')) return;
      var style = doc.createElement('style');
      style.id = 'jk-report-style';
      style.type = 'text/css';
      style.appendChild(doc.createTextNode(DOC_CSS + '\n.jk-report-body{max-width:820px;margin:0 auto;padding:8px 4px;}\n.jk-report-body .jk-chapter{page-break-before:auto;}\n.jk-report-body h1{font-size:18px;}\n.jk-report-body h2{font-size:15px;}\n.jk-report-body p{text-indent:0;}\n.jk-report-body table.jk-tbl{font-size:12px;}\n'));
      doc.head.appendChild(style);
    } catch (e) { /* 忽略 */ }
  }

  function resolveEl(target) {
    if (!target) return null;
    if (typeof target === 'string') {
      var doc = root.document;
      if (!doc) return null;
      var id = target.charAt(0) === '#' ? target.slice(1) : target;
      return doc.getElementById(id);
    }
    return target;
  }

  function render(target, opts) {
    opts = opts || {};
    ensurePreviewStyle();
    var result = build(null, { preview: true, aiTexts: opts.aiTexts });
    var el = resolveEl(target || '#report-preview');
    if (el) {
      el.innerHTML = result.html;
      el.setAttribute('data-generated-at', result.meta && result.meta.generated_at || '');
    }
    renderStatus(null, result);
    return result;
  }

  function renderStatus(target, result) {
    if (!result) result = build(null, { preview: true });
    var el = resolveEl(target || '#report-status');
    if (!el) return result;
    var nc = result.numberCheck || { ok: true, total: 0, matched: 0, suspects: [] };
    var html = '<div class="jk-status">';
    if (!result.ok) {
      html += '<p class="jk-bad"><b>尚未计算</b></p><p>' + esc((result.error && result.error.message) || '请先完成计算。') + '</p>';
      el.innerHTML = html + '</div>';
      return result;
    }
    html += '<p><b>数字一致性：</b>' + (nc.ok ? '<span class="jk-ok">通过</span>（检查 ' + nc.total + ' 个数字，均可在结果表/参数表中找到）' : '<span class="jk-bad">' + nc.suspects.length + ' 处可疑</span>') + '</p>';
    html += '<p><b>运行状态：</b>' + esc(STATUS_NAMES[(result.meta || {}).status] || (result.meta || {}).status || '—') + '</p>';
    html += '<p><b>结果条数：</b>' + ((result.stats && result.stats.results) || 0) + ' 条；<b>校验：</b>' + ((result.stats && result.stats.checks) || 0) + ' 项</p>';
    html += '<p><b>生成时间：</b>' + fmtDateTime((result.meta || {}).generated_at) + '</p>';
    if (result.warnings && result.warnings.length) {
      html += '<p class="jk-warn"><b>导出前提示：</b></p><ul>' + result.warnings.map(function (w) { return '<li class="jk-warn">' + esc(w) + '</li>'; }).join('') + '</ul>';
    } else {
      html += '<p class="jk-ok">未发现需要处理的问题，可以导出。</p>';
    }
    html += '<p class="jk-footnote">数字来自计算结果表；AI 文字（若有）已做一致性检查。</p>';
    el.innerHTML = html + '</div>';
    return result;
  }

  function safeFilename(name, ext) {
    var s = String(name || '计算书').replace(/[\\/:*?"<>|\r\n\t]/g, '_').replace(/^\.+/, '').trim();
    if (!s) s = '计算书';
    return s + ext;
  }

  function buildWordDocument(result) {
    var meta = result.meta || {};
    var title = esc((meta.project || '未命名工程') + ' 基坑支护设计计算书');
    var header = '<div style="mso-element:header" id="h1"><p class="MsoHeader">' + esc(meta.project || '基坑工程') + ' — 基坑支护设计计算书</p></div>';
    var footer = '<div style="mso-element:footer" id="f1"><p class="MsoFooter">第 <span style="mso-field-code:PAGE">1</span> 页 / 共 <span style="mso-field-code:NUMPAGES">1</span> 页</p></div>';
    var pageCss = '@page WordSection1 {size:595.3pt 841.9pt; margin:72pt 63pt 72pt 63pt; mso-header-margin:42.5pt; mso-footer-margin:49.6pt; mso-header:h1; mso-footer:f1; mso-paper-source:0;} div.WordSection1 {page:WordSection1;}';
    return '<!DOCTYPE html><html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40">' +
      '<head><meta charset="utf-8"><meta http-equiv="Content-Type" content="text/html; charset=utf-8">' +
      '<title>' + title + '</title>' +
      '<!--[if gte mso 9]><xml><w:WordDocument><w:View>Print</w:View><w:Zoom>100</w:Zoom><w:DoNotOptimizeForBrowser/></w:WordDocument></xml><![endif]-->' +
      '<style>' + pageCss + '\n' + DOC_CSS + '\nbody{margin:0;} .MsoHeader,.MsoFooter{font-family:"宋体",SimSun,serif;font-size:9pt;color:#333;border:none;text-align:center;} p.MsoHeader,p.MsoFooter{text-indent:0;}</style>' +
      '</head><body><div class="WordSection1">' + header + footer + result.html + '</div></body></html>';
  }

  function exportWord(opts) {
    opts = opts || {};
    // 兼容 UI 直接传入 run 对象（rep.exportWord(run)）
    if (!opts.run && Array.isArray(opts.results) && opts.run_id) {
      opts = { run: opts, aiTexts: opts.aiTexts || null };
    }
    // 若 UI 已生成 AI 报告文字但未显式传入，从 JK.ui 状态读取（AI 起草内容随导出嵌入第9章）
    if (!opts.aiTexts && JK.ui && typeof JK.ui.getUiState === 'function') {
      try {
        var uiState = JK.ui.getUiState();
        if (uiState && uiState.aiReportTexts) opts.aiTexts = uiState.aiReportTexts;
      } catch (e) { /* 忽略 */ }
    }
    var result = build(opts.run || null, { aiTexts: opts.aiTexts || null });
    if (!result.ok) return { ok: false, error: result.error, message: '尚未计算，无法导出计算书。请先完成计算。' };
    var doc = buildWordDocument(result);
    var meta = result.meta || {};
    var filename = opts.filename || safeFilename((meta.project || '基坑工程') + '-基坑支护设计计算书-' + new Date().toISOString().slice(0, 10).replace(/-/g, ''), '.doc');
    try {
      var docObj = root.document;
      if (!docObj || !root.Blob || !root.URL || typeof root.URL.createObjectURL !== 'function') {
        return { ok: false, error: { code: 'NO_DOM', message: '当前环境不支持文件下载（需在浏览器中打开页面）' }, filename: filename, result: result };
      }
      var blob = new root.Blob(['\ufeff' + doc], { type: 'application/msword;charset=utf-8' });
      var url = root.URL.createObjectURL(blob);
      var a = docObj.createElement('a');
      a.href = url;
      a.download = filename;
      a.style.display = 'none';
      docObj.body.appendChild(a);
      a.click();
      setTimeout(function () {
        try { docObj.body.removeChild(a); } catch (e) { /* 忽略 */ }
        try { root.URL.revokeObjectURL(url); } catch (e) { /* 忽略 */ }
      }, 3000);
      return {
        ok: true, filename: filename, bytes: blob.size,
        warnings: result.warnings, numberCheck: result.numberCheck,
        message: '已生成 Word 文件：' + filename + '（数字一致性' + (result.numberCheck.ok ? '通过' : '未通过，请核对）')
      };
    } catch (e) {
      return { ok: false, error: { code: 'EXPORT_FAILED', message: String(e && e.message || e) }, filename: filename, result: result };
    }
  }

  function printReport() {
    try {
      if (root.document && typeof root.print === 'function') {
        render('#report-preview', {});
        root.print();
        return { ok: true };
      }
      return { ok: false, error: { code: 'NO_DOM', message: '当前环境不支持打印' } };
    } catch (e) {
      return { ok: false, error: { code: 'PRINT_FAILED', message: String(e && e.message || e) } };
    }
  }

  var pre = {
    version: VERSION,
    VERSION: VERSION,
    AI_MARK: AI_MARK,
    SECTIONS: SECTIONS,
    MODULE_NAMES: MODULE_NAMES,
    getChapters: function () { return SECTIONS.slice(); },
    getFormulaCard: getFormulaCard,
    checkNumbers: checkNumbers,
    build: build,
    // 供 UI/测试直接取正文 HTML 字符串
    buildHTML: function (run, opts) {
      var res = build(run && run.results ? run : null, opts || {});
      return res && res.ok ? res.html : '';
    },
    render: render,
    renderStatus: renderStatus,
    preview: function (opts) { return render('#report-preview', opts); },
    exportWord: exportWord,
    exportDoc: exportWord,
    downloadWord: exportWord,
    // 供测试/预览：返回完整 Word(.doc HTML) 文档字符串，不触发下载
    buildWordDocument: function (run, opts) {
      var res = build(run && run.results ? run : null, { aiTexts: (opts && opts.aiTexts) || null });
      if (!res.ok) return '';
      return buildWordDocument(res);
    },
    print: printReport,
    printReport: printReport,
    docCSS: DOC_CSS
  };
  JK.report = pre;
  if (typeof module !== 'undefined' && module.exports) module.exports = pre;
})();
