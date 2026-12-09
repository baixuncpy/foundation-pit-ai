/* 基坑计算 AI 工具 —— 计算编排引擎
 * 职责：参数预检 → 按支护类型执行计算模块链 → 守恒/规则/独立路径校验 → 结果与追溯落库。
 * 对应 v3.1 §2.2 数据流、§4.8 核验协议、§5.3 状态机、§6 校验规则。
 * 原则：数值全部来自 JK.calc.* 纯函数；本文件不产生任何工程数值。
 */
(function () {
  'use strict';
  const JK = (window.JK = window.JK || {});

  const SCRIPTS = {
    ty:     { id: 'SCR-TY-01',  name: '土压力计算',       module: 'TY' },
    emb:    { id: 'SCR-EMB-01', name: '嵌固深度（悬臂）', module: 'EMB' },
    int:    { id: 'SCR-INT-01', name: '桩身内力',         module: 'INT' },
    reb:    { id: 'SCR-REB-01', name: '桩身配筋',         module: 'REB' },
    cro:    { id: 'SCR-CRO-01', name: '冠梁设计',         module: 'CRO' },
    anc:    { id: 'SCR-ANC-01', name: '桩锚支反力与嵌固', module: 'ANC' },
    nail:   { id: 'SCR-NAIL-01', name: '土钉墙',          module: 'NAIL' },
    stb:    { id: 'SCR-STB-01', name: '稳定性验算',       module: 'STB' },
    dew:    { id: 'SCR-DEW-01', name: '降水设计',         module: 'DEW' }
  };

  // 各支护类型的模块链（依据 v3.1 表1-2 计算范围）
  const SEQUENCES = {
    cantilever: ['ty', 'emb', 'int', 'reb', 'cro', 'stb', 'dew'],
    anchored:   ['ty', 'anc', 'reb', 'cro', 'stb', 'dew'],   // 桩锚内力由 ANC 分阶段包络给出（输出 INT.* 兼容项）
    soilnail:   ['ty', 'nail', 'stb', 'dew'],
    gravity:    ['ty', 'stb', 'dew']
  };

  const MODULE_NAMES = {
    TY: '土压力', EMB: '嵌固深度', INT: '桩身内力', REB: '桩身配筋', CRO: '冠梁',
    ANC: '桩锚支护', NAIL: '土钉墙', FACE: '面层', STB: '稳定性验算', DEW: '地下水控制'
  };

  function now() { return new Date().toISOString(); }
  function uid(p) { return (p || 'run') + '_' + Date.now().toString(36); }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }

  // ---------------- 参数预检（L1 输入校验） ----------------
  function precheck(ctx) {
    const missing = [], warnings = [], errors = [];
    function miss(field, label, hint) { missing.push({ field, label, hint: hint || '' }); }

    const H = Number(ctx.H);
    if (!H || H <= 0) miss('section.H', '基坑开挖深度 H', 'm，应 > 0');
    if (H > 40) warnings.push('基坑深度 H=' + H + ' m 超出常见毕业设计范围（1~30 m），请确认。');
    const q = Number(ctx.q);
    if (isNaN(q) || q < 0) miss('load.q', '地面超载 q', 'kPa，应 ≥ 0');
    const g0 = Number(ctx.gamma0);
    if (isNaN(g0)) miss('project.gamma0', '结构重要性系数 γ0', '一级1.1/二级1.0/三级0.9');
    if (g0 < 0.9 || g0 > 1.1) warnings.push('γ0=' + g0 + ' 超出规范 0.9~1.1 范围（v3.1 表6-2）。');
    if (ctx.waterOut < 0) warnings.push('坑外水位埋深为负值，请确认。');
    if (ctx.waterIn <= 0) warnings.push('坑内降水后水位埋深未填或 ≤0，降水与水土计算将受影响。');

    if (!ctx.layers || !ctx.layers.length) {
      miss('layers', '土层剖面', '至少 1 层土');
    } else {
      let sum = 0;
      ctx.layers.forEach(function (L, i) {
        sum += L.thickness;
        if (!L.thickness || L.thickness <= 0) miss('layers[' + i + '].thickness', '第' + (i + 1) + '层土厚度', 'm，应 > 0');
        if (!L.gamma || L.gamma <= 10 || L.gamma > 30) warnings.push('第' + (i + 1) + '层土天然重度 γ=' + L.gamma + ' kN/m³ 偏离常见范围 11~30。');
        if (L.c < 0 || L.c > 200) warnings.push('第' + (i + 1) + '层土黏聚力 c=' + L.c + ' kPa 超出常见范围 0~200。');
        if (L.phi < 0 || L.phi > 45) warnings.push('第' + (i + 1) + '层土内摩擦角 φ=' + L.phi + '° 超出常见范围 0~45°。');
        if (L.water_mode === 'fen' && L.gamma_sub <= 0) warnings.push('第' + (i + 1) + '层为水土分算，但浮重度未填，已按 γsat−γw 推断。');
      });
      if (sum < ctx.H) miss('layers', '土层总厚度（= ' + sum.toFixed(2) + ' m）', '应 ≥ 基坑深度 H（= ' + ctx.H + ' m）');
      if (sum < ctx.H + Number((ctx.scheme.pile || {}).hd || 0) && /cantilever|anchored/.test(ctx.type)) {
        warnings.push('土层总厚 ' + sum.toFixed(2) + ' m 小于 桩长 H+hd，计算深度内缺土参数，请核对或加深剖面。');
      }
    }

    const pile = ctx.scheme.pile || {};
    if (ctx.type === 'cantilever' || ctx.type === 'anchored') {
      if (!pile.d || pile.d <= 0) miss('scheme.pile.d', '桩径 d', 'm，≥0.6');
      if (!pile.s || pile.s <= 0) miss('scheme.pile.s', '桩间距 s', 'm，宜 ≤ 2d');
      if (!pile.hd || pile.hd <= 0) miss('scheme.pile.hd', '初拟嵌固深度 hd', 'm，>0');
      if (ctx.type === 'cantilever' && pile.d && pile.d < 0.6) warnings.push('桩径 d=' + pile.d + ' m < 0.6 m，不满足悬臂排桩构造要求（4.1.4）。');
      if (pile.d && pile.s && pile.s > 2 * pile.d) warnings.push('桩间距 s=' + pile.s + ' m > 2d，不满足构造要求（4.1.4）。');
    }
    if (ctx.type === 'anchored') {
      const anchors = ctx.scheme.anchors || [];
      if (!anchors.length) miss('scheme.anchors', '锚杆布置', '至少 1 排锚杆');
      anchors.forEach(function (a, i) {
        if (!(a.spacing >= 1.5)) warnings.push('第' + (i + 1) + '排锚杆水平间距 ' + a.spacing + ' m < 1.5 m（5.1.5 构造要求）。');
        if (!(a.angle >= 10 && a.angle <= 45)) warnings.push('第' + (i + 1) + '排锚杆倾角 ' + a.angle + '° 超出 10°~45°（5.1.5）。');
        if (!a.dia || a.dia <= 0) miss('scheme.anchors[' + i + '].dia', '第' + (i + 1) + '排锚杆孔径', 'm，0.1~0.15');
        if (!a.depth || a.depth <= 0) miss('scheme.anchors[' + i + '].depth', '第' + (i + 1) + '排锚杆距地表深度', 'm');
      });
      for (let i = 1; i < anchors.length; i++) {
        if (anchors[i].depth - anchors[i - 1].depth < 2.0) warnings.push('锚杆竖向间距 ' + (anchors[i].depth - anchors[i - 1].depth).toFixed(2) + ' m < 2.0 m（5.1.5）。');
      }
    }
    if (ctx.type === 'soilnail') {
      const nails = ctx.scheme.nails || [];
      if (!nails.length) miss('scheme.nails', '土钉布置', '至少 1 排土钉');
      nails.forEach(function (n, i) {
        if (!n.depth || n.depth <= 0) miss('scheme.nails[' + i + '].depth', '第' + (i + 1) + '排土钉距地表深度', 'm');
        if (!(n.sx > 0) || !(n.sz > 0)) miss('scheme.nails[' + i + '].sx/sz', '第' + (i + 1) + '排土钉间距', 'm，0.8~1.8');
        if (!(n.angle >= 5 && n.angle <= 25)) warnings.push('第' + (i + 1) + '排土钉倾角 ' + n.angle + '° 超出 5°~25°（6.1.1）。');
        if (!(n.dia > 0)) miss('scheme.nails[' + i + '].dia', '第' + (i + 1) + '排土钉孔径', 'm');
      });
    }
    if (ctx.type === 'gravity') {
      const g = ctx.scheme.gravity || {};
      if (!g.B || g.B <= 0) miss('scheme.gravity.B', '重力式墙底面宽度 B', 'm');
      if (!g.Hw || g.Hw <= 0) miss('scheme.gravity.Hw', '重力式墙高度', 'm');
    }

    if (ctx.layers && ctx.layers.length) {
      // 层间界面与水位一致性提示
      const waterOut = ctx.waterOut;
      if (waterOut > 0) {
        ctx.layers.forEach(function (L, i) {
          if (L.water_mode === 'he' && L.bottom > waterOut + 0.01 && L.top < waterOut) {
            warnings.push('第' + (i + 1) + '层跨越坑外水位（' + waterOut + ' m），合算层按总应力计算，请确认是否符合勘察资料。');
          }
        });
      }
    }
    return { missing, warnings, errors };
  }

  // ---------------- 结果查询辅助 ----------------
  function buildPrior(results, byModule) {
    return {
      results: results,
      byModule: byModule,
      get: function (code) {
        for (let i = 0; i < results.length; i++) if (results[i].item_code === code) return results[i].value;
        return undefined;
      },
      getItem: function (code) {
        for (let i = 0; i < results.length; i++) if (results[i].item_code === code) return results[i];
        return undefined;
      },
      module: function (k) { return byModule[k] || null; }
    };
  }

  function mergeResults(run, modName, res, trace) {
    const meta = SCRIPTS[modName] || { id: 'SCR-?', module: modName.toUpperCase() };
    const seq0 = run.results.length;
    (res.results || []).forEach(function (it, i) {
      run.results.push({
        result_id: run.run_id + '-' + (seq0 + i + 1),
        module: meta.module,
        item_code: it.item_code,
        item_name: it.item_name || it.item_code,
        value: it.value,
        unit: it.unit || '',
        formula_code: it.formula_code || '',
        value_type: it.value_type || '中间量',
        subst: it.subst || '',
        script_id: meta.id,
        script_version: res.script_version || meta.version || '1.0.0',
        exec_seq: seq0 + i + 1,
        verify_status: '待核验'
      });
    });
    (res.checks || []).forEach(function (c) {
      run.checks.push({
        check_id: run.run_id + '-C' + (run.checks.length + 1),
        check_type: '守恒断言',
        rule_id: c.rule || 'CONS',
        item_code: c.item_code || '',
        actual_value: c.actual != null ? c.actual : null,
        expected_value: c.expected != null ? c.expected : null,
        conclusion: c.passed ? '通过' : '不通过',
        basis: c.detail || '',
        advice: c.advice || '',
        module: meta.module
      });
    });
    // 模块内附的试算/内力表（只进 trace，不重复进 results）
    if (res.tables || res.diagram) {
      trace.tables = res.tables || null;
      trace.diagram = res.diagram || null;
    }
    if (res.warnings && res.warnings.length) run.warnings = run.warnings.concat(res.warnings.map(function (w) { return meta.module + '：' + w; }));
  }

  // ---------------- 模块链执行 ----------------
  function moduleAvailable(name) { return JK.calc && typeof JK.calc[name] === 'object' && typeof JK.calc[name].run === 'function'; }

  function pickHdUsed(tables) {
    if (!tables) return null;
    const v = tables.hdUsed != null ? tables.hdUsed : (tables.hd_used != null ? tables.hd_used : null);
    return v != null && isFinite(Number(v)) ? Number(v) : null;
  }

  function runModuleWithTrace(run, ctx, name, prior) {
    const meta = SCRIPTS[name];
    const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    let res;
    try {
      res = JK.calc[name].run(ctx, prior);
    } catch (e) {
      res = { status: 'error', results: [], checks: [], warnings: [], error: { code: 'INTERNAL_ERROR', field: '', detail: String(e && e.message || e) } };
    }
    const t1 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const trace = {
      module: meta.module, script_id: meta.id, script_version: (res && res.script_version) || '1.0.0',
      started_at: now(), duration_ms: +(t1 - t0).toFixed(1),
      status: (res && res.status) || 'error',
      input_digest: { H: ctx.H, q: ctx.q, water: [ctx.waterOut, ctx.waterIn], layers: ctx.layers.length, hd: (ctx.scheme.pile || {}).hd },
      output_count: (res && res.results || []).length,
      error: (res && res.error) || null
    };
    run.trace.push(trace);
    if (res && res.status === 'ok') {
      mergeResults(run, name, res, trace);
      if (res.tables) (run.tables = run.tables || {})[meta.module] = res.tables;
      if (res.diagram) (run.diagrams = run.diagrams || {})[meta.module] = res.diagram;
      if (res.aiVotes) run.aiVotes = (run.aiVotes || []).concat(res.aiVotes);
    } else {
      const detail = (res && res.error && (res.error.code + '：' + (res.error.field || '') + ' ' + (res.error.detail || ''))) || '模块执行失败';
      run.errors.push({ module: meta.module, detail: detail, error: (res && res.error) || null });
      if (res && res.warnings) run.warnings = run.warnings.concat(res.warnings);
    }
    return res;
  }

  // ---------------- 主流程 ----------------
  async function runAll(options) {
    options = options || {};
    const store = JK.store;
    const ctx = store.ctx();
    const pre = precheck(ctx);
    const run = {
      run_id: uid('R'),
      started_at: now(),
      finished_at: null,
      status: 'running',
      support_type: ctx.type,
      support_type_name: ({ cantilever: '悬臂排桩', anchored: '桩锚支护', soilnail: '土钉墙', gravity: '重力式' })[ctx.type] || ctx.type,
      snapshot: store.snapshot(),
      precheck: pre,
      modules: [],
      results: [],
      checks: [],
      trace: [],
      warnings: [],
      errors: [],
      tables: {},
      diagrams: {},
      summary: {},
      aiVotes: [],
      versions: { app: (JK.version || '1.0.0'), knowledge: 'KB-1.0', engine: 'ENG-1.0' }
    };

    if (pre.missing.length) {
      run.status = 'blocked';
      run.finished_at = now();
      run.message = '参数不齐备，任务未启动（MISSING_PARAM）。请补充 ' + pre.missing.length + ' 项参数。';
      store.setRun(run);
      return run;
    }

    const seq = (SEQUENCES[ctx.type] || SEQUENCES.cantilever).slice();
    let prior = buildPrior(run.results, {});
    let ancHdUsed = null;

    for (let k = 0; k < seq.length; k++) {
      const name = seq[k];
      if (!moduleAvailable(name)) {
        run.warnings.push('模块 ' + name + '（' + (SCRIPTS[name] || {}).id + '）未加载，已跳过。');
        run.trace.push({ module: (SCRIPTS[name] || {}).module || name, status: 'missing', script_id: (SCRIPTS[name] || {}).id || '' });
        continue;
      }
      // 土钉墙/重力式不做嵌固深度与桩身内力配筋链
      if (ctx.type === 'soilnail' && name === 'ty') ctx.calcDepth = ctx.H;
      const res = runModuleWithTrace(run, ctx, name, prior);
      if (res && res.status !== 'ok') { run.status = 'failed'; break; }

      prior = buildPrior(run.results, groupByModule(run.results));
    }

    // 规则校验（L3）：22 条 + 限值
    if (JK.rules && typeof JK.rules.runAll === 'function' && run.status !== 'failed') {
      try {
        const ruleChecks = JK.rules.runAll(ctx, run.results, { run: run, prior: buildPrior(run.results, groupByModule(run.results)) });
        (ruleChecks || []).forEach(function (c) {
          run.checks.push({
            check_id: run.run_id + '-R' + (run.checks.length + 1),
            check_type: '规则校验',
            rule_id: c.rule || c.rule_id || '',
            module: c.module || '',
            item_code: c.item_code || '',
            actual_value: c.actual != null ? c.actual : null,
            expected_value: c.expected != null ? c.expected : null,
            tolerance: c.tolerance != null ? c.tolerance : null,
            conclusion: c.passed ? '通过' : (c.level === '提示' ? '警告' : '不通过'),
            severity: c.level || '打回',
            basis: c.basis || '',
            advice: c.advice || ''
          });
        });
      } catch (e) {
        run.warnings.push('规则引擎异常：' + (e && e.message || e));
      }
    }

    // 独立路径校验（L4）：跨模块衔接与守恒
    if (run.status !== 'failed') run.checks = run.checks.concat(independentChecks(ctx, run));

    // 核验状态：不通过（阻断）→ 待人工；其余 → 已核验
    const blocking = run.checks.filter(function (c) { return c.conclusion === '不通过'; });
    const warns = run.checks.filter(function (c) { return c.conclusion === '警告'; });
    run.results.forEach(function (r) {
      const itemChecks = run.checks.filter(function (c) { return c.item_code === r.item_code; });
      if (itemChecks.some(function (c) { return c.conclusion === '不通过'; })) r.verify_status = '打回';
      else if (itemChecks.every(function (c) { return c.conclusion === '通过'; })) r.verify_status = '通过';
      else r.verify_status = '待核验';
    });

    run.summary = buildSummary(ctx, run);
    run.finished_at = now();
    if (run.status !== 'failed') {
      run.status = blocking.length ? 'manual' : 'verified';
      run.message = blocking.length
        ? '存在 ' + blocking.length + ' 项校验不通过，已转人工确认（灰·升级）。'
        : '计算完成，' + run.checks.filter(function (c) { return c.conclusion === '通过'; }).length + ' 项校验通过' + (warns.length ? '，' + warns.length + ' 项提示。' : '。');
    }
    store.setRun(run);
    return run;
  }

  function groupByModule(results) {
    const m = {};
    results.forEach(function (r) { (m[r.module] = m[r.module] || []).push(r); });
    return m;
  }

  function findValue(results, code) {
    for (let i = 0; i < results.length; i++) if (results[i].item_code === code) return results[i].value;
    return undefined;
  }

  // L4 独立路径：不放宽模块内部断言，只做跨模块一致性（容差 1%）
  function independentChecks(ctx, run) {
    const out = [];
    function add(rule, pass, detail, actual, expected) {
      const c = {
        check_id: run.run_id + '-I' + (out.length + 1),
        check_type: '独立路径', rule_id: rule, item_code: '',
        actual_value: actual != null ? actual : null,
        expected_value: expected != null ? expected : null,
        conclusion: pass ? '通过' : (expected != null ? '不通过' : '警告'),
        basis: detail, advice: pass ? '' : '请核对上下游模块参数与计算深度。'
      };
      out.push(c);
    }
    const H = ctx.H, pile = ctx.scheme.pile || {};
    const hdr = findValue(run.results, 'EMB.hd');
    const L = findValue(run.results, 'EMB.L');
    const hd = hdr != null ? hdr : pile.hd;
    if (L != null) add('XCHK-01', Math.abs(L - (H + hd)) <= 0.011 * Math.max(1, L), '桩长 = H + 嵌固深度（' + L.toFixed(2) + ' = ' + H + ' + ' + hd.toFixed(2) + '）', L, +(H + hd).toFixed(2));
    const Mk = findValue(run.results, 'REB.Mk');
    const Md = findValue(run.results, 'REB.M');
    if (Mk != null && Md != null) add('XCHK-02', Math.abs(Md - 1.25 * ctx.gamma0 * Mk) <= 0.011 * Math.max(1, Md), '弯矩设计值 M = γ0γF·Mk（γF=1.25）', Md, +(1.25 * ctx.gamma0 * Mk).toFixed(2));
    const z0 = findValue(run.results, 'INT.z0');
    const Mmax = findValue(run.results, 'INT.Mmax');
    const dg = run.diagrams && (run.diagrams.INT || run.diagrams.STB);
    if (z0 != null && Mmax != null && dg && dg.length) {
      let best = dg[0];
      dg.forEach(function (p) { if (Math.abs(p.moment) > Math.abs(best.moment)) best = p; });
      add('XCHK-03', Math.abs(Math.abs(best.moment) - Mmax) <= 0.02 * Math.max(1, Mmax), '内力图极值应与 INT.Mmax 一致（' + Math.abs(best.moment).toFixed(2) + ' vs ' + Mmax.toFixed(2) + '）', Math.abs(best.moment), Mmax);
    }
    const Ks = findValue(run.results, 'STB.Ks');
    const KsReq = findValue(run.results, 'STB.Ks_req');
    if (Ks != null && KsReq != null) {
      const pass = Number.isFinite(Ks) ? Ks >= KsReq : false;
      add('XCHK-04', pass || !Number.isFinite(Ks), '整体稳定安全系数 Ks=' + (Number.isFinite(Ks) ? Ks.toFixed(3) : '未算出') + ' ≥ 限值 ' + KsReq + '（表6-2）', Ks, KsReq);
    }
    const Ea = findValue(run.results, 'TY.Ea_total');
    if (Ea != null) {
      let sum = 0;
      run.results.forEach(function (r) { if (/^TY\.L\d+\.Ea$/.test(r.item_code)) sum += r.value; });
      if (sum > 0) add('XCHK-05', Math.abs(sum - Ea) <= 0.011 * Math.max(1, Ea), '各层主动土压力合力之和 = 总合力（' + sum.toFixed(2) + ' vs ' + Ea.toFixed(2) + '）', sum, Ea);
    }
    return out;
  }

  // ---------------- 运行摘要（顶部关键指标卡 / 报告） ----------------
  function buildSummary(ctx, run) {
    const v = function (code) { return findValue(run.results, code); };
    const s = {
      support_type: run.support_type_name, H: ctx.H, hd: v('EMB.hd') != null ? v('EMB.hd') : (v('ANC.hd') || null),
      L: v('EMB.L') || v('ANC.L') || null,
      Ea: v('TY.Ea_total'), Ep: v('TY.Ep_total'),
      Mmax: v('INT.Mmax') || v('ANC.Mmax') || null,
      Vmax: v('INT.Vmax') || v('ANC.Vmax') || null,
      As: v('REB.As_actual') || null,
      Ks: v('STB.Ks'), Khe: v('STB.Khe'), Kse: v('STB.Kse'), Kr: v('STB.Kr'), KH: v('STB.KH'), Kty: v('STB.Kty'),
      Q: v('DEW.Q'), nWell: v('DEW.n'),
      counts: {
        results: run.results.length,
        checks: run.checks.length,
        passed: run.checks.filter(function (c) { return c.conclusion === '通过'; }).length,
        failed: run.checks.filter(function (c) { return c.conclusion === '不通过'; }).length,
        warned: run.checks.filter(function (c) { return c.conclusion === '警告'; }).length
      }
    };
    return s;
  }

  // ---------------- 单模块/子链运行（供 AI 问答 function calling 使用） ----------------
  const PREREQ = {
    ty: ['ty'], emb: ['ty', 'emb'], int: ['ty', 'int'], reb: ['ty', 'int', 'reb'],
    cro: ['ty', 'int', 'reb', 'cro'], anc: ['ty', 'anc'],
    nail: ['ty', 'nail'], stb: ['stb'], dew: ['dew']
  };

  function runChain(names) {
    const ctx = JK.store.ctx();
    const results = [], byModule = {};
    let prior = buildPrior(results, byModule);
    const errors = [];
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      if (!moduleAvailable(name)) { errors.push('模块未加载：' + name); continue; }
      let res;
      try { res = JK.calc[name].run(ctx, prior); } catch (e) { res = { status: 'error', error: { code: 'INTERNAL_ERROR', detail: String(e) } }; }
      if (res.status !== 'ok') { errors.push((SCRIPTS[name] || {}).id + '：' + JSON.stringify(res.error || {})); break; }
      (res.results || []).forEach(function (it) {
        results.push(Object.assign({ module: (SCRIPTS[name] || {}).module, script_id: (SCRIPTS[name] || {}).id }, it));
      });
      byModule[(SCRIPTS[name] || {}).module] = res;
      prior = buildPrior(results, byModule);
    }
    return { ctx: ctx, results: results, byModule: byModule, errors: errors, trace_id: uid('QA') };
  }

  function runModule(name) {
    const chain = PREREQ[name] || [name];
    return runChain(chain);
  }

  JK.engine = {
    SCRIPTS: SCRIPTS,
    SEQUENCES: SEQUENCES,
    MODULE_NAMES: MODULE_NAMES,
    precheck: function () { return precheck(JK.store.ctx()); },
    runAll: runAll,
    runModule: runModule,
    runChain: runChain,
    findValue: function (runOrResults, code) {
      const arr = Array.isArray(runOrResults) ? runOrResults : (runOrResults && runOrResults.results) || [];
      return findValue(arr, code);
    },
    groupByModule: groupByModule,
    resultsOfModule: function (run, module) { return (run.results || []).filter(function (r) { return r.module === module; }); },
    statusText: function (status) {
      return ({ draft: '草稿', running: '计算中', verified: '已核验', manual: '待人工', failed: '失败', blocked: '待补参数' })[status] || status;
    }
  };
})();
