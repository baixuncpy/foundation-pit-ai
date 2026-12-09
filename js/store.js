/* 基坑计算 AI 工具 —— 状态与持久化
 * 职责：工程数据模型、localStorage 持久化、归一化上下文 ctx、参数快照、示例工程加载。
 * 遵循《基坑计算App架构设计说明书 v3.1》§2.5/§3.1/§3.7：项目可复制、输入与结果分离、全流程可追溯。
 * 纯数据层，不做任何计算。
 */
(function () {
  'use strict';
  const JK = (window.JK = window.JK || {});
  const STORAGE_KEY = 'jkapp_state_v1';
  const GW = 10.0;
  const listeners = [];

  function deepClone(o) { return JSON.parse(JSON.stringify(o)); }
  function now() { return new Date().toISOString(); }
  function uid(prefix) { return (prefix || 'id') + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }

  // -------- 默认状态（教材例1；若 examples.js 未加载则用最小空工程） --------
  function emptyState() {
    return {
      meta: { appVersion: '1.0.0', createdAt: now(), updatedAt: now() },
      project: { name: '未命名工程', location: '', safety_level: 2, gamma0: 1.0, norm_basis: 'JGJ 120—2012；GB 50010—2010', design_stage: '毕业设计' },
      section: { code: '1-1', H: 5.0, ground_elev: 0, pit_bottom_elev: -5.0, drawdown_level: 5.5, support_type: 'cantilever' },
      water: { out: 3.0, in: 5.5, aquifer_type: 'phreatic', aquifer_thickness: 0, k: 1.0, mu: 0.2, confined_head: 0 },
      load: { q: 20, type: 'uniform', width: 0, distance: 0 },
      layers: [
        { no: 1, name: '素填土', thickness: 5.0, gamma: 18.0, gamma_sat: 0, gamma_sub: 0, c: 5.0, phi: 12, water_mode: 'he', k: 0.5, mu: 0, tau: 60, qsk: 60 }
      ],
      scheme: {
        name: '方案一', type: 'cantilever',
        pile: { d: 0.8, s: 1.0, L: 9.0, hd: 4.0, concrete: 'C30', steel: 'HRB335', cover: 50,
          main: { grade: 'HRB335', count: 20, dia: 18 }, stirrup: { grade: 'HRB335', dia: 12, spacing: 200, legs: 2 },
          stiff: { grade: 'HRB335', dia: 14, spacing: 2000 }, crown: { b: 0.8, h: 1.0, concrete: 'C30', main: { grade: 'HRB335', count: 10, dia: 20 } } },
        anchors: [], nails: [], slopeAngle: 70, etaB: 0.7,
        gravity: { B: 2.4, Hw: 6.0, gamma_wall: 20.0, zt: 0 },
        dewatering: { method: 'open', well_type: 'jet', well_q: 100, well_r: 0.2, filter_len: 2.0, pre_time: 10, layout: 'ring', i: 0.1, h: 0.5 }
      },
      run: null
    };
  }

  function defaultState() {
    if (JK.data && JK.data.examples) {
      if (JK.data.examples.demo) return deepClone(JK.data.examples.demo);
      if (JK.data.examples.ex1) return deepClone(JK.data.examples.ex1);
    }
    return emptyState();
  }

  // -------- 土层归一化：补 top/bottom、推断饱和/浮重度 --------
  function normalizeLayers(state) {
    const arr = (state && state.layers) || [];
    let top = 0;
    return arr.map(function (L, idx) {
      const gamma = Number(L.gamma) || 0;
      let gsat = Number(L.gamma_sat) || 0;
      let gsub = Number(L.gamma_sub) || 0;
      if (gsat <= 0 && gsub > 0) gsat = gsub + GW;
      if (gsub <= 0 && gsat > 0) gsub = Math.max(gsat - GW, 0.1);
      if (gsat <= 0 && gsub <= 0) { gsat = gamma; gsub = Math.max(gamma - GW, 0.1); }
      const th = Number(L.thickness) || 0;
      const out = {
        no: L.no != null ? L.no : idx + 1,
        name: L.name || ('第' + (idx + 1) + '层'),
        top: +top.toFixed(4),
        bottom: +(top + th).toFixed(4),
        thickness: th,
        gamma: gamma, gamma_sat: +gsat.toFixed(3), gamma_sub: +gsub.toFixed(3),
        c: Number(L.c) || 0, phi: Number(L.phi) || 0,
        water_mode: (L.water_mode === 'fen') ? 'fen' : 'he',
        k: Number(L.k) || 0, mu: Number(L.mu) || 0,
        tau: Number(L.tau) || 0, qsk: Number(L.qsk) || 0,
        remark: L.remark || ''
      };
      top += th;
      return out;
    });
  }

  function profileDepth(state) {
    return normalizeLayers(state).reduce(function (s, L) { return s + L.thickness; }, 0);
  }

  // -------- 计算上下文（计算模块唯一入参） --------
  function ctxFor(state) {
    const layers = normalizeLayers(state);
    const section = state.section || {};
    const water = state.water || {};
    const pile = (state.scheme && state.scheme.pile) || {};
    const H = Number(section.H) || 0;
    const q = Number((state.load && state.load.q) || 0);
    const out = {
      project: state.project, section: section, load: state.load, water: water, scheme: deepClone(state.scheme),
      H: H, q: q, gamma0: Number((state.project && state.project.gamma0) || 1.0),
      layers: layers,
      type: section.support_type || (state.scheme && state.scheme.type) || 'cantilever',
      profileDepth: layers.reduce(function (s, L) { return s + L.thickness; }, 0),
      waterOut: Number(water.out != null ? water.out : 0),
      waterIn: Number(water.in != null ? water.in : (section.drawdown_level != null ? section.drawdown_level : 0)),
      calcDepth: H + (Number(pile.hd) || 0),
      snapshotAt: now()
    };
    return out;
  }

  // -------- 状态管理 --------
  const store = {
    state: null,
    lastSavedAt: null,
    dirty: false,

    init() { this.load(); return this.state; },

    loadExample(id) {
      const ex = JK.data && JK.data.examples && JK.data.examples[id];
      if (!ex) throw new Error('示例工程不存在：' + id);
      this.state = deepClone(ex);
      this.state.meta = this.state.meta || {};
      this.state.meta.createdAt = now();
      this.state.meta.updatedAt = now();
      this.state.run = null;
      this.save();
      return this.state;
    },

    load() {
      try {
        const raw = window.localStorage ? localStorage.getItem(STORAGE_KEY) : null;
        if (raw) {
          const s = JSON.parse(raw);
          if (s && s.section && s.layers) {
            this.state = s;
            return this.state;
          }
        }
      } catch (e) { /* 损坏则回退默认 */ }
      this.state = defaultState();
      return this.state;
    },

    save() {
      try {
        if (this.state && this.state.meta) this.state.meta.updatedAt = now();
        if (window.localStorage) localStorage.setItem(STORAGE_KEY, JSON.stringify(this.state));
        this.lastSavedAt = now();
        this.dirty = false;
      } catch (e) { /* 隐私模式/配额满：静默降级 */ }
      return this;
    },

    reset() {
      this.state = defaultState();
      this.save();
      notify('reset');
      return this.state;
    },

    ctx() { return ctxFor(this.state); },
    normalizeLayers() { return normalizeLayers(this.state); },
    profileDepth() { return profileDepth(this.state); },

    // 参数快照（追溯链 L4）：存本次运行的完整输入，可复算
    snapshot() {
      const ctx = ctxFor(this.state);
      return {
        at: now(),
        project: deepClone(this.state.project),
        section: deepClone(this.state.section),
        load: deepClone(this.state.load),
        water: deepClone(this.state.water),
        layers: ctx.layers,
        scheme: deepClone(this.state.scheme),
        ctx: { H: ctx.H, q: ctx.q, gamma0: ctx.gamma0, waterOut: ctx.waterOut, waterIn: ctx.waterIn, type: ctx.type, calcDepth: ctx.calcDepth }
      };
    },

    setRun(run) {
      this.state.run = run;
      this.save();
      notify('run');
      return run;
    },

    subscribe(fn) { if (typeof fn === 'function') listeners.push(fn); return function () { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); }; },
    notify,

    // 项目文件导入/导出（等价 v3.1 的 .jkdb 可移植性）
    exportProject() {
      return JSON.stringify({ schema: 'jkapp-project-v1', exportedAt: now(), state: this.state }, null, 2);
    },
    importProject(json) {
      const obj = typeof json === 'string' ? JSON.parse(json) : json;
      if (!obj || !obj.state || !obj.state.section || !obj.state.layers) throw new Error('不是有效的项目文件');
      this.state = obj.state;
      this.save();
      notify('import');
      return this.state;
    }
  };

  function notify(reason) { listeners.forEach(function (fn) { try { fn(reason, store.state); } catch (e) { /* ignore */ } }); }

  JK.store = store;
  JK.store.deepClone = deepClone;
  JK.store.uid = uid;
  JK.store.now = now;
  JK.store.normalizeStateLayers = normalizeLayers;   // 供引擎/测试直接传入 state
})();
