/* 基坑计算 AI 工具 —— AI 接入层（AP-1 / AP-3 / AP-4 / AP-5 / AP-6）
 * ============================================================================
 * 设计依据：《基坑计算App架构设计说明书 v3.1》第 7 章（AI 接入方案）、§4.12（Function Calling
 *          双入口与工具规范）、§5.6（汇总与报告装配）、§5.9（问答模式工具调用流程）。
 * 硬红线（v3.1 §7.7 禁止事项）：
 *   1. AI 不参与任何数值计算、不改写计算结果；所有数值来自 JK.calc.* / 结果表。
 *   2. AI 不直接修改参数表——AP-1 只产出「待确认」结构化参数，人工确认后才写入。
 *   3. AI 输出必须按 JSON 校验，解析失败重试 ≤2 次；不满足则降级为离线演示并明确提示。
 *   4. 浏览器端不直接请求 DeepSeek；所有请求统一走本地代理 POST /api/chat。
 *   5. 未设置 Key / 本地服务不可用时，全部接入点降级为「离线演示」（规则化本地结果），
 *      并在返回值 notice 中明确标注，不假装是 AI 结果。
 *
 * 对外接口（ui-shell 可直接调用；名字稳定，另有别名）：
 *   JK.ai.getKey() / setKey(v) / clearKey() / hasKey()
 *   JK.ai.checkServer([force]) -> Promise<{available, aiConfigured, version, lastError}>
 *   JK.ai.isOffline() -> Promise<{offline, reason}>
 *   JK.ai.chat(opts) -> Promise<{ok, content, message, tool_calls, usage, error, offline}>
 *   JK.ai.testConnection() -> Promise<{ok, message}>
 *   JK.ai.getLog() / clearLog() / onLog(fn)
 *   JK.ai.extractParams(text, {votes:1|3, existing, maxChars}) -> Promise<AP-1 结果>
 *   JK.ai.extractionToPatch(result) -> {patch, entries, skipped}
 *   JK.ai.applyExtraction(result, {confirmed:true}) -> {ok, applied, skipped, warnings}
 *   JK.ai.verifyNode('emb'|模块结果|run, {votes:3, maxItems:5}) -> Promise<AP-3 结果>
 *   JK.ai.explainError(errObj|code, {level}) -> Promise<AP-4 结果>
 *   JK.ai.draftReportSections(run, {chapters}) -> Promise<AP-5 结果>
 *   JK.ai.ask(question, {history}) -> Promise<AP-6 结果>
 *   JK.ai.TOOLS / getTools() / getTool(name) / executeTool(name, args)
 *   JK.ai.getVoteRecords() / getToolCallRecords()
 *   别名：ap1.extract / ap3.verify / ap4.explain / ap5.draft / ap6.ask；
 *         send=ask、setApiKey=setKey、getApiKey=getKey。
 * ============================================================================
 */
