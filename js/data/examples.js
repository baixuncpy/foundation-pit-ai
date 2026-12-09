/* 基坑计算 AI 工具 —— 教材算例数据（例1/例2/例3 完整工程；例4/5/6 为对照目标值）
 * 数据来源：《土木工程毕业设计指导书——基坑工程方向》计算内容总结（李明东、张京伍 编著）
 * 公式编号与算例页码见 work/ref_book.txt；原书扫描核对见 work/jk_ocr/txt/
 * 说明：原书例1 存在两处中间量印刷错误（pa5下、O点被动强度），本工具按公式正确计算，
 *       与书值对照见 benchmarks.ex1.note。AI 不参与本文件任何数值生成。
 */
(function () {
  'use strict';
  const JK = (window.JK = window.JK || {});
  JK.data = JK.data || {};

  const GW = 10.0; // 水重度 kN/m³

  function layer(no, name, thickness, gamma, gammaSub, c, phi, mode, extra) {
    return Object.assign({
      no: no, name: name, thickness: thickness, gamma: gamma,
      gamma_sat: gammaSub ? +(gammaSub + GW).toFixed(2) : 0,
      gamma_sub: gammaSub || 0,
      c: c, phi: phi, water_mode: mode,
      k: 0, mu: 0, tau: 0, qsk: 0
    }, extra || {});
  }

  // 完整状态工厂：任何算例都返回可直接入库的完整 state（run 置空）
  function makeState(overrides) {
    const base = {
      meta: { appVersion: '1.0.0', createdAt: '', updatedAt: '' },
      project: {
        name: '未命名工程', location: '', safety_level: 2, gamma0: 1.0,
        norm_basis: 'JGJ 120—2012；GB 50010—2010', design_stage: '毕业设计'
      },
      section: {
        code: '1-1', H: 5.4, ground_elev: 0, pit_bottom_elev: -5.4,
        drawdown_level: 6.0, support_type: 'cantilever'
      },
      water: { out: 4.4, in: 6.0, aquifer_type: 'phreatic', aquifer_thickness: 0, k: 1.0, mu: 0.2, confined_head: 0 },
      load: { q: 20, type: 'uniform', width: 0, distance: 0 },
      layers: [],
      scheme: {
        name: '方案一', type: 'cantilever',
        pile: {
          d: 0.8, s: 1.0, L: 10.0, hd: 4.6, concrete: 'C30', steel: 'HRB335', cover: 50,
          main: { grade: 'HRB335', count: 20, dia: 18 },
          stirrup: { grade: 'HRB335', dia: 12, spacing: 200, legs: 2 },
          stiff: { grade: 'HRB335', dia: 14, spacing: 2000 },
          crown: { b: 0.8, h: 1.0, concrete: 'C30', main: { grade: 'HRB335', count: 10, dia: 20 } }
        },
        anchors: [],
        nails: [],
        slopeAngle: 70, etaB: 0.7,
        gravity: { B: 2.4, Hw: 6.6, gamma_wall: 20.0, zt: 0 },
        dewatering: {
          method: 'open', well_type: 'jet', well_q: 100, well_r: 0.2,
          filter_len: 2.0, pre_time: 10, layout: 'ring', i: 0.1, h: 0.5
        }
      },
      run: null
    };
    return deepMerge(base, overrides || {});
  }

  function deepMerge(dst, src) {
    if (Array.isArray(src)) return src.slice();
    if (src && typeof src === 'object') {
      const out = Object.assign({}, dst || {});
      Object.keys(src).forEach(k => {
        out[k] = (src[k] && typeof src[k] === 'object' && !Array.isArray(src[k]))
          ? deepMerge(out[k] || {}, src[k])
          : src[k];
      });
      return out;
    }
    return src;
  }

  // ---------------- 例1：悬臂排桩 H=5.4m（原书 p.16~26） ----------------
  const ex1 = makeState({
    project: { name: '教材例1·悬臂式排桩', location: '示例工程（教材数据）', safety_level: 2, gamma0: 1.0 },
    section: { code: '1-1', H: 5.4, ground_elev: 0, pit_bottom_elev: -5.4, drawdown_level: 6.0, support_type: 'cantilever' },
    water: { out: 4.4, in: 6.0, k: 1.0, mu: 0.2 },
    load: { q: 20 },
    layers: [
      layer(1, '素填土', 3.6, 18.0, 0, 8.0, 10, 'he'),
      layer(2, '黏性土', 0.8, 19.2, 9.2, 22.0, 14, 'he'),
      layer(3, '中砂', 2.3, 18.5, 8.5, 0.0, 25, 'fen'),
      layer(4, '圆砾', 1.0, 19.8, 9.8, 0.0, 34, 'fen'),
      layer(5, '强风化岩', 2.1, 20.0, 10.0, 40.0, 25, 'he'),
      layer(6, '中风化岩', 20.0, 20.5, 10.5, 50.0, 35, 'he')
    ],
    scheme: {
      name: '悬臂排桩 φ800@1000', type: 'cantilever',
      pile: {
        d: 0.8, s: 1.0, L: 10.0, hd: 4.6, concrete: 'C30', steel: 'HRB335', cover: 50,
        main: { grade: 'HRB335', count: 20, dia: 18 },
        stirrup: { grade: 'HRB335', dia: 12, spacing: 200, legs: 2 },
        stiff: { grade: 'HRB335', dia: 14, spacing: 2000 },
        crown: { b: 0.8, h: 1.0, concrete: 'C30', main: { grade: 'HRB335', count: 10, dia: 20 } }
      }
    }
  });

  // ---------------- 默认示例工程：例1 土层 + 按本工具建议调整后的可行方案 ----------------
  // 说明：教材例1 原设计（d=0.8/20Φ18/hd=4.6/L=10）按本工具复算不满足（见 benchmarks.ex1.note）；
  //       默认工程采用 φ1000@1000、hd=5.7 m、桩长 11.1 m、20Φ25，所有校验通过，便于首次打开即见完整闭环。
  //       教材原参数仍可通过「载入示例 1」查看并对照。
  const demo = deepMerge(JSON.parse(JSON.stringify(ex1)), {
    project: { name: '示例工程·悬臂排桩（推荐方案）' },
    scheme: {
      name: '悬臂排桩 φ1000@1000（按计算结果调整）',
      pile: {
        d: 1.0, s: 1.0, hd: 5.7, L: 11.1,
        main: { grade: 'HRB335', count: 20, dia: 25 },
        stirrup: { grade: 'HRB335', dia: 12, spacing: 200, legs: 2 },
        stiff: { grade: 'HRB335', dia: 14, spacing: 2000 },
        crown: { b: 1.0, h: 1.2, concrete: 'C30', main: { grade: 'HRB335', count: 12, dia: 25 } }
      }
    }
  });

  // ---------------- 例2：桩锚 H=12m，两排锚杆（原书 p.37~43） ----------------
  const ex2 = makeState({
    project: { name: '教材例2·桩锚支护', location: '示例工程（教材数据）', safety_level: 2, gamma0: 1.0 },
    section: { code: '2-2', H: 12.0, ground_elev: 0, pit_bottom_elev: -12.0, drawdown_level: 13.0, support_type: 'anchored' },
    water: { out: 8.0, in: 13.0, k: 2.0, mu: 0.2 },
    load: { q: 20 },
    layers: [
      layer(1, '杂填土', 1.2, 18.0, 0, 5.0, 15, 'he', { tau: 50, qsk: 50 }),
      layer(2, '细～中砂', 1.8, 19.1, 9.1, 0.0, 23, 'fen', { tau: 70, qsk: 70 }),
      layer(3, '黄土', 4.3, 19.1, 9.1, 23.0, 20, 'he', { tau: 80, qsk: 80 }),
      layer(4, '中砂', 10.6, 20.0, 10.0, 0.0, 30, 'fen', { tau: 110, qsk: 200 }),
      layer(5, '粉质黏土', 30.0, 20.5, 10.5, 30.0, 19, 'he', { tau: 90, qsk: 180 })
    ],
    scheme: {
      name: '桩锚 φ1000@1600 + 两排锚杆', type: 'anchored',
      pile: {
        d: 1.0, s: 1.6, L: 23.0, hd: 11.0, concrete: 'C30', steel: 'HRB400', cover: 50,
        main: { grade: 'HRB400', count: 18, dia: 28 },   // 原书 16Φ28；本工具分阶段包络略大，示例按 18Φ28 配置
        stirrup: { grade: 'HRB335', dia: 12, spacing: 150, legs: 2 },
        stiff: { grade: 'HRB335', dia: 14, spacing: 2000 },
        crown: { b: 1.0, h: 1.2, concrete: 'C30', main: { grade: 'HRB400', count: 16, dia: 22 } }
      },
      anchors: [
        { no: 1, depth: 2.0, spacing: 1.6, angle: 15, dia: 0.15, free: 0, bond: 0, Kt: 1.6, tau: 60, steel: { grade: 'HRB400', count: 2, dia: 28 } },
        { no: 2, depth: 7.0, spacing: 1.6, angle: 15, dia: 0.15, free: 0, bond: 0, Kt: 1.6, tau: 150, steel: { grade: 'HRB400', count: 3, dia: 40 } }
      ],
      stages: [
        { no: 1, depth: 7.0, anchors: [1] },
        { no: 2, depth: 12.0, anchors: [1, 2] }
      ]
    }
  });

  // ---------------- 例3：土钉墙 H=6.6m，两层土钉（原书 p.48~51） ----------------
  const ex3 = makeState({
    project: { name: '教材例3·土钉墙', location: '示例工程（教材数据）', safety_level: 2, gamma0: 1.0 },
    section: { code: '3-3', H: 6.6, ground_elev: 0, pit_bottom_elev: -6.6, drawdown_level: 7.0, support_type: 'soilnail' },
    water: { out: 0.6, in: 7.0, k: 1.0, mu: 0.15 },
    load: { q: 20 },
    layers: [
      layer(1, '中砂', 1.3, 18.5, 8.5, 0.0, 25, 'fen', { tau: 70, qsk: 70 }),
      layer(2, '圆砾', 1.0, 19.8, 9.8, 0.0, 34, 'fen', { tau: 80, qsk: 80 }),
      layer(3, '强风化岩', 2.1, 20.0, 10.0, 40.0, 25, 'he', { tau: 80, qsk: 80 }),
      layer(4, '中风化岩', 20.0, 20.5, 10.5, 50.0, 35, 'he', { tau: 80, qsk: 80 })
    ],
    scheme: {
      name: '土钉墙 70°放坡 两层土钉', type: 'soilnail',
      slopeAngle: 70, etaB: 0.7,
      nails: [
        { no: 1, depth: 0.8, sx: 1.5, sz: 1.2, angle: 15, dia: 0.1, length: 4.0, Kb: 1.6, tau: 70, steel: { grade: 'HRB335', count: 1, dia: 12 }, face: { thickness: 120, concrete: 'C25', mesh: { grade: 'HRB335', dia: 8, sx: 200, sy: 200 }, strength: { grade: 'HRB335', dia: 16 } } },
        { no: 2, depth: 2.0, sx: 1.5, sz: 1.2, angle: 15, dia: 0.1, length: 4.5, Kb: 1.6, tau: 80, steel: { grade: 'HRB335', count: 1, dia: 16 }, face: { thickness: 120, concrete: 'C25', mesh: { grade: 'HRB335', dia: 8, sx: 200, sy: 200 }, strength: { grade: 'HRB335', dia: 16 } } }
      ]
    }
  });

  // ---------------- 校核案例：含地下水/软弱层的悬臂排桩（与独立手算交叉校核） ----------------
  // 期望值由独立手算脚本 work/cases/handcalc.py 给出（不调用本工具代码），
  // 对照表见 work/cases/checkcase_expected.json 与 tests/checkcase.test.mjs。
  const check1 = makeState({
    project: { name: '校核案例·含地下水软弱层（悬臂排桩）', location: '校核案例（与独立手算对照）', safety_level: 2, gamma0: 1.0 },
    section: { code: 'K-1', H: 6.0, ground_elev: 0, pit_bottom_elev: -6.0, drawdown_level: 6.5, support_type: 'cantilever' },
    water: { out: 6.0, in: 6.5, k: 1.5, mu: 0.15 },
    load: { q: 20 },
    layers: [
      layer(1, '素填土', 3.0, 18.0, 0, 8.0, 10, 'he', { tau: 50, qsk: 60 }),
      layer(2, '黏土', 1.5, 19.0, 9.0, 20.0, 16, 'he', { tau: 70, qsk: 80 }),
      layer(3, '中砂', 6.0, 19.0, 9.0, 0.0, 30, 'fen', { tau: 110, qsk: 160 }),
      layer(4, '强风化岩', 10.0, 20.0, 10.0, 40.0, 25, 'he', { tau: 120, qsk: 180 })
    ],
    scheme: {
      name: '悬臂排桩 φ1000@1200（校核案例）', type: 'cantilever',
      pile: {
        d: 1.0, s: 1.2, L: 13.9, hd: 7.9, concrete: 'C30', steel: 'HRB400', cover: 50,
        main: { grade: 'HRB400', count: 24, dia: 25 },
        stirrup: { grade: 'HRB335', dia: 12, spacing: 150, legs: 2 },
        stiff: { grade: 'HRB335', dia: 14, spacing: 2000 },
        crown: { b: 1.0, h: 1.2, concrete: 'C30', main: { grade: 'HRB400', count: 14, dia: 25 } }
      }
    }
  });

  // ---------------- 教材对照目标值（用于「算例回归 / 电算互检」面板与测试） ----------------
  const benchmarks = {
    ex1: {
      title: '例1 悬臂排桩 H=5.4m',
      page: '原书 p.16~26',
      layers: {
        Ea: { 1: 83.84, 2: 17.64, 3: 130.12, 4: 62.89, 5: 54.62 },
        Ep: { 3: 8.19, 3.5: 26.69, 4: 89.71, 5: 598.52 }
      },
      book: { hd: 4.48, hdUsed: 4.6, L: 10.0, Mmax: 492.29, Vmax: 243.43, main: '20Φ18', stirrup: 'Φ12@200', crown: '0.8×1.0 配 10Φ20' },
      note: '原书 pa5下 印为 36.62 kPa（按式应为 32.63），O 点被动强度印为 162.13 kPa（按式应为 233.35+49.2h），故书末 Mmax=492.29、Vmax=243.43 无法由书中公式复算。本工具按公式正确计算，差异在算例回归面板说明。'
    },
    ex2: {
      title: '例2 桩锚 H=12m',
      page: '原书 p.37~43',
      book: { T1: 123.6, T2: 816, hd: 10.1, hdUsed: 11, L: 23, Mmax: 1019.2, Vmax: 504.66, main: '16Φ28', stirrup: 'Φ12@150', crown: '1.2×1.0 配 16Φ22', lf1: 12.26, lf2: 9.46, la1: 7.24, la2: 19.1, As1: 569, As2: 3754, wale: '2[24' },
      note: '原书例2 的支反力/嵌固深度（T1=123.6、T2=816、PB2=198）与其图5.2.1 压力合力不闭合（应为软件弹性支点法结果），无法由书内公式复算；本工具按式5.1.1~5.1.14 净压力口径计算，T1≈135、T2≈566、hd_calc≈10.0。示例桩身纵筋按本工具包络内力调整为 18Φ28（原书 16Φ28）；算例回归表中仍列原书值供对照。'
    },
    ex3: {
      title: '例3 土钉墙 H=6.6m',
      page: '原书 p.48~51',
      book: { pa1: 15.45, pa2: 25.57, phiM: 29.7, K: 0.4, la1: 2.32, la2: 1.84, xi: 0.52, eta1: 1.09, eta2: 0.99, Nk1: 14.97, Nk2: 24.54, lw1: 1.36, lw2: 2.23, l1: 4.0, l2: 4.5, As1: 99.7, As2: 163.7, face: '120mm C25 Φ8@200×200 + Φ16加强筋' },
      note: '原书第一层 η1=1.09，但 Nk1 计算时代入 1.00，本工具按式 6.1.4 重新计算 ηj。'
    },
    ex4: { title: '例4 稳定性（对例2）', page: '原书 p.59~65', book: { Ks: 1.56, Khe: 3.79, Kse: 5.84, gammaM1: 15.46, gammaM2: 15.78, Nq: 5.798, Nc: 13.93 } },
    ex5: { title: '例5 稳定性（对例3）', page: '原书 p.59~65', book: { Kr: 1.51, KH: 5.0 } },
    ex6: { title: '例6 降水（70×40m，H=12m）', page: '原书 p.80', book: { r0: 29.86, R: 103, H_well: 15.486, Q: 765, n: 10 } }
  };

  JK.data.examples = {
    list: [
      { id: 'demo', name: '示例工程 · 悬臂排桩（推荐方案，开箱可算）', support: '悬臂排桩' },
      { id: 'check1', name: '校核案例 · 两层土+地下水（独立手算对照）', support: '悬臂排桩' },
      { id: 'ex1', name: '例1 · 悬臂排桩（教材原参数）', support: '悬臂排桩' },
      { id: 'ex2', name: '例2 · 桩锚支护（H=12m）', support: '桩锚' },
      { id: 'ex3', name: '例3 · 土钉墙（H=6.6m）', support: '土钉墙' }
    ],
    demo: demo, check1: check1, ex1: ex1, ex2: ex2, ex3: ex3,
    benchmarks: benchmarks,
    makeState: makeState
  };
})();