(function () {
  'use strict';

  var root = (typeof window !== 'undefined') ? window : (typeof globalThis !== 'undefined' ? globalThis : this);
  var JK = (root.JK = root.JK || {});

  var VERSION = '1.0.0';
  var API_ENDPOINT = '/api/chat';      // 本地代理（server.py），浏览器不直连 DeepSeek
  var HEALTH_ENDPOINT = '/api/health';
  var KEY_STORAGE = 'jkapp_ai_key';    // localStorage 键名（约定）
  var DEFAULT_MODEL = 'deepseek-chat';
  var REASONER_MODEL = 'deepseek-reasoner';
  var LIMITS = {
    maxRounds: 8,               // AP-6 总轮次 ≤8（v3.1 表4-14）
    maxToolCallsPerRound: 5,    // 单轮工具调用 ≤5
    maxJsonRetries: 2,          // JSON 解析/结构失败重试 ≤2 次
    timeoutMs: 120000,          // 与 server.py 超时一致
    maxTextChars: 20000         // AP-1 单次输入原文上限（控制 token）
  };
  var TEMPS = { ap1: 0.1, ap1Votes: [0.1, 0.3, 0.5], ap3Votes: [0.1, 0.4, 0.7], ap4: 0.2, ap5: 0.3, ap6: 0.2 };

  // ==========================================================================
  // 0. 基础工具
  // ==========================================================================
  function nowISO() { return new Date().toISOString(); }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function isFn(f) { return typeof f === 'function'; }
  function clamp(x, a, b) { return Math.min(b, Math.max(a, x)); }
  function num(v) { var n = Number(v); return isFinite(n) ? n : null; }
  function errorObj(code, message, extra) {
    var e = { code: code || 'UNKNOWN', message: message || '' };
    if (extra) for (var k in extra) if (extra.hasOwnProperty(k)) e[k] = extra[k];
    return e;
  }
  function shortVal(v) {
    if (v == null) return v;
    if (typeof v === 'number') return v;
    if (typeof v === 'string') return v.length > 160 ? v.slice(0, 160) + '…' : v;
    if (Array.isArray(v)) return '[数组 ' + v.length + ' 项]';
    if (typeof v === 'object') return '[对象]';
    return v;
  }
  function clone(o) { try { return JSON.parse(JSON.stringify(o)); } catch (e) { return o; } }

  function lsGet(k) {
    try {
      if (typeof root.localStorage !== 'undefined' && root.localStorage) return root.localStorage.getItem(k);
    } catch (e) { /* 隐私模式等：忽略 */ }
    return null;
  }
  function lsSet(k, v) {
    try {
      if (typeof root.localStorage !== 'undefined' && root.localStorage) { root.localStorage.setItem(k, v); return true; }
    } catch (e) { /* 忽略 */ }
    return false;
  }
  function lsDel(k) {
    try {
      if (typeof root.localStorage !== 'undefined' && root.localStorage) { root.localStorage.removeItem(k); return true; }
    } catch (e) { /* 忽略 */ }
    return false;
  }

  function getRun() {
    var st = JK.store && JK.store.state;
    return (st && st.run) ? st.run : null;
  }
  function getCtx() {
    if (JK.store && isFn(JK.store.ctx)) {
      try { return JK.store.ctx(); } catch (e) { return null; }
    }
    return null;
  }
  function stateSummary() {
    var st = JK.store && JK.store.state;
    if (!st) return { available: false };
    var ctx = getCtx();
    return {
      available: true,
      project: (st.project || {}).name || '',
      H: ctx ? ctx.H : (st.section || {}).H,
      type: ctx ? ctx.type : (st.section || {}).support_type,
      safety_level: (st.project || {}).safety_level,
      run_id: (getRun() || {}).run_id || null,
      run_status: (getRun() || {}).status || null
    };
  }

  // ==========================================================================
  // 1. Key 管理 / 服务状态 / 日志
  // ==========================================================================
  var serverStatus = { checked: false, available: false, aiConfigured: false, version: '', lastError: '', at: null };

  function getKey() { var k = lsGet(KEY_STORAGE); return k ? String(k).trim() : ''; }
  function setKey(v) {
    var k = String(v == null ? '' : v).trim();
    if (!k) return { ok: false, message: 'Key 为空' };
    lsSet(KEY_STORAGE, k);
    return { ok: true, message: '已保存到本机浏览器 localStorage' };
  }
  function clearKey() { lsDel(KEY_STORAGE); return { ok: true }; }
  function hasKey() { return !!getKey(); }

  function checkServer(force) {
    if (!force && serverStatus.checked) return Promise.resolve(serverStatus);
    if (typeof root.fetch !== 'function') {
      serverStatus = { checked: true, available: false, aiConfigured: false, version: '', lastError: '当前浏览器不支持 fetch', at: nowISO() };
      return Promise.resolve(serverStatus);
    }
    var isFile = false;
    try { isFile = (typeof root.location !== 'undefined' && root.location && root.location.protocol === 'file:'); } catch (e) { isFile = false; }
    if (isFile) {
      serverStatus = { checked: true, available: false, aiConfigured: false, version: '', lastError: '当前以 file:// 方式打开页面，本地 AI 代理不可用（请用 启动.bat 启动服务）', at: nowISO() };
      return Promise.resolve(serverStatus);
    }
    return root.fetch(HEALTH_ENDPOINT, { method: 'GET', cache: 'no-store' }).then(function (resp) {
      return resp.json().catch(function () { return null; }).then(function (d) {
        serverStatus = {
          checked: true,
          available: !!(resp && resp.ok && d && d.ok === true),
          aiConfigured: !!(d && d.aiConfigured),
          version: (d && d.version) || '',
          lastError: (d && d.ok) ? '' : '健康检查返回异常',
          at: nowISO()
        };
        return serverStatus;
      });
    }).catch(function (e) {
      serverStatus = { checked: true, available: false, aiConfigured: false, version: '', lastError: '本地服务不可达：' + (e && e.message || e), at: nowISO() };
      return serverStatus;
    });
  }

  function offlineReason() {
    if (!hasKey()) return '未设置 API Key';
    if (!serverStatus.available) return serverStatus.lastError || '本地服务未启动';
    return 'AI 服务不可用';
  }
  function isOffline() {
    return checkServer(false).then(function (st) {
      var off = !hasKey() || !st.available;
      return { offline: off, reason: off ? offlineReason() : '', status: st, keySet: hasKey() };
    });
  }

  // 调用日志（等价 v3.1 ai_call_log 的最小子集，只记摘要，不记 Key / 完整提示词）
  var logEntries = [];
  var logHooks = [];
  function record(entry) {
    entry.at = entry.at || nowISO();
    logEntries.push(entry);
    if (logEntries.length > 300) logEntries.shift();
    for (var i = 0; i < logHooks.length; i++) {
      try { logHooks[i](entry); } catch (e) { /* 忽略 UI 回调异常 */ }
    }
    try { if (root.console && root.console.debug) root.console.debug('[JK.ai]', entry.ap || '', entry.status || '', entry.ms != null ? entry.ms + 'ms' : ''); } catch (e) { /* 忽略 */ }
  }
  function getLog() { return logEntries.slice(); }
  function clearLog() { logEntries.length = 0; }
  function onLog(fn) { if (isFn(fn)) { logHooks.push(fn); return function () { var i = logHooks.indexOf(fn); if (i >= 0) logHooks.splice(i, 1); }; } return function () {}; }

  // ==========================================================================
  // 2. 统一请求（POST /api/chat，OpenAI 兼容格式）
  // ==========================================================================
  /**
   * @param {Object} opts {messages, tools, toolChoice, responseFormat, temperature, model, maxTokens, purpose, retry}
   * @returns {Promise<{ok, content, message, tool_calls, finish_reason, usage, model, raw, error, offline}>}
   */
  function chat(opts) {
    opts = opts || {};
    var key = getKey();
    var purpose = opts.purpose || 'chat';
    var model = opts.model || DEFAULT_MODEL;
    var t0 = Date.now();

    if (!hasKey()) {
      record({ ap: purpose, status: 'no_key', model: model, temperature: opts.temperature, ms: Date.now() - t0 });
      return Promise.resolve({ ok: false, offline: true, error: errorObj('NO_API_KEY', '未设置 DeepSeek API Key：请在「⑤ AI 助手」页填入 Key 后重试；不设置 Key 不影响计算与导出。') });
    }
    if (!isFn(root.fetch)) {
      return Promise.resolve({ ok: false, offline: true, error: errorObj('NO_SERVER', '当前浏览器不支持 fetch，AI 功能不可用。') });
    }
    var messages = opts.messages || [];
    if (!Array.isArray(messages) || !messages.length) {
      return Promise.resolve({ ok: false, error: errorObj('INVALID_INPUT', 'messages 不能为空') });
    }

    var body = {
      model: model,
      messages: messages,
      temperature: (opts.temperature == null ? TEMPS.ap6 : opts.temperature)
    };
    if (opts.maxTokens) body.max_tokens = opts.maxTokens;
    if (opts.tools) { body.tools = opts.tools; if (opts.toolChoice) body.tool_choice = opts.toolChoice; }
    if (opts.responseFormat) body.response_format = opts.responseFormat;

    var retryLimit = (opts.retry == null ? 1 : opts.retry);
    var attempt = 0;

    function attemptCall() {
      attempt++;
      return root.fetch(API_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': key },
        body: JSON.stringify(body),
        cache: 'no-store'
      }).then(function (resp) {
        return resp.text().then(function (text) {
          var data = null;
          try { data = JSON.parse(text); } catch (e) { data = null; }
          if (!resp.ok) {
            var em = (data && data.error) ? data.error : null;
            // 前端识别：HTTP 状态优先映射成稳定错误码（AP-4 词典按 HTTP_401/HTTP_429 等解释）
            var errCode = (em && em.code) || ('HTTP_' + resp.status);
            if (resp.status === 401) errCode = 'HTTP_401';
            else if (resp.status === 402) errCode = 'HTTP_402';
            else if (resp.status === 429) errCode = 'HTTP_429';
            else if (resp.status >= 500) errCode = 'HTTP_' + resp.status;
            else if (!em || !em.code) errCode = 'HTTP_' + resp.status;
            var hint = '';
            if (resp.status === 401) hint = '（API Key 无效或已过期，请在「⑤ AI 助手」清除后重新填写）';
            else if (resp.status === 402) hint = '（DeepSeek 账户余额不足）';
            else if (resp.status === 429) hint = '（请求过于频繁，请稍候重试）';
            var err = errorObj(
              errCode,
              ((em && em.message) || ('AI 请求失败（HTTP ' + resp.status + '）' + (text ? '：' + String(text).slice(0, 200) : ''))) + hint,
              { status: resp.status }
            );
            record({ ap: purpose, status: 'error', code: err.code, model: model, temperature: opts.temperature, ms: Date.now() - t0 });
            // 5xx / 429 / 超时类才重试一次
            if (attempt <= retryLimit && (resp.status >= 500 || resp.status === 429)) {
              return sleep(900 * attempt).then(attemptCall);
            }
            return { ok: false, error: err, offline: false };
          }
          if (!data || !data.choices || !data.choices.length) {
            record({ ap: purpose, status: 'bad_response', model: model, ms: Date.now() - t0 });
            return { ok: false, error: errorObj('INVALID_RESPONSE', 'AI 返回结构异常（缺少 choices）'), offline: false };
          }
          var choice = data.choices[0] || {};
          var msg = choice.message || {};
          var usage = data.usage || null;
          record({
            ap: purpose, status: 'ok', model: data.model || model, temperature: opts.temperature,
            tokens: usage ? usage.total_tokens : null, ms: Date.now() - t0,
            prompt_tokens: usage ? usage.prompt_tokens : null, completion_tokens: usage ? usage.completion_tokens : null
          });
          return {
            ok: true,
            content: msg.content || '',
            message: msg,
            tool_calls: msg.tool_calls || [],
            finish_reason: choice.finish_reason,
            usage: usage,
            model: data.model || model,
            raw: data
          };
        });
      }).catch(function (e) {
        if (attempt <= retryLimit) return sleep(700 * attempt).then(attemptCall);
        record({ ap: purpose, status: 'network_error', model: model, ms: Date.now() - t0 });
        return {
          ok: false, offline: true,
          error: errorObj('NETWORK_ERROR', '无法连接本地 AI 代理（' + (e && e.message || e) + '）：请确认已双击「启动.bat」，且不要用 file:// 直接打开页面。')
        };
      });
    }
    return attemptCall();
  }

  // ---- 宽松 JSON 解析（处理 ```json 代码块 / 前后解释文字） ----
  function parseJSONLoose(text) {
    if (text == null) return { ok: false, error: '返回内容为空' };
    var s = String(text).trim();
    if (!s) return { ok: false, error: '返回内容为空' };
    if (s.charCodeAt(0) === 0xFEFF) s = s.slice(1);
    if (s.indexOf('```') === 0) {
      s = s.replace(/^```(?:json|JSON)?\s*/, '').replace(/\s*```$/, '').trim();
    }
    try { return { ok: true, value: JSON.parse(s) }; } catch (e1) { /* 继续尝试截取 */ }
    // 从第一个 { 或 [ 到最后一个 } 或 ]
    var firstObj = s.indexOf('{'), lastObj = s.lastIndexOf('}');
    var firstArr = s.indexOf('['), lastArr = s.lastIndexOf(']');
    var start = -1, end = -1;
    if (firstObj >= 0 && (firstArr < 0 || firstObj < firstArr)) { start = firstObj; end = lastObj; }
    else if (firstArr >= 0) { start = firstArr; end = lastArr; }
    if (start >= 0 && end > start) {
      var cut = s.slice(start, end + 1);
      try { return { ok: true, value: JSON.parse(cut) }; } catch (e2) { /* 继续 */ }
    }
    return { ok: false, error: '不是合法 JSON（可能是代码块、解释文字或输出被截断）' };
  }

  /**
   * 请求 JSON 输出：解析失败/结构校验失败自动把错误回传模型重试，最多 maxRetries 次（默认 2）。
   * @returns {Promise<{ok, data, raw, attempts, usage, error, offline}>}
   */
  function requestJSON(opts) {
    opts = opts || {};
    var messages = (opts.messages || []).map(function (m) { return { role: m.role, content: m.content }; });
    var maxRetries = (opts.maxRetries == null ? LIMITS.maxJsonRetries : opts.maxRetries);
    var attempts = 0;
    var lastErr = null;

    function loop() {
      attempts++;
      return chat({
        messages: messages,
        temperature: (opts.temperature == null ? 0.2 : opts.temperature),
        model: opts.model || DEFAULT_MODEL,
        responseFormat: { type: 'json_object' },
        maxTokens: opts.maxTokens,
        purpose: opts.purpose || 'json'
      }).then(function (resp) {
        if (!resp.ok) {
          return { ok: false, error: resp.error || errorObj('AI_FAILED', 'AI 请求失败'), offline: !!resp.offline, attempts: attempts };
        }
        var parsed = parseJSONLoose(resp.content);
        if (!parsed.ok) {
          lastErr = errorObj('INVALID_JSON', parsed.error, { raw: resp.content });
          if (attempts <= maxRetries) {
            messages.push({ role: 'assistant', content: String(resp.content || '').slice(0, 4000) });
            messages.push({ role: 'user', content: '你上一次的输出不是合法 JSON：' + parsed.error + '。请只输出一个 JSON 对象（不要 Markdown 代码块、不要任何解释文字），并确保 JSON 完整闭合。' });
            return loop();
          }
          return { ok: false, error: lastErr, attempts: attempts };
        }
        var data = parsed.value;
        if (isFn(opts.validate)) {
          var v = opts.validate(data);
          if (v && v.ok === false) {
            lastErr = errorObj('SCHEMA_INVALID', v.error || '输出结构不符合要求', { raw: resp.content });
            if (attempts <= maxRetries) {
              messages.push({ role: 'assistant', content: String(resp.content || '').slice(0, 4000) });
              messages.push({ role: 'user', content: '你上一次输出的 JSON 结构不符合要求：' + (v.error || '') + '。请严格按要求的字段与格式重新输出一个 JSON 对象。' });
              return loop();
            }
            return { ok: false, error: lastErr, attempts: attempts };
          }
        }
        return { ok: true, data: data, raw: resp.content, attempts: attempts, usage: resp.usage, model: resp.model };
      });
    }
    return loop();
  }

  function testConnection() {
    return checkServer(true).then(function (st) {
      if (!hasKey()) return { ok: false, message: '未设置 API Key（AI 功能不可用，计算与导出不受影响）', status: st };
      if (!st.available) return { ok: false, message: '本地服务不可用：' + (st.lastError || '请双击 启动.bat'), status: st };
      return chat({
        messages: [{ role: 'user', content: '只回复两个字符：OK' }],
        temperature: 0, maxTokens: 8, purpose: 'health-test'
      }).then(function (r) {
        if (r.ok) return { ok: true, message: 'AI 连接正常（' + (r.model || DEFAULT_MODEL) + '）', status: st, usage: r.usage };
        return { ok: false, message: (r.error && r.error.message) || 'AI 连接失败', status: st, error: r.error };
      });
    });
  }

  // ==========================================================================
  // 3. AP-1 输入资料整理
  // ==========================================================================
  var LAYER_FIELDS = ['no', 'name', 'thickness', 'gamma', 'gamma_sat', 'gamma_sub', 'c', 'phi', 'water_mode', 'k', 'mu', 'tau', 'qsk'];
  var LAYER_NUMERIC = ['no', 'thickness', 'gamma', 'gamma_sat', 'gamma_sub', 'c', 'phi', 'k', 'mu', 'tau', 'qsk'];

  // 目标字段清单（字段路径与 js/store.js 状态模型一致；layers[n] 的 n 从 1 开始）
  var PARAM_FIELDS = [
    { field: 'project.name', unit: '', desc: '工程名称' },
    { field: 'project.location', unit: '', desc: '工程地点' },
    { field: 'project.safety_level', unit: '', desc: '支护结构安全等级（1/2/3）' },
    { field: 'project.gamma0', unit: '', desc: '结构重要性系数 γ0（一级1.1/二级1.0/三级0.9）' },
    { field: 'section.code', unit: '', desc: '断面编号' },
    { field: 'section.H', unit: 'm', desc: '基坑开挖深度 H' },
    { field: 'section.ground_elev', unit: 'm', desc: '地面标高' },
    { field: 'section.pit_bottom_elev', unit: 'm', desc: '坑底标高' },
    { field: 'section.drawdown_level', unit: 'm', desc: '坑内降水后水位埋深' },
    { field: 'water.out', unit: 'm', desc: '坑外地下水位埋深' },
    { field: 'water.in', unit: 'm', desc: '坑内水位埋深' },
    { field: 'water.aquifer_type', unit: '', desc: '含水层类型：phreatic 潜水 / confined 承压' },
    { field: 'water.aquifer_thickness', unit: 'm', desc: '含水层厚度' },
    { field: 'water.k', unit: 'm/d', desc: '渗透系数 k' },
    { field: 'water.mu', unit: '', desc: '含水层给水度 μ' },
    { field: 'water.confined_head', unit: 'm', desc: '承压水头' },
    { field: 'load.q', unit: 'kPa', desc: '地面均布超载 q' },
    { field: 'load.type', unit: '', desc: '超载类型 uniform/local/strip' },
    { field: 'load.width', unit: 'm', desc: '局部超载宽度' },
    { field: 'load.distance', unit: 'm', desc: '超载距坑边距离' },
    { field: 'layers[n].no', unit: '', desc: '土层序号（从1开始，n 与之一致）' },
    { field: 'layers[n].name', unit: '', desc: '土层名称' },
    { field: 'layers[n].thickness', unit: 'm', desc: '土层厚度' },
    { field: 'layers[n].gamma', unit: 'kN/m³', desc: '天然重度 γ' },
    { field: 'layers[n].gamma_sat', unit: 'kN/m³', desc: '饱和重度 γsat' },
    { field: 'layers[n].gamma_sub', unit: 'kN/m³', desc: '浮重度 γ′' },
    { field: 'layers[n].c', unit: 'kPa', desc: '黏聚力 c' },
    { field: 'layers[n].phi', unit: '°', desc: '内摩擦角 φ' },
    { field: 'layers[n].water_mode', unit: '', desc: '水土计算模式 he=合算 / fen=分算' },
    { field: 'layers[n].k', unit: 'm/d', desc: '渗透系数 k' },
    { field: 'layers[n].mu', unit: '', desc: '给水度 μ' },
    { field: 'layers[n].tau', unit: 'kPa', desc: '土钉/锚固体抗剪强度 τ' },
    { field: 'layers[n].qsk', unit: 'kPa', desc: '锚固体极限黏结强度 qsk' },
    { field: 'scheme.type', unit: '', desc: '支护类型 cantilever/anchored/soilnail/gravity' },
    { field: 'scheme.pile.d', unit: 'm', desc: '桩径 d' },
    { field: 'scheme.pile.s', unit: 'm', desc: '桩间距 s' },
    { field: 'scheme.pile.L', unit: 'm', desc: '桩长 L' },
    { field: 'scheme.pile.hd', unit: 'm', desc: '嵌固深度 hd' },
    { field: 'scheme.pile.concrete', unit: '', desc: '桩身混凝土强度等级，如 C30' },
    { field: 'scheme.pile.steel', unit: '', desc: '桩身钢筋牌号，如 HRB335' },
    { field: 'scheme.pile.cover', unit: 'mm', desc: '保护层厚度' },
    { field: 'scheme.anchors[n].depth', unit: 'm', desc: '第 n 排锚杆距地表深度' },
    { field: 'scheme.anchors[n].spacing', unit: 'm', desc: '第 n 排锚杆水平间距' },
    { field: 'scheme.anchors[n].angle', unit: '°', desc: '第 n 排锚杆倾角' },
    { field: 'scheme.anchors[n].dia', unit: 'm', desc: '第 n 排锚杆孔径' },
    { field: 'scheme.nails[n].depth', unit: 'm', desc: '第 n 排土钉距地表深度' },
    { field: 'scheme.nails[n].sx', unit: 'm', desc: '第 n 排土钉水平间距' },
    { field: 'scheme.nails[n].sz', unit: 'm', desc: '第 n 排土钉竖向间距' },
    { field: 'scheme.nails[n].angle', unit: '°', desc: '第 n 排土钉倾角' },
    { field: 'scheme.nails[n].dia', unit: 'm', desc: '第 n 排土钉孔径' },
    { field: 'scheme.nails[n].length', unit: 'm', desc: '第 n 排土钉长度' }
  ];
  var SIMPLE_TARGETS = {};
  (function () {
    for (var i = 0; i < PARAM_FIELDS.length; i++) {
      var f = PARAM_FIELDS[i].field;
      if (f.indexOf('layers[n]') !== 0 && f.indexOf('scheme.anchors[n]') !== 0 && f.indexOf('scheme.nails[n]') !== 0) SIMPLE_TARGETS[f] = true;
    }
  })();
  var REQUIRED_FIELDS = ['section.H', 'water.out', 'water.in', 'load.q', 'project.safety_level',
    'layers[1].thickness', 'layers[1].gamma', 'layers[1].c', 'layers[1].phi'];

  var FIELD_ALIASES = {
    'H': 'section.H', 'h': 'section.H', 'excavation_depth': 'section.H', '基坑深度': 'section.H', '开挖深度': 'section.H',
    'q': 'load.q', 'q0': 'load.q', 'surcharge': 'load.q', '超载': 'load.q',
    'water_out': 'water.out', 'waterOut': 'water.out', 'groundwater.out': 'water.out', 'out': 'water.out',
    'water_in': 'water.in', 'waterIn': 'water.in', 'groundwater.in': 'water.in',
    'aquifer_type': 'water.aquifer_type', 'k': 'water.k', 'mu': 'water.mu',
    'safety_level': 'project.safety_level', 'gamma0': 'project.gamma0',
    'pile_d': 'scheme.pile.d', 'pile_spacing': 'scheme.pile.s', 'support_type': 'scheme.type', 'type': 'scheme.type'
  };

  /**
   * 把模型输出的 field 解析为状态路径：'layers[2].phi'（序号从1开始）或 'section.H'。
   * 无法识别返回 null（会进 warnings，绝不静默忽略）。
   */
  function resolveField(field) {
    if (!field) return null;
    var raw = String(field).trim().replace(/\s+/g, '');
    // v3.1 示例中的引用式：section#12.H / soil_layer#8.phi
    var mRef = raw.match(/^section#\d+\.(.+)$/);
    if (mRef) raw = 'section.' + mRef[1];
    mRef = raw.match(/^soil_layer#\d+\.(.+)$/);
    if (mRef) return null; // 行号无法可靠映射层号，交由人工确认
    // 常见别名
    if (FIELD_ALIASES[raw]) return FIELD_ALIASES[raw];
    // 数组模式：soil_layer[2].phi / layers[2].phi / scheme.anchors[1].depth
    var m = raw.match(/^(?:soil_layer|layers)\[(\d+)\]\.([A-Za-z_]+)$/);
    if (m) {
      var lf = m[2];
      if (LAYER_FIELDS.indexOf(lf) < 0) return null;
      return 'layers[' + m[1] + '].' + lf;
    }
    m = raw.match(/^(?:anchor|anchors)\[(\d+)\]\.([A-Za-z_]+)$/);
    if (m) return 'scheme.anchors[' + m[1] + '].' + m[2];
    m = raw.match(/^(?:nail|nails|soil_nail)\[(\d+)\]\.([A-Za-z_]+)$/);
    if (m) return 'scheme.nails[' + m[1] + '].' + m[2];
    // 前缀归一
    raw = raw.replace(/^groundwater\./, 'water.').replace(/^surcharge\./, 'load.').replace(/^geometry\./, 'section.');
    if (SIMPLE_TARGETS[raw]) return raw;
    m = raw.match(/^(?:scheme\.)?(?:pile\.)?(d|s|L|hd|concrete|steel|cover)$/);
    if (m) return 'scheme.pile.' + m[1];
    return null;
  }

  function normalizeValue(v) {
    if (typeof v === 'number') return isFinite(v) ? v : null;
    var s = String(v == null ? '' : v).trim();
    if (!s) return null;
    // "5.4 m" / "5.4m" / "≈5.4" / "5.4（任务书）"
    var m = s.replace(/[，,]/g, '').match(/^[≈约≥>]?\s*([-+]?\d+(?:\.\d+)?)/);
    if (m) return Number(m[1]);
    return s;
  }

  function normalizeExtraction(data) {
    var out = { params: [], missing: [], conflicts: [], warnings: [] };
    var params = Array.isArray(data && data.params) ? data.params : [];
    for (var i = 0; i < params.length; i++) {
      var p = params[i] || {};
      var field = p.field != null ? String(p.field).trim() : '';
      if (!field) { out.warnings.push('忽略缺少 field 的抽取项'); continue; }
      var target = p.target || resolveField(field);
      if (!target) out.warnings.push('无法识别的字段路径「' + field + '」，需人工确认');
      var value = normalizeValue(p.value);
      if (value == null || value === '') { out.warnings.push('字段「' + field + '」抽取值为空，已忽略'); continue; }
      var conf = num(p.conf);
      if (conf == null) conf = 0.6; else if (conf > 1) conf = conf > 100 ? 1 : conf / 100;
      out.params.push({
        field: field,
        target: target,
        value: value,
        unit: p.unit != null ? String(p.unit) : '',
        ref: p.ref != null ? String(p.ref) : '',
        src: p.src != null ? String(p.src) : '',
        conf: +clamp(conf, 0, 1).toFixed(2),
        status: target ? 'single' : 'unmapped'
      });
    }
    var missing = Array.isArray(data && data.missing) ? data.missing : [];
    missing.forEach(function (m) { if (m != null && String(m).trim()) out.missing.push(String(m).trim()); });
    var conflicts = Array.isArray(data && data.conflicts) ? data.conflicts : [];
    conflicts.forEach(function (c) {
      if (!c) return;
      out.conflicts.push({
        field: String(c.field || ''),
        values: Array.isArray(c.values) ? c.values : (c.values != null ? [c.values] : []),
        src: c.src != null ? String(c.src) : ''
      });
    });
    var warnings = Array.isArray(data && data.warnings) ? data.warnings : [];
    warnings.forEach(function (w) { if (w != null && String(w).trim()) out.warnings.push(String(w).trim()); });
    return out;
  }

  function fieldListPrompt() {
    return PARAM_FIELDS.map(function (f) { return f.field + (f.unit ? '（' + f.unit + '）' : '') + '：' + f.desc; }).join('\n');
  }

  function ap1Messages(text, existing) {
    var system = [
      '你是基坑工程资料整理助手。任务：从用户提供的勘察报告/设计任务书文本中抽取参数，输出严格 JSON。',
      '硬性要求：',
      '1. 只抽取原文中明确出现的数值，不得推算、不得按经验补值、不得编造；原文没有的字段不要输出。',
      '2. 每个参数给出 field、value、unit、ref（原文位置，如“任务书第2段”“勘察表2-1第3行”）、src（来源文件名/章节）、conf（0~1 置信度）。',
      '3. value 一律为数字（不带单位文字）；单位单独放在 unit。',
      '4. 必填但原文未出现的字段写入 missing 数组（用字段清单里的标准路径）。',
      '5. 同一字段在原文出现两个不同数值时写入 conflicts（不要自行取舍），格式 {"field":..., "values":[...], "src":"..."}。',
      '6. 单位不一致、量级明显异常（如 φ 写成 250）等写入 warnings（中文短句）。',
      '7. 土层用 layers[n] 表示，n 为该层序号（从 1 开始，与原文层号一致）；锚杆 scheme.anchors[n]、土钉 scheme.nails[n] 同理。',
      '8. 只输出一个 JSON 对象，不要 Markdown 代码块，不要任何解释文字。',
      '',
      '字段清单（field 为写入路径，括号内为单位）：',
      fieldListPrompt(),
      '',
      '输出格式示例：',
      '{"params":[{"field":"section.H","value":5.4,"unit":"m","ref":"任务书第1段","src":"设计任务书","conf":0.98}],',
      ' "missing":["water.k"],"conflicts":[{"field":"water.out","values":[4.4,4.5],"src":"任务书/勘察表"}],',
      ' "warnings":["第4层 φ 有两个值，需人工确认"]}'
    ].join('\n');
    var user = [];
    if (existing && typeof existing === 'object' && Object.keys(existing).length) {
      user.push('项目已有参数（不要重复抽取，可用于识别冲突）：' + JSON.stringify(existing));
    } else {
      user.push('项目已有参数：无（新项目）');
    }
    var srcText = String(text);
    var looksJson = /^\s*\{/.test(srcText) || srcText.indexOf('"layers"') >= 0;
    if (looksJson) {
      user.push('注意：输入看起来是当前项目参数 JSON（已有参数）。请核对并整理成参数表，列出 missing / conflicts / warnings；不要编造输入中不存在的数值。');
    }
    user.push('');
    user.push('以下是待整理的资料原文（保留原文结构）：');
    user.push('--- 原文开始 ---');
    user.push(srcText.slice(0, LIMITS.maxTextChars));
    user.push('--- 原文结束 ---');
    return [{ role: 'system', content: system }, { role: 'user', content: user.join('\n') }];
  }

  function existingParamDigest() {
    var ctx = getCtx();
    if (!ctx) return {};
    return {
      'section.H': ctx.H,
      'load.q': ctx.q,
      'water.out': ctx.waterOut,
      'water.in': ctx.waterIn,
      'project.safety_level': (ctx.project || {}).safety_level,
      'scheme.type': ctx.type,
      'layers': (ctx.layers || []).map(function (L) {
        return { no: L.no, name: L.name, thickness: L.thickness, gamma: L.gamma, c: L.c, phi: L.phi, water_mode: L.water_mode };
      })
    };
  }

  // 离线/兜底：规则化抽取（只在“离线演示”或 AI 不可用时使用，置信度低并明确标注）
  function mockExtract(text) {
    var s = String(text || '');
    // 情况一：输入是项目参数 JSON（界面“整理参数/检查参数”会发当前参数）→ 直接结构化整理
    var jsonObj = null;
    var trimmed = s.trim();
    if (trimmed.charAt(0) === '{') { try { jsonObj = JSON.parse(trimmed); } catch (e) { jsonObj = null; } }
    if (!jsonObj) {
      var mj = s.match(/\{[\s\S]*\}/);
      if (mj) { try { jsonObj = JSON.parse(mj[0]); } catch (e) { jsonObj = null; } }
    }
    if (jsonObj && jsonObj.section && jsonObj.layers) return mockExtractState(jsonObj);

    var params = [];
    var warnings = ['离线演示：以下为规则化抽取（非 AI 结果），仅供对照，必须逐项人工确认。'];
    function add(field, value, unit, ref, conf) {
      if (value == null || value === '' || !isFinite(Number(value))) return;
      params.push({ field: field, target: resolveField(field), value: Number(value), unit: unit, ref: ref, src: '离线规则抽取', conf: conf || 0.6, status: 'single' });
    }
    function grab(re, transform) {
      var m = s.match(re);
      return m ? (transform ? transform(m) : Number(m[1])) : null;
    }
    add('section.H', grab(/(?:基坑|开挖)(?:深度|深)\s*(?:为|取|:)?\s*([0-9]+(?:\.[0-9]+)?)\s*(?:m|米)/, function (m) { return m[1]; }), 'm', '原文关键词「基坑深度」', 0.7);
    add('load.q', grab(/(?:地面)?(?:超载|均布荷载|地面荷载)\s*(?:为|取|:)?\s*([0-9]+(?:\.[0-9]+)?)\s*(?:kN\/m2|kN\/m²|kPa)/, function (m) { return m[1]; }), 'kPa', '原文关键词「超载」', 0.7);
    add('water.out', grab(/坑外(?:地下)?水位\s*(?:为|取|:)?\s*([0-9]+(?:\.[0-9]+)?)\s*(?:m|米)/, function (m) { return m[1]; }), 'm', '原文关键词「坑外水位」', 0.7);
    add('water.in', grab(/坑内(?:降水|水位)[^0-9]{0,8}([0-9]+(?:\.[0-9]+)?)\s*(?:m|米)/, function (m) { return m[1]; }), 'm', '原文关键词「坑内降水」', 0.65);
    add('water.k', grab(/(?:渗透系数|k)\s*(?:为|取|=|:)?\s*([0-9]+(?:\.[0-9]+)?)\s*(?:m\/d|m\/天)/, function (m) { return m[1]; }), 'm/d', '原文关键词「渗透系数」', 0.6);
    var lv = grab(/安全等级\s*(?:为|取|:)?\s*([一二三123])/, function (m) { return ({ '一': 1, '二': 2, '三': 3, '1': 1, '2': 2, '3': 3 })[m[1]]; });
    add('project.safety_level', lv, '', '原文关键词「安全等级」', 0.75);
    add('scheme.pile.d', grab(/桩径\s*(?:为|取|=|:)?\s*(?:[Φφ]?\s*)([0-9]+(?:\.[0-9]+)?)\s*(mm)?/, function (m) { var v = Number(m[1]); return /mm/.test(m[0]) || v > 10 ? v / 1000 : v; }), 'm', '原文关键词「桩径」', 0.7);
    add('scheme.pile.s', grab(/桩(?:间距|距)\s*(?:为|取|=|:)?\s*([0-9]+(?:\.[0-9]+)?)\s*(mm)?/, function (m) { var v = Number(m[1]); return /mm/.test(m[0]) || v > 10 ? v / 1000 : v; }), 'm', '原文关键词「桩间距」', 0.7);

    // 土层行：① 素填土，厚 3.6 m，γ=18.0 kN/m³，c=8.0 kPa，φ=10°
    var lines = s.split(/\r?\n/);
    var layerNo = 0;
    lines.forEach(function (line) {
      if (!/(土|砂|砾|岩|填土|黏土|粉土)/.test(line)) return;
      var thick = line.match(/厚(?:度)?\s*(?:为|:)?\s*([0-9]+(?:\.[0-9]+)?)\s*m/);
      if (!thick) return;
      layerNo++;
      var n = layerNo;
      var nameM = line.match(/^\s*[①②③④⑤⑥⑦⑧⑨⑩\d]+\s*([^\s，,。；;:：]+)/);
      add('layers[' + n + '].no', n, '', '自动编号', 0.5);
      if (nameM && nameM[1]) {
        params.push({ field: 'layers[' + n + '].name', target: 'layers[' + n + '].name', value: nameM[1], unit: '', ref: '土层行', src: '离线规则抽取', conf: 0.5, status: 'single' });
      }
      add('layers[' + n + '].thickness', Number(thick[1]), 'm', '土层行', 0.6);
      var gm = line.match(/[γ]\s*[=＝:]\s*([0-9]+(?:\.[0-9]+)?)/);
      if (gm) add('layers[' + n + '].gamma', Number(gm[1]), 'kN/m³', '土层行', 0.6);
      var gsat = line.match(/[γ]sat\s*[=＝:]\s*([0-9]+(?:\.[0-9]+)?)/);
      if (gsat) add('layers[' + n + '].gamma_sat', Number(gsat[1]), 'kN/m³', '土层行', 0.6);
      var cm = line.match(/(?:^|[^a-zA-Z])c\s*[=＝:]\s*([0-9]+(?:\.[0-9]+)?)/);
      if (cm) add('layers[' + n + '].c', Number(cm[1]), 'kPa', '土层行', 0.6);
      var pm = line.match(/[φ]\s*[=＝:]\s*([0-9]+(?:\.[0-9]+)?)/);
      if (pm) add('layers[' + n + '].phi', Number(pm[1]), '°', '土层行', 0.6);
      var mode = /分算/.test(line) ? 'fen' : (/合算/.test(line) ? 'he' : null);
      if (mode) params.push({ field: 'layers[' + n + '].water_mode', target: 'layers[' + n + '].water_mode', value: mode, unit: '', ref: '土层行', src: '离线规则抽取', conf: 0.55, status: 'single' });
    });

    var missing = REQUIRED_FIELDS.filter(function (f) {
      return !params.some(function (p) { return p.target === f; });
    });
    return {
      ok: true, mode: 'offline', source: 'offline-rule',
      params: params, missing: missing, conflicts: [],
      warnings: warnings, votes: [],
      notice: '离线演示：未调用 AI，已用本地规则从原文抽取（置信度较低）。请逐项人工核对后再写入参数表；设置 Key 并启动本地服务后可改用 AI 整理。',
      model: null, usage: null
    };
  }

  // 情况一兜底：把“当前项目参数 JSON”整理成待确认参数表（离线演示用）
  function mockExtractState(st) {
    var params = [];
    function add(target, value, unit) {
      if (value == null || value === '' || typeof value === 'object') return;
      if (typeof value === 'number' && !isFinite(value)) return;
      params.push({ field: target, target: target, value: value, unit: unit || '', ref: '参数表', src: '当前项目参数（离线整理）', conf: 0.9, status: 'single' });
    }
    var proj = st.project || {}, sec = st.section || {}, wat = st.water || {}, lo = st.load || {};
    add('project.name', proj.name, '');
    add('project.location', proj.location, '');
    add('project.safety_level', proj.safety_level, '');
    add('project.gamma0', proj.gamma0, '');
    add('section.code', sec.code, '');
    add('section.H', sec.H, 'm');
    add('section.ground_elev', sec.ground_elev, 'm');
    add('section.pit_bottom_elev', sec.pit_bottom_elev, 'm');
    add('section.drawdown_level', sec.drawdown_level, 'm');
    add('water.out', wat.out, 'm');
    add('water.in', wat.in, 'm');
    add('water.aquifer_type', wat.aquifer_type, '');
    add('water.aquifer_thickness', wat.aquifer_thickness, 'm');
    add('water.k', wat.k, 'm/d');
    add('water.mu', wat.mu, '');
    add('water.confined_head', wat.confined_head, 'm');
    add('load.q', lo.q, 'kPa');
    add('load.type', lo.type, '');
    add('load.width', lo.width, 'm');
    add('load.distance', lo.distance, 'm');
    (st.layers || []).forEach(function (L, i) {
      var n = i + 1;
      var unitMap = { thickness: 'm', gamma: 'kN/m³', gamma_sat: 'kN/m³', gamma_sub: 'kN/m³', c: 'kPa', phi: '°', k: 'm/d', tau: 'kPa', qsk: 'kPa' };
      add('layers[' + n + '].no', L.no != null ? L.no : n, '');
      add('layers[' + n + '].name', L.name, '');
      Object.keys(unitMap).forEach(function (f) { add('layers[' + n + '].' + f, L[f], unitMap[f]); });
      if (L.water_mode) add('layers[' + n + '].water_mode', L.water_mode, '');
    });
    var scheme = st.scheme || {};
    add('scheme.type', scheme.type || sec.support_type, '');
    var pile = scheme.pile || {};
    add('scheme.pile.d', pile.d, 'm');
    add('scheme.pile.s', pile.s, 'm');
    add('scheme.pile.L', pile.L, 'm');
    add('scheme.pile.hd', pile.hd, 'm');
    add('scheme.pile.concrete', pile.concrete, '');
    add('scheme.pile.steel', pile.steel, '');
    add('scheme.pile.cover', pile.cover, 'mm');
    (scheme.anchors || []).forEach(function (a, i) {
      var n = i + 1;
      add('scheme.anchors[' + n + '].depth', a.depth, 'm');
      add('scheme.anchors[' + n + '].spacing', a.spacing, 'm');
      add('scheme.anchors[' + n + '].angle', a.angle, '°');
      add('scheme.anchors[' + n + '].dia', a.dia, 'm');
    });
    (scheme.nails || []).forEach(function (n0, i) {
      var n = i + 1;
      add('scheme.nails[' + n + '].depth', n0.depth, 'm');
      add('scheme.nails[' + n + '].sx', n0.sx, 'm');
      add('scheme.nails[' + n + '].sz', n0.sz, 'm');
      add('scheme.nails[' + n + '].angle', n0.angle, '°');
      add('scheme.nails[' + n + '].dia', n0.dia, 'm');
      add('scheme.nails[' + n + '].length', n0.length, 'm');
    });
    var missing = REQUIRED_FIELDS.filter(function (f) {
      return !params.some(function (p) { return p.target === f; });
    });
    var warnings = [];
    if (!params.length) warnings.push('未从输入中识别到参数，请确认已传入项目参数或勘察资料文本。');
    return {
      ok: true, mode: 'offline', source: 'offline-state',
      params: params, missing: missing, conflicts: [], warnings: warnings, votes: [],
      notice: '离线演示：输入为当前项目参数，已按参数表整理（未调用 AI）。请人工核对缺项后使用；设置 Key 后可让 AI 结合勘察资料补充整理。',
      model: null, usage: null
    };
  }

  /** 多票合并：逐字段比对，不一致进 conflicts；一致取最小置信度。 */
  function mergeVotes(voteResults) {
    var okVotes = voteResults.filter(function (v) { return v && v.ok; });
    var warnings = [], missingSet = {}, conflicts = [];
    var map = {};  // target -> {raws:[], values:[], confs:[], units:[], refs:[], srcs:[], unmapped:false}

    okVotes.forEach(function (vr) {
      var normalized = vr.normalized;
      (normalized.missing || []).forEach(function (m) { missingSet[m] = true; });
      (normalized.warnings || []).forEach(function (w) { if (warnings.indexOf(w) < 0) warnings.push(w); });
      (normalized.conflicts || []).forEach(function (c) { conflicts.push(c); });
      normalized.params.forEach(function (p) {
        var key = p.target || ('unmapped:' + p.field);
        var slot = map[key] || (map[key] = { raws: [], values: [], confs: [], units: [], refs: [], srcs: [], unmapped: !p.target });
        slot.raws.push(p.field);
        slot.values.push(p.value);
        slot.confs.push(p.conf != null ? p.conf : 0.5);
        slot.units.push(p.unit || '');
        slot.refs.push(p.ref || '');
        slot.srcs.push(p.src || '');
      });
    });

    var params = [];
    Object.keys(map).forEach(function (key) {
      var slot = map[key];
      var vals = slot.values;
      var allSame = vals.every(function (v) { return sameValue(v, vals[0]); });
      var field = slot.raws[0];
      if (!allSame) {
        conflicts.push({
          field: field, target: key, values: uniq(vals), src: uniq(slot.srcs).join(' / '),
          note: '多次抽取结果不一致，需人工确认'
        });
        params.push({
          field: field, target: key, value: null, values: uniq(vals),
          unit: slot.units[0], ref: slot.refs[0], src: uniq(slot.srcs).join(' / '),
          conf: Math.min.apply(null, slot.confs), status: 'conflict', votes: vals.length
        });
        return;
      }
      var status = slot.unmapped ? 'unmapped' : (vals.length > 1 ? 'agreed' : 'single');
      params.push({
        field: field, target: key, value: vals[0],
        unit: slot.units[0], ref: slot.refs[0], src: slot.srcs.filter(Boolean)[0] || '',
        conf: +Math.min.apply(null, slot.confs).toFixed(2), status: status, votes: vals.length
      });
    });

    var missing = Object.keys(missingSet);
    // 必填字段补 missing：三票都没抽到也算缺项（提示用户手工补）
    REQUIRED_FIELDS.forEach(function (f) {
      var found = params.some(function (p) { return p.target === f && p.value != null; });
      if (!found && missing.indexOf(f) < 0) missing.push(f);
    });
    return { params: params, missing: missing, conflicts: conflicts, warnings: warnings, votesUsed: okVotes.length };
  }

  function sameValue(a, b) {
    if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
    return String(a) === String(b);
  }
  function uniq(arr) {
    var out = [];
    arr.forEach(function (x) { if (out.indexOf(x) < 0) out.push(x); });
    return out;
  }

  /**
   * AP-1：整理资料。
   * @param {string} text 粘贴的勘察/任务书原文
   * @param {Object} opts {votes:1|3（默认1，3=三次抽取投票）, existing, maxChars}
   */
  function extractParams(text, opts) {
    opts = opts || {};
    var src = String(text == null ? '' : text).trim();
    if (!src) {
      return Promise.resolve({ ok: false, mode: 'ai', error: errorObj('INVALID_INPUT', '请先粘贴勘察报告或设计任务书文本'), notice: '未收到原文' });
    }
    var votes = opts.votes === 3 ? 3 : 1;
    var temps = votes === 3 ? TEMPS.ap1Votes : [TEMPS.ap1];
    var existing = opts.existing || existingParamDigest();
    var messages = ap1Messages(src, existing);
    var started = Date.now();

    return checkServer(false).then(function (st) {
      if (!hasKey() || !st.available) {
        var offline = mockExtract(src);
        offline.votes = [];
        offline.elapsed_ms = Date.now() - started;
        return offline;
      }
      var tasks = temps.map(function (t) {
        return requestJSON({
          messages: messages, temperature: t, purpose: 'AP-1',
          validate: function (d) {
            if (!d || typeof d !== 'object') return { ok: false, error: '输出必须是 JSON 对象' };
            if (!Array.isArray(d.params)) return { ok: false, error: '缺少 params 数组（可为空数组）' };
            return { ok: true };
          }
        }).then(function (r) {
          if (!r.ok) return { ok: false, temperature: t, error: r.error, attempts: r.attempts };
          return { ok: true, temperature: t, normalized: normalizeExtraction(r.data), data: r.data, attempts: r.attempts, usage: r.usage };
        });
      });
      return Promise.all(tasks).then(function (voteResults) {
        var okVotes = voteResults.filter(function (v) { return v.ok; });
        if (!okVotes.length) {
          var off = mockExtract(src);
          off.fallback = true;
          off.error = voteResults.length && voteResults[0].error ? voteResults[0].error : errorObj('AI_FAILED', 'AI 抽取失败');
          off.notice = 'AI 整理失败（' + (off.error.code || '') + '），已降级为离线规则抽取；请人工核对或重试。';
          off.votes = voteResults;
          off.elapsed_ms = Date.now() - started;
          return off;
        }
        var merged = mergeVotes(voteResults);
        var result = {
          ok: true, mode: 'ai', votes: voteResults,
          params: merged.params, missing: merged.missing, conflicts: merged.conflicts, warnings: merged.warnings,
          votesUsed: merged.votesUsed, model: okVotes[0].model || DEFAULT_MODEL,
          usage: sumUsage(okVotes), elapsed_ms: Date.now() - started,
          notice: 'AI 抽取结果，仅供录入参考：三票投票仅用于发现不一致，最终以人工确认为准；AI 结果不会自动写入参数表。'
        };
        record({ ap: 'AP-1', status: 'ok', votes: votes, params: result.params.length, conflicts: result.conflicts.length, ms: result.elapsed_ms });
        return result;
      });
    });
  }

  function sumUsage(votes) {
    var u = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
    votes.forEach(function (v) {
      if (!v.usage) return;
      u.prompt_tokens += v.usage.prompt_tokens || 0;
      u.completion_tokens += v.usage.completion_tokens || 0;
      u.total_tokens += v.usage.total_tokens || 0;
    });
    return u;
  }

  /** AP-1 结果 → 待确认的补丁（不写状态，供 UI 展示/确认）。 */
  function extractionToPatch(result) {
    var patch = { project: {}, section: {}, water: {}, load: {}, scheme: { pile: {} }, layers: {} };
    var entries = [], skipped = [];
    var params = (result && result.params) || [];
    params.forEach(function (p) {
      if (!p || !p.target || p.value == null || p.status === 'conflict' || p.status === 'unmapped') {
        if (p && p.field) skipped.push({ field: p.field, reason: p.status || 'invalid' });
        return;
      }
      entries.push({ path: p.target, value: p.value, unit: p.unit, src: p.src, ref: p.ref, conf: p.conf });
      setPatchValue(patch, p.target, p.value);
    });
    return { patch: patch, entries: entries, skipped: skipped };
  }

  function setPatchValue(patch, path, value) {
    var m = path.match(/^layers\[(\d+)\]\.([A-Za-z_]+)$/);
    if (m) { (patch.layers[m[1]] = patch.layers[m[1]] || {})[m[2]] = value; return; }
    m = path.match(/^scheme\.anchors\[(\d+)\]\.([A-Za-z_]+)$/);
    if (m) { patch.scheme.anchors = patch.scheme.anchors || {}; (patch.scheme.anchors[m[1]] = patch.scheme.anchors[m[1]] || {})[m[2]] = value; return; }
    m = path.match(/^scheme\.nails\[(\d+)\]\.([A-Za-z_]+)$/);
    if (m) { patch.scheme.nails = patch.scheme.nails || {}; (patch.scheme.nails[m[1]] = patch.scheme.nails[m[1]] || {})[m[2]] = value; return; }
    var parts = path.split('.');
    var obj = patch;
    for (var i = 0; i < parts.length - 1; i++) {
      if (typeof obj[parts[i]] !== 'object' || obj[parts[i]] === null) obj[parts[i]] = {};
      obj = obj[parts[i]];
    }
    obj[parts[parts.length - 1]] = value;
  }

  function setDeep(target, path, value) {
    var m = path.match(/^layers\[(\d+)\]\.([A-Za-z_]+)$/);
    if (m) {
      var idx = parseInt(m[1], 10) - 1;
      if (!target.layers || !target.layers[idx]) return false;
      target.layers[idx][m[2]] = value;
      return true;
    }
    m = path.match(/^scheme\.anchors\[(\d+)\]\.([A-Za-z_]+)$/);
    if (m) {
      var ai = parseInt(m[1], 10) - 1;
      if (!target.scheme || !target.scheme.anchors || !target.scheme.anchors[ai]) return false;
      target.scheme.anchors[ai][m[2]] = value;
      return true;
    }
    m = path.match(/^scheme\.nails\[(\d+)\]\.([A-Za-z_]+)$/);
    if (m) {
      var ni = parseInt(m[1], 10) - 1;
      if (!target.scheme || !target.scheme.nails || !target.scheme.nails[ni]) return false;
      target.scheme.nails[ni][m[2]] = value;
      return true;
    }
    var parts = path.split('.');
    if (parts.length < 2) return false;
    var obj = target;
    for (var i = 0; i < parts.length - 1; i++) {
      if (!obj[parts[i]]) obj[parts[i]] = {};
      obj = obj[parts[i]];
      if (typeof obj !== 'object') return false;
    }
    obj[parts[parts.length - 1]] = value;
    return true;
  }

  /** 人工确认后写入参数表（必须显式 confirmed:true；AI 本身绝不自动写）。 */
  function applyExtraction(result, opts) {
    opts = opts || {};
    if (opts.confirmed !== true) {
      return { ok: false, error: errorObj('NOT_CONFIRMED', '参数写入前必须由人工逐项确认（v3.1 §7.2：确认后写 input_import 与参数表）。'), applied: 0 };
    }
    var state = JK.store && JK.store.state;
    if (!state) return { ok: false, error: errorObj('NO_STORE', '状态未初始化'), applied: 0 };
    var patchInfo = extractionToPatch(result);
    var applied = 0, skipped = [];
    patchInfo.entries.forEach(function (e) {
      if (e.path === 'layers[n].no' || /^\.?$/.test(e.path)) return;
      var ok = setDeep(state, e.path, e.value);
      if (ok) applied++; else skipped.push(e.path);
    });
    if (JK.store && isFn(JK.store.save)) JK.store.save();
    return { ok: true, applied: applied, skipped: skipped, warnings: skipped.length ? ['部分字段未找到对应位置，未写入：' + skipped.join('、')] : [] };
  }

  // ==========================================================================
  // 4. AP-3 节点复核投票（3 次不同温度，2~5 个关键指标）
  // ==========================================================================
  var KEY_PRIORITY = {
    TY: ['TY.Ea_total', 'TY.Ep_total', 'TY.ha', 'TY.hp', 'TY.L1.Ka', 'TY.L1.pa_bot', 'TY.L1.Ea'],
    EMB: ['EMB.hd', 'EMB.L', 'EMB.balance', 'EMB.hd_req'],
    INT: ['INT.Mmax', 'INT.Vmax', 'INT.z0', 'INT.V_H', 'INT.h'],
    REB: ['REB.M', 'REB.Mk', 'REB.As_actual', 'REB.As_req', 'REB.Mu', 'REB.V', 'REB.Vc', 'REB.rho'],
    CRO: ['CRO.Ag', 'CRO.Ag_req', 'CRO.b', 'CRO.h', 'CRO.rho'],
    ANC: ['ANC.Tk', 'ANC.hd', 'ANC.Mmax', 'ANC.Vmax', 'ANC.As_k', 'ANC.Rk_k', 'ANC.Nk_k', 'ANC.WAL.W0', 'ANC.WAL.M'],
    NAIL: ['NAIL.K', 'NAIL.xi', 'NAIL.Nk_j', 'NAIL.As_j', 'NAIL.l_j', 'NAIL.la_j', 'NAIL.lw_j'],
    FACE: ['FACE.thickness', 'FACE.concrete'],
    STB: ['STB.Ks', 'STB.Khe', 'STB.Kty', 'STB.Kse', 'STB.Kr', 'STB.KH', 'STB.KRL'],
    DEW: ['DEW.R', 'DEW.Q', 'DEW.H_well', 'DEW.n', 'DEW.q_well']
  };

  function moduleOfItem(r) {
    if (r && r.module) return String(r.module).toUpperCase();
    var code = String((r && r.item_code) || '');
    var p = code.split('.')[0].toUpperCase();
    if (p === 'WAL') return 'ANC';
    return p;
  }

  function pickKeyResults(results, module, maxItems) {
    var max = clamp(maxItems || 5, 2, 5);
    var mod = module ? String(module).toUpperCase() : null;
    var pool = (results || []).filter(function (r) {
      if (!r || typeof r.value !== 'number' || !isFinite(r.value)) return false;
      if (/\.applicable$/.test(String(r.item_code))) return false;
      return !mod || moduleOfItem(r) === mod;
    });
    var picked = [], used = {};
    var priority = KEY_PRIORITY[mod] || [];
    function add(r) { if (picked.length >= max || used[r.item_code]) return; used[r.item_code] = true; picked.push(r); }
    priority.forEach(function (code) {
      if (picked.length >= max) return;
      for (var i = 0; i < pool.length; i++) {
        var c = String(pool[i].item_code);
        if (c === code || c.indexOf(code + '.') === 0 || c.indexOf(code + '_') === 0) { add(pool[i]); break; }
      }
    });
    // 先补标准值/设计值，再补中间量
    ['标准值', '设计值'].forEach(function (vt) {
      if (picked.length >= max) return;
      pool.forEach(function (r) { if (picked.length < max && r.value_type === vt) add(r); });
    });
    pool.forEach(function (r) { if (picked.length < max) add(r); });
    return picked;
  }

  function formulaCardFor(code) {
    if (!code) return null;
    var card = null;
    if (JK.data && JK.data.formulas && isFn(JK.data.formulas.get)) card = JK.data.formulas.get(code);
    if (!card && JK.report && isFn(JK.report.getFormulaCard)) card = JK.report.getFormulaCard(code);
    if (!card) return null;
    return {
      code: card.code, name: card.name || '', module: card.module || '',
      expression: card.expr || card.expression || '', unit: card.unit || '',
      page: card.page || '', clause: card.norm || card.clause || 'JGJ 120—2012'
    };
  }

  function resolveVerifyInput(target, opts) {
    opts = opts || {};
    var run = opts.run || getRun();
    var results = [], module = null, scriptId = '', status = 'ok', checks = [], warnings = [];
    if (typeof target === 'string') {
      module = target.toUpperCase();
      if (run && Array.isArray(run.results)) results = run.results.filter(function (r) { return moduleOfItem(r) === module; });
      else {
        var ctx = getCtx();
        if (ctx && JK.calc) {
          var key = module.toLowerCase();
          var modCalc = JK.calc[key] || (module === 'FACE' ? JK.calc.nail : null);
          if (modCalc && isFn(modCalc.run)) {
            try {
              var res = modCalc.run(ctx);
              results = (res.results || []).map(function (r) { r.module = module; return r; });
              status = res.status || 'ok';
              checks = res.checks || [];
              warnings = res.warnings || [];
              scriptId = (res.id || (JK.engine && JK.engine.SCRIPTS && (JK.engine.SCRIPTS[key] || {}).id) || '');
            } catch (e) { status = 'error'; warnings.push(String(e && e.message || e)); }
          }
        }
        if (!results.length) {
          // 兜底：跑一次引擎模块链（不落 run）
          return null;
        }
      }
      if (run && Array.isArray(run.checks)) {
        checks = checks.concat(run.checks.filter(function (c) { return c.module === module; }));
      }
      if (run && Array.isArray(run.warnings)) {
        warnings = warnings.concat(run.warnings.filter(function (w) { return String(w).indexOf(module) === 0; }));
      }
    } else if (target && Array.isArray(target.results)) {
      results = target.results;
      module = opts.module || (results[0] ? moduleOfItem(results[0]) : null);
      status = target.status || 'ok';
      checks = target.checks || [];
      warnings = target.warnings || [];
    } else if (target && target.results) {
      results = Array.isArray(target.results) ? target.results : [];
    }
    if (!results.length) return null;
    return { results: results, module: module, script_id: scriptId, status: status, checks: checks, warnings: warnings };
  }

  function scriptVerdict(info) {
    var failed = (info.checks || []).filter(function (c) { return c && c.passed === false; });
    var selfOk = info.status !== 'error' && !failed.length;
    return { ok: selfOk, failed: failed };
  }

  /**
   * AP-3：对 2~5 个关键指标做三次不同温度复核并记录 votes。
   * 规则（v3.1 §7.4）：三次一致且与脚本结论一致 → 通过；任一不一致 → 待人工，不做多数决。
   * @param {string|Object} target 模块名（emb/EMB）、模块结果或 run
   */
  function verifyNode(target, opts) {
    opts = opts || {};
    var info = resolveVerifyInput(target, opts);
    var votesCount = opts.votes === 1 ? 1 : 3;
    var maxItems = clamp(opts.maxItems || 5, 2, 5);
    var started = Date.now();
    var allResults = (opts.run || getRun() || {}).results || (info ? info.results : []);
    var keys = info ? pickKeyResults(info.results, info.module, maxItems) : pickKeyResults(allResults, null, maxItems);
    if (!info || !keys.length) {
      return Promise.resolve({
        ok: false, mode: 'ai',
        error: errorObj('NO_RESULT', '没有可复核的计算结果：请先在「③ 计算与结果」完成计算，再复核节点。'),
        notice: '未找到结果表'
      });
    }
    var keyItems = keys.map(function (r) {
      return {
        item_code: r.item_code, item_name: r.item_name || r.item_code,
        value: r.value, unit: r.unit || '', value_type: r.value_type || '',
        formula_code: r.formula_code || '', subst: r.subst || ''
      };
    });
    var sv = scriptVerdict(info);
    var cards = [];
    keyItems.forEach(function (it) {
      var card = formulaCardFor(it.formula_code);
      if (card && !cards.some(function (c) { return c.code === card.code; })) cards.push(card);
    });
    var payload = {
      module: info.module || '', script_id: info.script_id || '',
      status: info.status || 'ok', script_check_ok: sv.ok,
      key_items: keyItems, formula_cards: cards,
      checks: (info.checks || []).slice(0, 8).map(function (c) { return { rule: c.rule || c.rule_id, passed: c.passed, detail: c.detail || c.basis || '' }; }),
      warnings: (info.warnings || []).slice(0, 8)
    };
    var system = [
      '你是独立的基坑计算复核员。任务：对给定节点结果中的 2~5 个关键指标做独立复核，只判断、不改数。',
      '复核内容：① 数值量级是否合理；② 代入式与公式号是否对应；③ 与上下节点结果是否衔接；④ 是否满足构造/限值。',
      '约束：不得输出任何新的计算数值作为结果；发现可疑只描述问题与建议，不改写 value。',
      '输出严格 JSON：{"verdict":"pass|suspect|reject","checks":[{"item_code":"...","ok":true,"reason":"..."}],"issues":["..."],"advice":"..."}',
      '其中 pass=有把握认为正确；suspect=存在疑点需人工；reject=发现明确错误。不要输出 JSON 之外的文字。'
    ].join('\n');
    var user = '节点结果数据（JSON）：\n' + JSON.stringify(payload);

    return checkServer(false).then(function (st) {
      if (!hasKey() || !st.available) {
        var off = {
          ok: true, mode: 'offline', module: info.module, script_id: info.script_id,
          key_items: keyItems, votes: [], final_verdict: 'pending',
          script_check_ok: sv.ok, checks: payload.checks, issues: [],
          advice: '离线演示：未调用 AI 复核，仅保留程序守恒断言与规则校验结果；按 v3.1 §7.4 降级规则，节点标记「待人工」。',
          notice: '离线演示：' + offlineReason() + '，未执行 AI 三次复核。',
          degraded: true, elapsed_ms: Date.now() - started
        };
        recordVotes(off);
        return off;
      }
      var temps = votesCount === 3 ? TEMPS.ap3Votes : [TEMPS.ap3Votes[0]];
      var tasks = temps.map(function (t) {
        return requestJSON({
          messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
          temperature: t, purpose: 'AP-3',
          validate: function (d) {
            if (!d || ['pass', 'suspect', 'reject'].indexOf(d.verdict) < 0) return { ok: false, error: 'verdict 必须是 pass/suspect/reject 之一' };
            if (d.checks != null && !Array.isArray(d.checks)) return { ok: false, error: 'checks 必须是数组' };
            return { ok: true };
          }
        }).then(function (r) {
          if (!r.ok) return { ok: false, temperature: t, error: r.error };
          return {
            ok: true, temperature: t,
            verdict: r.data.verdict,
            checks: Array.isArray(r.data.checks) ? r.data.checks : [],
            issues: Array.isArray(r.data.issues) ? r.data.issues : [],
            advice: r.data.advice || '',
            model: r.model || DEFAULT_MODEL, usage: r.usage || null, attempts: r.attempts
          };
        });
      });
      return Promise.all(tasks).then(function (votes) {
        var valid = votes.filter(function (v) { return v.ok; });
        var verdicts = valid.map(function (v) { return v.verdict; });
        var allSame = verdicts.length > 0 && verdicts.every(function (v) { return v === verdicts[0]; });
        var finalVerdict = 'pending';
        if (votesCount > 1) {
          if (allSame && verdicts[0] === 'pass' && sv.ok) finalVerdict = 'pass';
          else if (allSame && verdicts[0] === 'reject' && !sv.ok) finalVerdict = 'reject';
          else finalVerdict = 'pending';
        } else {
          // 单票模式仅作参考，仍需与脚本结论一致
          if (verdicts[0] === 'pass' && sv.ok) finalVerdict = 'pass';
          else if (verdicts[0] === 'reject' && !sv.ok) finalVerdict = 'reject';
          else finalVerdict = 'pending';
        }
        var issues = [], advice = [];
        valid.forEach(function (v) {
          (v.issues || []).forEach(function (x) { if (issues.indexOf(x) < 0) issues.push(x); });
          if (v.advice) advice.push(v.advice);
        });
        var resultVotes = votes.map(function (v) {
          return v.ok
            ? { ok: true, model: v.model, temperature: v.temperature, verdict: v.verdict, checks: v.checks, issues: v.issues, advice: v.advice, usage: v.usage }
            : { ok: false, temperature: v.temperature, error: v.error };
        });
        var out = {
          ok: true, mode: 'ai', module: info.module, script_id: info.script_id,
          key_items: keyItems, votes: resultVotes,
          final_verdict: finalVerdict, script_check_ok: sv.ok,
          all_same: allSame, checks: payload.checks,
          issues: issues, advice: uniq(advice).join('；'),
          usage: sumUsage(valid), elapsed_ms: Date.now() - started,
          notice: finalVerdict === 'pass'
            ? '三次复核一致且与程序校验一致 → 通过（复核记录已写入运行记录）。'
            : (finalVerdict === 'reject'
              ? '三次复核一致认为存在错误，且程序校验未通过 → 打回人工处理。'
              : '复核结论不一致或与程序校验不一致 → 按规则转人工，不做多数决。')
        };
        recordVotes(out);
        record({ ap: 'AP-3', status: 'ok', module: info.module, votes: verdicts.join('/'), final: finalVerdict, ms: out.elapsed_ms });
        return out;
      });
    });
  }

  function recordVotes(result) {
    var run = getRun();
    if (!run || !result) return;
    try {
      run.aiVotes = Array.isArray(run.aiVotes) ? run.aiVotes : [];
      var at = nowISO();
      // 按 v3.1 表 7-4 verify_vote：每次复核一条记录（模型、温度、结论），便于界面逐条展示
      var votes = (result.votes && result.votes.length) ? result.votes : [{ model: result.mode === 'offline' ? 'offline' : '', temperature: null, verdict: 'pending', ok: true }];
      votes.forEach(function (v, i) {
        run.aiVotes.push({
          at: at, module: result.module || '', mode: result.mode || '',
          round: i + 1,
          model: v.model || (result.mode === 'offline' ? 'offline（未调用 AI）' : ''),
          temperature: v.temperature != null ? v.temperature : null,
          verdict: v.ok === false ? 'error' : (v.verdict || 'pending'),
          ok: v.ok !== false,
          reason: (v.issues && v.issues.length) ? v.issues[0] : ((v.error && (v.error.code || v.error.message)) || ''),
          final_verdict: result.final_verdict,
          script_check_ok: result.script_check_ok,
          note: result.notice || ''
        });
      });
      if (JK.store && isFn(JK.store.save)) JK.store.save();
    } catch (e) { /* 记录失败不阻断 */ }
  }

  var voteRecordsCache = [];
  function getVoteRecords() {
    var run = getRun();
    return (run && run.aiVotes) ? run.aiVotes.slice() : voteRecordsCache.slice();
  }

  // ==========================================================================
  // 5. AP-4 异常解释
  // ==========================================================================
  var ERROR_DICT = {
    MISSING_PARAM: { oneLine: '有必填参数没有填写，计算无法继续。', actions: ['打开「① 工程与参数」，补齐缺失项（注意单位：长度 m、力 kN、应力 kPa、角度 °）。', '重新点击「开始计算」；参数预检通过后会自动继续。'] },
    PRE_TASK_FAILED: { oneLine: '前置步骤没有完成，当前这一步不能执行。', actions: ['先完成提示中的前置模块计算，再回到本步骤。', '若参数缺失，按提示补参后重算。'] },
    MISSING_LAYER: { oneLine: '土层剖面不完整，计算深度以内缺少土参数。', actions: ['检查各层厚度之和是否 ≥ 基坑深度 H（桩锚还要 ≥ 桩长 H+hd）。', '按勘察报告补足深层土参数。'] },
    CONSERVATION_FAIL: { oneLine: '程序自检发现结果之间对不上（守恒断言未通过），结果不可信。', actions: ['查看「④ 校验与追溯」中的断言明细（如层厚和、桩长=H+hd、各层合力之和）。', '确认参数无误后联系开发/教师复核计算模块。'] },
    RULE_FAIL: { oneLine: '安全系数或构造要求不满足规范限值。', actions: ['查看具体规则编号与限值（如 Ks≥1.3）。', '调整支护参数（加深嵌固、增加锚杆/土钉、调整桩径间距）后重新计算。'] },
    OUT_OF_RANGE: { oneLine: '输入的数值超出常见范围，可能填错单位或等级。', actions: ['对照单位约定检查（长度 m、配筋面积 mm²）。', '确认材料等级与安全等级填写正确。'] },
    UNSUPPORTED_CASE: { oneLine: '当前支护类型/条件不支持这一计算，工具已拒绝执行。', actions: ['确认当前方案类型与要算的模块是否匹配。', '切换到合适的支护方案或改用标准计算流程。'] },
    NOT_APPLICABLE: { oneLine: '本方案不包含该验算项（按规范可不验算）。', actions: ['查看方案类型与条文依据。', '如确需该验算，请切换到对应支护方案。'] },
    NO_RESULT: { oneLine: '还没有计算结果，无法回答或复核。', actions: ['先到「③ 计算与结果」点击「开始计算」。', '或先录入完整参数，再执行计算。'] },
    RUN_NOT_FOUND: { oneLine: '找不到指定的运行记录（可能已被新计算覆盖）。', actions: ['使用当前最近一次计算结果重新提问/复核。'] },
    NO_API_KEY: { oneLine: '未设置 DeepSeek API Key，AI 功能不可用（不影响计算与导出）。', actions: ['到「⑤ AI 助手」的 API Key 设置处填入 Key 并保存。', '不设置即可使用全部离线功能。'] },
    NO_SERVER: { oneLine: '本地 AI 代理服务没启动。', actions: ['关闭页面，双击项目目录下的「启动.bat」，浏览器自动打开后再试。', '不要直接双击 index.html 使用 AI 功能。'] },
    NETWORK_ERROR: { oneLine: '连不上本地 AI 服务，或网络中断。', actions: ['确认「启动.bat」的服务窗口没有被关闭。', '检查网络后重试；计算与导出不受影响。'] },
    TIMEOUT: { oneLine: 'AI 响应超时（超过 120 秒）。', actions: ['稍后重试；或把问题拆小（一次问一个指标）。', '检查网络是否稳定。'] },
    HTTP_401: { oneLine: 'API Key 无效或已过期。', actions: ['到 DeepSeek 开放平台重新生成 Key。', '在「⑤ AI 助手」中清除旧 Key 后重新保存。'] },
    HTTP_402: { oneLine: 'DeepSeek 账户余额不足。', actions: ['到开放平台充值后重试。', '或继续使用离线模式完成计算与导出。'] },
    HTTP_429: { oneLine: '请求太频繁，被 DeepSeek 限流。', actions: ['等待 1 分钟再试；减少连续投票次数。'] },
    HTTP_500: { oneLine: 'DeepSeek 服务端临时故障。', actions: ['稍后重试；程序已自动重试 1 次。'] },
    HTTP_502: { oneLine: '代理或上游网关故障。', actions: ['确认本地服务窗口仍在运行，稍后重试。'] },
    UPSTREAM_UNREACHABLE: { oneLine: '无法连接 DeepSeek 官方接口。', actions: ['检查网络连接（是否需要代理/校园网限制）。', '稍后重试；计算与导出不受影响。'] },
    UPSTREAM_TIMEOUT: { oneLine: 'DeepSeek 接口响应超时。', actions: ['稍后重试；把问题拆小或减少投票次数。'] },
    PRECHECK_WARNING: { oneLine: '参数预检发现提示项（可能超出常见范围或单位填错）。', actions: ['按提示逐项核对数值与单位（长度 m、应力 kPa、角度 °）。', '确认无误可继续计算；若不确定请查勘察报告或请教教师。'] },
    MODULE_ERROR: { oneLine: '某个计算模块执行失败。', actions: ['查看该模块的错误信息与缺失参数。', '补齐参数或切换支护方案后重新计算。'] },
    LIMIT_EXCEEDED: { oneLine: '工具调用超出单轮/总轮次限制，已停止。', actions: ['把问题拆小（一次问一个指标）后重试。', '或改用「③ 计算与结果」标准流程查看完整结果。'] },
    INVALID_JSON: { oneLine: 'AI 输出不是合法 JSON，程序已自动重试仍失败。', actions: ['重新点击一次；若反复失败可改用离线模式。', '把问题拆小后再问。'] },
    SCHEMA_INVALID: { oneLine: 'AI 输出结构不符合要求，已自动重试。', actions: ['重试一次；仍失败则转人工录入/撰写。'] },
    INVALID_INPUT: { oneLine: '输入为空或格式不对。', actions: ['按提示补充内容后重试。'] },
    NOT_CONFIRMED: { oneLine: '参数写入前必须人工确认。', actions: ['在整理参数面板逐项核对勾选确认后，再执行写入。'] },
    ENGINE_UNAVAILABLE: { oneLine: '计算引擎或计算模块未加载。', actions: ['确认 index.html 中 js/calc/*.js 与 js/engine.js 均已正确加载（刷新页面）。', '若为开发环境，检查计算模块是否已实现。'] },
    STORE_UNAVAILABLE: { oneLine: '状态存储未初始化。', actions: ['刷新页面；仍失败请检查浏览器控制台错误。'] },
    UNKNOWN: { oneLine: '发生了未识别的错误。', actions: ['查看详细错误信息；刷新页面重试。', '把错误码与现场操作记录下来反馈。'] }
  };

  function normalizeErrorInfo(err) {
    if (err == null) return { code: 'UNKNOWN', detail: '' };
    if (typeof err === 'string') return { code: err, detail: '' };
    var code = err.code || err.rule || err.rule_id || err.ruleId || '';
    var detail = err.detail || err.message || err.basis || err.msg || '';
    // 校验记录（rules.js 结构）：不通过 → RULE_FAIL；单条规则号保留在说明里
    if (!code || code === 'UNKNOWN') {
      if (err.conclusion === '不通过' || err.passed === false) code = 'RULE_FAIL';
      else if (err.conclusion === '警告') code = 'PRECHECK_WARNING';
    }
    // 规则编号（R-SL-01 等）不是错误码，统一归为 RULE_FAIL
    if (/^R-[A-Z]{2}-\d+$/.test(String(code))) {
      if (!detail && err.name) detail = err.name;
      if (err.advice && String(err.advice).trim()) detail = (detail ? detail + '；' : '') + err.advice;
      code = 'RULE_FAIL';
    }
    return {
      code: String(code).toUpperCase(),
      field: err.field || err.item_code || '',
      detail: String(detail || ''),
      module: err.module || '',
      level: err.level || err.severity || '',
      advice: err.advice || ''
    };
  }

  function explainErrorCode(code, info) {
    var key = String(code || 'UNKNOWN').toUpperCase();
    var d = ERROR_DICT[key] || ERROR_DICT.UNKNOWN;
    var actions = d.actions.slice();
    if (info && info.field) actions.unshift('具体位置：' + info.field + (info.module ? '（模块 ' + info.module + '）' : ''));
    if (info && info.detail) actions.push('程序原始信息：' + String(info.detail).slice(0, 300));
    return { ok: true, mode: 'offline', code: key, oneLine: d.oneLine, actions: actions, notice: '离线演示：错误码释义来自程序内置词典（不调用 AI）。' };
  }

  /**
   * AP-4：把错误码/校验不通过翻译成人话并给出下一步。
   * @param {Object|string} err 错误码、校验记录或 {code, field, detail}
   */
  function explainError(err, opts) {
    opts = opts || {};
    var info = normalizeErrorInfo(err);
    var started = Date.now();
    return checkServer(false).then(function (st) {
      if (!hasKey() || !st.available) {
        var off = explainErrorCode(info.code, info);
        off.elapsed_ms = Date.now() - started;
        return off;
      }
      var system = [
        '你是基坑计算工具的帮助助手。请把错误码/校验问题翻译成非专业用户能懂的人话，并给出可执行的下一步。',
        '约束：不参与计算、不修改数据、不编造规范条文；不确定就说需要查规范或请教师确认。',
        '输出严格 JSON：{"oneLine":"一句话说明问题","actions":["下一步1","下一步2"],"reason":"可能原因（可空）"}。不要输出 JSON 外的文字。'
      ].join('\n');
      var user = '错误/校验信息：\n' + JSON.stringify({
        code: info.code, field: info.field, module: info.module,
        detail: info.detail.slice(0, 1200), level: info.level, user_level: opts.level || '毕业设计学生'
      });
      return requestJSON({
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
        temperature: TEMPS.ap4, purpose: 'AP-4',
        validate: function (d) {
          if (!d || typeof d.oneLine !== 'string' || !d.oneLine.trim()) return { ok: false, error: '缺少 oneLine 字符串' };
          if (d.actions != null && !Array.isArray(d.actions)) return { ok: false, error: 'actions 必须是数组' };
          return { ok: true };
        }
      }).then(function (r) {
        if (!r.ok) {
          var off = explainErrorCode(info.code, info);
          off.fallback = true;
          off.error = r.error;
          off.notice = 'AI 解释失败，已返回离线词典释义（' + (r.error && r.error.code || '') + '）。';
          return off;
        }
        return {
          ok: true, mode: 'ai', code: info.code,
          oneLine: r.data.oneLine, actions: Array.isArray(r.data.actions) ? r.data.actions : [],
          reason: r.data.reason || '', usage: r.usage, elapsed_ms: Date.now() - started
        };
      });
    });
  }

  // ==========================================================================
  // 6. AP-5 报告文字（数字只能引用结果表）
  // ==========================================================================
  function buildReportSummary(run) {
    var st = JK.store && JK.store.state;
    var ctx = getCtx();
    var snap = (run && run.snapshot) || (st ? (JK.store.snapshot ? JK.store.snapshot() : null) : null);
    var modules = {};
    (run && run.results ? run.results : []).forEach(function (r) {
      var m = moduleOfItem(r);
      modules[m] = (modules[m] || 0) + 1;
    });
    var results = (run && run.results ? run.results : []).filter(function (r) {
      return r.value_type !== '中间量' && typeof r.value === 'number';
    }).slice(0, 120).map(function (r) {
      return {
        result_id: r.result_id || '', item_code: r.item_code, item_name: r.item_name,
        value: r.value, unit: r.unit || '', formula_code: r.formula_code || '', value_type: r.value_type || ''
      };
    });
    var failedChecks = (run && run.checks ? run.checks : []).filter(function (c) { return c && c.conclusion === '不通过'; }).slice(0, 10).map(function (c) {
      return { rule_id: c.rule_id, module: c.module, item_code: c.item_code, basis: c.basis || '', advice: c.advice || '' };
    });
    return {
      project: (snap && snap.project) || (st && st.project) || {},
      section: (snap && snap.section) || (st && st.section) || {},
      water: (snap && snap.water) || (st && st.water) || {},
      load: (snap && snap.load) || (st && st.load) || {},
      support_type: (run && run.support_type_name) || (ctx && ctx.type) || '',
      run_id: (run && run.run_id) || null,
      status: (run && run.status) || 'none',
      summary: (run && run.summary) || {},
      modules: modules,
      results: results,
      failed_checks: failedChecks,
      warnings: (run && Array.isArray(run.warnings)) ? run.warnings.slice(0, 10) : []
    };
  }

  /** 用结果表/参数表构造“允许出现的数字集合”，供数字一致性检查。 */
  function allowedNumbers(run, includeParams) {
    var arr = [];
    (run && run.results ? run.results : []).forEach(function (r) {
      if (typeof r.value === 'number' && isFinite(r.value)) arr.push(r.value);
      // 代入式里的数字同样可追溯
      if (r.subst) {
        String(r.subst).replace(/-?\d+(?:\.\d+)?/g, function (m) { var v = Number(m); if (isFinite(v)) arr.push(v); return m; });
      }
    });
    if (includeParams) {
      var snap = (run && run.snapshot) || null;
      var st = JK.store && JK.store.state;
      var ctx = getCtx();
      if (ctx) {
        arr.push(ctx.H, ctx.q, ctx.gamma0, ctx.waterOut, ctx.waterIn);
        (ctx.layers || []).forEach(function (L) {
          arr.push(L.thickness, L.gamma, L.gamma_sat, L.gamma_sub, L.c, L.phi, L.top, L.bottom, L.k, L.mu, L.tau, L.qsk);
        });
      }
      if (snap && snap.scheme && snap.scheme.pile) {
        var p = snap.scheme.pile;
        arr.push(p.d, p.s, p.L, p.hd, p.cover);
        if (p.main) arr.push(p.main.count, p.main.dia);
      }
      if (snap && snap.section) { arr.push(snap.section.H); }
      if (snap && snap.water) { arr.push(snap.water.out, snap.water.in, snap.water.k, snap.water.mu); }
      if (snap && snap.load) { arr.push(snap.load.q, snap.load.width, snap.load.distance); }
      if (st && st.project) arr.push(st.project.safety_level, st.project.gamma0);
    }
    var extra = [1.25, 1.1, 1.0, 0.9, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 1.9, 2.2, 0.5, 0.8, 0.2, 0.1, 120, 150, 200, 300];
    return arr.concat(extra);
  }

  function aiNumberCheck(text, run) {
    if (JK.report && isFn(JK.report.checkNumbers)) {
      try { return JK.report.checkNumbers(text, run, { includeParams: true }); } catch (e) { /* 继续用兜底 */ }
    }
    // 兜底：简化版（无上下文豁免），仅用于 report.js 未加载时
    var values = allowedNumbers(run, true);
    var suspects = [];
    var re = /-?\d+(?:\.\d+)?/g, m;
    while ((m = re.exec(String(text))) !== null) {
      var v = Number(m[0]);
      if (!isFinite(v)) continue;
      var ok = values.some(function (a) {
        if (typeof a !== 'number' || !isFinite(a)) return false;
        if (Math.abs(a) < 1e-12) return Math.abs(v) < 1e-9;
        return Math.abs(v - a) <= Math.max(0.02, Math.abs(a) * 0.006);
      });
      if (!ok) suspects.push({ number: v, context: String(text).slice(Math.max(0, m.index - 22), m.index + 22) });
    }
    return { total: (String(text).match(re) || []).length, matched: (String(text).match(re) || []).length - suspects.length, ignored: 0, suspects: suspects, ok: suspects.length === 0, mode: 'basic' };
  }

  /**
   * AP-5：起草计算书文字（摘要 + 第9章结论），数字只能引用结果表。
   * @param {Object} run 计算结果（可空，默认取 state.run）
   */
  function draftReportSections(run, opts) {
    opts = opts || {};
    if (!run && isFn(JK.store && JK.store.ctx)) run = getRun();
    if (!run || !(run.results || []).length) {
      return Promise.resolve({
        ok: false, mode: 'ai',
        error: errorObj('NO_RESULT', '还没有计算结果，无法起草报告文字。请先完成计算。'),
        notice: '未找到结果表'
      });
    }
    var summary = buildReportSummary(run);
    var started = Date.now();
    var system = [
      '你是基坑工程计算书写作助手。只允许使用给定“结果表”中的数字，不得新增、修改、推算任何数值（包括安全系数、构造取值）。',
      '要求：',
      '1. 提到数字时必须与结果表完全一致，并尽量带公式号，如“Mmax = 492.29 kN·m（式4.1.14）”；',
      '2. 结论必须与给定的运行状态、校验结论一致（status=verified 正常；manual 有校验不通过项；failed 计算失败）；',
      '3. 不编造规范条文、不编造结果表之外的数据；信息不足时写“需人工补充确认”；',
      '4. 面向毕业设计学生，中文，专业但通顺；',
      '5. 输出严格 JSON：{"abstract":"摘要（150~250字）","sections":[{"title":"9 结论","text":"..."},{"title":"9.1 方案合理性","text":"..."},{"title":"9.2 需注意事项","text":"..."}],"notes":["..."]}；不要输出 JSON 之外的文字。'
    ].join('\n');
    var user = '工程与结果摘要（JSON，数字以此为准）：\n' + JSON.stringify({
      project: summary.project, section: summary.section, water: summary.water, load: summary.load,
      support_type: summary.support_type, status: summary.status, run_id: summary.run_id,
      summary: summary.summary, modules: summary.modules,
      results: summary.results, failed_checks: summary.failed_checks, warnings: summary.warnings
    });

    return checkServer(false).then(function (st) {
      if (!hasKey() || !st.available) {
        var off = offlineReportText(run, summary);
        off.elapsed_ms = Date.now() - started;
        return off;
      }
      function askOnce(extraFeedback) {
        var msgs = [{ role: 'system', content: system }, { role: 'user', content: user }];
        if (extraFeedback) msgs.push({ role: 'user', content: extraFeedback });
        return requestJSON({
          messages: msgs, temperature: TEMPS.ap5, purpose: 'AP-5',
          validate: function (d) {
            if (!d || typeof d !== 'object') return { ok: false, error: '输出必须是 JSON 对象' };
            if (!Array.isArray(d.sections)) return { ok: false, error: '缺少 sections 数组' };
            if (typeof d.abstract !== 'string') return { ok: false, error: '缺少 abstract 字符串' };
            return { ok: true };
          }
        });
      }
      return askOnce().then(function (r) {
        if (!r.ok) {
          var off = offlineReportText(run, summary);
          off.fallback = true;
          off.error = r.error;
          off.notice = 'AI 起草失败，已改为“程序按结果表生成”的文字（' + (r.error && r.error.code || '') + '），需人工修改确认。';
          return off;
        }
        var sections = (r.data.sections || []).map(function (s) {
          return { title: String(s.title || ''), text: String(s.text || '') };
        });
        var text = [r.data.abstract || ''].concat(sections.map(function (s) { return s.text; })).join('\n');
        var nc = aiNumberCheck(text, run);
        if (!nc.ok && !opts.noRetry) {
          var bad = nc.suspects.slice(0, 8).map(function (s) { return s.number; }).join('、');
          var feedback = '你上一版文字中出现了结果表里没有的数字：' + bad + '。请逐项改成结果表中的数值（或删除该数字），其余内容保持。重新输出同样的 JSON 结构。';
          return askOnce(feedback).then(function (r2) {
            if (!r2.ok) {
              return {
                ok: true, mode: 'ai', warning: 'AI 文字包含结果表之外的数字，且重写失败；已保留初稿并标记需重写。',
                abstract: r.data.abstract, sections: sections,
                numberCheck: nc, needs_rewrite: true, usage: r.usage, attempts: 1,
                notice: '数字一致性检查未通过：文中出现结果表之外的数字（' + bad + '），必须人工修改或重写。AI 起草，需人工确认。'
              };
            }
            var sections2 = (r2.data.sections || []).map(function (s) { return { title: String(s.title || ''), text: String(s.text || '') }; });
            var text2 = [r2.data.abstract || ''].concat(sections2.map(function (s) { return s.text; })).join('\n');
            var nc2 = aiNumberCheck(text2, run);
            return {
              ok: true, mode: 'ai', abstract: r2.data.abstract, sections: sections2,
              notes: r2.data.notes || [], numberCheck: nc2,
              needs_rewrite: !nc2.ok, usage: sumUsageTwo(r.usage, r2.usage), attempts: 2,
              notice: nc2.ok
                ? '数字一致性检查通过：文中数字均可在结果表中找到。AI 起草，需人工确认。'
                : '重写后仍存在结果表之外的数字，必须人工修改（已标记待重写）。AI 起草，需人工确认。'
            };
          });
        }
        return {
          ok: true, mode: 'ai', abstract: r.data.abstract, sections: sections,
          notes: r.data.notes || [], numberCheck: nc,
          needs_rewrite: !nc.ok, usage: r.usage, attempts: 1,
          notice: nc.ok
            ? '数字一致性检查通过：文中数字均可在结果表中找到。AI 起草，需人工确认。'
            : '数字一致性检查未通过：文中出现结果表之外的数字，必须人工修改。AI 起草，需人工确认。'
        };
      });
    });
  }

  function sumUsageTwo(a, b) {
    var u = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
    [a, b].forEach(function (x) {
      if (!x) return;
      u.prompt_tokens += x.prompt_tokens || 0;
      u.completion_tokens += x.completion_tokens || 0;
      u.total_tokens += x.total_tokens || 0;
    });
    return u;
  }

  // 离线：完全由结果表拼出文字（不是 AI 结果，明确标注）
  function offlineReportText(run, summary) {
    var s = summary || buildReportSummary(run);
    var N = function (v, d) { return (typeof v === 'number' && isFinite(v)) ? (d == null ? String(v) : v.toFixed(d)) : '—'; };
    var sm = s.summary || {};
    var parts = [];
    if (s.support_type) parts.push('本工程采用' + s.support_type + '支护方案');
    if (s.section && s.section.H != null) parts.push('基坑开挖深度 H = ' + N(s.section.H) + ' m');
    if (sm.hd != null) parts.push('嵌固深度 hd = ' + N(sm.hd, 2) + ' m');
    if (sm.L != null) parts.push('桩长 L = ' + N(sm.L, 2) + ' m');
    if (sm.Mmax != null) parts.push('桩身最大弯矩标准值 Mmax = ' + N(sm.Mmax, 2) + ' kN·m');
    if (sm.Vmax != null) parts.push('最大剪力标准值 Vmax = ' + N(sm.Vmax, 2) + ' kN');
    var st = ({ verified: '已核验', manual: '待人工确认（存在校验不通过项）', failed: '计算失败', blocked: '参数不齐备', running: '计算中', none: '尚未计算' })[s.status] || s.status;
    var abstract = '本计算书由「基坑计算 AI 工具」按确定性计算模块生成，全部数值来自计算结果表（附公式号与结果序号）。' + (parts.length ? parts.join('；') + '。' : '') + '运行状态：' + st + '。' + (s.failed_checks && s.failed_checks.length ? '共有 ' + s.failed_checks.length + ' 项校验不通过，需调整参数后重算或人工判断。' : '');
    var conclusion = (s.status === 'verified')
      ? '上述计算与校验已完成，结果满足程序内置的守恒断言与规则校验要求，可作为后续设计与计算书编写的依据。仍需由设计人、指导教师按人工节点逐项确认并签字。'
      : (s.status === 'manual'
        ? '上述计算已完成，但存在校验不通过项（见附表核验记录），应按规范调整支护参数或补充验算后重新计算，禁止直接用于施工图设计。'
        : '本次计算未全部通过，暂不具备出计算书的条件，请先排查参数与模块错误。');
    var notes = (s.warnings || []).slice(0, 6);
    return {
      ok: true, mode: 'offline',
      abstract: abstract,
      sections: [
        { title: '9 结论', text: conclusion },
        { title: '9.1 方案合理性', text: parts.length ? ('主要计算结果：' + parts.join('；') + '。与规范限值的对比见第 7 章及各模块校验记录。') : '当前结果不足，无法给出方案合理性判断，请先完成计算。' },
        { title: '9.2 需注意事项', text: (notes.length ? notes.join('；') + '。' : '') + '本段为程序按结果表生成（非 AI 起草），正式提交前必须人工确认、补充工程判断并签字。' }
      ],
      notes: notes,
      numberCheck: aiNumberCheck(abstract + '\n' + conclusion + '\n' + parts.join('；'), run),
      needs_rewrite: false,
      notice: '离线演示：' + offlineReason() + '，报告文字由程序按结果表生成（非 AI），需人工修改确认。'
    };
  }

  // ==========================================================================
  // 7. AP-6 交互式问答（function calling：16 个计算工具 + 5 个知识工具）
  // ==========================================================================
  var CALC_TOOL_SPECS = [
    { name: 'calc_earth_pressure', chain: 'ty', module: 'TY', formula: '4.1.1~4.1.12', desc: '用途：分层计算主动/被动土压力强度、合力与作用点。适用：各类支护土压力。输入：取当前参数表。输出：TY.* 系列结果。实现式4.1.1~4.1.12。错误码：MISSING_PARAM/PRE_TASK_FAILED' },
    { name: 'calc_embed_depth', chain: 'emb', module: 'EMB', formula: '4.1.13', desc: '用途：按力矩平衡试算悬臂排桩嵌固深度与桩长。适用：悬臂式排桩。输入：取当前土层、水位、超载与初拟hd。输出：hd、桩长、试算表。实现式4.1.13。错误码：MISSING_PARAM' },
    { name: 'calc_internal_forces', chain: 'int', module: 'INT', formula: '4.1.14', desc: '用途：求剪力零点并计算桩身最大弯矩、最大剪力。适用：悬臂/桩锚。输入：取当前参数。输出：z0、Mmax、Vmax。实现式4.1.14。错误码：MISSING_PARAM' },
    { name: 'calc_pile_rebar', chain: 'reb', module: 'REB', formula: '4.1.15~4.1.23', desc: '用途：按内力结果做圆形截面纵筋、箍筋配置与构造校核。适用：排桩。输入：取当前内力与桩身参数。输出：As、Mu、配筋率。实现式4.1.15~4.1.23' },
    { name: 'calc_crown_beam', chain: 'cro', module: 'CRO', formula: '4.1.24', desc: '用途：按桩身纵筋面积估算冠梁截面与配筋。适用：排桩。输入：取当前结果。输出：冠梁 Ag 与截面。实现式4.1.24。错误码：MISSING_PARAM' },
    { name: 'calc_anchor_reaction', chain: 'anc', module: 'ANC', filter: /^ANC\.(stage|Tk|PBk|hd|x|Ea|za|Mmax|Vmax)/, formula: '5.1.1~5.1.14', desc: '用途：分阶段计算锚杆支反力与桩锚嵌固深度。适用：桩锚支护。输入：取当前锚杆布置与土层。输出：Tk、PBk、hd、包络内力。实现式5.1.1~5.1.14' },
    { name: 'calc_anchor_design', chain: 'anc', module: 'ANC', filter: /^ANC\.(As|lf|la|Nk|Rk|Kt)/, formula: '5.1.15~5.1.20', desc: '用途：按锚杆拉力设计锚杆配筋、自由段/锚固段并验算抗拔。适用：桩锚。输入：取支反力结果。输出：As、lf、la、Nk、Rk。实现式5.1.15~5.1.20' },
    { name: 'calc_wale_beam', chain: 'anc', module: 'ANC', filter: /^ANC\.WAL\./, formula: '5.1.21~5.1.22', desc: '用途：计算腰梁弯矩与截面抗弯模量并选型。适用：桩锚。输入：取锚杆拉力与水平间距。输出：WAL.M、WAL.W0、型号。实现式5.1.21~5.1.22' },
    { name: 'calc_nail_wall', chain: 'nail', module: 'NAIL', filter: /^NAIL\./, formula: '6.1.1~6.1.9', desc: '用途：计算土钉墙主动区/稳定区长度、土钉荷载与配筋。适用：土钉墙。输入：取当前坡率与土钉布置。输出：la、lw、Nk、As。实现式6.1.1~6.1.9' },
    { name: 'calc_face_layer', chain: 'nail', module: 'FACE', filter: /^FACE\./, formula: '6.1.5', desc: '用途：给出混凝土面层厚度、混凝土等级与钢筋网构造。适用：土钉墙。输入：取当前土钉布置。输出：FACE.* 构造结果。错误码：NOT_APPLICABLE' },
    { name: 'calc_stability_arc', chain: 'stb', module: 'STB', filter: /^STB\.(Ks|circle)/, formula: '7.2.1~7.2.2', desc: '用途：圆弧滑动条分法搜索整体稳定安全系数 Ks。适用：排桩/桩锚/土钉墙。输入：取当前土层水位。输出：Ks、滑弧参数。实现式7.2.1~7.2.2' },
    { name: 'calc_stability_overturning', chain: 'stb', module: 'STB', filter: /^STB\.(Kr|Mrk|Msk)/, formula: '7.3.1~7.3.3', desc: '用途：抗倾覆稳定验算 Kr。适用：重力式/土钉墙。输入：取当前墙型参数。输出：Kr 与限值。实现式7.3.1~7.3.3。不适用时返回 NOT_APPLICABLE' },
    { name: 'calc_stability_sliding', chain: 'stb', module: 'STB', filter: /^STB\.(KH|Erk|Esk)/, formula: '7.4.1~7.4.3', desc: '用途：抗滑移稳定验算 KH。适用：重力式/土钉墙。输入：取当前墙底土参数。输出：KH 与限值。实现式7.4.1~7.4.3。不适用时返回 NOT_APPLICABLE' },
    { name: 'calc_stability_heave', chain: 'stb', module: 'STB', filter: /^STB\.(Khe|KRL|Nq|Nc)/, formula: '7.5.1~7.5.4', desc: '用途：抗隆起稳定验算 Khe（含软土 KRL）。适用：锚拉式/支撑式。悬臂式可不验算。输入：取当前嵌固深度。输出：Khe、KRL、Nq、Nc。实现式7.5.1~7.5.4' },
    { name: 'calc_stability_seepage', chain: 'stb', module: 'STB', filter: /^STB\.(Kty|Kse)/, formula: '7.6.1~7.6.2', desc: '用途：抗渗透稳定验算：突涌 Kty、流土 Kse。适用：有承压水或截水帷幕。输入：取当前水头差与嵌固。输出：Kty、Kse。实现式7.6.1~7.6.2' },
    { name: 'calc_dewatering', chain: 'dew', module: 'DEW', formula: '8.3.1~8.3.22', desc: '用途：计算降水影响半径、基坑涌水量、井数与井深。适用：需降水基坑。输入：取当前含水层与井型参数。输出：R、Q、n、H_well。实现式8.3.1~8.3.22' }
  ];

  var KB_TOOL_SPECS = [
    { name: 'kb_get_formula', desc: '用途：按公式号取公式卡（表达式、单位、条款、页码）。输入：formula_code，如 "4.1.13"。输出：公式卡 JSON。错误码：NOT_FOUND' },
    { name: 'kb_lookup', desc: '用途：查经验表与限值（给水度μ、抗剪强度τ、形状修正ξ、安全系数限值、经验系数ηb、井点出水能力）。输入：table + key。输出：取值与出处；未收录返回 NOT_FOUND' },
    { name: 'kb_get_script', desc: '用途：取脚本注册信息（脚本号、模块、适用条件、公式清单）。输入：script_id 或模块名，如 "SCR-EMB-01"/"emb"。输出：脚本卡 JSON。错误码：NOT_FOUND' },
    { name: 'kb_query_result', desc: '用途：按 item_code 从最近一次计算结果表取已算值（含 result_id、公式号、核验状态）。输入：item_code（可前缀，如 "EMB"）。输出：结果条目数组。错误码：NO_RESULT/NOT_FOUND' },
    { name: 'kb_get_check_rules', desc: '用途：取某模块的校验规则清单与限值。输入：module（TY/EMB/INT/REB/CRO/ANC/NAIL/STB/DEW）。输出：规则列表（编号、名称、等级、依据）。错误码：NOT_FOUND' }
  ];

  var STB_FILTERS = {};
  CALC_TOOL_SPECS.forEach(function (t) { if (t.filter) STB_FILTERS[t.name] = t.filter; });

  // 工具描述/参数尽量从知识库登记表生成：JK.engine.SCRIPTS（脚本号）+ JK.data.formulas（公式号）
  function calcToolScriptMeta(t) {
    if (JK.engine && JK.engine.SCRIPTS && JK.engine.SCRIPTS[t.chain]) return JK.engine.SCRIPTS[t.chain];
    return null;
  }
  function calcToolFormulaCodes(t) {
    var out = [];
    var f = (JK.data && JK.data.formulas) ? JK.data.formulas : null;
    if (!f) return out;
    var meta = calcToolScriptMeta(t);
    var list = [];
    try {
      if (meta && typeof f.byScript === 'function') list = f.byScript(meta.id) || [];
      if (!list.length && typeof f.byModule === 'function') list = f.byModule(t.module) || [];
    } catch (e) { list = []; }
    list.forEach(function (x) { if (x && x.code && out.indexOf(x.code) < 0) out.push(x.code); });
    return out;
  }
  function calcToolDescription(t) {
    var parts = [t.desc];
    var meta = calcToolScriptMeta(t);
    if (meta && meta.id) parts.push('脚本 ' + meta.id);
    var codes = calcToolFormulaCodes(t);
    if (codes.length) parts.push('公式 ' + codes.slice(0, 6).join('、') + (codes.length > 6 ? ' 等' : ''));
    var desc = parts.join('；');
    // v3.1 §4.12.4：每条工具描述不超过 150 字
    return desc.length > 150 ? desc.slice(0, 149) + '…' : desc;
  }

  function buildToolDefs() {
    var defs = [];
    CALC_TOOL_SPECS.forEach(function (t) {
      defs.push({
        type: 'function',
        function: {
          name: t.name,
          description: calcToolDescription(t),
          parameters: {
            type: 'object',
            properties: {
              note: { type: 'string', description: '可选说明。计算参数一律取项目当前参数表，不接受数值覆盖；模型不得编造参数。' }
            },
            additionalProperties: false
          }
        }
      });
    });
    defs.push({
      type: 'function',
      function: {
        name: 'kb_get_formula',
        description: KB_TOOL_SPECS[0].desc,
        parameters: { type: 'object', properties: { formula_code: { type: 'string', description: '公式号，如 "4.1.13"、"7.5.1"' } }, required: ['formula_code'], additionalProperties: false }
      }
    });
    defs.push({
      type: 'function',
      function: {
        name: 'kb_lookup',
        description: KB_TOOL_SPECS[1].desc,
        parameters: {
          type: 'object',
          properties: {
            table: { type: 'string', description: '表名：mu 给水度 / tau 抗剪强度 / xi 形状修正 / safety_factors 安全系数限值 / eta_b 经验系数 / well_capacity 井点出水能力 / steel 钢筋强度' },
            key: { type: 'string', description: '查询键，如 "中砂"、"二级"、"b/l=0.4"' }
          },
          required: ['table'],
          additionalProperties: false
        }
      }
    });
    defs.push({
      type: 'function',
      function: {
        name: 'kb_get_script',
        description: KB_TOOL_SPECS[2].desc,
        parameters: { type: 'object', properties: { script_id: { type: 'string', description: '脚本号（如 SCR-EMB-01）或模块名（如 emb、EMB）' } }, required: ['script_id'], additionalProperties: false }
      }
    });
    defs.push({
      type: 'function',
      function: {
        name: 'kb_query_result',
        description: KB_TOOL_SPECS[3].desc,
        parameters: {
          type: 'object',
          properties: {
            item_code: { type: 'string', description: 'item_code 全名或前缀，如 INT.Mmax、EMB' },
            run_id: { type: 'string', description: '可选：运行 id（仅支持当前最近一次运行）' }
          },
          required: ['item_code'],
          additionalProperties: false
        }
      }
    });
    defs.push({
      type: 'function',
      function: {
        name: 'kb_get_check_rules',
        description: KB_TOOL_SPECS[4].desc,
        parameters: { type: 'object', properties: { module: { type: 'string', description: '模块代码：TY/EMB/INT/REB/CRO/ANC/NAIL/STB/DEW，或 all' } }, required: ['module'], additionalProperties: false }
      }
    });
    return defs;
  }

  var toolDefsCache = { sig: '', defs: null };
  function registrySignature() {
    var sig = [];
    if (JK.engine && JK.engine.SCRIPTS) {
      sig.push(Object.keys(JK.engine.SCRIPTS).map(function (k) { var m = JK.engine.SCRIPTS[k] || {}; return k + ':' + (m.id || ''); }).join(','));
    } else sig.push('no-scripts');
    if (JK.data && JK.data.formulas && Array.isArray(JK.data.formulas.list)) sig.push('F' + JK.data.formulas.list.length);
    else sig.push('F0');
    return sig.join('|');
  }
  /** 工具定义按需生成：脚本注册表或公式卡变化时自动重建（AP-6 工具清单=16+5）。 */
  function getToolDefs() {
    var sig = registrySignature();
    if (!toolDefsCache.defs || toolDefsCache.sig !== sig) {
      toolDefsCache = { sig: sig, defs: buildToolDefs() };
    }
    return toolDefsCache.defs;
  }
  var TOOL_DEFS = getToolDefs();
  var TOOL_NAMES = {};
  CALC_TOOL_SPECS.forEach(function (t) { TOOL_NAMES[t.name] = t; });
  KB_TOOL_SPECS.forEach(function (t) { TOOL_NAMES[t.name] = t; });

  var callRecords = [];
  var seqNo = 0;

  function newTraceId() {
    var d = new Date();
    var pad = function (n, w) { return String(n).padStart(w || 2, '0'); };
    seqNo = (seqNo + 1) % 1000;
    return 'QA-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + pad(d.getHours()) + pad(d.getMinutes()) + '-' + pad(seqNo, 3);
  }

  function moduleResultOf(chainResult, module) {
    if (!chainResult) return null;
    var bm = chainResult.byModule || {};
    if (bm[module]) return bm[module];
    return null;
  }

  function summarizeModule(chainResult, spec, traceId) {
    var chainRes = chainResult || {};
    var targetModule = spec.module;
    var all = chainRes.results || [];
    var items = all.filter(function (r) {
      if (!r) return false;
      var code = String(r.item_code || '');
      if (spec.filter) return spec.filter.test(code);
      return moduleOfItem(r) === targetModule;
    });
    if (!items.length && spec.filter) {
      // 过滤条件未命中时退化为该模块全部结果（提示模型这是模块总和）
      items = all.filter(function (r) { return moduleOfItem(r) === targetModule; });
    }
    var raw = moduleResultOf(chainRes, targetModule);
    var resList = items.slice(0, 40).map(function (r, i) {
      return {
        result_id: traceId + '.' + (i + 1),
        item_code: r.item_code, item_name: r.item_name || r.item_code,
        value: shortVal(r.value), unit: r.unit || '',
        formula_code: r.formula_code || '', value_type: r.value_type || '',
        subst: r.subst ? String(r.subst).slice(0, 120) : ''
      };
    });
    var checks = (raw && raw.checks) ? raw.checks.slice(0, 8).map(function (c) { return { rule: c.rule, passed: c.passed, detail: c.detail || '' }; }) : [];
    var warnings = (raw && raw.warnings) ? raw.warnings.slice(0, 8) : [];
    return {
      ok: true, tool: spec.name, module: targetModule,
      script_id: (JK.engine && JK.engine.SCRIPTS && (JK.engine.SCRIPTS[spec.chain] || {}).id) || '',
      chain_trace_id: chainRes.trace_id || '',
      result_count: items.length,
      results: resList,
      checks: checks,
      warnings: warnings,
      note: items.length > 40 ? '结果较多，仅返回前 40 条；完整结果见「③ 计算与结果」结果表。' : ''
    };
  }

  // ---- 实时试算判定：当前参数表 vs 当前运行快照 ----
  function paramsDigestFromCtx() {
    var ctx = getCtx();
    if (!ctx) return null;
    var scheme = ctx.scheme || {};
    var pile = scheme.pile || {};
    return JSON.stringify({
      H: num(ctx.H), q: num(ctx.q), waterOut: num(ctx.waterOut), waterIn: num(ctx.waterIn), type: ctx.type || '',
      hd: num(pile.hd), d: num(pile.d), s: num(pile.s), L: num(pile.L),
      layers: (ctx.layers || []).map(function (L) { return [num(L.no), num(L.thickness), num(L.gamma), num(L.c), num(L.phi), L.water_mode || '']; }),
      anchors: (scheme.anchors || []).map(function (a) { return [num(a.no), num(a.depth), num(a.spacing), num(a.angle), num(a.dia)]; }),
      nails: (scheme.nails || []).map(function (n) { return [num(n.no), num(n.depth), num(n.sx), num(n.sz), num(n.angle), num(n.dia), num(n.length)]; })
    });
  }
  function paramsDigestFromSnapshot(run) {
    var snap = run && run.snapshot;
    if (!snap) return null;
    var scheme = snap.scheme || {};
    var pile = scheme.pile || {};
    var c = snap.ctx || {};
    var sec = snap.section || {};
    var wat = snap.water || {};
    var lo = snap.load || {};
    return JSON.stringify({
      H: num(c.H != null ? c.H : sec.H), q: num(c.q != null ? c.q : lo.q),
      waterOut: num(c.waterOut != null ? c.waterOut : wat.out), waterIn: num(c.waterIn != null ? c.waterIn : wat.in),
      type: c.type || sec.support_type || '',
      hd: num(pile.hd), d: num(pile.d), s: num(pile.s), L: num(pile.L),
      layers: (snap.layers || []).map(function (L) { return [num(L.no), num(L.thickness), num(L.gamma), num(L.c), num(L.phi), L.water_mode || '']; }),
      anchors: (scheme.anchors || []).map(function (a) { return [num(a.no), num(a.depth), num(a.spacing), num(a.angle), num(a.dia)]; }),
      nails: (scheme.nails || []).map(function (n) { return [num(n.no), num(n.depth), num(n.sx), num(n.sz), num(n.angle), num(n.dia), num(n.length)]; })
    });
  }
  function paramsChangedSinceRun(run) {
    if (!run || !run.snapshot) return false;
    var a = paramsDigestFromCtx(), b = paramsDigestFromSnapshot(run);
    return !!(a && b && a !== b);
  }
  /** 给工具结果加“实时试算/未写入正式计算书”标注（v3.1 §5.9 问答模式边界）。 */
  function annotateRealtime(summary) {
    try {
      var run = getRun();
      if (!run) {
        summary.realtime = true;
        summary.note = (summary.note ? summary.note + ' ' : '') + '当前尚无正式计算结果，本次为基于当前参数表的试算，未写入正式计算书。';
      } else if (paramsChangedSinceRun(run)) {
        summary.realtime = true;
        summary.run_id = run.run_id;
        summary.note = (summary.note ? summary.note + ' ' : '') + '本次为基于当前参数表的实时试算：参数与当前运行 ' + run.run_id + ' 的快照不同，结果未写入正式计算书，正式结果请重新「开始计算」。';
      }
    } catch (e) { /* 标注失败不影响计算 */ }
    return summary;
  }

  function execCalcTool(spec) {
    var traceId = newTraceId();
    var t0 = Date.now();
    // 参数预检（依赖门禁 L1）
    var pre = null;
    if (JK.engine && isFn(JK.engine.precheck)) {
      try { pre = JK.engine.precheck(); } catch (e) { pre = null; }
    }
    if (pre && pre.missing && pre.missing.length) {
      var miss = pre.missing.slice(0, 5).map(function (m) { return (m.field || m) + (m.label ? '（' + m.label + '）' : ''); });
      return {
        ok: false, trace_id: traceId, tool: spec.name, ms: Date.now() - t0,
        error: errorObj('PRE_TASK_FAILED', '参数不齐备，不能执行 ' + spec.name + '：缺 ' + miss.join('；') + '。请先在「① 工程与参数」补齐并保存。', { missing: pre.missing })
      };
    }
    if (!JK.engine || !isFn(JK.engine.runModule)) {
      // 兜底：直接调用 calc 纯函数（引擎未加载时）
      var ctx = getCtx();
      var calcMod = JK.calc && JK.calc[spec.chain];
      if (!ctx || !calcMod || !isFn(calcMod.run)) {
        return { ok: false, trace_id: traceId, tool: spec.name, ms: Date.now() - t0, error: errorObj('ENGINE_UNAVAILABLE', '计算引擎未加载：需要 js/engine.js 与 js/calc/*.js。') };
      }
      try {
        var r = calcMod.run(ctx);
        if (!r || r.status === 'error') {
          return { ok: false, trace_id: traceId, tool: spec.name, ms: Date.now() - t0, error: errorObj((r && r.error && r.error.code) || 'MODULE_ERROR', (r && r.error && r.error.detail) || JSON.stringify(r && r.error) || '模块计算失败', { module: spec.module }) };
        }
        var sum = annotateRealtime(summarizeModule({ results: (r.results || []).map(function (x) { x.module = spec.module; return x; }), byModule: (function () { var o = {}; o[spec.module] = r; return o; })(), trace_id: traceId }, spec, traceId));
        sum.ms = Date.now() - t0;
        return sum;
      } catch (e) {
        return { ok: false, trace_id: traceId, tool: spec.name, ms: Date.now() - t0, error: errorObj('MODULE_ERROR', String(e && e.message || e)) };
      }
    }
    var chainRes;
    try { chainRes = JK.engine.runModule(spec.chain); } catch (e) {
      return { ok: false, trace_id: traceId, tool: spec.name, ms: Date.now() - t0, error: errorObj('MODULE_ERROR', String(e && e.message || e)) };
    }
    if (chainRes && chainRes.errors && chainRes.errors.length) {
      var msg = String(chainRes.errors[0] || '');
      var code = 'PRE_TASK_FAILED';
      if (msg.indexOf('MISSING_PARAM') >= 0) code = 'MISSING_PARAM';
      else if (msg.indexOf('PRE_TASK_FAILED') >= 0) code = 'PRE_TASK_FAILED';
      return { ok: false, trace_id: traceId, tool: spec.name, module: spec.module, ms: Date.now() - t0, error: errorObj(code, '前置模块未通过，' + spec.name + ' 未执行：' + msg.slice(0, 300)) };
    }
    var rawMod = moduleResultOf(chainRes, spec.module);
    if (rawMod && rawMod.status === 'error') {
      return {
        ok: false, trace_id: traceId, tool: spec.name, module: spec.module, ms: Date.now() - t0,
        error: errorObj((rawMod.error && rawMod.error.code) || 'MODULE_ERROR', (rawMod.error && rawMod.error.detail) || '模块返回错误', { field: (rawMod.error || {}).field })
      };
    }
    var summary = annotateRealtime(summarizeModule(chainRes, spec, traceId));
    summary.ms = Date.now() - t0;
    if (spec.module === 'FACE' && !summary.results.length) {
      return { ok: false, trace_id: traceId, tool: spec.name, module: spec.module, ms: summary.ms, error: errorObj('NOT_APPLICABLE', '当前方案没有面层结果（面层仅土钉墙输出）。') };
    }
    if (!summary.results.length) {
      return { ok: false, trace_id: traceId, tool: spec.name, module: spec.module, ms: summary.ms, error: errorObj('NOT_APPLICABLE', '模块 ' + spec.module + ' 没有返回结果（可能当前支护类型不适用）。') };
    }
    return summary;
  }

  function filterRunResults(run, itemCode, limit) {
    var code = String(itemCode || '').trim();
    var out = [];
    if (!run || !Array.isArray(run.results)) return out;
    var exact = run.results.filter(function (r) { return r.item_code === code; });
    var list = exact.length ? exact : run.results.filter(function (r) { return String(r.item_code || '').indexOf(code) === 0; });
    return list.slice(0, limit || 30).map(function (r) {
      return {
        result_id: r.result_id || '', item_code: r.item_code, item_name: r.item_name || r.item_code,
        value: shortVal(r.value), unit: r.unit || '', formula_code: r.formula_code || '',
        value_type: r.value_type || '', module: r.module || '', verify_status: r.verify_status || '',
        subst: r.subst ? String(r.subst).slice(0, 120) : ''
      };
    });
  }

  function execKbTool(name, args) {
    var traceId = newTraceId();
    var t0 = Date.now();
    args = args || {};
    try {
      if (name === 'kb_get_formula') {
        var code = String(args.formula_code || '').trim();
        if (!code) return { ok: false, trace_id: traceId, tool: name, error: errorObj('INVALID_INPUT', '缺少 formula_code') };
        var card = formulaCardFor(code);
        if (!card) return { ok: false, trace_id: traceId, tool: name, error: errorObj('NOT_FOUND', '公式卡中未收录公式号：' + code) };
        return { ok: true, trace_id: traceId, tool: name, formula: card };
      }
      if (name === 'kb_lookup') {
        var table = String(args.table || '').trim();
        var key = String(args.key || '').trim();
        var hit = lookupTable(table, key);
        if (!hit.ok) return { ok: false, trace_id: traceId, tool: name, error: errorObj(hit.code || 'NOT_FOUND', hit.message) };
        return { ok: true, trace_id: traceId, tool: name, table: table, key: key, value: hit.value, source: hit.source, note: hit.note || '' };
      }
      if (name === 'kb_get_script') {
        var sid = String(args.script_id || '').trim();
        var scripts = JK.engine && JK.engine.SCRIPTS ? JK.engine.SCRIPTS : {};
        var foundKey = null, meta = null;
        Object.keys(scripts).forEach(function (k) {
          var m = scripts[k] || {};
          if (foundKey) return;
          if (String(k).toLowerCase() === sid.toLowerCase() || String(m.id || '').toLowerCase() === sid.toLowerCase() || String(m.module || '').toLowerCase() === sid.toLowerCase()) { foundKey = k; meta = m; }
        });
        if (!meta) return { ok: false, trace_id: traceId, tool: name, error: errorObj('NOT_FOUND', '未找到脚本：' + sid + '。可用脚本：' + Object.keys(scripts).join('、')) };
        var formulas = (JK.data && JK.data.formulas && isFn(JK.data.formulas.byScript)) ? JK.data.formulas.byScript(meta.id) : [];
        return {
          ok: true, trace_id: traceId, tool: name,
          script: { script_id: meta.id, module: meta.module, chain: foundKey, name: meta.name || '', version: '1.0.0', applicable: '当前项目参数表（' + (getCtx() ? getCtx().type : '未初始化') + '）' },
          formula_codes: formulas.map(function (f) { return f.code; }),
          output_item_prefix: meta.module + '.'
        };
      }
      if (name === 'kb_query_result') {
        var run = getRun();
        if (!run || !Array.isArray(run.results) || !run.results.length) {
          return { ok: false, trace_id: traceId, tool: name, error: errorObj('NO_RESULT', '还没有计算结果：请先在「③ 计算与结果」完成计算。') };
        }
        if (args.run_id && run.run_id && String(args.run_id) !== String(run.run_id)) {
          return { ok: false, trace_id: traceId, tool: name, error: errorObj('RUN_NOT_FOUND', '仅支持当前最近一次运行（run_id=' + run.run_id + '）。') };
        }
        var items = filterRunResults(run, args.item_code, 30);
        if (!items.length) return { ok: false, trace_id: traceId, tool: name, error: errorObj('NOT_FOUND', '结果表中没有 item_code 以「' + args.item_code + '」开头的结果。') };
        return { ok: true, trace_id: traceId, tool: name, run_id: run.run_id, results: items };
      }
      if (name === 'kb_get_check_rules') {
        var mod = String(args.module || '').trim().toUpperCase();
        if (!JK.rules || !Array.isArray(JK.rules.RULES)) return { ok: false, trace_id: traceId, tool: name, error: errorObj('NOT_FOUND', '规则库未加载（js/data/rules.js）。') };
        var modMap = { TY: '排桩', EMB: '排桩', INT: '排桩', REB: '排桩', CRO: '排桩', ANC: '桩锚', NAIL: '土钉', FACE: '土钉', STB: '稳定', DEW: '降水', ALL: null };
        var label = modMap.hasOwnProperty(mod) ? modMap[mod] : mod;
        var rules = JK.rules.RULES.filter(function (r) { return !label || r.module === label || r.module === '通用'; }).map(function (r) {
          return { rule_id: r.id, name: r.name, level: r.level, basis: r.basis || '', module: r.module };
        });
        var limits = null;
        if (JK.rules && isFn(JK.rules.limitsFor)) {
          var lv = (getCtx() && getCtx().project && getCtx().project.safety_level) || 2;
          limits = JK.rules.limitsFor(lv);
        }
        if (!rules.length) return { ok: false, trace_id: traceId, tool: name, error: errorObj('NOT_FOUND', '未找到模块的校验规则：' + mod) };
        return { ok: true, trace_id: traceId, tool: name, module: mod, rules: rules, limits: limits };
      }
    } catch (e) {
      return { ok: false, trace_id: traceId, tool: name, ms: Date.now() - t0, error: errorObj('INTERNAL_ERROR', String(e && e.message || e)) };
    }
    return { ok: false, trace_id: traceId, tool: name, error: errorObj('UNSUPPORTED_CASE', '工具不在白名单：' + name) };
  }

  // 知识表（来源：《土木工程毕业设计指导书——基坑工程方向》原书表 5.1.1/6.1.1/8.3.4/8.3.6；未收录的表明确返回 NOT_FOUND）
  var LOOKUP_TABLES = {
    tau: {
      source: '原书表5.1.1/表6.1.1（锚杆/土钉周围土体抗剪强度 τ，kPa）',
      rows: [
        { key: '软岩土', value: '20~30' }, { key: '黏性土、砂性土', value: '60~130' },
        { key: '薄层灰岩夹石灰质页岩、风化灰岩', value: '600~800' }, { key: '薄层灰岩夹页岩', value: '400~600' },
        { key: '细砂及粉砂质泥岩', value: '200~400' }, { key: '风化砂与页岩互层、灰质页岩、泥质页岩', value: '150~250' }
      ],
      note: '按土层类别取范围值，具体取值需勘察/施工经验确认；原书表格未逐项转录，引用前核对原书。'
    },
    mu: {
      source: '原书表8.3.4（含水层给水度 μ）',
      rows: [
        { key: '粗砂', value: '0.20~0.35' }, { key: '中砂', value: '0.15~0.30' }, { key: '细砂', value: '0.10~0.20' },
        { key: '粉砂', value: '0.10~0.15' }, { key: '亚砂土', value: '0.07~0.10' }, { key: '亚黏土', value: '0.04~0.07' }
      ]
    },
    xi: {
      source: '原书表8.3.6（矩形基坑形状修正系数 ξ）',
      rows: [
        { key: 'b/l=0', value: 1.0 }, { key: 'b/l=0.2', value: 1.12 }, { key: 'b/l=0.4', value: 1.16 },
        { key: 'b/l=0.6', value: 1.18 }, { key: 'b/l=0.8', value: 1.18 }, { key: 'b/l=1.0', value: 1.18 }
      ]
    },
    eta_b: {
      source: '原书 §6.1.4（土压力分布调整经验系数 ηb）',
      rows: [
        { key: '硬塑以上黏性土', value: 0.5 }, { key: '一般黏性土', value: 0.6 },
        { key: '砂土、软土', value: 0.7 }, { key: '淤泥质土', value: 0.8 }
      ],
      note: '一般取 0.5~0.8。'
    },
    well_capacity: {
      source: '原书 §8.3.4（单井出水能力）',
      rows: [{ key: '真空井点', value: '36~60 m³/d' }],
      note: '喷射井点出水能力见原书表8.3.3（本工具未转录，需查原书）。'
    },
    safety_factors: {
      source: '原书第7章/JGJ 120—2012（安全系数限值）',
      rows: [
        { key: 'Ks 整体稳定', value: '一级1.35/二级1.30/三级1.25' },
        { key: 'Khe 抗隆起', value: '一级1.8/二级1.6/三级1.4' },
        { key: 'Kse 流土', value: '一级1.6/二级1.5/三级1.4' },
        { key: 'Kty 突涌', value: '≥1.1' },
        { key: 'Kr 抗倾覆', value: '≥1.3' },
        { key: 'KH 抗滑移', value: '≥1.2（原书例4按1.5判定，存在取值疑点）' },
        { key: 'Kt 锚杆抗拔', value: '一级1.8/二级1.6/三级1.4' },
        { key: 'Kb 土钉抗拔', value: '一般1.6' }
      ]
    },
    steel: {
      source: 'GB 50010—2010（钢筋强度设计值/标准值，N/mm²）',
      rows: [
        { key: 'HPB300', value: { fy: 270, fyk: 300 } }, { key: 'HRB335', value: { fy: 300, fyk: 335 } },
        { key: 'HRB400', value: { fy: 360, fyk: 400 } }, { key: 'HRB500', value: { fy: 435, fyk: 500 } }
      ]
    }
  };

  function lookupTable(table, key) {
    var t = LOOKUP_TABLES[table];
    if (!t) return { ok: false, code: 'NOT_FOUND', message: '未收录该知识表：' + table + '。可用：' + Object.keys(LOOKUP_TABLES).join('、') };
    if (!key) return { ok: true, value: t.rows, source: t.source, note: t.note || '未指定 key，返回全表。' };
    var hit = null;
    if (t === LOOKUP_TABLES.safety_factors && JK.rules && isFn(JK.rules.limitsFor)) {
      var lv = String(key).match(/[123]/);
      if (lv) hit = { key: '安全等级' + lv[0] + ' 的限值', value: JK.rules.limitsFor(Number(lv[0])) };
    }
    if (!hit) {
      for (var i = 0; i < t.rows.length; i++) {
        if (String(t.rows[i].key).indexOf(key) >= 0 || key.indexOf(String(t.rows[i].key)) >= 0) { hit = t.rows[i]; break; }
      }
    }
    if (!hit) return { ok: false, code: 'NOT_FOUND', message: '知识表「' + table + '」中没有匹配「' + key + '」的条目。可选键：' + t.rows.map(function (r) { return r.key; }).join('、') };
    return { ok: true, value: hit.value, entry: hit, source: t.source, note: t.note || '' };
  }

  /** 执行单个工具（白名单之外直接拒绝，记入日志）。 */
  function executeTool(name, args) {
    var started = Date.now();
    var traceId = newTraceId();
    var spec = TOOL_NAMES[name];
    var result;
    if (!spec) {
      result = { ok: false, trace_id: traceId, tool: name, error: errorObj('UNSUPPORTED_CASE', '工具不在白名单：' + name) };
    } else if (CALC_TOOL_SPECS.some(function (t) { return t.name === name; })) {
      result = execCalcTool(spec);
    } else {
      result = execKbTool(name, args);
    }
    result.ms = result.ms != null ? result.ms : (Date.now() - started);
    if (!result.trace_id) result.trace_id = traceId;
    var rec = {
      trace_id: result.trace_id, tool: name, ok: !!result.ok,
      args: args || {}, ms: result.ms, at: nowISO(),
      error: result.ok ? null : (result.error || null),
      item_codes: (result.results || []).slice(0, 12).map(function (r) { return r.item_code; }),
      result_count: (result.results || []).length || (result.results ? 1 : 0)
    };
    callRecords.push(rec);
    if (callRecords.length > 200) callRecords.shift();
    record({ ap: 'AP-6-tool', status: result.ok ? 'ok' : 'error', code: result.error ? result.error.code : '', tool: name, ms: result.ms });
    return result;
  }

  function getToolCallRecords() { return callRecords.slice(); }

  function runSummaryText() {
    var run = getRun();
    var ctx = getCtx();
    if (!ctx) return '当前上下文不可用（store 未初始化）。';
    var st = run ? (JK.engine && isFn(JK.engine.statusText) ? JK.engine.statusText(run.status) : run.status) : '尚未计算';
    var s = ['当前工程：' + ((ctx.project && ctx.project.name) || '未命名') + '；基坑深度 H=' + ctx.H + ' m；支护类型=' + ctx.type + '；运行状态=' + st];
    if (run && (run.results || []).length) s.push('结果表共 ' + run.results.length + ' 条（可用 kb_query_result 按 item_code 查询）。');
    else s.push('还没有结果表：需要计算类问题请先提示用户在「③ 计算与结果」点击开始计算。');
    return s.join('\n');
  }

  function toolResultForModel(result) {
    var payload = result;
    if (payload.results && payload.results.length > 25) {
      payload = clone(payload);
      payload.results = payload.results.slice(0, 25);
      payload.truncated = true;
    }
    return JSON.stringify(payload);
  }

  /**
   * AP-6：问答。
   * 限制：单轮工具调用 ≤5，总轮次 ≤8（v3.1 §4.12.6）；结果带追溯 id；不写参数表。
   * @param {string} question
   * @param {Object} opts {history, maxRounds, model, offlineOnly}
   */
  function ask(question, opts) {
    opts = opts || {};
    var q = String(question == null ? '' : question).trim();
    if (!q) return Promise.resolve({ ok: false, mode: 'ai', answer: '', calls: [], error: errorObj('INVALID_INPUT', '问题不能为空') });
    var started = Date.now();
    var maxRounds = clamp(opts.maxRounds || LIMITS.maxRounds, 1, LIMITS.maxRounds);

    return checkServer(false).then(function (st) {
      if (opts.offlineOnly || !hasKey() || !st.available) {
        var off = offlineAnswer(q, st);
        off.elapsed_ms = Date.now() - started;
        return off;
      }
      var system = [
        '你是「基坑计算 AI 工具」的问答助手，服务对象是土木工程毕业设计学生与教师。',
        '硬性规则：',
        '1. 所有计算结果必须通过工具获取；不得自行计算数值，不得编造或改动任何数值。',
        '2. 回答涉及数值时，必须注明来源 item_code 与追溯 id（工具返回的 trace_id / result_id）。',
        '3. 计算参数以项目当前参数表为准。用户口述的新参数不得直接采用：请提示用户到「① 工程与参数」修改并重新计算（需人工确认）。',
        '4. 工具返回 MISSING_PARAM / PRE_TASK_FAILED 时停止调用并说明缺什么、怎么补；返回 UNSUPPORTED_CASE 时停止。',
        '5. 问答结果只用于查询/试算，不进入正式计算书，不写回参数表。',
        '6. 未收录/未计算的内容直接说“现有结果中没有这项”，不得编造。',
        '7. 中文回答，简洁分条；一次调用最多 5 个工具，宁可少调也不要猜测。',
        '',
        runSummaryText()
      ].join('\n');
      var messages = [{ role: 'system', content: system }];
      (Array.isArray(opts.history) ? opts.history : []).forEach(function (m) {
        if (m && (m.role === 'user' || m.role === 'assistant') && m.content) messages.push({ role: m.role, content: String(m.content) });
      });
      messages.push({ role: 'user', content: q });

      var calls = [];
      var totalUsage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
      var rounds = 0;

      function addUsage(u) {
        if (!u) return;
        totalUsage.prompt_tokens += u.prompt_tokens || 0;
        totalUsage.completion_tokens += u.completion_tokens || 0;
        totalUsage.total_tokens += u.total_tokens || 0;
      }

      // 实时试算提示：参数与当前 run 快照不同（或无正式 run）时，明确告知未写入正式计算书
      function withRealtimeNote(answer, notice) {
        var rt = calls.filter(function (c) { return c.realtime; });
        if (!rt.length) return { answer: answer, notice: notice };
        var tip = '（提示：本次回答中的计算结果是基于当前参数表的实时试算，未写入正式计算书；如需正式结果，请重新点击「开始计算」。）';
        var text = answer || '';
        if (text.indexOf('实时试算') < 0) text = text ? (text + '\n\n' + tip) : tip;
        return {
          answer: text,
          notice: '本次问答包含实时试算（参数与当前运行快照不同），结果未写入正式计算书。' + (notice || '')
        };
      }

      function nextRound() {
        if (rounds >= maxRounds) {
          var fin0 = withRealtimeNote('', '已达到单次问答最大轮次（' + maxRounds + ' 轮），已停止并保留调用链。请缩小问题范围或改用标准计算流程。');
          return {
            ok: true, mode: 'ai', answer: fin0.answer, calls: calls,
            rounds: rounds, usage: totalUsage, trace_ids: calls.map(function (c) { return c.trace_id; }),
            limit_reached: 'rounds',
            notice: fin0.notice,
            elapsed_ms: Date.now() - started
          };
        }
        rounds++;
        return chat({
          messages: messages, tools: getToolDefs(), toolChoice: 'auto',
          temperature: TEMPS.ap6, model: opts.model || DEFAULT_MODEL, purpose: 'AP-6'
        }).then(function (resp) {
          if (!resp.ok) {
            var off = offlineAnswer(q, st);
            off.fallback = true;
            off.error = resp.error;
            off.notice = 'AI 问答失败（' + (resp.error && resp.error.code || '') + '），已降级为离线演示：按关键词查询结果表。';
            off.elapsed_ms = Date.now() - started;
            return off;
          }
          addUsage(resp.usage);
          var msg = resp.message || {};
          var tcs = msg.tool_calls || [];
          if (!tcs.length) {
            // 最终回答
            var baseNotice = calls.length ? '已按工具调用链核对结果，追溯 id 见调用明细。' : '本次回答未调用计算工具（未产生新计算值）。';
            var fin = withRealtimeNote(resp.content || '', baseNotice);
            return {
              ok: true, mode: 'ai', answer: fin.answer, calls: calls,
              rounds: rounds, usage: totalUsage,
              trace_ids: calls.map(function (c) { return c.trace_id; }),
              model: resp.model, elapsed_ms: Date.now() - started,
              notice: fin.notice
            };
          }
          // 记录 assistant 的 tool_calls 消息（保持 OpenAI 格式）
          messages.push({ role: 'assistant', content: msg.content || null, tool_calls: tcs });
          var limited = tcs.length > LIMITS.maxToolCallsPerRound;
          var toRun = tcs.slice(0, LIMITS.maxToolCallsPerRound);
          var extra = tcs.slice(LIMITS.maxToolCallsPerRound);
          var chain = Promise.resolve();
          toRun.forEach(function (tc) {
            chain = chain.then(function () {
              var name = tc.function && tc.function.name;
              var args = {};
              try { args = tc.function && tc.function.arguments ? JSON.parse(tc.function.arguments) : {}; } catch (e) { args = { _parse_error: String(e && e.message || e) }; }
              var result;
              try { result = executeTool(name, args); } catch (e) { result = { ok: false, trace_id: newTraceId(), tool: name, error: errorObj('INTERNAL_ERROR', String(e && e.message || e)) }; }
              calls.push({
                trace_id: result.trace_id, tool: name, args: args,
                ok: !!result.ok, error: result.ok ? null : (result.error || null),
                realtime: !!result.realtime,
                item_codes: (result.results || []).slice(0, 12).map(function (r) { return r.item_code; }),
                ms: result.ms
              });
              messages.push({ role: 'tool', tool_call_id: tc.id || ('call_' + calls.length), content: toolResultForModel(result) });
            });
          });
          extra.forEach(function (tc) {
            chain = chain.then(function () {
              var err = { ok: false, trace_id: newTraceId(), tool: (tc.function || {}).name, error: errorObj('LIMIT_EXCEEDED', '单轮工具调用超过 ' + LIMITS.maxToolCallsPerRound + ' 次，本次调用被拒绝；请先汇总已有结果再决定是否继续。') };
              calls.push({ trace_id: err.trace_id, tool: err.tool, args: {}, ok: false, error: err.error, item_codes: [], ms: 0 });
              messages.push({ role: 'tool', tool_call_id: tc.id || ('call_extra_' + calls.length), content: JSON.stringify(err) });
            });
          });
          return chain.then(function () {
            if (limited) messages.push({ role: 'user', content: '注意：单轮工具调用上限为 ' + LIMITS.maxToolCallsPerRound + ' 次，超出的调用已被程序拒绝。请先汇总已有结果。' });
            return nextRound();
          });
        });
      }

      return nextRound();
    });
  }

  // 离线问答：规则化关键词查询结果表 / 参数表（不调用 AI，明确标注）
  var OFFLINE_INTENTS = [
    { keys: ['嵌固', '嵌固深度', 'hd'], codes: ['EMB.hd', 'EMB.hd_req', 'EMB.L', 'EMB.balance', 'ANC.hd'] },
    { keys: ['桩长'], codes: ['EMB.L', 'ANC.L'] },
    { keys: ['弯矩', '最大弯矩', 'mmax'], codes: ['INT.Mmax', 'ANC.Mmax', 'REB.Mk', 'REB.M'] },
    { keys: ['剪力', 'vmax'], codes: ['INT.Vmax', 'ANC.Vmax'] },
    { keys: ['配筋', '纵筋', '钢筋', '箍筋', '配筋率'], codes: ['REB.As_actual', 'REB.As_req', 'REB.Mu', 'REB.rho', 'REB.rho_min', 'REB.check_bend', 'REB.check_shear', 'REB.check_construct', 'REB.Asv_s_req'] },
    { keys: ['冠梁'], codes: ['CRO.b', 'CRO.h', 'CRO.Ag', 'CRO.Ag_req', 'CRO.rho'] },
    { keys: ['锚杆', '锚固', '腰梁'], codes: ['ANC.Tk', 'ANC.hd', 'ANC.As_k', 'ANC.lf_k', 'ANC.la_k', 'ANC.Nk_k', 'ANC.Rk_k', 'ANC.Kt_k', 'ANC.WAL.M', 'ANC.WAL.W0'] },
    { keys: ['土钉', '面层'], codes: ['NAIL.K', 'NAIL.xi', 'NAIL.Nk_j', 'NAIL.As_j', 'NAIL.l_j', 'NAIL.la_j', 'NAIL.lw_j', 'FACE.thickness'] },
    { keys: ['稳定', '安全系数', '抗隆起', '抗倾覆', '抗滑移', '抗渗透', '突涌', '流土'], codes: ['STB.Ks', 'STB.Ks_req', 'STB.Khe', 'STB.Khe_req', 'STB.Kty', 'STB.Kty_req', 'STB.Kse', 'STB.Kse_req', 'STB.Kr', 'STB.Kr_req', 'STB.KH', 'STB.KH_req', 'STB.KRL'] },
    { keys: ['降水', '涌水量', '井', '井深', '影响半径'], codes: ['DEW.R', 'DEW.r0', 'DEW.Q', 'DEW.H_well', 'DEW.n', 'DEW.q_well'] },
    { keys: ['土压力', '主动土压力', '被动土压力'], codes: ['TY.Ea_total', 'TY.Ep_total', 'TY.ha', 'TY.hp'] },
    { keys: ['水位', '地下水位'], codes: [] },
    { keys: ['参数', '基坑深度', '超载', '土层'], codes: [] }
  ];

  function offlineAnswer(question, st) {
    var run = getRun();
    var ctx = getCtx();
    var q = String(question || '');
    var ql = q.toLowerCase();
    var lines = [];
    var resultIds = [];
    var reason = hasKey() ? (serverStatus.lastError || '本地服务未启动') : '未设置 API Key';
    var head = '离线演示（' + reason + '）：未调用 AI，以下由程序直接从结果表/参数表查询，仅供核对。\n';

    if (!ctx) {
      return {
        ok: true, mode: 'offline', answer: head + '当前状态未初始化，无法查询。请刷新页面后重试。', calls: [], trace_ids: [],
        notice: '离线演示：' + reason, offline: true
      };
    }
    // 参数类问题
    var isParamQ = /参数|多少|怎么填|取值|水位|超载|土层/.test(q) && !run;
    if ((!run || !(run.results || []).length) && /嵌固|弯矩|剪力|配筋|稳定|降水|锚杆|土钉|冠梁|土压力/.test(q)) {
      return {
        ok: true, mode: 'offline',
        answer: head + '当前还没有计算结果。请先到「③ 计算与结果」点击「开始计算」，再问我具体指标。',
        calls: [], trace_ids: [], notice: '离线演示：' + reason, offline: true
      };
    }
    var matched = OFFLINE_INTENTS.filter(function (it) {
      return it.keys.some(function (k) { return ql.indexOf(k.toLowerCase()) >= 0; });
    });
    function findItem(code) {
      var exact = (run.results || []).filter(function (r) { return r.item_code === code; });
      var list = exact.length ? exact : (run.results || []).filter(function (r) { return String(r.item_code).indexOf(code) === 0; });
      return list;
    }
    if (run && matched.length) {
      var seen = {};
      matched.forEach(function (it) {
        it.codes.forEach(function (code) {
          findItem(code).slice(0, 8).forEach(function (r) {
            if (seen[r.item_code]) return;
            seen[r.item_code] = true;
            lines.push('• ' + (r.item_name || r.item_code) + '（' + r.item_code + '）= ' + fmtOfflineValue(r.value) + ' ' + (r.unit || '') + (r.formula_code ? '，式' + r.formula_code : '') + '，结果序号 ' + (r.result_id || '—'));
            if (r.result_id) resultIds.push(r.result_id);
          });
        });
      });
    }
    if (!lines.length && run && (run.results || []).length) {
      // 无关键词命中：返回标准值/设计值的关键指标前 12 条
      (run.results || []).filter(function (r) { return r.value_type !== '中间量'; }).slice(0, 12).forEach(function (r) {
        lines.push('• ' + (r.item_name || r.item_code) + '（' + r.item_code + '）= ' + fmtOfflineValue(r.value) + ' ' + (r.unit || '') + '，结果序号 ' + (r.result_id || '—'));
        if (r.result_id) resultIds.push(r.result_id);
      });
    }
    if (!lines.length) {
      lines.push('• 当前结果表中没有与问题关键词匹配的指标。');
      if (run && run.summary) lines.push('• 运行摘要：状态=' + (run.status || '') + '，结果 ' + (run.results || []).length + ' 条，校验通过 ' + (run.checks || []).filter(function (c) { return c.conclusion === '通过'; }).length + ' 项。');
    }
    lines.push('');
    lines.push('提示：设置 DeepSeek API Key 并双击「启动.bat」启动服务后，可用自然语言提问并由 AI 组织工具调用（AI 不产生数值）。计算与导出功能不受影响。');
    return {
      ok: true, mode: 'offline', answer: head + lines.join('\n'),
      calls: [], trace_ids: resultIds.slice(0, 12),
      notice: '离线演示：' + reason,
      offline: true
    };
  }

  function fmtOfflineValue(v) {
    if (typeof v === 'number' && isFinite(v)) return (Math.abs(v) >= 1000 ? v.toFixed(1) : (Math.abs(v) >= 1 ? v.toFixed(3).replace(/0+$/, '').replace(/\.$/, '') : v.toFixed(4)));
    return shortVal(v);
  }

  // ==========================================================================
  // 8. 导出
  // ==========================================================================
  var AI_DISCLAIMER = 'AI 只做整理、复核、解释与文字起草，不参与任何数值计算；所有数值以计算结果表为准，结果需人工确认。';

  var api = {
    version: VERSION,
    AI_DISCLAIMER: AI_DISCLAIMER,
    LIMITS: LIMITS,
    DEFAULT_MODEL: DEFAULT_MODEL,
    REASONER_MODEL: REASONER_MODEL,
    KEY_STORAGE: KEY_STORAGE,

    // Key / 状态 / 日志
    getKey: getKey, setKey: setKey, clearKey: clearKey, hasKey: hasKey,
    checkServer: checkServer, isOffline: isOffline, testConnection: testConnection,
    getServerStatus: function () { return serverStatus; },
    getLog: getLog, clearLog: clearLog, onLog: onLog,

    // 低层调用
    chat: chat, requestJSON: requestJSON, parseJSON: parseJSONLoose,

    // AP-1
    extractParams: extractParams,
    extractionToPatch: extractionToPatch,
    applyExtraction: applyExtraction,
    mockExtract: mockExtract,
    PARAM_FIELDS: PARAM_FIELDS,
    resolveField: resolveField,

    // AP-3
    verifyNode: verifyNode,
    pickKeyResults: pickKeyResults,
    getVoteRecords: getVoteRecords,

    // AP-4
    explainError: explainError,
    explainErrorCode: explainErrorCode,

    // AP-5
    draftReportSections: draftReportSections,
    aiNumberCheck: aiNumberCheck,

    // AP-6
    ask: ask,
    TOOLS: TOOL_DEFS,
    TOOL_SPECS: CALC_TOOL_SPECS.concat(KB_TOOL_SPECS),
    getTools: function () { return getToolDefs(); },
    refreshTools: function () { toolDefsCache = { sig: '', defs: null }; return getToolDefs(); },
    getTool: function (name) { return TOOL_NAMES[name] || null; },
    executeTool: executeTool,
    getToolCallRecords: getToolCallRecords,
    CALC_TOOLS: CALC_TOOL_SPECS.map(function (t) { return t.name; }),
    KB_TOOLS: KB_TOOL_SPECS.map(function (t) { return t.name; }),
    getRun: getRun,
    getCtx: getCtx,
    stateSummary: stateSummary,
    runSummaryText: runSummaryText,
    buildReportSummary: buildReportSummary,
    allowedNumbers: allowedNumbers,
    FORMULA_LOOKUP: LOOKUP_TABLES,

    // 别名（兼容不同 UI 调用习惯）
    setApiKey: setKey, getApiKey: getKey, clearApiKey: clearKey,
    configured: hasKey, send: ask, askQA: ask, review: verifyNode, explain: explainError,
    organize: extractParams, draftReport: draftReportSections,
    getCallLog: getLog, isKeySet: hasKey
  };
  api.ap1 = { extract: extractParams, toPatch: extractionToPatch, apply: applyExtraction, mock: mockExtract };
  api.ap3 = { verify: verifyNode, pickKeys: pickKeyResults };
  api.ap4 = { explain: explainError, explainCode: explainErrorCode };
  api.ap5 = { draft: draftReportSections, checkNumbers: aiNumberCheck };
  api.ap6 = { ask: ask, tools: TOOL_DEFS, getTools: getToolDefs, execute: executeTool };

  JK.ai = api;

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
