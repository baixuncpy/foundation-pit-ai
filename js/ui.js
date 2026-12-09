/* =====================================================================
 * 基坑计算 AI 工具 · 界面层（全部渲染与交互）
 * 文件：js/ui.js   负责人：ui-shell
 * 合同：docs/开发约定.md §2 加载顺序、§3 状态模型、§4 ctx、§7 引擎、§8 UI 约定
 *
 * 设计原则（v3.1 §1.4）：
 *   - 数值全部来自确定性脚本（JK.engine / JK.calc），界面不产生也不修改任何工程数值；
 *   - 每个结果可按「结果 → 公式 → 脚本版本 → 参数快照 → 来源」五级回查；
 *   - AI 仅做整理/复核/解释/文字，未就绪时给出明确提示，不阻断计算；
 *   - 无第三方库、无 CDN、无图片；图标一律用 Unicode 字符。
 *
 * 对外接口：window.JK.ui = { version, init, renderAll, showTab, selectTrace,
 *                            runSelfCheck, getUiState, toast }
 * ===================================================================== */
(function () {
  'use strict';

  var JK = (window.JK = window.JK || {});
  var UI_VERSION = '1.0.0';
  var APP_VERSION = JK.version || '1.0.0';

  /* =================================================================
   * 一、元数据常量（仅用于展示与提示，不参与工程数值计算）
   * ================================================================= */

  var SUPPORT_TYPES = [
    { value: 'cantilever', label: '悬臂排桩', desc: '无内支撑排桩，靠嵌固深度维持稳定（对应例 1）' },
    { value: 'anchored', label: '桩锚支护', desc: '排桩 + 锚杆，分阶段开挖与支反力计算（对应例 2）' },
    { value: 'soilnail', label: '土钉墙', desc: '放坡面层 + 土钉，需控制地下水（对应例 3）' },
    { value: 'gravity', label: '重力式挡墙', desc: '依靠墙体自重抵抗侧压力，验算倾覆与滑移' }
  ];
  var SUPPORT_LABEL = {};
  SUPPORT_TYPES.forEach(function (t) { SUPPORT_LABEL[t.value] = t.label; });

  var RUN_STATUS_META = {
    idle: { text: '未计算', cls: 'badge-idle' },
    running: { text: '计算中…', cls: 'badge-running' },
    verified: { text: '已核验', cls: 'badge-verified' },
    manual: { text: '待人工', cls: 'badge-manual' },
    failed: { text: '计算失败', cls: 'badge-failed' },
    blocked: { text: '待补参数', cls: 'badge-blocked' }
  };

  var MODULE_META = {
    TY: { name: '土压力', script: 'SCR-TY-01' },
    EMB: { name: '嵌固深度', script: 'SCR-EMB-01' },
    ANC: { name: '桩锚支护', script: 'SCR-ANC-01' },
    WAL: { name: '腰梁', script: 'SCR-WAL-01' },
    NAIL: { name: '土钉墙', script: 'SCR-NAIL-01' },
    FACE: { name: '面层', script: 'SCR-FACE-01' },
    INT: { name: '桩身内力', script: 'SCR-INT-01' },
    REB: { name: '桩身配筋', script: 'SCR-REB-01' },
    CRO: { name: '冠梁', script: 'SCR-CRO-01' },
    STB: { name: '稳定性验算', script: 'SCR-STB-01' },
    DEW: { name: '地下水控制', script: 'SCR-DEW-01' }
  };
  var MODULE_ORDER = ['TY', 'EMB', 'ANC', 'WAL', 'NAIL', 'FACE', 'INT', 'REB', 'CRO', 'STB', 'DEW'];

  var RULE_LEVEL_ADVICE = {
    '阻断': '停止出数：修正参数或方案后重算',
    '打回': '退回重算：复核上下游衔接与计算深度',
    '提示': '记录并提示：不阻断计算'
  };

  // 22 条规则兜底定义（若 js/data/rules.js 未加载时用于展示；正式以 JK.rules.RULES 为准）
  var RULE_FALLBACK = [
    { id: 'R-SL-01', module: '排桩', name: '嵌固深度满足平衡式', basis: 'hpΣEp − 1.2γ0haΣEa ≥ 0（式 4.1.13）', level: '阻断' },
    { id: 'R-SL-02', module: '排桩', name: '桩长 = H + hd 且不小于计算值', basis: '数据一致性；式 4.1.13', level: '阻断' },
    { id: 'R-SL-03', module: '排桩', name: 'Mmax 位置在剪力零点处', basis: '式 4.1.14；Mmax 处 V≈0', level: '打回' },
    { id: 'R-SL-04', module: '排桩', name: '纵筋受弯承载力 ≥ 设计弯矩', basis: '式 4.1.16～4.1.18', level: '阻断' },
    { id: 'R-SL-05', module: '排桩', name: '配筋率满足构造与规范最小值', basis: 'GB 50010—2010', level: '阻断' },
    { id: 'R-SL-06', module: '排桩', name: '箍筋按计算或构造配置，ρsv ≥ 0.24ft/fyv', basis: '式 4.1.20～4.1.23', level: '阻断' },
    { id: 'R-SL-07', module: '排桩', name: '桩径 ≥600 mm，桩中心距 ≤2d', basis: '4.1.4 构造要求', level: '提示' },
    { id: 'R-SL-08', module: '排桩', name: '冠梁配筋 Ag=(0.5～0.8)As，截面合理', basis: '式 4.1.24', level: '提示' },
    { id: 'R-AN-01', module: '桩锚', name: '锚杆水平间距 ≥1.5 m、竖向间距 ≥2.0 m、上覆土 ≥4.0 m', basis: '5.1.5 构造', level: '阻断' },
    { id: 'R-AN-02', module: '桩锚', name: '倾角 15°～25°；自由段 ≥5 m 且过滑面 ≥1.5 m', basis: '5.1.5 构造、式 5.1.16', level: '阻断' },
    { id: 'R-AN-03', module: '桩锚', name: '抗拔 Rk/Nk ≥ Kt', basis: '式 5.1.18～5.1.20', level: '阻断' },
    { id: 'R-AN-04', module: '桩锚', name: '腰梁截面抗弯模量满足 W0', basis: '式 5.1.21～5.1.22、GB 50017', level: '阻断' },
    { id: 'R-ND-01', module: '土钉', name: '土钉长度 3～12 m，软土适当加长', basis: '6.1.1 经验原则', level: '提示' },
    { id: 'R-ND-02', module: '土钉', name: '间距 0.8～1.8 m，倾角 5°～25°（宜 10°～20°）', basis: '6.1.1', level: '提示' },
    { id: 'R-ND-03', module: '土钉', name: '面层厚度、混凝土等级、钢筋网与搭接满足构造', basis: '6.1.5', level: '提示' },
    { id: 'R-ST-01', module: '稳定', name: '五项安全系数满足等级要求', basis: '表 6.2 限值', level: '阻断' },
    { id: 'R-ST-02', module: '稳定', name: '稳定验算所用 hd、水位与方案一致', basis: '数据一致性', level: '打回' },
    { id: 'R-DW-01', module: '降水', name: '井管埋深 H ≥ H1 + h + iL', basis: '式 8.3.20', level: '阻断' },
    { id: 'R-DW-02', module: '降水', name: '井数 n ≥ Q/qmax，降深达到设计要求', basis: '式 8.3.7/8.3.22', level: '阻断' },
    { id: 'R-DW-03', module: '降水', name: '滤料级配 D50=(6～8)d50，不均匀系数 <2', basis: '式 8.3.11～8.3.12', level: '提示' },
    { id: 'R-GN-01', module: '通用', name: '单位量纲一致；标准值/设计值标记正确', basis: '字段约定', level: '阻断' },
    { id: 'R-GN-02', module: '通用', name: '上下节点衔接合理、数量级无异常', basis: 'Mmax↔As、Tk↔锚杆、Ea↔嵌固；阈值表', level: '打回' }
  ];

  // 表格字段中文名（试算表/内力图等通用表格用）
  var TABLE_KEY_LABEL = {
    hd: '试算 hd (m)', Ea: '主动合力 (kN/m)', Ep: '被动合力 (kN/m)',
    ha: 'ha (m)', hp: 'hp (m)', value: '平衡值 (kN·m)', check: '判定',
    x: 'x (m)', y: 'y (m)', z: 'z (m)', depth: '深度 (m)',
    shear: '剪力 V (kN)', moment: '弯矩 M (kN·m)', T: '支反力 (kN)',
    z0: 'z0 (m)', M: '弯矩 (kN·m)', V: '剪力 (kN)', no: '序号', name: '名称'
  };

  /* ---------------- ① 工程与参数：字段定义 ---------------- */
  var FIELD_DEFS = {
    project: [
      { path: 'project.name', label: '工程名称', type: 'text', span: 2, hint: '显示在顶部与计算书封面' },
      { path: 'project.location', label: '工程地点', type: 'text', span: 2 },
      { path: 'project.safety_level', label: '安全等级', type: 'select', valuetype: 'number',
        options: [[1, '一级'], [2, '二级'], [3, '三级']], hint: 'JGJ 120 表 3.1.3' },
      { path: 'project.gamma0', label: '结构重要性系数 γ0', type: 'number', step: '0.05', min: 0.8, max: 1.2,
        hint: '一/二/三级 ≥1.1 / 1.0 / 0.9' },
      { path: 'project.design_stage', label: '设计阶段', type: 'text', hint: '如：毕业设计 / 施工图设计' },
      { path: 'project.norm_basis', label: '规范依据', type: 'text', span: 2 }
    ],
    section: [
      { path: 'section.code', label: '断面编号', type: 'text', hint: '如 1-1' },
      { path: 'section.H', label: '基坑开挖深度 H（m）', type: 'number', step: '0.1', min: 0.1, hint: '地表至坑底' },
      { path: 'section.ground_elev', label: '地面标高（m）', type: 'number', step: '0.1' },
      { path: 'section.pit_bottom_elev', label: '坑底标高（m）', type: 'number', step: '0.1', hint: '与 H 联动' },
      { path: 'section.drawdown_level', label: '坑内降水后水位（m）', type: 'number', step: '0.1', hint: '自地表起算的深度' },
      { path: 'section.support_type', label: '支护类型', type: 'select', valuetype: 'string',
        options: SUPPORT_TYPES.map(function (t) { return [t.value, t.label]; }), span: 2 }
    ],
    load: [
      { path: 'load.q', label: '地面超载 q（kPa）', type: 'number', step: '1', min: 0 },
      { path: 'load.type', label: '超载类型', type: 'select', valuetype: 'string',
        options: [['uniform', '均布'], ['strip', '条形'], ['point', '集中']] },
      { path: 'load.width', label: '分布宽度（m）', type: 'number', step: '0.1', min: 0, hint: '均布超载可填 0' },
      { path: 'load.distance', label: '距坑边距离（m）', type: 'number', step: '0.1', min: 0 }
    ],
    water: [
      { path: 'water.out', label: '坑外水位埋深（m）', type: 'number', step: '0.1', min: 0 },
      { path: 'water.in', label: '坑内水位埋深（m）', type: 'number', step: '0.1', min: 0 },
      { path: 'water.aquifer_type', label: '含水层类型', type: 'select', valuetype: 'string',
        options: [['phreatic', '潜水'], ['confined', '承压水'], ['multiple', '多层水']] },
      { path: 'water.aquifer_thickness', label: '含水层厚度（m）', type: 'number', step: '0.1', min: 0 },
      { path: 'water.k', label: '渗透系数 k（m/d）', type: 'number', step: '0.01', min: 0 },
      { path: 'water.mu', label: '给水度 / 释水系数 μ', type: 'number', step: '0.01', min: 0, max: 1 },
      { path: 'water.confined_head', label: '承压水头（m）', type: 'number', step: '0.1', hint: '非承压水可填 0' }
    ]
  };

  /* ---------------- 土层表列定义 ---------------- */
  var LAYER_COLS = [
    { key: 'name', label: '名称', type: 'text', width: '90px' },
    { key: 'thickness', label: '层厚 (m)', type: 'number', step: '0.1', width: '72px' },
    { key: 'gamma', label: 'γ (kN/m³)', type: 'number', step: '0.1', width: '72px' },
    { key: 'gamma_sat', label: 'γsat (kN/m³)', type: 'number', step: '0.1', width: '78px' },
    { key: 'gamma_sub', label: "γ′ (kN/m³)", type: 'number', step: '0.1', width: '74px' },
    { key: 'c', label: 'c (kPa)', type: 'number', step: '0.1', width: '64px' },
    { key: 'phi', label: 'φ (°)', type: 'number', step: '1', width: '58px' },
    { key: 'water_mode', label: '水土', type: 'select', options: [['he', '合算'], ['fen', '分算']], width: '66px' },
    { key: 'tau', label: 'τ (kPa)', type: 'number', step: '1', width: '64px' },
    { key: 'qsk', label: 'qsk (kPa)', type: 'number', step: '1', width: '68px' },
    { key: 'k', label: 'k (m/d)', type: 'number', step: '0.01', width: '62px' },
    { key: 'mu', label: 'μ', type: 'number', step: '0.01', width: '52px' }
  ];

  /* ---------------- ② 支护方案：字段分组 ---------------- */
  var PILE_GROUPS = [
    {
      title: '桩体几何与材料', fields: [
        { path: 'scheme.pile.d', label: '桩径 d（m）', type: 'number', step: '0.05', hint: '悬臂 ≥0.6；桩锚常用 0.8~1.2' },
        { path: 'scheme.pile.s', label: '桩中心距 s（m）', type: 'number', step: '0.1', hint: '宜 ≤ 2d' },
        { path: 'scheme.pile.L', label: '桩长 L（m）', type: 'number', step: '0.1', hint: '应 = H + hd' },
        { path: 'scheme.pile.hd', label: '嵌固深度 hd（m）', type: 'number', step: '0.1', hint: '式 4.1.13 试算，取 0.1 m 整数倍' },
        { path: 'scheme.pile.concrete', label: '混凝土等级', type: 'select', valuetype: 'string',
          options: [['C25', 'C25'], ['C30', 'C30'], ['C35', 'C35'], ['C40', 'C40']] },
        { path: 'scheme.pile.steel', label: '桩身钢筋牌号', type: 'select', valuetype: 'string',
          options: [['HPB300', 'HPB300'], ['HRB335', 'HRB335'], ['HRB400', 'HRB400']] },
        { path: 'scheme.pile.cover', label: '保护层厚度（mm）', type: 'number', step: '5', hint: '桩身 ≥50 mm' }
      ]
    },
    {
      title: '桩身纵筋', fields: [
        { path: 'scheme.pile.main.count', label: '根数', type: 'number', step: '1', hint: '如 20Φ18' },
        { path: 'scheme.pile.main.dia', label: '直径（mm）', type: 'number', step: '2', hint: '常用 18~32' },
        { path: 'scheme.pile.main.grade', label: '钢筋等级', type: 'select', valuetype: 'string',
          options: [['HPB300', 'HPB300'], ['HRB335', 'HRB335'], ['HRB400', 'HRB400']] }
      ]
    },
    {
      title: '箍筋与加强箍', fields: [
        { path: 'scheme.pile.stirrup.dia', label: '箍筋直径（mm）', type: 'number', step: '2' },
        { path: 'scheme.pile.stirrup.spacing', label: '箍筋间距（mm）', type: 'number', step: '10' },
        { path: 'scheme.pile.stirrup.legs', label: '箍筋肢数', type: 'number', step: '1' },
        { path: 'scheme.pile.stirrup.grade', label: '箍筋等级', type: 'select', valuetype: 'string',
          options: [['HPB300', 'HPB300'], ['HRB335', 'HRB335'], ['HRB400', 'HRB400']] },
        { path: 'scheme.pile.stiff.dia', label: '加强箍直径（mm）', type: 'number', step: '2' },
        { path: 'scheme.pile.stiff.spacing', label: '加强箍间距（mm）', type: 'number', step: '100' }
      ]
    },
    {
      title: '冠梁', fields: [
        { path: 'scheme.pile.crown.b', label: '冠梁宽 b（m）', type: 'number', step: '0.1', hint: '常取桩径' },
        { path: 'scheme.pile.crown.h', label: '冠梁高 h（m）', type: 'number', step: '0.1', hint: '0.8~1.2' },
        { path: 'scheme.pile.crown.concrete', label: '冠梁混凝土', type: 'select', valuetype: 'string',
          options: [['C25', 'C25'], ['C30', 'C30'], ['C35', 'C35'], ['C40', 'C40']] },
        { path: 'scheme.pile.crown.main.count', label: '冠梁纵筋根数', type: 'number', step: '1', hint: 'Ag=(0.5~0.8)As' },
        { path: 'scheme.pile.crown.main.dia', label: '冠梁纵筋直径（mm）', type: 'number', step: '2' },
        { path: 'scheme.pile.crown.main.grade', label: '冠梁纵筋等级', type: 'select', valuetype: 'string',
          options: [['HPB300', 'HPB300'], ['HRB335', 'HRB335'], ['HRB400', 'HRB400']] }
      ]
    }
  ];

  var GRAVITY_FIELDS = [
    { path: 'scheme.gravity.B', label: '墙底宽度 B（m）', type: 'number', step: '0.1', hint: '一般 0.5~0.8 Hw' },
    { path: 'scheme.gravity.Hw', label: '墙高 Hw（m）', type: 'number', step: '0.1', hint: '应 ≥ 基坑深度 H' },
    { path: 'scheme.gravity.gamma_wall', label: '墙体重度（kN/m³）', type: 'number', step: '0.5', hint: '混凝土 24~25；毛石 20~22' },
    { path: 'scheme.gravity.zt', label: '墙顶超载折算高度 zt（m）', type: 'number', step: '0.1' }
  ];

  var SLOPE_FIELDS = [
    { path: 'scheme.slopeAngle', label: '坡角 β（°）', type: 'number', step: '1', hint: '例 3 取 70°；常用 60°~80°' },
    { path: 'scheme.etaB', label: '经验系数 ηb', type: 'number', step: '0.05', hint: '0.5~0.8，用于式 6.1.4' }
  ];

  var FACE_FIELDS = [
    { path: 'scheme.nails.0.face.thickness', label: '面层厚度（mm）', type: 'number', step: '10', hint: '≥80 mm，例 3 取 120' },
    { path: 'scheme.nails.0.face.concrete', label: '面层混凝土', type: 'select', valuetype: 'string',
      options: [['C20', 'C20'], ['C25', 'C25'], ['C30', 'C30']] },
    { path: 'scheme.nails.0.face.mesh.grade', label: '钢筋网等级', type: 'select', valuetype: 'string',
      options: [['HPB300', 'HPB300'], ['HRB335', 'HRB335'], ['HRB400', 'HRB400']] },
    { path: 'scheme.nails.0.face.mesh.dia', label: '钢筋网直径（mm）', type: 'number', step: '2', hint: '宜 Φ6~Φ10' },
    { path: 'scheme.nails.0.face.mesh.sx', label: '网格间距 sx（mm）', type: 'number', step: '10', hint: '150~250' },
    { path: 'scheme.nails.0.face.mesh.sy', label: '网格间距 sy（mm）', type: 'number', step: '10', hint: '150~250' },
    { path: 'scheme.nails.0.face.strength.grade', label: '加强筋等级', type: 'select', valuetype: 'string',
      options: [['HPB300', 'HPB300'], ['HRB335', 'HRB335'], ['HRB400', 'HRB400']] },
    { path: 'scheme.nails.0.face.strength.dia', label: '加强筋直径（mm）', type: 'number', step: '2', hint: '≥Φ14' }
  ];

  var DEWATER_FIELDS = [
    { path: 'scheme.dewatering.method', label: '降水方式', type: 'text', hint: '示例：open（敞开式）/ closed（封闭式）', width: 1 },
    { path: 'scheme.dewatering.well_type', label: '井型', type: 'text', hint: '示例：jet（喷射井点）/ tube（管井）' },
    { path: 'scheme.dewatering.layout', label: '布置形式', type: 'text', hint: '示例：ring（环形）/ line（单排）' },
    { path: 'scheme.dewatering.well_q', label: '单井出水量 q（m³/d）', type: 'number', step: '5' },
    { path: 'scheme.dewatering.well_r', label: '井半径 rw（m）', type: 'number', step: '0.01' },
    { path: 'scheme.dewatering.filter_len', label: '滤管长度 l（m）', type: 'number', step: '0.1' },
    { path: 'scheme.dewatering.pre_time', label: '预降水时间（d）', type: 'number', step: '1' },
    { path: 'scheme.dewatering.i', label: '水力坡度 i', type: 'number', step: '0.01' },
    { path: 'scheme.dewatering.h', label: '井管露出地面高度 h（m）', type: 'number', step: '0.1' },
    { path: 'scheme.dewatering.filter_d', label: '滤料 D50（mm，可空）', type: 'number', step: '0.5', hint: '填后用于 R-DW-03 级配提示' }
  ];

  /* ---------------- ③ 结果汇总卡片定义 ---------------- */
  var SUMMARY_DEFS = [
    { key: 'hd', label: '嵌固深度 hd', unit: 'm', code: 'EMB.hd', dec: 2 },
    { key: 'L', label: '桩长 L', unit: 'm', code: 'EMB.L / ANC.L', dec: 2 },
    { key: 'Mmax', label: '最大弯矩 Mmax', unit: 'kN·m', code: 'INT.Mmax', dec: 2 },
    { key: 'Vmax', label: '最大剪力 Vmax', unit: 'kN', code: 'INT.Vmax', dec: 2 },
    { key: 'As', label: '实配纵筋面积 As', unit: 'mm²', code: 'REB.As_actual', dec: 0 },
    { key: 'Ea', label: '主动土压力合力 Ea', unit: 'kN/m', code: 'TY.Ea_total', dec: 2 },
    { key: 'Ep', label: '被动土压力合力 Ep', unit: 'kN/m', code: 'TY.Ep_total', dec: 2 },
    { key: 'Ks', label: '整体稳定 Ks', unit: '', code: 'STB.Ks', dec: 3 },
    { key: 'Khe', label: '抗隆起 Khe', unit: '', code: 'STB.Khe', dec: 3 },
    { key: 'Kse', label: '流土稳定 Kse', unit: '', code: 'STB.Kse', dec: 3 },
    { key: 'Kr', label: '抗倾覆 Kr', unit: '', code: 'STB.Kr', dec: 3 },
    { key: 'KH', label: '抗滑移 KH', unit: '', code: 'STB.KH', dec: 3 },
    { key: 'Kty', label: '突涌稳定 Kty', unit: '', code: 'STB.Kty', dec: 3 },
    { key: 'Q', label: '基坑涌水量 Q', unit: 'm³/d', code: 'DEW.Q', dec: 2 },
    { key: 'nWell', label: '降水井数 n', unit: '口', code: 'DEW.n', dec: 0 },
    { key: 'H', label: '基坑深度 H', unit: 'm', code: 'section.H', dec: 2 }
  ];

  /* ---------------- ⑥ 计算书章节结构（v3.1 表 8-3） ---------------- */
  var REPORT_CHAPTERS = [
    { no: '封面', title: '封面 / 目录', source: 'project + 程序版本', modules: [], types: null },
    { no: '1', title: '设计条件', source: 'section / layers / load / water', modules: [], types: null },
    { no: '2', title: '土压力', source: 'TY 结果', modules: ['TY'], types: null },
    { no: '3', title: '嵌固深度', source: 'EMB / ANC 结果', modules: ['EMB', 'ANC'], types: ['cantilever', 'anchored'] },
    { no: '4', title: '内力', source: 'INT / ANC 结果', modules: ['INT', 'ANC'], types: ['cantilever', 'anchored'] },
    { no: '5', title: '桩身配筋', source: 'REB / CRO 结果', modules: ['REB', 'CRO'], types: ['cantilever', 'anchored'] },
    { no: '6', title: '锚杆 / 土钉', source: 'ANC / NAIL / FACE 结果', modules: ['ANC', 'NAIL', 'FACE'], types: ['anchored', 'soilnail'] },
    { no: '7', title: '稳定性', source: 'STB 结果', modules: ['STB'], types: null },
    { no: '8', title: '地下水控制', source: 'DEW 结果', modules: ['DEW'], types: null },
    { no: '9', title: '结论', source: 'AI 起草 + 人工确认', modules: [], types: null },
    { no: '附表', title: '附表', source: '参数表 / 结果汇总 / 核验记录 / 公式索引', modules: [], types: null }
  ];

  /* ---------------- ⑤ AI 方法名适配 ---------------- */
  var AI_METHODS = {
    chat: ['ask', 'askQA', 'send'],
    organize: ['extractParams', 'organize', 'organizeParams', 'arrangeParams'],
    review: ['verifyNode', 'review', 'reviewNode', 'verify'],
    explain: ['explainError', 'explain', 'explainAnomaly', 'explainErrorCode'],
    reportText: ['draftReportSections', 'draftReport', 'generateReportText', 'reportText']
  };

  /* =================================================================
   * 二、通用工具
   * ================================================================= */
  function $(sel, root) { return (root || document).querySelector(sel); }
  function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  function clone(o) {
    if (o === null || o === undefined) return o;
    try { return JSON.parse(JSON.stringify(o)); } catch (e) { return o; }
  }
  function esc(v) {
    if (v === null || v === undefined) return '';
    return String(v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function pad2(n) { return n < 10 ? '0' + n : String(n); }
  function nowTime() {
    var d = new Date();
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }
  function shortTime(iso) {
    if (!iso) return '—';
    try {
      var d = new Date(iso);
      if (isNaN(d.getTime())) return String(iso);
      return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' +
        pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    } catch (e) { return String(iso); }
  }
  function parseNum(v) {
    if (typeof v === 'number') return isFinite(v) ? v : null;
    if (v === null || v === undefined || v === '') return null;
    var n = Number(v);
    return isFinite(n) ? n : null;
  }
  // 数值格式化：力/弯矩/深度 2 位，系数 3 位，面积 0 位（合同 §8）
  function decimalsForUnit(unit) {
    var u = String(unit || '');
    if (u.indexOf('mm²') >= 0 || u.indexOf('cm²') >= 0) return 0;
    if (u === '' || u === '—' || u === '无量纲') return 3;
    if (u.indexOf('%') >= 0) return 2;
    return 2;
  }
  function fmtNum(v, dec) {
    if (typeof v !== 'number' || !isFinite(v)) return '—';
    var d = (dec === null || dec === undefined) ? 2 : dec;
    var s = v.toFixed(d);
    var parts = s.split('.');
    parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return parts.join('.');
  }
  function fmtValue(v, unit, dec) {
    if (typeof v === 'boolean') return v ? '是' : '否';
    if (v === null || v === undefined || v === '') return '—';
    if (typeof v === 'number') return fmtNum(v, dec !== null && dec !== undefined ? dec : decimalsForUnit(unit));
    if (Array.isArray(v)) return '[' + v.length + ' 项]';
    if (typeof v === 'object') {
      try { return JSON.stringify(v); } catch (e) { return '[对象]'; }
    }
    return String(v);
  }
  function getPath(obj, path) {
    if (!obj || !path) return undefined;
    var segs = String(path).split('.');
    var cur = obj;
    for (var i = 0; i < segs.length; i++) {
      if (cur === null || cur === undefined) return undefined;
      cur = cur[segs[i]];
    }
    return cur;
  }
  function setPath(obj, path, value) {
    if (!obj || !path) return;
    var segs = String(path).split('.');
    var cur = obj;
    for (var i = 0; i < segs.length - 1; i++) {
      var k = segs[i];
      if (cur[k] === null || cur[k] === undefined || typeof cur[k] !== 'object') cur[k] = {};
      cur = cur[k];
    }
    cur[segs[segs.length - 1]] = value;
  }
  function debounce(fn, wait) {
    var t = null;
    return function () {
      var args = arguments, self = this;
      if (t) clearTimeout(t);
      t = setTimeout(function () { t = null; fn.apply(self, args); }, wait);
    };
  }
  function deepFill(dst, tpl) {
    if (tpl === null || tpl === undefined) return dst;
    if (typeof tpl !== 'object') return dst;
    if (dst === null || dst === undefined || typeof dst !== 'object') return clone(tpl);
    if (Array.isArray(tpl)) return Array.isArray(dst) ? dst : clone(tpl);
    Object.keys(tpl).forEach(function (k) {
      var tv = tpl[k];
      if (dst[k] === null || dst[k] === undefined) { dst[k] = clone(tv); }
      else if (tv !== null && typeof tv === 'object' && !Array.isArray(tv)) { dst[k] = deepFill(dst[k], tv); }
    });
    return dst;
  }
  function deepSetDefault(obj, tpl) { return deepFill(obj, tpl); }
  function uniqId(prefix) {
    ui._seq = (ui._seq || 0) + 1;
    return (prefix || 'u') + '_' + ui._seq;
  }

  /* =================================================================
   * 三、本地兜底存储 / 状态访问
   *   store.js 未加载或未实现时，界面仍可离线录入与保存。
   * ================================================================= */
  var MINIMAL_STATE = {
    meta: { appVersion: '1.0.0', createdAt: '', updatedAt: '' },
    project: { name: '未命名工程', location: '', safety_level: 2, gamma0: 1.0, norm_basis: 'JGJ 120—2012；GB 50010—2010', design_stage: '毕业设计' },
    section: { code: '1-1', H: 5.4, ground_elev: 0, pit_bottom_elev: -5.4, drawdown_level: 6.0, support_type: 'cantilever' },
    water: { out: 4.4, in: 6.0, aquifer_type: 'phreatic', aquifer_thickness: 0, k: 1.0, mu: 0.2, confined_head: 0 },
    load: { q: 20, type: 'uniform', width: 0, distance: 0 },
    layers: [
      { no: 1, name: '素填土', thickness: 3.6, gamma: 18.0, gamma_sat: 0, gamma_sub: 0, c: 8.0, phi: 10, water_mode: 'he', k: 0, mu: 0, tau: 0, qsk: 0 }
    ],
    scheme: {
      name: '方案一', type: 'cantilever',
      pile: {
        d: 0.8, s: 1.0, L: 10.0, hd: 4.6, concrete: 'C30', steel: 'HRB335', cover: 50,
        main: { grade: 'HRB335', count: 20, dia: 18 },
        stirrup: { grade: 'HRB335', dia: 12, spacing: 200, legs: 2 },
        stiff: { grade: 'HRB335', dia: 14, spacing: 2000 },
        crown: { b: 0.8, h: 1.0, concrete: 'C30', main: { grade: 'HRB335', count: 10, dia: 20 } }
      },
      anchors: [], nails: [], slopeAngle: 70, etaB: 0.7,
      gravity: { B: 2.4, Hw: 6.6, gamma_wall: 20.0, zt: 0 },
      dewatering: { method: 'open', well_type: 'jet', well_q: 100, well_r: 0.2, filter_len: 2.0, pre_time: 10, layout: 'ring', i: 0.1, h: 0.5 }
    },
    run: null
  };

  function defaultState() {
    if (JK.data && JK.data.examples && JK.data.examples.ex1) return clone(JK.data.examples.ex1);
    return clone(MINIMAL_STATE);
  }

  function normLayersFallback(state) {
    var arr = (state && state.layers) || [];
    var top = 0;
    return arr.map(function (L, i) {
      var gamma = parseNum(L.gamma) || 0;
      var gsat = parseNum(L.gamma_sat) || 0;
      var gsub = parseNum(L.gamma_sub) || 0;
      if (gsat <= 0 && gsub > 0) gsat = gsub + 10;
      if (gsub <= 0 && gsat > 0) gsub = Math.max(gsat - 10, 0.1);
      if (gsat <= 0 && gsub <= 0) { gsat = gamma; gsub = Math.max(gamma - 10, 0.1); }
      var th = parseNum(L.thickness) || 0;
      var out = {
        no: L.no != null ? L.no : i + 1, name: L.name || ('第' + (i + 1) + '层'),
        top: top, bottom: top + th, thickness: th,
        gamma: gamma, gamma_sat: gsat, gamma_sub: gsub,
        c: parseNum(L.c) || 0, phi: parseNum(L.phi) || 0,
        water_mode: L.water_mode === 'fen' ? 'fen' : 'he',
        k: parseNum(L.k) || 0, mu: parseNum(L.mu) || 0,
        tau: parseNum(L.tau) || 0, qsk: parseNum(L.qsk) || 0
      };
      top += th;
      return out;
    });
  }

  function ctxFallback(state) {
    var layers = normLayersFallback(state);
    var section = state.section || {};
    var H = parseNum(section.H) || 0;
    return {
      project: state.project, section: section, load: state.load, water: state.water, scheme: state.scheme,
      H: H, q: parseNum(state.load && state.load.q) || 0,
      gamma0: parseNum(state.project && state.project.gamma0) || 1.0,
      layers: layers, type: section.support_type || (state.scheme && state.scheme.type) || 'cantilever',
      profileDepth: layers.reduce(function (s, L) { return s + L.thickness; }, 0)
    };
  }

  function createFallbackStore() {
    var KEY = 'jkapp_state_v1';
    var memState = null;
    try {
      var raw = window.localStorage ? localStorage.getItem(KEY) : null;
      if (raw) memState = JSON.parse(raw);
    } catch (e) { memState = null; }
    if (!memState || typeof memState !== 'object' || !memState.section) memState = defaultState();
    return {
      state: memState,
      lastSavedAt: null,
      ctx: function () { return ctxFallback(this.state); },
      normalizeLayers: function (st) { return normLayersFallback(st || this.state); },
      profileDepth: function () { return normLayersFallback(this.state).reduce(function (s, L) { return s + L.thickness; }, 0); },
      snapshot: function () {
        var c = ctxFallback(this.state);
        return {
          at: new Date().toISOString(), project: clone(this.state.project), section: clone(this.state.section),
          load: clone(this.state.load), water: clone(this.state.water), layers: c.layers,
          scheme: clone(this.state.scheme),
          ctx: { H: c.H, q: c.q, gamma0: c.gamma0, type: c.type }
        };
      },
      save: function () {
        try {
          if (this.state && this.state.meta) this.state.meta.updatedAt = new Date().toISOString();
          if (window.localStorage) localStorage.setItem(KEY, JSON.stringify(this.state));
          this.lastSavedAt = new Date().toISOString();
        } catch (e) { /* 隐私模式静默降级 */ }
        return this;
      },
      load: function () { return this.state; },
      init: function () { return this.state; },
      reset: function () { this.state = defaultState(); this.save(); return this.state; },
      setRun: function (run) { this.state.run = run; this.save(); return run; },
      loadExample: function (id) {
        var ex = JK.data && JK.data.examples && JK.data.examples[id];
        if (!ex) throw new Error('示例工程不存在：' + id + '（js/data/examples.js 未加载）');
        this.state = clone(ex);
        this.state.run = null;
        this.save();
        return this.state;
      },
      subscribe: function () { return function () {}; }
    };
  }

  function ensureStore() {
    if (!JK.store || typeof JK.store !== 'object') {
      JK.store = createFallbackStore();
    }
    var st = JK.store;
    if (typeof st.save !== 'function' || typeof st.load !== 'function' || typeof st.ctx !== 'function') {
      var fb = createFallbackStore();
      if (typeof st.save !== 'function') st.save = function () { return fb.save.call(fb.state ? { state: st.state } : fb); };
      if (typeof st.load !== 'function') st.load = function () { return st.state; };
      if (typeof st.ctx !== 'function') st.ctx = function () { return ctxFallback(st.state); };
      if (typeof st.loadExample !== 'function') st.loadExample = function (id) { return fb.loadExample(id); };
      if (typeof st.subscribe !== 'function') st.subscribe = function () { return function () {}; };
      if (typeof st.snapshot !== 'function') st.snapshot = function () { return fb.snapshot.call({ state: st.state }); };
    }
    return st;
  }
  function getStore() { return ensureStore(); }
  function getState() {
    var st = getStore();
    if (!st.state || typeof st.state !== 'object') st.state = defaultState();
    return st.state;
  }
  function currentRun() {
    var s = getState();
    return (s && s.run && typeof s.run === 'object') ? s.run : null;
  }
  function resolveType(state) {
    state = state || getState();
    var t = state.section && state.section.support_type;
    if (!SUPPORT_LABEL[t] && state.scheme && SUPPORT_LABEL[state.scheme.type]) t = state.scheme.type;
    return SUPPORT_LABEL[t] ? t : 'cantilever';
  }
  function ensureShape() {
    var st = getStore();
    if (!st.state || typeof st.state !== 'object') st.state = defaultState();
    var s = st.state;
    deepSetDefault(s, MINIMAL_STATE);
    // 数组必须存在
    if (!Array.isArray(s.layers) || s.layers.length === 0) s.layers = clone(defaultState().layers || MINIMAL_STATE.layers);
    if (!Array.isArray(s.scheme.anchors)) s.scheme.anchors = [];
    if (!Array.isArray(s.scheme.nails)) s.scheme.nails = [];
    if (!s.scheme.pile || typeof s.scheme.pile !== 'object') s.scheme.pile = clone(MINIMAL_STATE.scheme.pile);
    if (!s.scheme.gravity || typeof s.scheme.gravity !== 'object') s.scheme.gravity = clone(MINIMAL_STATE.scheme.gravity);
    if (!s.scheme.dewatering || typeof s.scheme.dewatering !== 'object') s.scheme.dewatering = clone(MINIMAL_STATE.scheme.dewatering);
    deepSetDefault(s.scheme.pile, MINIMAL_STATE.scheme.pile);
    deepSetDefault(s.scheme.pile.main, MINIMAL_STATE.scheme.pile.main);
    deepSetDefault(s.scheme.pile.stirrup, MINIMAL_STATE.scheme.pile.stirrup);
    deepSetDefault(s.scheme.pile.stiff, MINIMAL_STATE.scheme.pile.stiff);
    deepSetDefault(s.scheme.pile.crown, MINIMAL_STATE.scheme.pile.crown);
    deepSetDefault(s.scheme.pile.crown.main, MINIMAL_STATE.scheme.pile.crown.main);
    deepSetDefault(s.scheme.gravity, MINIMAL_STATE.scheme.gravity);
    deepSetDefault(s.scheme.dewatering, MINIMAL_STATE.scheme.dewatering);
    // 支护类型双向同步
    if (!s.section.support_type || !SUPPORT_LABEL[s.section.support_type]) {
      s.section.support_type = SUPPORT_LABEL[s.scheme.type] ? s.scheme.type : 'cantilever';
    }
    if (!s.scheme.type || !SUPPORT_LABEL[s.scheme.type]) s.scheme.type = s.section.support_type;
    // 土层标号
    (s.layers || []).forEach(function (L, i) { L.no = i + 1; });
    return s;
  }
  function saveState() {
    try { getStore().save(); } catch (e) { /* 忽略持久化失败 */ }
  }
  var saveStateSoon = debounce(saveState, 260);

  /* ---------------- AI Key / 本地存储 ---------------- */
  var LS_AI_KEY = 'jkapp_ai_key';
  function getAiKey() {
    try {
      if (JK.ai && typeof JK.ai.getKey === 'function') {
        var k = JK.ai.getKey();
        if (k) return k;
      }
    } catch (e) { /* 忽略 */ }
    try { return (window.localStorage && localStorage.getItem(LS_AI_KEY)) || ''; } catch (e) { return ''; }
  }
  function storeAiKey(key) {
    try {
      if (JK.ai) {
        if (key && typeof JK.ai.setKey === 'function') JK.ai.setKey(key);
        if (!key && typeof JK.ai.clearKey === 'function') JK.ai.clearKey();
      }
    } catch (e) { /* 忽略 */ }
    try {
      if (!window.localStorage) return;
      if (key) localStorage.setItem(LS_AI_KEY, key);
      else localStorage.removeItem(LS_AI_KEY);
    } catch (e) { /* 忽略 */ }
  }

  /* ---------------- 全局界面状态 ---------------- */
  var ui = {
    _seq: 0,
    inited: false,
    currentTab: 'input',
    traceCode: null,
    ruleFilter: 'all',
    chat: [],
    precheck: null,
    running: false,
    diagrams: {},
    reportBodyHtml: null,
    lastRunId: null,
    aiReportTexts: null
  };

  var saveDiagramsLater = debounce(function () { /* 占位，便于扩展 */ }, 10);

  /* =================================================================
   * 四、渲染：顶部 / ① 工程与参数 / ② 支护方案
   * ================================================================= */

  function renderAll() {
    renderHeader();
    renderInputTab();
    renderSchemeTab();
    renderCalcTab();
    renderCheckTab();
    renderAiTab();
    renderReportTab();
    redrawDiagrams();
  }

  function renderHeader() {
    var s = getState();
    var run = currentRun();
    var nameEl = $('#header-project-name');
    if (nameEl) nameEl.textContent = (s.project && s.project.name) || '未命名工程';
    var metaEl = $('#header-meta');
    if (metaEl) {
      var parts = [];
      parts.push('断面 ' + ((s.section && s.section.code) || '—'));
      parts.push('H=' + fmtNum(parseNum(s.section && s.section.H) || 0, 2) + ' m');
      parts.push(SUPPORT_LABEL[resolveType(s)] || '—');
      parts.push('安全等级 ' + ((s.project && s.project.safety_level) || '—') + ' 级');
      parts.push('γ0=' + fmtValue(parseNum(s.project && s.project.gamma0), '', 2));
      metaEl.textContent = parts.join(' · ');
    }
    var verEl = $('#app-version');
    if (verEl) verEl.textContent = 'v' + (JK.version || APP_VERSION);
    updateRunBadge(run ? run.status : 'idle', run);
  }

  function updateRunBadge(status, run) {
    var el = $('#run-status');
    if (!el) return;
    var m = RUN_STATUS_META[status] || { text: status || '未计算', cls: 'badge-idle' };
    el.className = 'badge ' + m.cls;
    el.textContent = m.text;
    el.title = run && run.message ? run.message : (run && run.run_id ? ('最近运行：' + run.run_id) : '尚未运行计算');
  }

  function statusBadgeHtml(status) {
    var m = RUN_STATUS_META[status] || { text: status || '—', cls: 'badge-idle' };
    return '<span class="badge ' + m.cls + '">' + esc(m.text) + '</span>';
  }

  function concludeBadge(conclusion) {
    var map = {
      '通过': 'badge-verified', '警告': 'badge-manual', '不通过': 'badge-failed',
      '打回': 'badge-manual', '未执行': 'badge-idle', '跳过': 'badge-idle'
    };
    return '<span class="badge badge-sm ' + (map[conclusion] || 'badge-idle') + '">' + esc(conclusion || '—') + '</span>';
  }

  function verifyBadge(status) {
    var map = { '通过': 'tag-green', '待核验': 'tag-blue', '打回': 'tag-orange' };
    return '<span class="tag ' + (map[status] || '') + '">' + esc(status || '待核验') + '</span>';
  }

  /* ---------------- 通用表单片段 ---------------- */
  function fieldHtml(def, value) {
    var id = 'fld_' + String(def.path).replace(/[^a-zA-Z0-9]+/g, '_');
    var vt = def.valuetype || (def.type === 'number' ? 'number' : 'string');
    var common = ' id="' + id + '" data-path="' + esc(def.path) + '" data-valuetype="' + vt + '"';
    var inner;
    if (def.type === 'select') {
      inner = '<select class="select"' + common + '>' + (def.options || []).map(function (o) {
        var sel = String(value) === String(o[0]) ? ' selected' : '';
        return '<option value="' + esc(o[0]) + '"' + sel + '>' + esc(o[1]) + '</option>';
      }).join('') + '</select>';
    } else if (def.type === 'number') {
      inner = '<input type="number" class="input"' + common + ' inputmode="decimal"' +
        (def.step ? ' step="' + esc(def.step) + '"' : '') +
        (def.min !== undefined ? ' min="' + def.min + '"' : '') +
        (def.max !== undefined ? ' max="' + def.max + '"' : '') +
        ' value="' + esc(value === null || value === undefined ? '' : value) + '">';
    } else {
      inner = '<input type="text" class="input"' + common + ' value="' +
        esc(value === null || value === undefined ? '' : value) + '">';
    }
    var hint = def.hint ? '<span class="field-hint">' + esc(def.hint) + '</span>' : '';
    return '<label class="field' + (def.span === 2 ? ' span-2' : '') + '">' +
      '<span class="field-label">' + esc(def.label) + '</span>' + inner + hint + '</label>';
  }

  function renderFieldGrid(sel, defs) {
    var el = $(sel);
    if (!el) return;
    var s = getState();
    el.innerHTML = defs.map(function (d) { return fieldHtml(d, getPath(s, d.path)); }).join('');
  }

  function renderFormFields() {
    renderFieldGrid('#project-fields', FIELD_DEFS.project);
    renderFieldGrid('#section-fields', FIELD_DEFS.section);
    renderFieldGrid('#load-fields', FIELD_DEFS.load);
    renderFieldGrid('#water-fields', FIELD_DEFS.water);
  }

  function renderInputTab() {
    renderFormFields();
    renderLayerTable();
  }

  /* ---------------- 土层表 ---------------- */
  function layerCellHtml(index, col, value) {
    var path = 'layers.' + index + '.' + col.key;
    var style = col.width ? ' style="width:' + col.width + '"' : '';
    if (col.type === 'select') {
      return '<td' + style + '><select data-path="' + path + '" data-valuetype="string">' +
        (col.options || []).map(function (o) {
          return '<option value="' + esc(o[0]) + '"' + (String(value) === String(o[0]) ? ' selected' : '') + '>' + esc(o[1]) + '</option>';
        }).join('') + '</select></td>';
    }
    var type = col.type === 'number' ? 'number' : 'text';
    return '<td' + style + '><input type="' + type + '" data-path="' + path +
      '" data-valuetype="' + (type === 'number' ? 'number' : 'string') + '"' +
      (type === 'number' ? ' inputmode="decimal" step="' + (col.step || '0.1') + '"' : '') +
      ' value="' + esc(value === null || value === undefined ? '' : value) + '"></td>';
  }

  function renderLayerTable() {
    var wrap = $('#layer-table-wrap');
    if (!wrap) return;
    var s = getState();
    var layers = s.layers || [];
    var head = '<tr><th>层号</th>' + LAYER_COLS.map(function (c) {
      return '<th' + (c.width ? ' style="min-width:' + c.width + '"' : '') + '>' + esc(c.label) + '</th>';
    }).join('') + '<th style="width:44px;">操作</th></tr>';
    var rows = layers.map(function (L, i) {
      return '<tr><td class="num col-no">' + (i + 1) + '</td>' +
        LAYER_COLS.map(function (c) { return layerCellHtml(i, c, L[c.key]); }).join('') +
        '<td><button type="button" class="btn-icon" data-remove-layer="' + i + '" title="删除第 ' + (i + 1) + ' 层">✕</button></td></tr>';
    }).join('');
    if (!layers.length) {
      rows = '<tr><td colspan="' + (LAYER_COLS.length + 2) + '" style="text-align:center;color:#8a9aa8;padding:16px;">尚无土层，点击「＋ 增加土层」开始录入</td></tr>';
    }
    wrap.innerHTML = '<table class="table layer-table"><thead>' + head + '</thead><tbody>' + rows + '</tbody></table>';
    var countEl = $('#layer-count-note');
    if (countEl) countEl.textContent = '共 ' + layers.length + ' 层';
    renderLayerSummary();
  }

  function renderLayerSummary() {
    var el = $('#layer-summary');
    if (!el) return;
    var s = getState();
    var layers = s.layers || [];
    var sum = 0;
    layers.forEach(function (L) { sum += parseNum(L.thickness) || 0; });
    var H = parseNum(s.section && s.section.H) || 0;
    var hd = parseNum(s.scheme && s.scheme.pile && s.scheme.pile.hd) || 0;
    var type = resolveType(s);
    var calcDepth = (type === 'cantilever' || type === 'anchored') ? H + hd : H;
    var okH = sum + 1e-6 >= H;
    var okDepth = sum + 1e-6 >= calcDepth;
    var verdict = !okH ? '<span class="warn">✗ 层厚合计小于基坑深度 H</span>'
      : (!okDepth ? '<span class="warn">⚠ 层厚合计小于计算深度 H+hd，请核对剖面</span>' : '<span class="ok">✓ 剖面深度满足计算要求</span>');
    el.innerHTML = '层厚合计 <b>' + fmtNum(sum, 2) + '</b> m ｜ 基坑深度 H <b>' + fmtNum(H, 2) + '</b> m ｜ ' +
      ((type === 'cantilever' || type === 'anchored') ? ('计算深度 H+hd <b>' + fmtNum(calcDepth, 2) + '</b> m ｜ ') : '') + verdict;
  }

  function addLayer() {
    var s = getState();
    s.layers = s.layers || [];
    var last = s.layers[s.layers.length - 1] || {};
    s.layers.push({
      no: s.layers.length + 1,
      name: '新土层',
      thickness: 1.0,
      gamma: parseNum(last.gamma) || 18.0,
      gamma_sat: 0, gamma_sub: 0,
      c: 0, phi: 25, water_mode: last.water_mode === 'fen' ? 'fen' : 'he',
      k: 0, mu: 0, tau: 0, qsk: 0
    });
    saveState();
    renderLayerTable();
    renderHeader();
    toast('已增加第 ' + s.layers.length + ' 层土，请填写参数');
  }

  function removeLayer(index) {
    var s = getState();
    if (!s.layers || !s.layers[index]) return;
    s.layers.splice(index, 1);
    (s.layers || []).forEach(function (L, i) { L.no = i + 1; });
    saveState();
    renderLayerTable();
    renderHeader();
    toast('已删除第 ' + (index + 1) + ' 层土');
  }

  /* ---------------- ② 支护方案 ---------------- */
  function typeNoteHtml(type) {
    var notes = {
      cantilever: '按 JGJ 120—2012 第 4 章：土压力（式 4.1.1～4.1.12）→ 嵌固深度（式 4.1.13）→ 剪力零点与内力（式 4.1.14）→ 桩身配筋 → 冠梁 → 稳定性。',
      anchored: '按第 5 章：分阶段（等值梁 / 逐层法）计算锚杆支反力与嵌固深度，再进行内力、配筋、腰梁与抗拔验算。锚杆按排录入，阶段由程序按锚杆深度自动划分。',
      soilnail: '按第 6 章：主动区长度系数 K（式 6.1.2）→ 折减系数 ξ（6.1.3）→ 调整系数 ηj（6.1.4）→ 土钉荷载 Nk（6.1.6）→ 稳定区长度 lw（6.1.8）→ 配筋（6.1.9）；面层按 6.1.5 构造。',
      gravity: '按第 7 章：土压力 → 抗倾覆稳定 Kr（7.3.1）→ 抗滑移稳定 KH（7.4.1）→ 整体稳定 Ks（7.2.1）。墙底宽度与墙高需满足构造经验范围。'
    };
    return '<span class="callout-icon" aria-hidden="true">ⓘ</span><div><strong>' +
      esc(SUPPORT_LABEL[type] || '') + '</strong> — ' + esc(notes[type] || '') + '</div>';
  }

  function renderTypeSwitch(type) {
    var el = $('#scheme-type-switch');
    if (!el) return;
    var s = getState();
    el.innerHTML = SUPPORT_TYPES.map(function (t) {
      return '<button type="button" class="seg-btn' + (t.value === type ? ' is-active' : '') +
        '" data-set-type="' + t.value + '" title="' + esc(t.desc) + '">' + esc(t.label) + '</button>';
    }).join('') + '<span class="seg-name">方案名 <input type="text" class="input input-inline" data-path="scheme.name" data-valuetype="string" value="' +
      esc((s.scheme && s.scheme.name) || '') + '"></span>';
  }

  function cardHtml(title, tagText, bodyHtml) {
    return '<div class="card"><div class="card-head"><h3>' + title + '</h3>' +
      (tagText ? '<span class="tag tag-blue">' + esc(tagText) + '</span>' : '') + '</div>' +
      '<div class="card-body">' + bodyHtml + '</div></div>';
  }

  function groupHtml(title, defs) {
    var s = getState();
    return '<div class="field-group"><div class="field-group-title">' + esc(title) + '</div>' +
      '<div class="form-grid">' + defs.map(function (d) { return fieldHtml(d, getPath(s, d.path)); }).join('') + '</div></div>';
  }

  function renderSchemeTab() {
    var s = getState();
    var type = resolveType(s);
    renderTypeSwitch(type);
    var noteEl = $('#scheme-type-note');
    if (noteEl) noteEl.innerHTML = typeNoteHtml(type);
    var cardsEl = $('#scheme-cards');
    if (!cardsEl) return;
    var html = '';
    if (type === 'cantilever' || type === 'anchored') html += pileCardHtml();
    if (type === 'anchored') { html += anchorsCardHtml(); html += stagesCardHtml(); }
    if (type === 'soilnail') { html += slopeCardHtml(); html += nailsCardHtml(); html += faceCardHtml(); }
    if (type === 'gravity') html += gravityCardHtml();
    html += dewaterCardHtml();
    cardsEl.innerHTML = html;
  }

  function pileCardHtml() {
    var body = PILE_GROUPS.map(function (g) { return groupHtml(g.title, g.fields); }).join('') +
      '<div class="derived-line" id="pile-derived"></div>';
    return cardHtml('桩身构造与配筋', 'scheme.pile', body);
  }

  function updatePileDerived() {
    var el = $('#pile-derived');
    if (!el) return;
    var s = getState();
    var H = parseNum(s.section && s.section.H) || 0;
    var L = parseNum(s.scheme && s.scheme.pile && s.scheme.pile.L) || 0;
    var hd = parseNum(s.scheme && s.scheme.pile && s.scheme.pile.hd) || 0;
    var need = H + hd;
    var ok = Math.abs(L - need) <= 0.051;
    var type = resolveType(s);
    var hdTip = type === 'cantilever' ? '（悬臂式 hd 由式 4.1.13 试算确定）' : '（桩锚 hd 由式 5.1.14 计算）';
    el.innerHTML = '桩长校核：H + hd = ' + fmtNum(H, 2) + ' + ' + fmtNum(hd, 2) + ' = <b>' + fmtNum(need, 2) +
      '</b> m ｜ 当前 L = <b>' + fmtNum(L, 2) + '</b> m ｜ ' +
      (ok ? '<span class="ok">✓ 一致</span>' : '<span class="warn">✗ 不一致，请核对</span>') + ' ' + esc(hdTip);
  }

  function schemeCellInput(path, value, opts) {
    opts = opts || {};
    var vt = opts.type === 'number' ? 'number' : 'string';
    var type = opts.type === 'number' ? 'number' : 'text';
    return '<input type="' + type + '" data-path="' + path + '" data-valuetype="' + vt + '"' +
      (type === 'number' ? ' inputmode="decimal" step="' + (opts.step || '0.01') + '"' : '') +
      ' style="width:' + (opts.width || '100%') + '" value="' +
      esc(value === null || value === undefined ? '' : value) + '">';
  }

  function schemeCellSelect(path, value, options) {
    return '<select data-path="' + path + '" data-valuetype="string">' + options.map(function (o) {
      return '<option value="' + esc(o) + '"' + (String(value) === String(o) ? ' selected' : '') + '>' + esc(o) + '</option>';
    }).join('') + '</select>';
  }

  function anchorsCardHtml() {
    var anchors = (getState().scheme && getState().scheme.anchors) || [];
    var head = '<tr><th>排号</th><th>深度<br>(m)</th><th>水平间距<br>(m)</th><th>倾角<br>(°)</th><th>孔径<br>(m)</th>' +
      '<th>自由段<br>(m)</th><th>锚固段<br>(m)</th><th>钢筋等级</th><th>根数</th><th>直径<br>(mm)</th>' +
      '<th>Kt</th><th>预应力<br>(kN)</th><th>τ<br>(kPa)</th><th>操作</th></tr>';
    var rows = anchors.map(function (a, i) {
      var p = 'scheme.anchors.' + i;
      return '<tr><td class="num col-no">' + (i + 1) + '</td>' +
        '<td>' + schemeCellInput(p + '.depth', a.depth, { type: 'number', step: '0.1', width: '58px' }) + '</td>' +
        '<td>' + schemeCellInput(p + '.spacing', a.spacing, { type: 'number', step: '0.1', width: '58px' }) + '</td>' +
        '<td>' + schemeCellInput(p + '.angle', a.angle, { type: 'number', step: '1', width: '50px' }) + '</td>' +
        '<td>' + schemeCellInput(p + '.dia', a.dia, { type: 'number', step: '0.01', width: '54px' }) + '</td>' +
        '<td>' + schemeCellInput(p + '.free', a.free, { type: 'number', step: '0.1', width: '54px' }) + '</td>' +
        '<td>' + schemeCellInput(p + '.bond', a.bond, { type: 'number', step: '0.1', width: '54px' }) + '</td>' +
        '<td>' + schemeCellSelect(p + '.steel.grade', a.steel && a.steel.grade, ['HPB300', 'HRB335', 'HRB400']) + '</td>' +
        '<td>' + schemeCellInput(p + '.steel.count', a.steel && a.steel.count, { type: 'number', step: '1', width: '46px' }) + '</td>' +
        '<td>' + schemeCellInput(p + '.steel.dia', a.steel && a.steel.dia, { type: 'number', step: '2', width: '50px' }) + '</td>' +
        '<td>' + schemeCellInput(p + '.Kt', a.Kt, { type: 'number', step: '0.05', width: '50px' }) + '</td>' +
        '<td>' + schemeCellInput(p + '.prestress', a.prestress, { type: 'number', step: '10', width: '56px' }) + '</td>' +
        '<td>' + schemeCellInput(p + '.tau', a.tau, { type: 'number', step: '5', width: '54px' }) + '</td>' +
        '<td><button type="button" class="btn-icon" data-remove-anchor="' + i + '" title="删除该排锚杆">✕</button></td></tr>';
    }).join('');
    if (!anchors.length) rows = '<tr><td colspan="14" style="text-align:center;color:#8a9aa8;padding:14px;">尚无锚杆，点击下方「＋ 增加锚杆」</td></tr>';
    var body = '<div class="table-scroll"><table class="table"><thead>' + head + '</thead><tbody>' + rows + '</tbody></table></div>' +
      '<div class="scheme-actions"><button type="button" class="btn btn-ghost btn-sm" data-add="anchor">＋ 增加锚杆</button>' +
      '<span class="mini-note">构造提示：水平间距 ≥1.5 m；竖向间距 ≥2.0 m；上覆土 ≥4.0 m；倾角 15°~25°；自由段 ≥5 m；Kt（二级）≥1.6。自由段 / 锚固段填 0 表示由程序计算。</span></div>';
    return cardHtml('锚杆布置（逐排录入）', 'scheme.anchors', body);
  }

  function stagesList() {
    var s = getState();
    var anchors = (s.scheme && s.scheme.anchors) || [];
    var H = parseNum(s.section && s.section.H) || 0;
    if (Array.isArray(s.scheme && s.scheme.stages) && s.scheme.stages.length) {
      return s.scheme.stages.map(function (st) {
        return { no: st.no, depth: st.depth, anchors: (st.anchors || []).join('、') || '—' };
      });
    }
    var out = [];
    anchors.forEach(function (a, i) {
      var next = anchors[i + 1];
      out.push({
        no: i + 1,
        depth: next ? parseNum(next.depth) : H,
        anchors: anchors.slice(0, i + 1).map(function (x, j) { return j + 1; }).join('、')
      });
    });
    if (!out.length) out.push({ no: 1, depth: H, anchors: '—' });
    return out;
  }

  function stagesCardHtml() {
    var list = stagesList();
    var rows = list.map(function (st) {
      return '<tr><td class="num col-no">阶段 ' + esc(st.no) + '</td><td class="num">' + fmtNum(parseNum(st.depth) || 0, 2) +
        '</td><td>第 ' + esc(st.anchors) + ' 排</td><td>开挖至该深度后安装本阶段参与锚杆，再进行下一阶段开挖</td></tr>';
    }).join('');
    var body = '<div class="table-scroll"><table class="table"><thead><tr><th>阶段</th><th>开挖至深度 (m)</th><th>参与锚杆</th><th>说明</th></tr></thead><tbody>' +
      rows + '</tbody></table></div>' +
      '<p class="hint-line">阶段划分由锚杆排数与开挖深度自动生成（与例 2 施工阶段口径一致）。修改锚杆深度后本表同步更新。</p>';
    return cardHtml('计算阶段（stages）', 'scheme.stages', body);
  }

  function slopeCardHtml() {
    var body = groupHtml('放坡与经验系数', SLOPE_FIELDS) +
      '<p class="hint-line">坡角 β 用于主动区长度系数 K 与折减系数 ξ（式 6.1.2、6.1.3）；ηb 为式 6.1.4 中的经验系数。</p>';
    return cardHtml('土钉墙面坡参数', 'scheme.slopeAngle', body);
  }

  function nailsCardHtml() {
    var nails = (getState().scheme && getState().scheme.nails) || [];
    var head = '<tr><th>排号</th><th>深度<br>(m)</th><th>sx<br>(m)</th><th>sz<br>(m)</th><th>倾角<br>(°)</th><th>孔径<br>(m)</th>' +
      '<th>长度<br>(m)</th><th>钢筋等级</th><th>根数</th><th>直径<br>(mm)</th><th>Kb</th><th>τ<br>(kPa)</th><th>操作</th></tr>';
    var rows = nails.map(function (n, i) {
      var p = 'scheme.nails.' + i;
      return '<tr><td class="num col-no">' + (i + 1) + '</td>' +
        '<td>' + schemeCellInput(p + '.depth', n.depth, { type: 'number', step: '0.1', width: '56px' }) + '</td>' +
        '<td>' + schemeCellInput(p + '.sx', n.sx, { type: 'number', step: '0.1', width: '50px' }) + '</td>' +
        '<td>' + schemeCellInput(p + '.sz', n.sz, { type: 'number', step: '0.1', width: '50px' }) + '</td>' +
        '<td>' + schemeCellInput(p + '.angle', n.angle, { type: 'number', step: '1', width: '46px' }) + '</td>' +
        '<td>' + schemeCellInput(p + '.dia', n.dia, { type: 'number', step: '0.01', width: '50px' }) + '</td>' +
        '<td>' + schemeCellInput(p + '.length', n.length, { type: 'number', step: '0.5', width: '52px' }) + '</td>' +
        '<td>' + schemeCellSelect(p + '.steel.grade', n.steel && n.steel.grade, ['HPB300', 'HRB335', 'HRB400']) + '</td>' +
        '<td>' + schemeCellInput(p + '.steel.count', n.steel && n.steel.count, { type: 'number', step: '1', width: '44px' }) + '</td>' +
        '<td>' + schemeCellInput(p + '.steel.dia', n.steel && n.steel.dia, { type: 'number', step: '2', width: '48px' }) + '</td>' +
        '<td>' + schemeCellInput(p + '.Kb', n.Kb, { type: 'number', step: '0.05', width: '48px' }) + '</td>' +
        '<td>' + schemeCellInput(p + '.tau', n.tau, { type: 'number', step: '5', width: '50px' }) + '</td>' +
        '<td><button type="button" class="btn-icon" data-remove-nail="' + i + '" title="删除该排土钉">✕</button></td></tr>';
    }).join('');
    if (!nails.length) rows = '<tr><td colspan="13" style="text-align:center;color:#8a9aa8;padding:14px;">尚无土钉，点击下方「＋ 增加土钉」</td></tr>';
    var body = '<div class="table-scroll"><table class="table"><thead>' + head + '</thead><tbody>' + rows + '</tbody></table></div>' +
      '<div class="scheme-actions"><button type="button" class="btn btn-ghost btn-sm" data-add="nail">＋ 增加土钉</button>' +
      '<span class="mini-note">构造提示：土钉长度 3~12 m；间距 0.8~1.8 m；倾角 5°~25°（宜 10°~20°）；长度填 0 表示由程序按 la+lw 计算并取整。</span></div>';
    return cardHtml('土钉布置（逐排录入）', 'scheme.nails', body);
  }

  function faceCardHtml() {
    var nails = (getState().scheme && getState().scheme.nails) || [];
    if (!nails.length) {
      return cardHtml('面层构造', 'scheme.nails[0].face',
        '<div class="empty"><span class="empty-icon">▭</span>尚无土钉，请先增加土钉后再编辑面层构造。<div class="empty-sub">面层参数保存在第一排土钉的 face 对象中，并同步到所有土钉排。</div></div>');
    }
    var body = groupHtml('面层与钢筋网', FACE_FIELDS) +
      '<p class="hint-line">面层为全墙统一构造，修改会同步写入所有土钉排（与状态模型 scheme.nails[i].face 保持一致）。</p>';
    return cardHtml('面层构造', 'scheme.nails[0].face', body);
  }

  function gravityCardHtml() {
    var body = groupHtml('墙体几何与材料', GRAVITY_FIELDS) +
      '<p class="hint-line">重力式挡墙需验算：抗倾覆 Kr ≥1.3（式 7.3.1）、抗滑移 KH ≥1.2（式 7.4.1）、整体稳定 Ks（表 6-2）。</p>';
    return cardHtml('重力式挡墙参数', 'scheme.gravity', body);
  }

  function dewaterCardHtml() {
    var body = '<div class="form-grid">' + DEWATER_FIELDS.map(function (d) {
      return fieldHtml(d, getPath(getState(), d.path));
    }).join('') + '</div>' +
      '<p class="hint-line">所有支护类型均执行降水模块（第 8 章）：影响半径 R → 涌水量 Q → 井数 n → 井管埋深 H。参数不完整时该模块跳过，不阻断主链计算。</p>';
    return cardHtml('地下水控制（降水方案）', 'scheme.dewatering', body);
  }

  /* ---------------- 支护方案增删操作 ---------------- */
  function defaultFace() {
    return {
      thickness: 120, concrete: 'C25',
      mesh: { grade: 'HRB335', dia: 8, sx: 200, sy: 200 },
      strength: { grade: 'HRB335', dia: 16 }
    };
  }

  function addAnchor() {
    var s = getState();
    s.scheme.anchors = s.scheme.anchors || [];
    var n = s.scheme.anchors.length + 1;
    var lastDepth = parseNum((s.scheme.anchors[s.scheme.anchors.length - 1] || {}).depth) || 0;
    s.scheme.anchors.push({
      no: n, depth: +(lastDepth + 5 || 2).toFixed(1), spacing: 1.6, angle: 15, dia: 0.15,
      free: 0, bond: 0, Kt: 1.6, prestress: 0, tau: 65,
      steel: { grade: 'HRB400', count: 1, dia: 28 }
    });
    saveState();
    renderSchemeTab();
    toast('已增加第 ' + n + ' 排锚杆');
  }

  function removeAnchor(index) {
    var s = getState();
    if (!s.scheme.anchors || !s.scheme.anchors[index]) return;
    s.scheme.anchors.splice(index, 1);
    s.scheme.anchors.forEach(function (a, i) { a.no = i + 1; });
    saveState();
    renderSchemeTab();
    toast('已删除第 ' + (index + 1) + ' 排锚杆');
  }

  function addNail() {
    var s = getState();
    s.scheme.nails = s.scheme.nails || [];
    var n = s.scheme.nails.length + 1;
    var last = s.scheme.nails[s.scheme.nails.length - 1] || {};
    var face = last.face ? clone(last.face) : defaultFace();
    var depth = (parseNum(last.depth) || 0) + (parseNum(last.sz) || 1.2);
    s.scheme.nails.push({
      no: n, depth: +depth.toFixed(1), sx: parseNum(last.sx) || 1.5, sz: parseNum(last.sz) || 1.2,
      angle: 15, dia: 0.1, length: 0, Kb: 1.6, tau: parseNum(last.tau) || 70,
      steel: { grade: 'HRB335', count: 1, dia: 12 }, face: face
    });
    saveState();
    renderSchemeTab();
    toast('已增加第 ' + n + ' 排土钉');
  }

  function removeNail(index) {
    var s = getState();
    if (!s.scheme.nails || !s.scheme.nails[index]) return;
    s.scheme.nails.splice(index, 1);
    s.scheme.nails.forEach(function (n, i) { n.no = i + 1; });
    saveState();
    renderSchemeTab();
    toast('已删除第 ' + (index + 1) + ' 排土钉');
  }

  function setSupportType(type) {
    if (!SUPPORT_LABEL[type]) return;
    var s = getState();
    s.section.support_type = type;
    if (s.scheme) s.scheme.type = type;
    saveState();
    renderSchemeTab();
    renderFieldGrid('#section-fields', FIELD_DEFS.section);
    renderHeader();
    renderLayerSummary();
    toast('支护类型已切换为「' + SUPPORT_LABEL[type] + '」');
  }

  /* =================================================================
   * 五、渲染：③ 计算与结果
   * ================================================================= */

  function statusCounts(run) {
    var s = (run && run.summary && run.summary.counts) || null;
    if (s && typeof s.checks === 'number') return s;
    var checks = (run && run.checks) || [];
    var results = (run && run.results) || [];
    function count(concl) { return checks.filter(function (c) { return c.conclusion === concl; }).length; }
    return {
      results: results.length, checks: checks.length,
      passed: count('通过'), failed: count('不通过'), warned: count('警告')
    };
  }

  /* ---------------- 建议值采纳（§3.3.2：计算建议值不自动写回，人工采纳后更新） ---------------- */
  function getResultValue(run, code) {
    var r = findResultByCode(run, code);
    return r ? r.value : undefined;
  }

  function adoptionInfo(run) {
    if (!run) return null;
    var s = getState();
    var pile = (s.scheme && s.scheme.pile) || {};
    var hdNow = parseNum(pile.hd);
    var LNow = parseNum(pile.L);
    var H = parseNum(s.section && s.section.H) || 0;
    var embHd = getResultValue(run, 'EMB.hd');
    var embL = getResultValue(run, 'EMB.L');
    var embInput = getResultValue(run, 'EMB.hd_input');
    var checkHd = getResultValue(run, 'EMB.check_hd');
    var ancHd = getResultValue(run, 'ANC.hd');
    if (typeof embHd === 'number' && isFinite(embHd)) {
      var needL = (typeof embL === 'number' && isFinite(embL)) ? embL : H + embHd;
      var diffHd = (hdNow === null) ? true : (Math.abs(embHd - hdNow) > 1e-6);
      var diffL = (LNow === null) ? true : (Math.abs(needL - LNow) > 1e-6);
      if (diffHd || diffL) {
        return {
          source: 'EMB', hd: embHd, L: needL,
          hdInput: (typeof embInput === 'number') ? embInput : hdNow,
          checkHd: checkHd, oldHd: hdNow, oldL: LNow, formula: '4.1.13'
        };
      }
    }
    if (typeof ancHd === 'number' && isFinite(ancHd) && ancHd > 0) {
      var needL2 = H + ancHd;
      var diffHd2 = (hdNow === null) ? true : (Math.abs(ancHd - hdNow) > 1e-6);
      var diffL2 = (LNow === null) ? true : (Math.abs(needL2 - LNow) > 1e-6);
      if (diffHd2 || diffL2) {
        return {
          source: 'ANC', hd: ancHd, L: needL2,
          hdInput: hdNow, checkHd: null, oldHd: hdNow, oldL: LNow, formula: '5.1.14'
        };
      }
    }
    return null;
  }

  function updateAdoptButton(run) {
    var btn = $('#btn-adopt-emb');
    var info = adoptionInfo(run);
    ui.adoption = info;
    if (!btn) return info;
    if (info) {
      btn.hidden = false;
      btn.disabled = false;
      btn.textContent = '✓ 采纳建议 hd=' + fmtNum(info.hd, 2) + ' m / 桩长 ' + fmtNum(info.L, 2) + ' m';
      btn.title = '采纳后写入 scheme.pile.hd / scheme.pile.L 并自动重算；旧参数版本保留在追溯面板';
    } else {
      btn.hidden = true;
      btn.disabled = false;
    }
    return info;
  }

  function adoptionNoteHtml(run) {
    var info = adoptionInfo(run);
    if (!info) return '';
    var s = getState();
    var line = '当前采用 hd=' + fmtNum(info.hdInput, 2) + ' m / 桩长 ' + fmtNum(info.oldL, 2) +
      ' m；本工具按式 ' + info.formula + ' 复算需 hd≈' + fmtNum(info.hd, 2) + ' m / 桩长≈' + fmtNum(info.L, 2) + ' m。';
    if (info.source === 'EMB' && (info.checkHd === 0 || info.checkHd === false)) {
      return '<div class="callout callout-warn"><span class="callout-icon">⚠</span><div><strong>采用值与复算建议值不一致（预期差异）：</strong>' +
        line + '故 R-SL-01/02 判不满足，属预期差异（见 ⑥ 计算书 · 算例回归）。' +
        '可点击页面右上「采纳建议 hd 与桩长」更新参数并自动重算；旧结果保留在追溯面板（run 快照）。' +
        ((s.project && s.project.name) ? '<br><span class="mini-note">工程：' + esc(s.project.name) + '</span>' : '') +
        '</div></div>';
    }
    return '<div class="callout callout-info"><span class="callout-icon">ⓘ</span><div><strong>存在可采纳的建议值：</strong>' +
      line + '可点击「采纳建议 hd 与桩长」更新参数并自动重算。</div></div>';
  }

  async function adoptSuggestedValues() {
    var run = currentRun();
    var info = adoptionInfo(run);
    if (!info) { toast('当前没有可采纳的建议值（需先完成含嵌固深度 / 锚杆支反力的计算）', 'warn'); return; }
    if (ui.running) { toast('正在计算，请稍候', 'warn'); return; }
    var s = getState();
    if (!s.scheme) s.scheme = {};
    if (!s.scheme.pile) s.scheme.pile = {};
    var oldHd = parseNum(s.scheme.pile.hd);
    var oldL = parseNum(s.scheme.pile.L);
    var oldRunId = run ? run.run_id : null;
    s.scheme.pile.hd = +Number(info.hd).toFixed(2);
    s.scheme.pile.L = +Number(info.L).toFixed(2);
    s.meta = s.meta || {};
    if (!Array.isArray(s.meta.adoptions)) s.meta.adoptions = [];
    s.meta.adoptions.push({
      at: new Date().toISOString(), from_run: oldRunId, source: info.source,
      old_hd: oldHd, old_L: oldL, new_hd: s.scheme.pile.hd, new_L: s.scheme.pile.L
    });
    saveState();
    renderSchemeTab();
    renderHeader();
    var btn = $('#btn-adopt-emb');
    if (btn) btn.disabled = true;
    toast('已采纳建议值：hd ' + fmtNum(oldHd, 2) + ' → ' + fmtNum(s.scheme.pile.hd, 2) + ' m，桩长 ' +
      fmtNum(oldL, 2) + ' → ' + fmtNum(s.scheme.pile.L, 2) + ' m；正在自动重算…', 'ok');
    try {
      await runAllFlow(true);
    } finally {
      if (btn) btn.disabled = false;
    }
    toast('已采纳建议值，旧结果保留在追溯面板（run 快照）', 'ok');
  }

  function renderCalcTab() {
    var run = currentRun();
    renderCalcStatusBar(run);
    renderPrecheckArea(run);
    renderSummaryCards(run);
    updateAdoptButton(run);
    renderResults(run);
    requestAnimationFrame(redrawDiagrams);
  }

  function renderCalcStatusBar(run) {
    var el = $('#calc-status');
    if (!el) return;
    var counts = statusCounts(run);
    if (!run) {
      el.innerHTML = '<span class="badge badge-idle">未计算</span>' +
        '<span>点击右上角「▶ 开始计算」：程序将先做参数预检，再按支护类型顺序执行确定性脚本并完成守恒与规则校验。</span>';
      return;
    }
    var dur = '';
    if (run.started_at && run.finished_at) {
      var ms = new Date(run.finished_at) - new Date(run.started_at);
      if (isFinite(ms) && ms >= 0) dur = ' · 耗时 ' + (ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(1) + ' s');
    }
    el.innerHTML = statusBadgeHtml(run.status) +
      '<span class="mono">' + esc(run.run_id || '') + '</span>' +
      '<span>· ' + esc(run.support_type_name || SUPPORT_LABEL[run.support_type] || '') + ' · 结果 <b>' + counts.results + '</b> 条 · 校验 <b>' + counts.checks + '</b> 项（通过 ' + counts.passed + ' / 警告 ' + counts.warned + ' / 不通过 ' + counts.failed + '）' + dur + '</span>' +
      '<span class="mini-note" style="margin-left:auto;">开始 ' + esc(shortTime(run.started_at)) + (run.message ? ' · ' + esc(run.message) : '') + '</span>';
  }

  function precheckItemText(it) {
    if (!it) return '';
    if (typeof it === 'string') return it;
    var parts = [];
    if (it.label) parts.push(it.label);
    if (it.field) parts.push('（' + it.field + '）');
    if (it.hint) parts.push(' — ' + it.hint);
    if (it.detail) parts.push(' — ' + it.detail);
    return parts.join('');
  }

  function renderPrecheckArea(run) {
    var el = $('#precheck-area');
    if (!el) return;
    var pre = null;
    var engineOk = JK.engine && typeof JK.engine.precheck === 'function';
    if (engineOk) {
      try { pre = JK.engine.precheck(); } catch (e) { pre = null; }
    }
    ui.precheck = pre;
    if (!pre) {
      el.innerHTML = '<div class="callout callout-warn"><span class="callout-icon">⚠</span><div>计算引擎未就绪（js/engine.js 未加载或 precheck 不可用），无法执行预检。</div></div>';
      return;
    }
    var missing = pre.missing || [];
    var warnings = pre.warnings || [];
    var errors = pre.errors || [];
    var html = '';
    if (missing.length || errors.length) {
      html += '<div class="callout callout-error"><span class="callout-icon">✗</span><div><strong>L1 输入校验未通过：缺参 ' + missing.length + ' 项' +
        (errors.length ? '，错误 ' + errors.length + ' 项' : '') + '。</strong>请先补齐后计算：<ul>' +
        missing.slice(0, 20).map(function (it) { return '<li>' + esc(precheckItemText(it)) + '</li>'; }).join('') +
        errors.slice(0, 10).map(function (it) { return '<li>' + esc(precheckItemText(it)) + '</li>'; }).join('') +
        '</ul></div></div>';
    }
    if (warnings.length) {
      html += '<div class="callout callout-warn"><span class="callout-icon">⚠</span><div><strong>预检提示 ' + warnings.length + ' 项（不阻断计算）：</strong><ul>' +
        warnings.slice(0, 30).map(function (w) { return '<li>' + esc(precheckItemText(w)) + '</li>'; }).join('') +
        '</ul></div></div>';
    }
    if (!missing.length && !errors.length && !warnings.length) {
      html += '<div class="callout callout-ok"><span class="callout-icon">✓</span><div>L1 参数预检通过：必填项齐全、层厚与计算深度一致、支护类型参数完整。</div></div>';
    }
    if (run && run.precheck) {
      var rp = run.precheck;
      html += '<p class="mini-note">上次计算时预检：缺参 ' + ((rp.missing || []).length) + ' 项、警告 ' + ((rp.warnings || []).length) + ' 项、错误 ' + ((rp.errors || []).length) + ' 项。</p>';
    }
    el.innerHTML = html;
  }

  function fallbackSummary(run) {
    function v(code) {
      var arr = (run && run.results) || [];
      for (var i = 0; i < arr.length; i++) if (arr[i].item_code === code) return arr[i].value;
      return undefined;
    }
    return {
      support_type: run.support_type_name, H: run.section && run.section.H,
      hd: v('EMB.hd') != null ? v('EMB.hd') : v('ANC.hd'),
      L: v('EMB.L') != null ? v('EMB.L') : v('ANC.L'),
      Ea: v('TY.Ea_total'), Ep: v('TY.Ep_total'),
      Mmax: v('INT.Mmax') != null ? v('INT.Mmax') : v('ANC.Mmax'),
      Vmax: v('INT.Vmax') != null ? v('INT.Vmax') : v('ANC.Vmax'),
      As: v('REB.As_actual'), Ks: v('STB.Ks'), Khe: v('STB.Khe'), Kse: v('STB.Kse'),
      Kr: v('STB.Kr'), KH: v('STB.KH'), Kty: v('STB.Kty'),
      Q: v('DEW.Q'), nWell: v('DEW.n'),
      counts: statusCounts(run)
    };
  }

  var REQUIRED_MAP = {
    Ks: 'STB.Ks_req', Khe: 'STB.Khe_req', Kse: 'STB.Kse_req',
    Kr: 'STB.Kr_req', KH: 'STB.KH_req', Kty: 'STB.Kty_req'
  };

  function renderSummaryCards(run) {
    var el = $('#result-summary');
    if (!el) return;
    if (!run) {
      el.innerHTML = '<div class="empty" style="grid-column:1/-1;"><span class="empty-icon">▤</span>计算完成后，这里显示嵌固深度、桩长、Mmax / Vmax、配筋面积与安全系数等关键指标。' +
        '<div class="empty-sub">指标卡数值全部取自结果表（run.summary），非界面推算。</div></div>';
      return;
    }
    var summary = (run.summary && Object.keys(run.summary).length) ? run.summary : fallbackSummary(run);
    var cards = [];
    // 支护类型卡
    cards.push('<div class="summary-card sc-info"><div class="sc-label">支护类型 / 基坑深度</div>' +
      '<div class="sc-value" style="font-size:16px;">' + esc(summary.support_type || SUPPORT_LABEL[run.support_type] || '—') +
      '<span class="sc-unit">H=' + fmtNum(parseNum(summary.H) || 0, 2) + ' m</span></div>' +
      '<div class="sc-code">section.support_type</div></div>');
    SUMMARY_DEFS.forEach(function (def) {
      var val = summary[def.key];
      if (val === null || val === undefined || (typeof val === 'number' && !isFinite(val))) return;
      var cls = '';
      var reqCode = REQUIRED_MAP[def.key];
      if (reqCode) {
        var req = JK.engine && typeof JK.engine.findValue === 'function' ? JK.engine.findValue(run, reqCode) : undefined;
        if (typeof req === 'number' && typeof val === 'number') {
          cls = val >= req ? ' sc-ok' : ' sc-fail';
          def = Object.assign({}, def, { label: def.label + '（限值 ' + fmtNum(req, 3) + '）', code: def.code + ' / ' + reqCode });
        }
      }
      cards.push('<div class="summary-card' + cls + '"><div class="sc-label">' + esc(def.label) + '</div>' +
        '<div class="sc-value">' + esc(fmtValue(val, def.unit, def.dec)) +
        '<span class="sc-unit">' + esc(def.unit || '') + '</span></div>' +
        '<div class="sc-code">' + esc(def.code) + '</div></div>');
    });
    var counts = statusCounts(run);
    var checkCls = counts.failed ? ' sc-fail' : (counts.warned ? ' sc-warn' : ' sc-ok');
    cards.push('<div class="summary-card' + checkCls + '"><div class="sc-label">校验结论</div>' +
      '<div class="sc-value">' + counts.passed + '/' + counts.checks + '<span class="sc-unit">项通过</span></div>' +
      '<div class="sc-code">警告 ' + counts.warned + ' · 不通过 ' + counts.failed + '</div></div>');
    el.innerHTML = cards.join('');
  }

  function resultRowHtml(r, idx) {
    var vtypeMap = { '标准值': 'vtype-std', '设计值': 'vtype-design', '构造值': 'vtype-cons' };
    var vtypeCls = vtypeMap[r.value_type] || 'vtype-mid';
    var subst = r.subst == null ? '' : String(r.subst);
    var shortSubst = subst.length > 46 ? subst.slice(0, 46) + '…' : subst;
    var expandBtn = subst.length > 46 ? '<button type="button" class="link-mini" data-expand-subst="1">展开</button>' : '';
    return '<tr class="result-row" data-trace="' + esc(r.item_code) + '">' +
      '<td class="num col-no">' + idx + '</td>' +
      '<td><span>' + esc(r.item_name || r.item_code) + '</span><span class="item-code">' + esc(r.item_code) + '</span></td>' +
      '<td class="value-cell">' + esc(fmtValue(r.value, r.unit)) + '</td>' +
      '<td>' + esc(r.unit || '') + '</td>' +
      '<td><span class="vtype ' + vtypeCls + '">' + esc(r.value_type || '中间量') + '</span></td>' +
      '<td>' + (r.formula_code ? '<span class="formula-code">' + esc(r.formula_code) + '</span>' : '—') + '</td>' +
      '<td class="subst-cell">' + (subst
        ? ('<div class="subst-preview">' + esc(shortSubst) + '</div><div class="subst-full">' + esc(subst) + '</div>' + expandBtn)
        : '—') + '</td>' +
      '<td><button type="button" class="link-mini row-trace-btn" data-trace="' + esc(r.item_code) + '">追溯</button></td>' +
      '</tr>';
  }

  function moduleBlockHtml(moduleKey, items, run) {
    var meta = MODULE_META[moduleKey] || { name: moduleKey, script: (items[0] && items[0].script_id) || '' };
    var script = (items[0] && items[0].script_id) || meta.script || '';
    var warns = ((run && run.warnings) || []).filter(function (w) {
      return typeof w === 'string' && (w.indexOf(moduleKey + '：') === 0 || w.indexOf(moduleKey + ':') === 0);
    });
    var warnHtml = warns.length ? '<ul class="module-warns">' + warns.map(function (w) {
      return '<li>⚠ ' + esc(w.replace(/^[A-Z]+[：:]/, '')) + '</li>';
    }).join('') + '</ul>' : '';
    var rows = items.map(function (r, i) { return resultRowHtml(r, i + 1); }).join('');
    return '<details class="module-block" open><summary>' +
      '<span class="module-title">' + esc(meta.name) + '</span>' +
      '<span class="module-script">' + esc(script) + ' · ' + esc(moduleKey) + '</span>' +
      '<span class="module-count">' + items.length + ' 条结果</span></summary>' +
      '<div class="module-body">' + warnHtml +
      '<div class="table-scroll"><table class="table result-table"><thead><tr>' +
      '<th style="width:38px;">#</th><th>指标</th><th style="width:112px;">数值</th><th style="width:72px;">单位</th>' +
      '<th style="width:76px;">类型</th><th style="width:88px;">公式号</th><th>代入式</th><th style="width:52px;"></th>' +
      '</tr></thead><tbody>' + rows + '</tbody></table></div></div></details>';
  }

  function groupRunResults(run) {
    var results = (run && run.results) || [];
    var groups = {};
    results.forEach(function (r) {
      var mod = r.module || String(r.item_code || '').split('.')[0] || 'OTHER';
      if (!groups[mod]) groups[mod] = [];
      groups[mod].push(r);
    });
    var order = MODULE_ORDER.filter(function (m) { return groups[m]; });
    Object.keys(groups).forEach(function (m) { if (order.indexOf(m) < 0) order.push(m); });
    return order.map(function (m) { return { module: m, items: groups[m] }; });
  }

  function autoTableHtml(arr) {
    if (!Array.isArray(arr) || !arr.length) return '<p class="mini-note">（无数据）</p>';
    var keys = [];
    arr.slice(0, 30).forEach(function (o) {
      if (o && typeof o === 'object') Object.keys(o).forEach(function (k) { if (keys.indexOf(k) < 0) keys.push(k); });
    });
    if (!keys.length) return '<div class="trace-json">' + esc(JSON.stringify(arr)) + '</div>';
    var head = keys.map(function (k) { return '<th>' + esc(TABLE_KEY_LABEL[k] || k) + '</th>'; }).join('');
    var rows = arr.map(function (o) {
      return '<tr>' + keys.map(function (k) {
        var v = o ? o[k] : '';
        var txt;
        if (typeof v === 'number') txt = fmtNum(v, Math.abs(v) >= 100 ? 2 : 3);
        else if (v === true) txt = '✓';
        else if (v === false) txt = '✗';
        else txt = fmtValue(v, '');
        var isNum = typeof v === 'number';
        return '<td' + (isNum ? ' class="num"' : '') + '>' + esc(txt) + '</td>';
      }).join('') + '</tr>';
    }).join('');
    return '<div class="table-scroll"><table class="table"><thead><tr>' + head + '</tr></thead><tbody>' + rows + '</tbody></table></div>';
  }

  function tablesHtml(run) {
    var tables = (run && run.tables) || {};
    var mods = Object.keys(tables);
    if (!mods.length) return '';
    return mods.map(function (mod) {
      var t = tables[mod];
      if (!t || typeof t !== 'object') return '';
      var meta = MODULE_META[mod] || { name: mod };
      var inner = '';
      if (Array.isArray(t)) {
        inner += autoTableHtml(t);
      } else {
        Object.keys(t).forEach(function (k) {
          var v = t[k];
          if (Array.isArray(v)) {
            inner += '<div class="field-group-title" style="margin-top:12px;">' + esc(TABLE_KEY_LABEL[k] || ('表 ' + k)) + '</div>' + autoTableHtml(v);
          } else if (v && typeof v === 'object') {
            inner += '<div class="field-group-title" style="margin-top:12px;">' + esc(k) + '</div>' + autoTableHtml([v]);
          } else if (v !== null && v !== undefined) {
            inner += '<div class="kv-row"><span class="k">' + esc(k) + '</span><span class="v">' + esc(fmtValue(v, '')) + '</span></div>';
          }
        });
      }
      if (!inner) return '';
      return cardHtml(meta.name + ' · 过程表', esc(mod) + '.tables', inner);
    }).join('');
  }

  function diagramsHtml(run) {
    var d = (run && run.diagrams) || {};
    var html = '';
    if (Array.isArray(d.INT) && d.INT.length) {
      html += cardHtml('桩身内力图（M / V 沿深度分布）', 'INT.diagram',
        '<div class="diagram-card"><canvas class="diagram-canvas" data-diagram="INT"></canvas>' +
        '<div class="diagram-note">横轴：内力值；纵轴：深度 z（m，自地表向下）。蓝色为弯矩 M（kN·m），橙色为剪力 V（kN）。数据来自脚本输出 INT.diagram。</div></div>');
    }
    return html;
  }

  function renderResults(run) {
    var el = $('#calc-results');
    if (!el) return;
    if (!run) {
      el.innerHTML = '<div class="empty"><span class="empty-icon">▦</span>尚无计算结果。' +
        '<div class="empty-sub">完成「① 工程与参数」「② 支护方案」后点击「▶ 开始计算」，结果将按模块分组显示（指标 / 数值 / 单位 / 公式号 / 代入式）。</div></div>';
      return;
    }
    var html = '';
    html += adoptionNoteHtml(run);
    if (run.status === 'manual') {
      html += '<div class="callout callout-error"><span class="callout-icon">⚠</span><div><strong>存在阻断级校验不通过，已转人工（灰·升级）。</strong>' +
        ' 这是校验引擎的正常结论，界面不做隐藏。请在「④ 校验与追溯」查看规则表中标红的规则项与追溯面板；' +
        '若为教材算例的预期差异，见「⑥ 计算书 / 算例回归」说明。</div></div>';
    }
    if (run.errors && run.errors.length) {
      html += '<div class="callout callout-error"><span class="callout-icon">✗</span><div><strong>模块执行失败：</strong><ul>' +
        run.errors.map(function (e) { return '<li>' + esc((e.module || '') + '：' + (e.detail || '')) + '</li>'; }).join('') +
        '</ul></div></div>';
    }
    if (run.message) {
      var msgCls = run.status === 'failed' ? 'callout-error' : (run.status === 'manual' ? 'callout-warn' : 'callout-ok');
      var msgIcon = run.status === 'failed' ? '✗' : (run.status === 'manual' ? '⚠' : '✓');
      html += '<div class="callout ' + msgCls + '"><span class="callout-icon">' + msgIcon + '</span><div>' + esc(run.message) + '</div></div>';
    }
    var groups = groupRunResults(run);
    if (!groups.length) {
      html += '<div class="empty"><span class="empty-icon">▦</span>本次运行没有结果。请查看上方错误提示或参数预检。</div>';
    }
    groups.forEach(function (g) { html += moduleBlockHtml(g.module, g.items, run); });
    html += tablesHtml(run);
    html += diagramsHtml(run);
    el.innerHTML = html;
  }

  /* ---------------- 内力图（canvas 手绘，无第三方库） ---------------- */
  function redrawDiagrams() {
    var run = currentRun();
    var d = (run && run.diagrams) || {};
    $$('canvas[data-diagram]').forEach(function (cv) {
      var key = cv.getAttribute('data-diagram');
      var pts = d[key];
      if (!Array.isArray(pts) || !pts.length) return;
      drawDiagram(cv, pts);
    });
  }

  function drawDiagram(canvas, pts) {
    var rect = canvas.getBoundingClientRect();
    var W = Math.max(rect.width || 640, 360);
    var H = 240;
    var dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    canvas.style.height = H + 'px';
    var ctx = canvas.getContext && canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    var pad = { l: 34, r: 12, t: 16, b: 30 };
    var plotW = W - pad.l - pad.r;
    var plotH = H - pad.t - pad.b;
    var gap = 30;
    var panelW = (plotW - gap) / 2;
    var zMax = 0;
    pts.forEach(function (p) { var z = Math.abs(Number(p.z) || 0); if (z > zMax) zMax = z; });
    if (zMax <= 0) zMax = 1;

    function py(z) { return pad.t + (Math.abs(z) / zMax) * plotH; }

    function drawPanel(x0, key, color, title, unit) {
      var mn = 0, mx = 0;
      pts.forEach(function (p) {
        var v = Number(p[key]) || 0;
        if (v < mn) mn = v;
        if (v > mx) mx = v;
      });
      if (mx - mn < 1e-9) { mx = mn + 1; }
      function px(v) { return x0 + ((v - mn) / (mx - mn)) * panelW; }
      // 深度网格
      ctx.strokeStyle = '#eef2f7';
      ctx.lineWidth = 1;
      for (var i = 0; i <= 4; i++) {
        var z = (zMax / 4) * i;
        ctx.beginPath();
        ctx.moveTo(x0, py(z));
        ctx.lineTo(x0 + panelW, py(z));
        ctx.stroke();
      }
      // 零线
      ctx.strokeStyle = '#b9c6d4';
      ctx.beginPath();
      ctx.moveTo(px(0), pad.t);
      ctx.lineTo(px(0), pad.t + plotH);
      ctx.stroke();
      // 曲线填充
      ctx.beginPath();
      ctx.moveTo(px(0), py(0));
      pts.forEach(function (p) { ctx.lineTo(px(Number(p[key]) || 0), py(Number(p.z) || 0)); });
      ctx.lineTo(px(0), py(zMax));
      ctx.closePath();
      ctx.fillStyle = color.fill;
      ctx.fill();
      // 曲线
      ctx.beginPath();
      pts.forEach(function (p, i) {
        var X = px(Number(p[key]) || 0), Y = py(Number(p.z) || 0);
        if (i === 0) ctx.moveTo(X, Y); else ctx.lineTo(X, Y);
      });
      ctx.strokeStyle = color.stroke;
      ctx.lineWidth = 1.6;
      ctx.stroke();
      // 标题
      ctx.fillStyle = '#2a5478';
      ctx.font = '11px "Microsoft YaHei", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(title + '（' + unit + '）', x0 + panelW / 2, 11);
      // 轴刻度
      ctx.fillStyle = '#8a9aa8';
      ctx.font = '9px Consolas, monospace';
      ctx.textAlign = 'center';
      ctx.fillText(fmtNum(mx, Math.abs(mx) >= 100 ? 0 : 2), x0 + panelW, pad.t + plotH + 14);
      ctx.fillText(fmtNum(mn, Math.abs(mn) >= 100 ? 0 : 2), x0, pad.t + plotH + 14);
      ctx.textAlign = 'right';
      if (unit.indexOf('kN·m') >= 0) { /* 左图不显示深度刻度 */ }
    }

    ctx.fillStyle = '#8a9aa8';
    ctx.font = '10px "Microsoft YaHei", sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText('z=0', pad.l - 4, pad.t + 4);
    ctx.fillText('z=' + fmtNum(zMax, 1) + 'm', pad.l - 4, pad.t + plotH);

    drawPanel(pad.l, 'moment', { stroke: '#2b6cb0', fill: 'rgba(43,108,176,.10)' }, '弯矩 M', 'kN·m');
    drawPanel(pad.l + panelW + gap, 'shear', { stroke: '#b7791f', fill: 'rgba(183,121,31,.10)' }, '剪力 V', 'kN');
  }

  /* =================================================================
   * 六、渲染：④ 校验与追溯
   * ================================================================= */

  function checkTypeOf(c) {
    if (!c) return '其他';
    if (c.check_type) return c.check_type;
    var id = c.rule_id || c.rule || '';
    if (/^CONS/i.test(id)) return '守恒断言';
    if (/^XCHK/i.test(id)) return '独立路径';
    if (/^R-/i.test(id)) return '规则校验';
    return '其他';
  }

  function checksByType(run, type) {
    return ((run && run.checks) || []).filter(function (c) { return checkTypeOf(c) === type; });
  }

  function layerStatusCard(code, title, cls, statusText, detail) {
    return '<div class="layer-card ' + cls + '"><div class="lc-code">' + esc(code) + '</div>' +
      '<div class="lc-title">' + esc(title) + '</div>' +
      '<div class="lc-status">' + esc(statusText) + '</div>' +
      '<div class="lc-detail">' + detail + '</div></div>';
  }

  function renderLayerStatus() {
    var el = $('#layer-status');
    if (!el) return;
    var run = currentRun();
    var pre = (run && run.precheck) || ui.precheck || null;
    var cons = checksByType(run, '守恒断言');
    var rules = checksByType(run, '规则校验');
    var indep = checksByType(run, '独立路径');
    var votes = (run && run.aiVotes) || [];
    var cards = [];

    // L1
    if (!pre) {
      cards.push(layerStatusCard('L1', '输入校验', 'lc-idle', '未预检', '打开③计算页或点击开始计算时自动执行。'));
    } else {
      var m = (pre.missing || []).length, w = (pre.warnings || []).length, e = (pre.errors || []).length;
      var l1Cls = (m || e) ? 'lc-fail' : (w ? 'lc-warn' : 'lc-pass');
      cards.push(layerStatusCard('L1', '输入校验', l1Cls, (m || e) ? '不通过' : (w ? '有提示' : '通过'),
        '缺参 ' + m + ' · 警告 ' + w + (e ? ' · 错误 ' + e : '')));
    }
    // L2
    if (!run) cards.push(layerStatusCard('L2', '脚本自检', 'lc-idle', '未执行', '计算后显示守恒断言结果。'));
    else {
      var cFail = cons.filter(function (c) { return c.conclusion === '不通过'; }).length;
      var cPass = cons.filter(function (c) { return c.conclusion === '通过'; }).length;
      cards.push(layerStatusCard('L2', '脚本自检', cFail ? 'lc-fail' : 'lc-pass', cFail ? '不通过' : '通过',
        '守恒断言 ' + cPass + ' 通过' + (cFail ? ' / ' + cFail + ' 失败' : '')));
    }
    // L3
    if (!run) cards.push(layerStatusCard('L3', '合规校验', 'lc-idle', '未执行', '计算后由 22 条规则引擎判定。'));
    else if (!rules.length) cards.push(layerStatusCard('L3', '合规校验', 'lc-idle', '未执行', '本次运行未生成规则校验记录（计算中断 / 失败），请先排查失败模块。'));
    else {
      var rFail = rules.filter(function (c) { return c.conclusion === '不通过' || c.conclusion === '打回'; }).length;
      var rPass = rules.filter(function (c) { return c.conclusion === '通过'; }).length;
      cards.push(layerStatusCard('L3', '合规校验', rFail ? 'lc-fail' : 'lc-pass', rFail ? '有不合规项' : '通过',
        '规则 ' + rules.length + ' 条：通过 ' + rPass + ' · 不通过 ' + rFail));
    }
    // L4
    if (!indep.length) cards.push(layerStatusCard('L4', '独立路径', 'lc-idle', '未执行', '第二算法 / 教材算例对照由后续版本接入。'));
    else {
      var iFail = indep.filter(function (c) { return c.conclusion === '不通过'; }).length;
      cards.push(layerStatusCard('L4', '独立路径', iFail ? 'lc-fail' : 'lc-pass', iFail ? '不一致' : '通过',
        '跨模块一致性 ' + indep.length + ' 项' + (iFail ? '，' + iFail + ' 项不一致' : '')));
    }
    // L5
    if (!votes.length) cards.push(layerStatusCard('L5', 'AI 复核', 'lc-idle', '未执行', '需联网 + API Key；经「⑤ AI 助手 / 复核本节点」触发。'));
    else {
      var bad = votes.filter(function (v) {
        var t = String(v.verdict || v.conclusion || v.result || '');
        return /不合理|不通过|fail|reject/i.test(t);
      }).length;
      cards.push(layerStatusCard('L5', 'AI 复核', bad ? 'lc-warn' : 'lc-pass', bad ? '存在异议' : '通过',
        '复核投票 ' + votes.length + ' 条' + (bad ? '，' + bad + ' 条异议' : '')));
    }
    // L6
    var l6Cls = run && run.status === 'manual' ? 'lc-warn' : 'lc-idle';
    cards.push(layerStatusCard('L6', '人工确认', l6Cls, run && run.status === 'manual' ? '待人工介入' : '待确认',
      '5 个关键节点：输入参数 / 嵌固深度 / 桩身配筋 / 稳定性结论 / 降水方案。'));
    el.innerHTML = cards.join('');
  }

  function renderConsTable() {
    var el = $('#cons-check-table');
    if (!el) return;
    var run = currentRun();
    if (!run) {
      el.innerHTML = '<div class="empty"><span class="empty-icon">⚖</span>计算完成后显示守恒断言与独立路径校验记录（CONS / XCHK）。</div>';
      return;
    }
    var checks = ((run.checks) || []).filter(function (c) {
      var t = checkTypeOf(c);
      return t === '守恒断言' || t === '独立路径';
    });
    if (!checks.length) {
      el.innerHTML = '<div class="empty"><span class="empty-icon">⚖</span>本次运行没有守恒断言记录。</div>';
      return;
    }
    var rows = checks.map(function (c) {
      return '<tr><td><span class="tag">' + esc(checkTypeOf(c)) + '</span></td>' +
        '<td class="mono">' + esc(c.rule_id || c.rule || '—') + '</td>' +
        '<td>' + esc(c.module || '—') + '</td>' +
        '<td class="concl-cell">' + concludeBadge(c.conclusion) + '</td>' +
        '<td class="basis-cell">' + esc(c.basis || c.detail || '') + '</td>' +
        '<td class="advice-cell">' + esc(c.advice || '—') + '</td></tr>';
    }).join('');
    el.innerHTML = '<div class="table-scroll"><table class="table check-table"><thead><tr>' +
      '<th style="width:86px;">类型</th><th style="width:96px;">断言编号</th><th style="width:70px;">模块</th>' +
      '<th style="width:76px;">结论</th><th>说明</th><th>处理建议</th>' +
      '</tr></thead><tbody>' + rows + '</tbody></table></div>';
  }

  function mergedRules(run) {
    var defs = (JK.rules && Array.isArray(JK.rules.RULES)) ? JK.rules.RULES : RULE_FALLBACK;
    var ruleChecks = checksByType(run, '规则校验');
    var byId = {};
    ruleChecks.forEach(function (c) {
      var id = c.rule_id || c.rule;
      if (id) byId[id] = c;
    });
    var out = defs.map(function (d) {
      var c = byId[d.id] || null;
      return {
        id: d.id, module: d.module, name: d.name, level: d.level, basis: d.basis,
        check: c, conclusion: c ? c.conclusion : '未执行',
        detail: c ? (c.basis || c.detail || '') : '待计算后由规则引擎判定',
        advice: c && c.advice ? c.advice : (RULE_LEVEL_ADVICE[d.level] || '')
      };
    });
    // 规则引擎返回但定义表没有的规则（向前兼容）
    ruleChecks.forEach(function (c) {
      var id = c.rule_id || c.rule;
      if (!out.some(function (o) { return o.id === id; })) {
        out.push({
          id: id, module: c.module || '—', name: c.name || id, level: c.severity || '—',
          basis: c.basis || '', check: c, conclusion: c.conclusion,
          detail: c.basis || '', advice: c.advice || ''
        });
      }
    });
    return out;
  }

  function renderRuleTable() {
    var el = $('#rule-table');
    if (!el) return;
    var run = currentRun();
    var all = mergedRules(run);
    var filter = ui.ruleFilter || 'all';
    var rowsData = all.filter(function (r) {
      if (filter === 'fail') return r.conclusion === '不通过' || r.conclusion === '打回';
      if (filter === 'pass') return r.conclusion === '通过';
      if (filter === 'pending') return r.conclusion === '未执行';
      return true;
    });
    if (!rowsData.length) {
      el.innerHTML = '<div class="empty"><span class="empty-icon">☑</span>没有符合筛选条件的规则记录。</div>';
      return;
    }
    var pass = all.filter(function (r) { return r.conclusion === '通过'; }).length;
    var fail = all.filter(function (r) { return r.conclusion === '不通过' || r.conclusion === '打回'; }).length;
    var levelCls = { '阻断': 'level-block', '打回': 'level-back', '提示': 'level-hint' };
    var rows = rowsData.map(function (r) {
      var rowCls = (r.conclusion === '不通过' || r.conclusion === '打回') ? ' class="row-fail"' : '';
      return '<tr' + rowCls + '><td class="mono">' + esc(r.id) + '</td>' +
        '<td>' + esc(r.module || '—') + '</td>' +
        '<td>' + esc(r.name) + '</td>' +
        '<td class="basis-cell">' + esc(r.basis || '—') + '</td>' +
        '<td><span class="rule-level ' + (levelCls[r.level] || 'level-hint') + '">' + esc(r.level || '—') + '</span></td>' +
        '<td class="concl-cell">' + concludeBadge(r.conclusion) + '</td>' +
        '<td class="advice-cell">' + esc(r.detail || '') + (r.advice ? '<br><span class="muted">建议：' + esc(r.advice) + '</span>' : '') + '</td></tr>';
    }).join('');
    var headCls = (run && fail > 0) ? 'callout-error' : 'callout-info';
    var headIcon = (run && fail > 0) ? '⚠' : 'ⓘ';
    var ruleCheckCount = run ? checksByType(run, '规则校验').length : 0;
    var headText;
    if (!run) headText = '尚未计算：下表为规则定义（22 条）。点击「开始计算」后由规则引擎逐条判定。';
    else if (!ruleCheckCount) headText = '本次运行未生成规则校验记录（计算中断 / 失败），下表为 22 条规则定义；请先排查失败模块后重算。';
    else headText = '本次运行规则记录：共 ' + all.length + ' 条，通过 ' + pass + '，不通过 / 打回 ' + fail + '。' +
      (fail > 0 ? ' <b>存在阻断级校验不通过，已转人工（灰·升级）；标红行需人工确认或调整参数后重算。</b>' : '');
    el.innerHTML = '<div class="callout ' + headCls + '" style="margin-top:0;"><span class="callout-icon">' + headIcon + '</span><div>' +
      headText + '</div></div><div class="table-scroll"><table class="table check-table"><thead><tr>' +
      '<th style="width:84px;">编号</th><th style="width:58px;">模块</th><th>检查项</th><th>判定依据</th>' +
      '<th style="width:58px;">级别</th><th style="width:76px;">结论</th><th>说明 / 建议</th>' +
      '</tr></thead><tbody>' + rows + '</tbody></table></div>';
  }

  function formulaGet(code) {
    if (!code) return null;
    var F = JK.data && JK.data.formulas;
    if (!F) return null;
    try {
      if (typeof F.get === 'function') { var r = F.get(code); if (r) return r; }
      if (F.byCode && F.byCode[code]) return F.byCode[code];
      if (Array.isArray(F.list)) {
        for (var i = 0; i < F.list.length; i++) if (F.list[i].code === code || F.list[i].id === code) return F.list[i];
      }
      if (Array.isArray(F)) {
        for (var j = 0; j < F.length; j++) if (F[j].code === code || F[j].id === code) return F[j];
      }
    } catch (e) { /* 公式库异常不阻断界面 */ }
    return null;
  }

  function findResultByCode(run, code) {
    var arr = (run && run.results) || [];
    for (var i = 0; i < arr.length; i++) if (arr[i].item_code === code) return arr[i];
    return null;
  }

  function traceForResult(run, result) {
    var tr = (run && run.trace) || [];
    var matched = tr.filter(function (t) { return t && t.module === result.module; });
    return matched.length ? matched[matched.length - 1] : null;
  }

  function traceStepHtml(idx, title, cls, bodyHtml) {
    return '<li class="trace-step ' + cls + '"><div class="trace-idx">' + idx + '</div>' +
      '<div class="trace-step-title">' + esc(title) + '</div>' + bodyHtml + '</li>';
  }

  function renderTrace() {
    var el = $('#trace-panel');
    if (!el) return;
    var run = currentRun();
    if (!run || !(run.results || []).length) {
      el.innerHTML = '<div class="empty"><span class="empty-icon">⛓</span>计算完成后，在「③ 计算与结果」点击任意结果行，即可在此查看五级追溯。' +
        '<div class="empty-sub">追溯链：结果 → 公式卡 → 脚本版本 → 参数快照 → 输入来源，并附核验记录。</div></div>';
      return;
    }
    var groups = groupRunResults(run);
    var allCodes = [];
    groups.forEach(function (g) { g.items.forEach(function (r) { allCodes.push(r.item_code); }); });
    if (!ui.traceCode || allCodes.indexOf(ui.traceCode) < 0) ui.traceCode = allCodes[0];
    var result = findResultByCode(run, ui.traceCode);
    var selectHtml = '<select id="trace-select" class="select-sm" style="min-width:280px;">' +
      groups.map(function (g) {
        var meta = MODULE_META[g.module] || { name: g.module };
        return '<optgroup label="' + esc(meta.name + '（' + g.module + '）') + '">' +
          g.items.map(function (r) {
            return '<option value="' + esc(r.item_code) + '"' + (r.item_code === ui.traceCode ? ' selected' : '') + '>' +
              esc(r.item_code + ' · ' + (r.item_name || '')) + '</option>';
          }).join('') + '</optgroup>';
      }).join('') + '</select>';
    var toolbar = '<div class="trace-toolbar"><label class="mini-note">选择结果</label>' + selectHtml +
      '<span class="mini-note">共 ' + allCodes.length + ' 条结果；也可在③结果表直接点击行。</span></div>';
    if (!result) {
      el.innerHTML = toolbar + '<div class="trace-hint">未找到该结果。</div>';
      return;
    }
    // ① 结果
    var step1 = '<div class="trace-card"><dl class="trace-kv">' +
      '<dt>结果编号</dt><dd class="mono">' + esc(result.result_id || '—') + '</dd>' +
      '<dt>指标编码</dt><dd class="mono">' + esc(result.item_code) + '</dd>' +
      '<dt>指标名称</dt><dd>' + esc(result.item_name || '') + '</dd>' +
      '<dt>数值</dt><dd><b>' + esc(fmtValue(result.value, result.unit)) + '</b> ' + esc(result.unit || '') + '</dd>' +
      '<dt>值类型</dt><dd>' + esc(result.value_type || '中间量') + '</dd>' +
      '<dt>模块</dt><dd>' + esc((MODULE_META[result.module] || {}).name || result.module || '—') + '（' + esc(result.module || '') + '）</dd>' +
      '<dt>核验状态</dt><dd>' + verifyBadge(result.verify_status) + '</dd>' +
      '</dl></div>';
    // ② 公式卡
    var f = formulaGet(result.formula_code);
    var step2;
    if (f) {
      step2 = '<div class="trace-card"><dl class="trace-kv">' +
        '<dt>公式编号</dt><dd class="mono">' + esc(f.code || result.formula_code) + '</dd>' +
        '<dt>公式名称</dt><dd>' + esc(f.name || '—') + '</dd>' +
        '<dt>表达式</dt><dd><div class="trace-formula">' + esc(f.expr || '—') + '</div></dd>' +
        '<dt>单位</dt><dd>' + esc(f.unit || '—') + '</dd>' +
        '<dt>出处</dt><dd>' + esc(f.norm || '—') + ' · ' + esc(f.page || '—') + '</dd>' +
        '<dt>归属脚本</dt><dd class="mono">' + esc(f.script || result.script_id || '—') + '</dd>' +
        (Array.isArray(f.vars) && f.vars.length ? '<dt>变量说明</dt><dd>' + esc(f.vars.join('；')) + '</dd>' : '') +
        '</dl></div>';
    } else {
      step2 = '<div class="trace-card"><span class="muted">公式卡未收录' +
        (result.formula_code ? '（formula_code=' + esc(result.formula_code) + '，请核对 js/data/formulas.js）' : '') + '</span></div>';
    }
    // ③ 脚本版本
    var tr = traceForResult(run, result);
    var step3;
    if (tr) {
      var digest = tr.input_digest || {};
      step3 = '<div class="trace-card"><dl class="trace-kv">' +
        '<dt>脚本编号</dt><dd class="mono">' + esc(tr.script_id || result.script_id || '—') + '</dd>' +
        '<dt>脚本版本</dt><dd class="mono">' + esc(tr.script_version || result.script_version || '—') + '</dd>' +
        '<dt>执行序号</dt><dd class="mono">' + esc(result.exec_seq || '—') + '</dd>' +
        '<dt>执行状态</dt><dd>' + esc(tr.status || '—') + ' · 耗时 ' + esc(tr.duration_ms != null ? tr.duration_ms + ' ms' : '—') +
        ' · 输出 ' + esc(tr.output_count != null ? tr.output_count : '—') + ' 条</dd>' +
        '<dt>输入摘要</dt><dd class="mono">H=' + esc(digest.H) + '，q=' + esc(digest.q) + '，水位=[' +
        esc(JSON.stringify(digest.water || [])) + ']，土层 ' + esc(digest.layers) + ' 层，hd=' + esc(digest.hd) + '</dd>' +
        '<dt>执行时间</dt><dd>' + esc(shortTime(tr.started_at)) + '</dd>' +
        (tr.error ? '<dt>错误</dt><dd style="color:#c53030;">' + esc(JSON.stringify(tr.error)) + '</dd>' : '') +
        '</dl></div>';
    } else {
      step3 = '<div class="trace-card"><dl class="trace-kv">' +
        '<dt>脚本编号</dt><dd class="mono">' + esc(result.script_id || '—') + '</dd>' +
        '<dt>脚本版本</dt><dd class="mono">' + esc(result.script_version || '—') + '</dd>' +
        '<dt>执行序号</dt><dd class="mono">' + esc(result.exec_seq || '—') + '</dd>' +
        '</dl><p class="mini-note">运行 trace 中未找到该模块记录（可能由问答模式或旧版本运行产生）。</p></div>';
    }
    // ④ 参数快照
    var snap = run.snapshot || null;
    var step4;
    if (snap) {
      var layers = snap.layers || [];
      var layerRows = layers.map(function (L) {
        return '<tr><td class="num">' + esc(L.no) + '</td><td>' + esc(L.name) + '</td><td class="num">' + fmtNum(L.thickness, 2) +
          '</td><td class="num">' + fmtNum(L.gamma, 2) + '</td><td class="num">' + fmtNum(L.gamma_sat, 2) +
          '</td><td class="num">' + fmtNum(L.gamma_sub, 2) + '</td><td class="num">' + fmtNum(L.c, 1) +
          '</td><td class="num">' + fmtNum(L.phi, 0) + '</td><td>' + esc(L.water_mode === 'fen' ? '分算' : '合算') + '</td></tr>';
      }).join('');
      step4 = '<div class="trace-card"><dl class="trace-kv">' +
        '<dt>快照时间</dt><dd>' + esc(shortTime(snap.at)) + '</dd>' +
        '<dt>工程名称</dt><dd>' + esc((snap.project || {}).name || '—') + '</dd>' +
        '<dt>安全等级 / γ0</dt><dd>' + esc((snap.project || {}).safety_level || '—') + ' 级 · ' + esc((snap.project || {}).gamma0) + '</dd>' +
        '<dt>断面</dt><dd>H=' + esc((snap.section || {}).H) + ' m · 断面 ' + esc((snap.section || {}).code || '—') +
        ' · 支护 ' + esc(SUPPORT_LABEL[(snap.section || {}).support_type] || (snap.section || {}).support_type || '—') + '</dd>' +
        '<dt>超载</dt><dd>q=' + esc((snap.load || {}).q) + ' kPa（' + esc((snap.load || {}).type) + '）</dd>' +
        '<dt>地下水</dt><dd>坑外 ' + esc((snap.water || {}).out) + ' m · 坑内 ' + esc((snap.water || {}).in) + ' m · k=' + esc((snap.water || {}).k) + ' m/d</dd>' +
        '</dl>' +
        '<div class="field-group-title" style="margin-top:10px;">土层快照</div>' +
        '<div class="table-scroll"><table class="table"><thead><tr><th>层号</th><th>名称</th><th>层厚</th><th>γ</th><th>γsat</th><th>γ′</th><th>c</th><th>φ</th><th>水土</th></tr></thead><tbody>' +
        layerRows + '</tbody></table></div>' +
        '<details style="margin-top:8px;"><summary class="link-mini" style="cursor:pointer;">查看原始快照 JSON</summary>' +
        '<div class="trace-json">' + esc(JSON.stringify(snap, null, 2)) + '</div></details>' +
        '</div>';
    } else {
      step4 = '<div class="trace-card"><span class="muted">本次运行未保存参数快照（run.snapshot 为空）。</span></div>';
    }
    // ⑤ 来源
    var projectName = (snap && snap.project && snap.project.name) || '';
    var sourceText = '用户录入（本机项目库 localStorage）';
    if (/教材|示例|例\s*[123]/.test(projectName)) sourceText = '示例工程（教材算例数据，js/data/examples.js）';
    var related = ((run.checks) || []).filter(function (c) {
      return c.item_code === result.item_code || (!c.item_code && c.module === result.module);
    });
    var relatedHtml = related.length ? '<div class="field-group-title" style="margin-top:10px;">核验记录（' + related.length + ' 项）</div>' +
      '<div class="table-scroll"><table class="table check-table"><thead><tr><th style="width:96px;">编号</th><th style="width:80px;">类型</th><th style="width:72px;">结论</th><th>说明</th></tr></thead><tbody>' +
      related.map(function (c) {
        return '<tr><td class="mono">' + esc(c.rule_id || c.check_id || '—') + '</td><td>' + esc(checkTypeOf(c)) +
          '</td><td>' + concludeBadge(c.conclusion) + '</td><td>' + esc(c.basis || '') + '</td></tr>';
      }).join('') + '</tbody></table></div>' : '<p class="mini-note">尚无针对该结果的核验记录。</p>';
    var adoptions = (((getState().meta || {}).adoptions) || []).slice(-3).reverse();
    var adoptHtml = adoptions.length ? '<div class="field-group-title" style="margin-top:10px;">参数采纳记录（保留旧值版本）</div>' +
      '<div class="table-scroll"><table class="table check-table"><thead><tr><th style="width:120px;">时间</th><th style="width:70px;">来源</th>' +
      '<th>旧 hd / 桩长（m）</th><th>新 hd / 桩长（m）</th><th style="width:170px;">原运行编号</th></tr></thead><tbody>' +
      adoptions.map(function (a) {
        return '<tr><td>' + esc(shortTime(a.at)) + '</td><td>' + esc(a.source || '—') + '</td>' +
          '<td class="mono">' + esc(fmtNum(parseNum(a.old_hd), 2)) + ' / ' + esc(fmtNum(parseNum(a.old_L), 2)) + '</td>' +
          '<td class="mono">' + esc(fmtNum(parseNum(a.new_hd), 2)) + ' / ' + esc(fmtNum(parseNum(a.new_L), 2)) + '</td>' +
          '<td class="mono">' + esc(a.from_run || '—') + '</td></tr>';
      }).join('') + '</tbody></table></div>' : '';
    var step5 = '<div class="trace-card"><dl class="trace-kv">' +
      '<dt>输入来源</dt><dd>' + esc(sourceText) + '</dd>' +
      '<dt>运行编号</dt><dd class="mono">' + esc(run.run_id || '—') + '</dd>' +
      '<dt>程序 / 引擎版本</dt><dd class="mono">' + esc((run.versions || {}).app || APP_VERSION) + ' / ' + esc((run.versions || {}).engine || '—') + '</dd>' +
      '<dt>知识库版本</dt><dd class="mono">' + esc((run.versions || {}).knowledge || '—') + '</dd>' +
      '<dt>快照编号</dt><dd class="mono">' + esc((snap && snap.at) || '—') + '</dd>' +
      '</dl>' + relatedHtml + adoptHtml + '</div>';
    el.innerHTML = toolbar + '<ol class="trace-steps">' +
      traceStepHtml('①', '结果（calc_result）', 'lv-done', step1) +
      traceStepHtml('②', '公式卡（knowledge）', f ? 'lv-done' : 'lv-miss', step2) +
      traceStepHtml('③', '脚本版本（calc_trace）', tr ? 'lv-done' : 'lv-miss', step3) +
      traceStepHtml('④', '参数快照（snapshot）', snap ? 'lv-done' : 'lv-miss', step4) +
      traceStepHtml('⑤', '输入来源（source）', 'lv-done', step5) +
      '</ol>';
  }

  function renderAiVotes() {
    var el = $('#ai-votes');
    if (!el) return;
    var run = currentRun();
    var votes = (run && run.aiVotes) || [];
    if (!votes.length) {
      el.innerHTML = '<div class="empty"><span class="empty-icon">🤖</span>暂无 AI 三次复核记录。' +
        '<div class="empty-sub">该步骤需联网并在「⑤ AI 助手」配置 API Key 后，点击「复核本节点」触发；未执行不影响确定性计算与规则校验。</div></div>';
      return;
    }
    function pick(obj, keys, dft) {
      for (var i = 0; i < keys.length; i++) {
        if (obj && obj[keys[i]] !== undefined && obj[keys[i]] !== null && obj[keys[i]] !== '') return obj[keys[i]];
      }
      return dft;
    }
    var rows = votes.map(function (v, i) {
      var round = pick(v, ['round', 'index', 'no', 'vote_no'], i + 1);
      var model = pick(v, ['model', 'model_id', 'ai_model'], '—');
      var verdict = pick(v, ['verdict', 'conclusion', 'result', 'vote'], '—');
      var reason = pick(v, ['reason', 'detail', 'text', 'comment'], '—');
      var at = pick(v, ['at', 'time', 'created_at'], '—');
      return '<tr><td class="num">第 ' + esc(round) + ' 次</td><td class="mono">' + esc(model) + '</td>' +
        '<td>' + concludeBadge(String(verdict)) + '</td><td>' + esc(reason) + '</td><td>' + esc(shortTime(at)) + '</td></tr>';
    }).join('');
    el.innerHTML = '<div class="callout callout-info" style="margin-top:0;"><span class="callout-icon">ⓘ</span><div>' +
      'AI 复核投票记录（L5）：共 ' + votes.length + ' 条。投票只用于判断结果合理性，不修改任何计算数值。</div></div>' +
      '<div class="table-scroll"><table class="table check-table"><thead><tr><th style="width:80px;">轮次</th><th style="width:150px;">模型</th>' +
      '<th style="width:90px;">结论</th><th>理由</th><th style="width:150px;">时间</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
  }

  function renderCheckTab() {
    renderLayerStatus();
    renderConsTable();
    renderRuleTable();
    renderTrace();
    renderAiVotes();
  }

  /* =================================================================
   * 七、渲染：⑤ AI 助手
   * ================================================================= */
  var aiBusy = false;

  function aiObj() { return (JK.ai && typeof JK.ai === 'object') ? JK.ai : null; }

  function aiFn(names) {
    var ai = aiObj();
    if (!ai) return null;
    for (var i = 0; i < names.length; i++) {
      if (typeof ai[names[i]] === 'function') {
        return { name: names[i], fn: ai[names[i]].bind(ai) };
      }
    }
    return null;
  }

  function normalizeAiResult(r) {
    if (r === null || r === undefined) return { ok: false, reason: 'AI 未返回内容' };
    if (typeof r === 'string') {
      return r.trim() ? { ok: true, text: r } : { ok: false, reason: 'AI 返回空文本' };
    }
    if (typeof r === 'object') {
      if (r.ok === false || r.error || r.status === 'error' || r.status === 'not_ready' || r.ready === false) {
        var reason = r.reason || r.message || r.detail;
        if (!reason && r.error) reason = (typeof r.error === 'string') ? r.error : JSON.stringify(r.error);
        return { ok: false, reason: reason || 'AI 服务未就绪' };
      }
      var text = r.text || r.answer || r.content || r.reply || r.message || r.result || r.output;
      if (typeof text === 'object' && text !== null) {
        try { text = JSON.stringify(text, null, 2); } catch (e) { text = String(text); }
      }
      if (!text) {
        // AP-1 / AP-3 / AP-4 / AP-5 返回结构化对象（params / votes / oneLine / abstract），
        // 没有统一文本字段时保留原文，由界面按用途格式化。
        var structured = '';
        try { structured = JSON.stringify(r, null, 2); } catch (e) { structured = String(r); }
        if (structured.length > 6000) structured = structured.slice(0, 6000) + '\n…（已截断）';
        return { ok: true, text: structured, raw: r, mode: r.mode || '', notice: r.notice || '', calls: r.calls || null };
      }
      return { ok: true, text: String(text), raw: r, mode: r.mode || '', notice: r.notice || '', calls: r.calls || null };
    }
    return { ok: true, text: String(r) };
  }

  function callAi(kind, payload, promptText) {
    payload = payload || {};
    var calls = [];
    function push(names, args) {
      var f = aiFn(names);
      if (f) calls.push({ name: f.name, fn: f.fn, args: [].concat(args == null ? [] : args) });
    }
    if (kind === 'chat') {
      push(['ask', 'askQA'], [promptText, payload.opts || {}]);
      push(['chat', 'send'], [{ messages: [{ role: 'user', content: promptText }] }]);
    } else if (kind === 'organize') {
      // AP-1：整理资料（extractParams 接受原文/JSON 文本）
      push(['extractParams', 'organize', 'organizeParams'], [promptText, { votes: 1 }]);
      push(['ask', 'askQA'], [promptText, {}]);
    } else if (kind === 'review') {
      // AP-3：三次复核投票（verifyNode 可接受 run / 模块结果）
      push(['verifyNode', 'review'], [payload.run || payload, { votes: 3 }]);
      push(['ask', 'askQA'], [promptText, {}]);
    } else if (kind === 'explain') {
      // AP-4：解释异常
      push(['explainError', 'explain'], [payload.err || promptText, { level: '毕业设计学生' }]);
      push(['ask', 'askQA'], [promptText, {}]);
    } else if (kind === 'reportText') {
      // AP-5：起草报告文字（draftReportSections 接受 run）
      push(['draftReportSections', 'draftReport'], [payload.run || null, {}]);
      push(['ask', 'askQA'], [promptText, {}]);
    } else {
      push(['ask', 'askQA'], [promptText, {}]);
    }
    if (!calls.length) {
      return Promise.resolve({ ok: false, reason: 'AI 服务未就绪（js/ai.js 未加载或未提供可用接口）' });
    }
    var i = 0;
    function attempt(lastErr) {
      if (i >= calls.length) {
        return Promise.resolve({ ok: false, reason: 'AI 调用失败：' + (lastErr && lastErr.message ? lastErr.message : (lastErr || '未知原因')) });
      }
      var item = calls[i++];
      var p;
      try { p = item.fn.apply(null, item.args); } catch (e) { return attempt(e); }
      return Promise.resolve(p).then(normalizeAiResult).then(function (res) {
        if (!res.ok && i < calls.length) return attempt(new Error(res.reason));
        return res;
      }, function (e) { return attempt(e); });
    }
    return attempt(null);
  }

  function chatMsgHtml(m) {
    var role = m.role || 'ai';
    var cls = role === 'user' ? 'msg-user' : (role === 'system' ? 'msg-system' : 'msg-ai');
    var who = role === 'user' ? '我' : (role === 'system' ? '系统' : 'AI');
    var extra = m.warn ? ' msg-warn' : '';
    if (m.typing) extra += ' msg-typing';
    return '<div class="msg ' + cls + extra + '">' +
      '<div class="msg-role">' + esc(who) + (m.time ? ' · ' + esc(m.time) : '') + '</div>' +
      '<div class="msg-body">' + esc(m.text).replace(/\n/g, '<br>') + '</div></div>';
  }

  function appendChat(role, text, extra) {
    extra = extra || {};
    ui.chat.push({ role: role, text: String(text || ''), time: nowTime(), warn: !!extra.warn, typing: !!extra.typing });
    if (ui.chat.length > 120) ui.chat = ui.chat.slice(-120);
    renderAiLog();
  }

  function removeTyping() {
    ui.chat = ui.chat.filter(function (m) { return !m.typing; });
  }

  function renderAiLog() {
    var el = $('#ai-log');
    if (!el) return;
    if (!ui.chat.length) {
      ui.chat.push({
        role: 'system', time: nowTime(),
        text: 'AI 助手可用：① 整理参数；② 复核本节点；③ 解释异常；④ 生成报告文字。所有数值来自确定性脚本，AI 不参与计算。'
      });
    }
    el.innerHTML = ui.chat.map(chatMsgHtml).join('');
    el.scrollTop = el.scrollHeight;
  }

  function updateAiButtons() {
    ['#btn-ai-send', '#btn-ai-organize', '#btn-ai-review', '#btn-ai-explain', '#btn-ai-report'].forEach(function (sel) {
      var b = $(sel);
      if (b) b.disabled = aiBusy;
    });
  }

  function renderAiStatus() {
    var keyEl = $('#ai-key');
    if (keyEl && !keyEl.value) {
      var stored = getAiKey();
      if (stored) keyEl.value = stored;
    }
    var hasKey = !!getAiKey();
    var ask = aiFn(['ask', 'askQA', 'chat']);
    var statusEl = $('#ai-status');
    if (statusEl) {
      var tail;
      if (!ask) tail = '<br>AI 模块未加载，AI 功能不可用（不影响离线计算与导出）。';
      else if (!hasKey) tail = '<br>未配置 Key 时使用「离线演示」结果（不调用 AI），不影响计算与导出。';
      else tail = '';
      statusEl.innerHTML = (hasKey ? 'Key 已保存（本机 localStorage）' : '未设置 Key') + ' · ' +
        (ask ? ('AI 接口已加载（' + ask.name + '）') : 'AI 接口未加载') + tail;
    }
    var onlineEl = $('#ai-online');
    if (onlineEl) {
      onlineEl.textContent = ask ? (hasKey ? 'AI 接口就绪' : '待配置 Key（未配置时使用离线演示）') : '服务未启动（js/ai.js 未加载）';
    }
  }

  function checkAiHealth() {
    var ai = aiObj();
    if (!ai) { renderAiStatus(); return; }
    var probe = null;
    if (typeof ai.checkServer === 'function') probe = ai.checkServer;
    else if (typeof ai.health === 'function') probe = ai.health;
    if (!probe) { renderAiStatus(); return; }
    var el = $('#ai-online');
    try {
      Promise.resolve(probe.call(ai, true)).then(function (r) {
        if (!el) return;
        var available = r === true || (r && (r.available === true || r.ok === true || r.status === 'ok' || r.healthy === true));
        var configured = (r && (r.aiConfigured === true || r.configured === true)) || !!getAiKey();
        if (!available) el.textContent = '本地代理未连接（AI 不可用，计算与导出不受影响）';
        else el.textContent = configured ? '本地代理已连接 · Key 已配置（AI 可用）' : '本地代理已连接 · 待配置 Key';
      }).catch(function () {
        if (el) el.textContent = '本地代理未连接（AI 不可用，计算与导出不受影响）';
      });
    } catch (e) { renderAiStatus(); }
  }

  function aiContextRows() {
    var s = getState();
    var run = currentRun();
    var counts = statusCounts(run);
    var rows = [
      ['工程', s.project.name || '—'],
      ['断面 / H', ((s.section && s.section.code) || '—') + ' / ' + fmtNum(parseNum(s.section && s.section.H) || 0, 2) + ' m'],
      ['支护类型', SUPPORT_LABEL[resolveType(s)] || '—'],
      ['安全等级 / γ0', ((s.project && s.project.safety_level) || '—') + ' 级 / ' + fmtValue(parseNum(s.project && s.project.gamma0), '', 2)],
      ['最近运行', run ? (RUN_STATUS_META[run.status] || {}).text : '未计算'],
      ['结果 / 校验', counts.results + ' 条 / ' + counts.checks + ' 项（不通过 ' + counts.failed + '）']
    ];
    return rows;
  }

  function renderAiTab() {
    renderAiStatus();
    if (ui.currentTab === 'ai') checkAiHealth();
    var ctxEl = $('#ai-context');
    if (ctxEl) {
      ctxEl.innerHTML = aiContextRows().map(function (r) {
        return '<div class="kv-row"><span class="k">' + esc(r[0]) + '</span><span class="v">' + esc(r[1]) + '</span></div>';
      }).join('');
    }
    renderAiLog();
    updateAiButtons();
  }

  function aiPromptContext() {
    var s = getState();
    var run = currentRun();
    var lines = [];
    lines.push('工程名称：' + (s.project.name || '未命名') + '；地点：' + (s.project.location || '—'));
    lines.push('基坑深度 H=' + (s.section.H || '—') + ' m；支护类型：' + (SUPPORT_LABEL[resolveType(s)] || '—') +
      '；安全等级：' + (s.project.safety_level || '—') + '；γ0=' + (s.project.gamma0 || '—'));
    lines.push('土层：' + (s.layers || []).map(function (L) {
      return (L.name || '') + '(厚' + L.thickness + ' m, γ=' + L.gamma + ', c=' + L.c + ', φ=' + L.phi + ')';
    }).join('；'));
    lines.push('超载 q=' + ((s.load || {}).q) + ' kPa；坑外水位 ' + ((s.water || {}).out) + ' m；坑内降水后水位 ' + ((s.water || {}).in) + ' m');
    if (run) {
      var counts = statusCounts(run);
      lines.push('最近运行：' + run.run_id + '，状态 ' + ((RUN_STATUS_META[run.status] || {}).text) +
        '，结果 ' + counts.results + ' 条，校验通过 ' + counts.passed + ' / 不通过 ' + counts.failed);
    } else {
      lines.push('最近运行：尚未计算');
    }
    return lines.join('\n');
  }

  function compactStateForAI() {
    var s = clone(getState());
    if (s && s.run) delete s.run;
    return s;
  }

  function formatAiResult(kind, res) {
    var raw = res.raw;
    var text = res.text || '';
    if (raw && typeof raw === 'object') {
      if (typeof raw.answer === 'string' && raw.answer) {
        text = raw.answer;
      } else if (kind === 'review' && (raw.final_verdict || (raw.votes && raw.votes.length))) {
        var lines = [];
        if (raw.module) lines.push('复核模块：' + raw.module + (raw.script_id ? '（' + raw.script_id + '）' : ''));
        if (raw.final_verdict) {
          lines.push('复核结论：' + (({ pass: '通过（AI 认为合理）', suspect: '存在疑点，需人工确认', reject: '发现明确错误', pending: '待人工确认' })[raw.final_verdict] || raw.final_verdict));
        }
        if (Array.isArray(raw.votes) && raw.votes.length) {
          lines.push('三次复核投票：');
          raw.votes.forEach(function (v, i) {
            var vd = v.verdict || (v.error && (v.error.code || v.error.message)) || '—';
            lines.push('  第 ' + (i + 1) + ' 次：' + vd + (v.model ? '（' + v.model + '）' : '') + (v.ok === false ? ' [失败]' : ''));
          });
        }
        if (Array.isArray(raw.issues) && raw.issues.length) lines.push('疑点：\n- ' + raw.issues.join('\n- '));
        if (raw.advice) lines.push('建议：' + raw.advice);
        if (raw.script_check_ok === false) lines.push('注意：脚本守恒断言未全部通过，复核结论仅作参考。');
        text = lines.join('\n') || text;
      } else if (kind === 'organize' && (raw.params || raw.missing)) {
        var o = [];
        if (Array.isArray(raw.params)) o.push('识别参数：' + raw.params.length + ' 项（需人工确认后才可写回参数表）');
        if (Array.isArray(raw.missing) && raw.missing.length) o.push('缺失项：' + raw.missing.join('、'));
        if (Array.isArray(raw.conflicts) && raw.conflicts.length) o.push('冲突项：' + raw.conflicts.length + ' 处，请人工核对');
        if (Array.isArray(raw.warnings) && raw.warnings.length) o.push('提示：' + raw.warnings.join('；'));
        if (Array.isArray(raw.params) && raw.params.length) o.push('参数明细：\n' + JSON.stringify(raw.params.slice(0, 30), null, 2).slice(0, 4000));
        text = o.join('\n') || text;
      } else if (kind === 'explain' && (raw.oneLine || raw.actions)) {
        var e = [];
        if (raw.oneLine) e.push('问题：' + raw.oneLine);
        if (raw.reason) e.push('可能原因：' + raw.reason);
        if (Array.isArray(raw.actions) && raw.actions.length) e.push('下一步：\n- ' + raw.actions.join('\n- '));
        text = e.join('\n') || text;
      } else if (kind === 'reportText' && (raw.abstract || raw.sections)) {
        var r = [];
        if (raw.abstract) r.push('摘要：' + raw.abstract);
        (raw.sections || []).forEach(function (sec) { r.push((sec.title || '') + '：' + (sec.text || '')); });
        if (Array.isArray(raw.notes) && raw.notes.length) r.push('说明：' + raw.notes.join('；'));
        text = r.join('\n\n') || text;
      }
      if (res.calls && res.calls.length) {
        text += '\n\n调用链：' + res.calls.map(function (c, i) {
          return (i + 1) + ') ' + (c.tool || c.name || 'tool') + (c.ok ? ' ✓' : ' ✗') +
            (c.trace_id ? '（追溯 ' + c.trace_id + '）' : '') + (c.ms != null ? ' ' + c.ms + ' ms' : '');
        }).join('；');
      }
      var notice = raw.notice || res.notice;
      if (notice) text += '\n\nℹ ' + notice;
      if (raw.mode === 'offline' && text.indexOf('【离线演示】') !== 0) text = '【离线演示】\n' + text;
    } else if (res.calls && res.calls.length) {
      text += '\n\n调用链：' + res.calls.map(function (c, i) {
        return (i + 1) + ') ' + (c.tool || c.name || 'tool') + (c.ok ? ' ✓' : ' ✗') + (c.trace_id ? '（追溯 ' + c.trace_id + '）' : '');
      }).join('；');
    }
    return text || '（AI 未返回文字内容）';
  }

  function runAiInteraction(kind, payload, prompt, userLabel) {
    if (aiBusy) return;
    appendChat('user', userLabel);
    aiBusy = true;
    updateAiButtons();
    ui.chat.push({ role: 'ai', text: '正在调用 AI…', time: nowTime(), typing: true });
    renderAiLog();
    callAi(kind, payload, prompt).then(function (res) {
      removeTyping();
      if (res.ok) {
        appendChat('ai', formatAiResult(kind, res));
        if (kind === 'reportText' && res.raw && typeof res.raw === 'object') {
          ui.aiReportTexts = res.raw;
          appendChat('system', '报告文字已保存：导出计算书时将自动嵌入第 9 章，并按结果表做数字一致性检查。');
        }
        if (kind === 'review') {
          renderAiVotes();
          renderLayerStatus();
          renderCheckTab();
        }
      } else {
        appendChat('system', '⚠ ' + res.reason, { warn: true });
      }
    }).catch(function (e) {
      removeTyping();
      appendChat('system', '⚠ AI 调用异常：' + (e && e.message ? e.message : e), { warn: true });
    }).then(function () {
      aiBusy = false;
      updateAiButtons();
    });
  }

  function sendAiChat() {
    var input = $('#ai-input');
    if (!input) return;
    var text = (input.value || '').trim();
    if (!text) { toast('请先输入问题', 'warn'); return; }
    if (!aiFn(['ask', 'askQA', 'chat', 'send'])) {
      appendChat('system', 'AI 服务未就绪：请通过「启动.bat」启动本地服务并配置 API Key（仅影响 AI，计算与导出不受影响）。', { warn: true });
      return;
    }
    var history = ui.chat.filter(function (m) {
      return (m.role === 'user' || m.role === 'ai') && !m.typing && m.text;
    }).slice(-8).map(function (m) {
      return { role: m.role === 'user' ? 'user' : 'assistant', content: m.text };
    });
    input.value = '';
    runAiInteraction('chat', { opts: { history: history } }, text, text);
  }

  function aiQuickAction(kind) {
    if (aiBusy) return;
    var run = currentRun();
    var ctxInfo = aiPromptContext();
    var payload, prompt, label;
    if (kind === 'organize') {
      label = '【整理参数】请把当前工程录入资料整理成参数表，并标出缺项与超出常见范围的项（只整理，不计算）。';
      payload = { task: 'organize_params', state: compactStateForAI(), context: ctxInfo };
      prompt = label + '\n\n要求：只做整理与检查，不产生、不修改任何数值；输出结构化参数表与缺失项清单。\n\n当前参数：\n' +
        JSON.stringify(compactStateForAI()).slice(0, 12000);
    } else if (kind === 'review') {
      if (!run) {
        appendChat('system', '复核本节点需要先完成一次计算。请到「③ 计算与结果」点击「▶ 开始计算」。', { warn: true });
        return;
      }
      var badChecks = (run.checks || []).filter(function (c) { return c.conclusion === '不通过' || c.conclusion === '警告'; });
      label = '【复核本节点】请对本次基坑计算结果做一次合理性复核（守恒、量级、上下节点衔接）。';
      payload = { task: 'review_node', run: run, summary: run.summary, checks: badChecks, resultsCount: (run.results || []).length, context: ctxInfo };
      prompt = label + '\n\n结果摘要：\n' + JSON.stringify(run.summary || {}) +
        '\n校验不通过 / 警告项：\n' + JSON.stringify(badChecks.slice(0, 20)) +
        '\n请判断结果是否合理，指出可疑数值并给出核查建议；不要重新计算数值，也不要修改数值。';
    } else if (kind === 'explain') {
      var warns = (run && ((run.warnings || []).concat(((run.precheck || {}).warnings || [])))) || ((ui.precheck || {}).warnings || []);
      var fails = (run && run.checks ? run.checks.filter(function (c) { return c.conclusion === '不通过'; }) : []);
      if (!warns.length && !fails.length) {
        appendChat('system', '当前没有需要解释的异常（未计算或校验全部通过）。');
        return;
      }
      label = '【解释异常】请逐条解释下列预检提示 / 校验不通过项的含义、可能原因与处理建议。';
      var errObj = fails[0] || { code: 'PRECHECK_WARNING', message: warns.slice(0, 5).join('；') };
      payload = { task: 'explain_anomaly', err: errObj, warnings: warns, failedChecks: fails, context: ctxInfo };
      prompt = label + '\n\n预检提示 / 警告：\n' + JSON.stringify(warns.slice(0, 20)) +
        '\n校验不通过项：\n' + JSON.stringify(fails.slice(0, 20)) +
        '\n请用工程语言逐条解释，并给出处理建议；不要编造未提供的数值。';
    } else {
      label = '【生成报告文字】请基于本次计算结果起草计算书「结论」章节文字（AI 起草，需人工确认）。';
      payload = { task: 'report_text', run: run || null, summary: run ? run.summary : null, checks: run ? run.checks : [], context: ctxInfo };
      prompt = label + '\n\n工程概况：\n' + ctxInfo +
        (run ? '\n结果摘要：\n' + JSON.stringify(run.summary || {}) + '\n校验结论：\n' + JSON.stringify((run.checks || []).slice(0, 40)) : '') +
        '\n要求：分「方案合理性 / 需注意事项 / 待人工确认事项」三段；文中数字必须来自上方结果摘要，不得自行推算或编造；开头注明「AI 起草，待人工确认」。';
    }
    runAiInteraction(kind, payload, prompt, label);
  }

  function saveAiKey() {
    var el = $('#ai-key');
    var v = el ? (el.value || '').trim() : '';
    if (!v) { toast('请先输入 API Key', 'warn'); return; }
    storeAiKey(v);
    if (JK.ai && typeof JK.ai.setKey === 'function') {
      try { JK.ai.setKey(v); } catch (e) { /* 由 ai.js 决定 */ }
    }
    renderAiStatus();
    toast('API Key 已保存到本机（localStorage）', 'ok');
  }

  function clearAiKey() {
    storeAiKey('');
    var el = $('#ai-key');
    if (el) el.value = '';
    if (JK.ai && typeof JK.ai.clearKey === 'function') {
      try { JK.ai.clearKey(); } catch (e) { /* 忽略 */ }
    }
    renderAiStatus();
    toast('已清除本机 API Key');
  }

  /* =================================================================
   * 八、渲染：⑥ 计算书 + 算例回归（电算互检）
   * ================================================================= */
  function reportApplicable(chapter, type) {
    if (!chapter.types) return true;
    return chapter.types.indexOf(type) >= 0;
  }

  function chapterStatusHtml(chapter, run, type) {
    if (!reportApplicable(chapter, type)) return '<span class="badge badge-sm badge-idle">不适用</span>';
    if (!chapter.modules || !chapter.modules.length) {
      return run ? '<span class="badge badge-sm badge-verified">可生成</span>' : '<span class="badge badge-sm badge-idle">待计算</span>';
    }
    if (!run) return '<span class="badge badge-sm badge-idle">待计算</span>';
    var n = 0;
    chapter.modules.forEach(function (m) {
      n += ((run.results || []).filter(function (r) { return r.module === m || String(r.item_code || '').split('.')[0] === m; })).length;
    });
    if (n > 0) return '<span class="badge badge-sm badge-verified">已就绪 · ' + n + ' 条</span>';
    return '<span class="badge badge-sm badge-manual">结果缺失</span>';
  }

  function chapterBodyHtml(chapter, run) {
    if (!run) return '<p class="mini-note">尚未计算。本房间内容将由计算结果与参数快照自动装配。</p>';
    if (!chapter.modules || !chapter.modules.length) {
      if (chapter.no === '1') {
        var s = getState();
        return '<p class="mini-note">设计条件来源：断面 H=' + fmtNum(parseNum(s.section.H) || 0, 2) + ' m；土层 ' + (s.layers || []).length +
          ' 层；超载 q=' + esc((s.load || {}).q) + ' kPa；坑外水位 ' + esc((s.water || {}).out) + ' m。</p>';
      }
      if (chapter.no === '9') return '<p class="mini-note">结论段落可由 AI 起草，必须标注「AI 起草，已人工确认」；数字经结果表一致性检查后写入。</p>';
      if (chapter.no === '附表') {
        var counts = statusCounts(run);
        return '<p class="mini-note">附表：参数表（含来源）、结果汇总（' + counts.results + ' 条）、核验记录（' + counts.checks + ' 项）、公式索引。</p>';
      }
      return '<p class="mini-note">数据来源：' + esc(chapter.source) + '。</p>';
    }
    var items = [];
    chapter.modules.forEach(function (m) {
      (run.results || []).forEach(function (r) {
        if (r.module === m || String(r.item_code || '').split('.')[0] === m) items.push(r);
      });
    });
    if (!items.length) return '<p class="mini-note">本次运行未产生该章节结果。</p>';
    return '<div class="chap-items">' + items.slice(0, 40).map(function (r) {
      return '<span class="chap-item">' + esc(r.item_code) + ' · ' + esc(r.item_name || '') + ' = ' + esc(fmtValue(r.value, r.unit)) + ' ' + esc(r.unit || '') + '</span>';
    }).join('') + (items.length > 40 ? '<span class="chap-item">… 共 ' + items.length + ' 条</span>' : '') + '</div>';
  }

  function renderReportPreview(run) {
    var el = $('#report-preview');
    if (!el) return;
    var s = getState();
    var type = resolveType(s);
    var today = new Date();
    var dateStr = today.getFullYear() + '-' + pad2(today.getMonth() + 1) + '-' + pad2(today.getDate());
    var cover = '<div class="report-cover">' +
      '<div class="rc-small">基 坑 工 程 计 算 书</div>' +
      '<h2>' + esc((s.project && s.project.name) || '未命名工程') + '</h2>' +
      '<div class="rc-sub">断面 ' + esc((s.section && s.section.code) || '—') + ' · ' + esc(SUPPORT_LABEL[type] || '') +
      ' · 基坑深度 H = ' + fmtNum(parseNum(s.section && s.section.H) || 0, 2) + ' m</div>' +
      '<div class="rc-meta"><span>计算人：____________</span><span>日期：' + dateStr + '</span>' +
      '<span>程序版本 v' + esc(JK.version || APP_VERSION) + '</span><span>规范依据 ' + esc((s.project && s.project.norm_basis) || 'JGJ 120—2012') + '</span></div>' +
      '</div>';
    var chapters = REPORT_CHAPTERS.map(function (ch) {
      var applicable = reportApplicable(ch, type);
      var body = applicable ? chapterBodyHtml(ch, run) : '<p class="mini-note">当前支护类型（' + esc(SUPPORT_LABEL[type] || '') + '）不适用本章节。</p>';
      return '<details class="chapter"><summary>' +
        '<span class="chap-no">' + esc(ch.no) + '</span>' +
        '<span class="chap-title">' + esc(ch.title) + '</span>' +
        '<span class="chap-src">' + esc(ch.source) + '</span>' +
        (reportApplicable(ch, type) ? chapterStatusHtml(ch, run, type) : chapterStatusHtml(ch, run, type)) +
        '</summary><div class="chapter-body">' + body + '</div></details>';
    }).join('');
    var toc = '<div class="report-toc"><h3>目录与章节结构（v3.1 表 8-3）</h3>' + chapters + '</div>';
    var actions = '<div class="report-actions">' +
      '<button type="button" class="btn btn-ghost btn-sm" data-action="report-body">生成正文预览（report.js）</button>' +
      '<span class="mini-note">正文数字均带公式号与结果 id；导出前执行数字一致性检查。</span></div>' +
      '<div class="report-body-preview" id="report-body-preview"></div>';
    el.innerHTML = cover + toc + actions;
  }

  function reportCheckRow(cls, icon, text) {
    return '<div class="report-check ' + cls + '"><span class="rc-icon">' + icon + '</span><span class="rc-text">' + text + '</span></div>';
  }

  function renderReportStatus(run) {
    var el = $('#report-status');
    if (!el) return;
    var counts = statusCounts(run);
    var votes = (run && run.aiVotes) || [];
    var html = '';
    html += reportCheckRow(run ? ((run.status === 'verified') ? 'ok' : (run.status === 'failed' ? 'bad' : 'warn')) : 'warn',
      run ? (run.status === 'verified' ? '✓' : (run.status === 'failed' ? '✗' : '⚠')) : '○',
      '运行状态：' + (run ? esc((RUN_STATUS_META[run.status] || {}).text) : '尚未计算'));
    html += reportCheckRow(run ? 'ok' : 'warn', run ? '✓' : '○', '结果条数：' + counts.results + ' 条');
    html += reportCheckRow(counts.failed ? 'bad' : (counts.warned ? 'warn' : 'ok'), counts.failed ? '✗' : (counts.warned ? '⚠' : '✓'),
      '校验：通过 ' + counts.passed + ' / 警告 ' + counts.warned + ' / 不通过 ' + counts.failed);
    if (run && run.status === 'manual') {
      html += reportCheckRow('bad', '✗', '<b>存在阻断级校验不通过，已转人工（灰·升级）；导出前需人工确认。</b>');
    }
    html += reportCheckRow(votes.length ? 'ok' : 'warn', votes.length ? '✓' : '○', 'AI 复核记录：' + (votes.length ? votes.length + ' 条' : '未执行（不影响确定性计算）'));
    html += reportCheckRow('warn', '○', '人工节点：5 项待确认（输入 / 嵌固 / 配筋 / 稳定 / 降水）');
    // 若 report.js 提供 build(run)，直接取数字一致性检查结果
    var rep = JK.report;
    if (run && rep && typeof rep.build === 'function') {
      try {
        var built = rep.build(run);
        if (built && built.ok && built.numberCheck) {
          var nc = built.numberCheck;
          html += reportCheckRow(nc.ok ? 'ok' : 'bad', nc.ok ? '✓' : '✗',
            '数字一致性：' + (nc.ok ? ('通过（核对 ' + nc.total + ' 个数字）') : (nc.suspects.length + ' 处可疑，请核对')));
        }
        if (built && built.warnings && built.warnings.length) {
          html += reportCheckRow('warn', '⚠', '导出提示：' + built.warnings.slice(0, 3).join('；'));
        }
      } catch (e) { /* 报告生成异常不影响界面 */ }
    }
    html += reportCheckRow('ok', '✓', '导出格式：Word（.doc）/ 打印');
    html += '<p class="hint-line">计算书正文数字全部来自结果表；导出后自动做数字一致性检查，出现结果表之外的数字会告警。</p>';
    el.innerHTML = html;
  }

  function exportWord() {
    var run = currentRun();
    if (!run) { toast('请先完成计算，再导出计算书', 'warn'); return; }
    var rep = JK.report;
    if (!rep || typeof rep.exportWord !== 'function') {
      toast('报告服务未就绪（js/report.js 未加载 exportWord）', 'warn');
      return;
    }
    var btn = $('#btn-export-word');
    if (btn) btn.disabled = true;
    function done() { if (btn) btn.disabled = false; }
    try {
      var r;
      if (typeof rep.buildHTML === 'function') r = rep.exportWord(run);
      else r = rep.exportWord({ run: run, aiTexts: ui.aiReportTexts || undefined });
      Promise.resolve(r).then(function (res) {
        if (res && res.ok === false) {
          toast('导出失败：' + ((res.error && res.error.message) || res.message || '未知错误'), 'error');
          done();
          return;
        }
        var msg = (res && (res.message || res.msg)) || '计算书已导出（Word）';
        toast(msg, 'ok');
        appendChat('system', '计算书已导出：' + msg);
        done();
      }, function (e) {
        toast('导出失败：' + (e && e.message ? e.message : e), 'error');
        done();
      });
    } catch (e) {
      toast('导出失败：' + (e && e.message ? e.message : e), 'error');
      done();
    }
  }

  function showReportBody() {
    var holder = $('#report-body-preview');
    if (!holder) return;
    var run = currentRun();
    if (!run) { toast('请先完成计算', 'warn'); return; }
    var rep = JK.report;
    var buildFn = null;
    if (rep && typeof rep.buildHTML === 'function') buildFn = function () { return rep.buildHTML(run); };
    else if (rep && typeof rep.build === 'function') {
      buildFn = function () {
        var b = rep.build(run);
        return (b && typeof b === 'object') ? (b.html || '') : b;
      };
    }
    if (!buildFn) {
      holder.innerHTML = '<div class="callout callout-warn"><span class="callout-icon">⚠</span><div>报告服务未就绪：js/report.js 未提供 buildHTML / build 接口。可点击「导出 Word」检查是否可用。</div></div>';
      return;
    }
    holder.innerHTML = '<p class="mini-note">正在生成正文预览…</p>';
    var out;
    try { out = buildFn(); } catch (e) {
      holder.innerHTML = '<div class="callout callout-error"><span class="callout-icon">✗</span><div>计算书生成调用异常：' + esc(e && e.message ? e.message : e) + '</div></div>';
      return;
    }
    Promise.resolve(out).then(function (html) {
      if (typeof html !== 'string' || !html.trim()) {
        holder.innerHTML = '<div class="callout callout-warn"><span class="callout-icon">⚠</span><div>计算书生成接口未返回有效内容。</div></div>';
        return;
      }
      if (/<html[\s>]/i.test(html)) {
        holder.innerHTML = '<iframe class="report-iframe" title="计算书正文预览"></iframe>';
        var f = holder.querySelector('iframe');
        if (f) f.srcdoc = html;
      } else {
        holder.innerHTML = '<div class="report-html">' + html + '</div>';
      }
      toast('计算书正文预览已生成', 'ok');
    }, function (e) {
      holder.innerHTML = '<div class="callout callout-error"><span class="callout-icon">✗</span><div>生成预览失败：' + esc(e && e.message ? e.message : e) + '</div></div>';
    });
  }

  function printReport() {
    if (JK.report && typeof JK.report.print === 'function') {
      try { JK.report.print(currentRun()); return; } catch (e) { /* 回退浏览器打印 */ }
    }
    window.print();
  }

  /* ---------------- 算例回归（电算互检） ---------------- */
  var BENCH_TOL = { ex1: 1, ex2: 5, ex3: 5 };

  var BENCH_ROWS = {
    ex1: [
      { key: 'hd', label: '计算所需嵌固深度 hd', unit: 'm', dec: 2, codes: ['EMB.hd'] },
      { key: 'hdUsed', label: '采用嵌固深度', unit: 'm', dec: 1, statePath: 'scheme.pile.hd' },
      { key: 'L', label: '桩长 L', unit: 'm', dec: 2, codes: ['EMB.L'] },
      { key: 'Mmax', label: '最大弯矩 Mmax（标准值）', unit: 'kN·m', dec: 2, codes: ['INT.Mmax'] },
      { key: 'Vmax', label: '最大剪力 Vmax（标准值）', unit: 'kN', dec: 2, codes: ['INT.Vmax'] },
      { key: 'main', label: '桩身纵筋', textKey: 'main' },
      { key: 'stirrup', label: '箍筋', textKey: 'stirrup' },
      { key: 'crown', label: '冠梁', textKey: 'crown' }
    ],
    ex2: [
      { key: 'T1', label: '第一层锚杆支反力 T1', unit: 'kN', dec: 1, codes: ['ANC.T1', 'ANC.Tk1', 'ANC.Tk_1'], pattern: /^ANC\.(T|Tk)[._]?1$/ },
      { key: 'T2', label: '第二层锚杆支反力 T2', unit: 'kN', dec: 1, codes: ['ANC.T2', 'ANC.Tk2', 'ANC.Tk_2'], pattern: /^ANC\.(T|Tk)[._]?2$/ },
      { key: 'hd', label: '计算所需嵌固深度 hd', unit: 'm', dec: 2, codes: ['EMB.hd', 'ANC.hd_req', 'ANC.hd'] },
      { key: 'hdUsed', label: '采用嵌固深度', unit: 'm', dec: 1, statePath: 'scheme.pile.hd' },
      { key: 'L', label: '桩长 L', unit: 'm', dec: 2, codes: ['EMB.L', 'ANC.L'] },
      { key: 'Mmax', label: '最大弯矩 Mmax', unit: 'kN·m', dec: 2, codes: ['ANC.Mmax', 'INT.Mmax'] },
      { key: 'Vmax', label: '最大剪力 Vmax', unit: 'kN', dec: 2, codes: ['ANC.Vmax', 'INT.Vmax'] },
      { key: 'lf1', label: '第1层自由段 lf1', unit: 'm', dec: 2, codes: ['ANC.lf_1', 'ANC.lf1'], pattern: /^ANC\.lf[._]?1$/ },
      { key: 'lf2', label: '第2层自由段 lf2', unit: 'm', dec: 2, codes: ['ANC.lf_2', 'ANC.lf2'], pattern: /^ANC\.lf[._]?2$/ },
      { key: 'la1', label: '第1层锚固段 la1', unit: 'm', dec: 2, codes: ['ANC.la_1', 'ANC.la1'], pattern: /^ANC\.la[._]?1$/ },
      { key: 'la2', label: '第2层锚固段 la2', unit: 'm', dec: 2, codes: ['ANC.la_2', 'ANC.la2'], pattern: /^ANC\.la[._]?2$/ },
      { key: 'As1', label: '第1层锚杆钢筋面积 As1', unit: 'mm²', dec: 0, codes: ['ANC.As_1', 'ANC.As1'], pattern: /^ANC\.As[._]?1$/ },
      { key: 'As2', label: '第2层锚杆钢筋面积 As2', unit: 'mm²', dec: 0, codes: ['ANC.As_2', 'ANC.As2'], pattern: /^ANC\.As[._]?2$/ },
      { key: 'main', label: '桩身纵筋', textKey: 'main' },
      { key: 'stirrup', label: '箍筋', textKey: 'stirrup' },
      { key: 'crown', label: '冠梁', textKey: 'crown' },
      { key: 'wale', label: '腰梁选型', waleFromTable: true }
    ],
    ex3: [
      { key: 'pa1', label: '第1排土钉处主动土压力 pa1', unit: 'kPa', dec: 2, codes: ['NAIL.eak_1', 'NAIL.eak1', 'NAIL.pa_1'], pattern: /^NAIL\.(eak|pa|ea)[._]?1$/ },
      { key: 'pa2', label: '第2排土钉处主动土压力 pa2', unit: 'kPa', dec: 2, codes: ['NAIL.eak_2', 'NAIL.eak2', 'NAIL.pa_2'], pattern: /^NAIL\.(eak|pa|ea)[._]?2$/ },
      { key: 'phiM', label: '加权内摩擦角 φm', unit: '°', dec: 1, codes: ['NAIL.phi_m', 'NAIL.phim'] },
      { key: 'K', label: '主动区长度系数 K', dec: 3, codes: ['NAIL.K'] },
      { key: 'xi', label: '折减系数 ξ', dec: 3, codes: ['NAIL.xi'] },
      { key: 'eta1', label: '第1排调整系数 η1', dec: 3, codes: ['NAIL.eta_1', 'NAIL.eta1'], pattern: /^NAIL\.eta[._]?\d+$/ },
      { key: 'eta2', label: '第2排调整系数 η2', dec: 3, codes: ['NAIL.eta_2', 'NAIL.eta2'], pattern: /^NAIL\.eta[._]?\d+$/, index: 1 },
      { key: 'la1', label: '第1排主动区长度 la1', unit: 'm', dec: 2, codes: ['NAIL.la_1', 'NAIL.la1'], pattern: /^NAIL\.la[._]?\d+$/ },
      { key: 'la2', label: '第2排主动区长度 la2', unit: 'm', dec: 2, codes: ['NAIL.la_2', 'NAIL.la2'], pattern: /^NAIL\.la[._]?\d+$/, index: 1 },
      { key: 'Nk1', label: '第1排土钉荷载 Nk1', unit: 'kN', dec: 2, codes: ['NAIL.Nk_1', 'NAIL.Nk1'], pattern: /^NAIL\.Nk[._]?\d+$/ },
      { key: 'Nk2', label: '第2排土钉荷载 Nk2', unit: 'kN', dec: 2, codes: ['NAIL.Nk_2', 'NAIL.Nk2'], pattern: /^NAIL\.Nk[._]?\d+$/, index: 1 },
      { key: 'lw1', label: '第1排稳定区长度 lw1', unit: 'm', dec: 2, codes: ['NAIL.lw_1', 'NAIL.lw1'], pattern: /^NAIL\.lw[._]?\d+$/ },
      { key: 'lw2', label: '第2排稳定区长度 lw2', unit: 'm', dec: 2, codes: ['NAIL.lw_2', 'NAIL.lw2'], pattern: /^NAIL\.lw[._]?\d+$/, index: 1 },
      { key: 'l1', label: '第1排土钉总长 l1（取整后）', unit: 'm', dec: 2, codes: ['NAIL.l_1', 'NAIL.l1'], pattern: /^NAIL\.l[._]?\d+$/ },
      { key: 'l2', label: '第2排土钉总长 l2（取整后）', unit: 'm', dec: 2, codes: ['NAIL.l_2', 'NAIL.l2'], pattern: /^NAIL\.l[._]?\d+$/, index: 1 },
      { key: 'As1', label: '第1排土钉钢筋面积 As1', unit: 'mm²', dec: 0, codes: ['NAIL.As_1', 'NAIL.As1', 'NAIL.As_req_1'], pattern: /^NAIL\.As[._]?\d+$/ },
      { key: 'As2', label: '第2排土钉钢筋面积 As2', unit: 'mm²', dec: 0, codes: ['NAIL.As_2', 'NAIL.As2', 'NAIL.As_req_2'], pattern: /^NAIL\.As[._]?\d+$/, index: 1 },
      { key: 'face', label: '面层构造', textKey: 'face' }
    ]
  };

  function benchValueOf(run, row) {
    if (!run) return null;
    var rs = run.results || [];
    var i, j;
    if (row.codes) {
      for (i = 0; i < row.codes.length; i++) {
        for (j = 0; j < rs.length; j++) {
          if (rs[j].item_code === row.codes[i]) return { value: rs[j].value, code: rs[j].item_code };
        }
      }
    }
    if (row.pattern) {
      var matches = rs.filter(function (r) { return row.pattern.test(r.item_code); });
      var it = matches[row.index || 0];
      if (it) return { value: it.value, code: it.item_code };
    }
    return null;
  }

  function toolTextOf(state, key) {
    var scheme = (state && state.scheme) || {};
    var pile = scheme.pile || {};
    if (key === 'main') {
      var m = pile.main || {};
      return m.count ? (m.count + 'Φ' + m.dia) : '—';
    }
    if (key === 'stirrup') {
      var st = pile.stirrup || {};
      return st.dia ? ('Φ' + st.dia + '@' + st.spacing) : '—';
    }
    if (key === 'crown') {
      var cr = pile.crown || {};
      var cm = cr.main || {};
      return (cr.b && cr.h) ? (cr.b + '×' + cr.h + ' 配 ' + (cm.count || '—') + 'Φ' + (cm.dia || '—')) : '—';
    }
    if (key === 'face') {
      var nails = scheme.nails || [];
      var f = (nails[0] || {}).face;
      if (!f) return '—';
      var mesh = f.mesh || {}, str = f.strength || {};
      return (f.thickness || '—') + 'mm ' + (f.concrete || '') + ' 网Φ' + (mesh.dia || '—') + '@' + (mesh.sx || '—') + '×' + (mesh.sy || '—') +
        ' 加强筋Φ' + (str.dia || '—');
    }
    return null;
  }

  function benchToolValue(row, run, state) {
    if (row.waleFromTable) {
      var w = run && run.tables && run.tables.ANC && run.tables.ANC.wale;
      var g = w && w.governing;
      return (g && g.model) ? (g.model + (g.W0_actual ? '（W0=' + g.W0_actual + ' cm³）' : '')) : null;
    }
    if (row.statePath) return parseNum(getPath(state, row.statePath));
    if (row.textKey) return toolTextOf(state, row.textKey);
    if (row.textFromResult && run) {
      var hit = benchValueOf(run, { codes: row.textFromResult });
      return hit ? hit.value : null;
    }
    if (run) {
      var v = benchValueOf(run, row);
      if (v) return v.value;
    }
    return null;
  }

  function devCellHtml(book, tool, tol) {
    if (typeof book !== 'number' || typeof tool !== 'number' || !isFinite(book) || !isFinite(tool) || book === 0) {
      return '<span class="muted">—</span>';
    }
    var dev = (tool - book) / book * 100;
    var ok = Math.abs(dev) <= tol + 1e-9;
    return '<span class="dev ' + (ok ? 'dev-ok' : 'dev-bad') + '">' + (dev >= 0 ? '+' : '') + dev.toFixed(2) + '%</span>';
  }

  function matchExampleId() {
    var s = getState();
    var type = resolveType(s);
    var H = parseNum(s.section && s.section.H) || 0;
    var E = JK.data && JK.data.examples;
    if (!E) return null;
    var best = null, bestDiff = Infinity;
    ['ex1', 'ex2', 'ex3'].forEach(function (id) {
      var ex = E[id];
      if (!ex || !ex.section) return;
      if (ex.section.support_type !== type) return;
      var d = Math.abs((parseNum(ex.section.H) || 0) - H);
      if (d <= 1.0 && d < bestDiff) { bestDiff = d; best = id; }
    });
    return best;
  }

  function benchRowsTableHtml(id, run, state) {
    var bm = JK.data.examples.benchmarks[id];
    var rows = BENCH_ROWS[id] || [];
    var tol = BENCH_TOL[id] || 5;
    var body = rows.map(function (row) {
      var book = bm.book ? bm.book[row.key] : undefined;
      if (book === undefined || book === null) return '';
      var tool = benchToolValue(row, run, state);
      var bookTxt, toolTxt;
      if (typeof book === 'number') {
        bookTxt = fmtNum(book, row.dec != null ? row.dec : 2);
      } else {
        bookTxt = String(book);
      }
      if (typeof tool === 'number') toolTxt = fmtNum(tool, row.dec != null ? row.dec : 2);
      else if (tool === null || tool === undefined) toolTxt = run ? '<span class="muted">—</span>' : '<span class="muted">待计算</span>';
      else toolTxt = String(tool);
      var dev = (typeof book === 'number' && typeof tool === 'number')
        ? devCellHtml(book, tool, tol)
        : (tool === null || tool === undefined ? '<span class="muted">—</span>' : (String(tool) === String(book) ? '<span class="dev dev-ok">一致</span>' : '<span class="dev dev-bad">不一致</span>'));
      return '<tr><td>' + esc(row.label) + '</td><td class="num">' + bookTxt + '</td>' +
        '<td class="num">' + toolTxt + '</td><td>' + esc(row.unit || '') + '</td><td>' + dev + '</td></tr>';
    }).join('');
    return '<div class="table-scroll"><table class="table bench-table"><thead><tr>' +
      '<th>指标</th><th style="width:120px;">原书值</th><th style="width:120px;">本工具值</th><th style="width:70px;">单位</th><th style="width:96px;">偏差</th>' +
      '</tr></thead><tbody>' + body + '</tbody></table></div>';
  }

  function benchNoteHtml() {
    var E = JK.data && JK.data.examples;
    if (!E || !E.benchmarks || !E.benchmarks.ex1 || !E.benchmarks.ex1.note) return '';
    return '<div class="callout callout-warn"><span class="callout-icon">⚠</span><div><strong>例1 原书印刷说明（合同 §10.2）：</strong>' +
      esc(E.benchmarks.ex1.note) + '</div></div>';
  }

  function renderBenchmarkPanel() {
    var el = $('#benchmark-regression');
    if (!el) return;
    var E = JK.data && JK.data.examples;
    if (!E || !E.benchmarks) {
      el.innerHTML = '<div class="empty"><span class="empty-icon">◫</span>算例对照数据未加载（js/data/examples.js 未提供 benchmarks）。</div>';
      return;
    }
    var s = getState();
    var type = resolveType(s);
    var H = parseNum(s.section && s.section.H) || 0;
    var run = currentRun();
    var matched = matchExampleId();
    var html = '';

    // 匹配表
    var matchRows = ['ex1', 'ex2', 'ex3'].map(function (id) {
      var ex = E[id];
      if (!ex) return '';
      var et = SUPPORT_LABEL[ex.section.support_type] || ex.section.support_type;
      var isMatch = id === matched;
      return '<tr' + (isMatch ? ' class="row-match"' : '') + '><td class="mono">' + esc(id) + '</td><td>' +
        esc((E.benchmarks[id] && E.benchmarks[id].title) || id) + '</td><td class="num">' + fmtNum(parseNum(ex.section.H) || 0, 2) +
        '</td><td>' + esc(et) + '</td><td>' + (isMatch ? '<span class="badge badge-sm badge-verified">近似匹配</span>' : '<span class="badge badge-sm badge-idle">不匹配</span>') + '</td></tr>';
    }).join('');
    html += '<div class="callout callout-info" style="margin-top:0;"><span class="callout-icon">ⓘ</span><div>' +
      '当前工程：' + esc(SUPPORT_LABEL[type] || '') + '，H=' + fmtNum(H, 2) + ' m。按「支护类型相同且 H 相差 ≤1 m」近似匹配内置算例；' +
      '匹配时可直接用当前计算结果对照原书值，也可点击「运行三算例回归」逐项电算互检。</div></div>';
    html += '<div class="table-scroll"><table class="table"><thead><tr><th style="width:64px;">算例</th><th>名称</th>' +
      '<th style="width:88px;">H (m)</th><th style="width:100px;">支护类型</th><th style="width:110px;">匹配状态</th></tr></thead><tbody>' +
      matchRows + '</tbody></table></div>';

    if (matched) {
      html += '<h4 class="bench-title">' + esc((E.benchmarks[matched] && E.benchmarks[matched].title) || matched) +
        '<span class="muted"> · ' + esc((E.benchmarks[matched] && E.benchmarks[matched].page) || '') + ' · 容差 ±' + (BENCH_TOL[matched] || 5) + '%</span></h4>';
      if (run) {
        html += benchRowsTableHtml(matched, run, s);
        if (matched === 'ex1') {
          html += '<p class="hint-line">hd / Mmax / Vmax 的偏差源于原书两处中间量印刷不自洽（pa5下、O 点被动强度），书末 hd=4.48 m、Mmax=492.29 kN·m、Vmax=243.43 kN 无法由书中公式复算；本工具按公式正确计算，属预期差异（合同 §10.2）。</p>';
        }
      } else {
        html += '<div class="callout callout-warn"><span class="callout-icon">⚠</span><div>当前工程已匹配 ' + esc(matched) + '，但尚未计算。请先在「③ 计算与结果」完成计算，此处即显示「原书值 / 本工具值 / 偏差%」。</div></div>';
      }
    } else {
      html += '<div class="callout callout-warn"><span class="callout-icon">⚠</span><div>当前工程与内置算例不近似匹配。可点击「⟳ 运行三算例回归」依次载入例 1/2/3 计算并对照原书值（结束后自动还原当前工程参数）。</div></div>';
    }

    html += benchNoteHtml();

    if (ui.regression) {
      var reg = ui.regression;
      var ids = ['ex1', 'ex2', 'ex3'];
      html += '<h4 class="bench-title">三算例回归结果 <span class="muted">· ' + esc(shortTime(reg.at)) + ' · 浏览器内依次载入示例 → 计算 → 还原当前工程</span></h4>';
      ids.forEach(function (id) {
        var d = reg.data && reg.data[id];
        if (!d) return;
        var bm = E.benchmarks[id] || {};
        html += '<div class="bench-block"><div class="bench-block-head"><b>' + esc(bm.title || id) + '</b> ' +
          (d.error ? '<span class="badge badge-sm badge-failed">失败</span>' :
            '<span class="badge badge-sm badge-verified">' + esc(d.status || '—') + '</span>' +
            '<span class="mini-note">结果 ' + (d.results || 0) + ' 条 · 校验 ' + (d.checks || 0) + ' 项</span>') + '</div>';
        if (d.error) {
          html += '<div class="callout callout-error" style="margin:6px 0;"><span class="callout-icon">✗</span><div>' + esc(d.error) + '</div></div>';
        } else {
          var rows = (BENCH_ROWS[id] || []).map(function (row) {
            var book = bm.book ? bm.book[row.key] : undefined;
            if (book === undefined || book === null) return '';
            var tool = d.values ? d.values[row.key] : null;
            var bookTxt = typeof book === 'number' ? fmtNum(book, row.dec != null ? row.dec : 2) : String(book);
            var toolTxt = typeof tool === 'number' ? fmtNum(tool, row.dec != null ? row.dec : 2) : (tool === null || tool === undefined ? '<span class="muted">—</span>' : String(tool));
            var dev = (typeof book === 'number' && typeof tool === 'number')
              ? devCellHtml(book, tool, BENCH_TOL[id] || 5)
              : (tool === null || tool === undefined ? '<span class="muted">—</span>' : (String(tool) === String(book) ? '<span class="dev dev-ok">一致</span>' : '<span class="dev dev-bad">不一致</span>'));
            return '<tr><td>' + esc(row.label) + '</td><td class="num">' + bookTxt + '</td><td class="num">' + toolTxt +
              '</td><td>' + esc(row.unit || '') + '</td><td>' + dev + '</td></tr>';
          }).join('');
          html += '<div class="table-scroll"><table class="table bench-table"><thead><tr><th>指标</th>' +
            '<th style="width:110px;">原书值</th><th style="width:110px;">本工具值</th><th style="width:64px;">单位</th><th style="width:90px;">偏差</th>' +
            '</tr></thead><tbody>' + rows + '</tbody></table></div>';
        }
        html += '</div>';
      });
    }
    el.innerHTML = html;
  }

  function runBenchmarkRegression() {
    if (ui.regressionRunning) return;
    var E = JK.data && JK.data.examples;
    if (!E) { toast('示例数据未加载，无法运行回归', 'error'); return; }
    if (!JK.engine || typeof JK.engine.runAll !== 'function') { toast('计算引擎未就绪，无法运行算例回归', 'error'); return; }
    ui.regressionRunning = true;
    var btn = $('#btn-run-regression');
    if (btn) { btn.disabled = true; btn.textContent = '回归运行中…'; }
    var saved = null;
    try { saved = JSON.stringify(getState()); } catch (e) { saved = null; }
    var result = { at: new Date().toISOString(), data: {} };
    var ids = ['ex1', 'ex2', 'ex3'];
    function restoreAndFinish() {
      if (saved) {
        try { JK.store.state = JSON.parse(saved); JK.store.save(); } catch (e) { /* 忽略 */ }
      }
      try { ensureShape(); } catch (e) { /* 忽略 */ }
      ui.regressionRunning = false;
      if (btn) { btn.disabled = false; btn.textContent = '⟳ 运行三算例回归'; }
      ui.regression = result;
      try { renderAll(); } catch (e) { /* 忽略渲染异常，保留已算数据 */ }
      var okCount = ids.filter(function (id) { return result.data[id] && !result.data[id].error; }).length;
      toast('三算例回归完成：' + okCount + '/3 成功，当前工程参数已还原', okCount === 3 ? 'ok' : 'warn');
    }
    function step(i) {
      if (i >= ids.length) { restoreAndFinish(); return; }
      var id = ids[i];
      var ex = E[id];
      if (!ex) { result.data[id] = { error: '示例数据缺失' }; step(i + 1); return; }
      var run;
      try {
        if (JK.store && typeof JK.store.loadExample === 'function') JK.store.loadExample(id);
        else { JK.store.state = clone(ex); JK.store.save(); }
        ensureShape();
        run = JK.engine.runAll();
      } catch (e) {
        result.data[id] = { error: '载入 / 计算异常：' + (e && e.message ? e.message : e) };
        step(i + 1);
        return;
      }
      Promise.resolve(run).then(function (runObj) {
        var values = {};
        (BENCH_ROWS[id] || []).forEach(function (row) {
          var v = benchToolValue(row, runObj, getState());
          values[row.key] = (v === undefined) ? null : v;
        });
        result.data[id] = {
          status: runObj && runObj.status,
          results: (runObj && runObj.results || []).length,
          checks: (runObj && runObj.checks || []).length,
          values: values
        };
        step(i + 1);
      }, function (e) {
        result.data[id] = { error: '计算失败：' + (e && e.message ? e.message : e) };
        step(i + 1);
      });
    }
    step(0);
  }

  function renderReportTab() {
    var run = currentRun();
    renderReportPreview(run);
    renderReportStatus(run);
    renderBenchmarkPanel();
  }

  /* =================================================================
   * 九、标签页切换 / 事件委托
   * ================================================================= */
  var TABS = ['input', 'scheme', 'calc', 'check', 'ai', 'report'];

  function showTab(name) {
    if (TABS.indexOf(name) < 0) name = 'input';
    ui.currentTab = name;
    TABS.forEach(function (t) {
      var btn = $('#tab-' + t);
      var panel = $('#panel-' + t);
      var active = (t === name);
      if (btn) {
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-selected', active ? 'true' : 'false');
      }
      if (panel) {
        panel.classList.toggle('is-active', active);
        panel.hidden = !active;
      }
    });
    if (name === 'input') renderInputTab();
    else if (name === 'scheme') renderSchemeTab();
    else if (name === 'calc') renderCalcTab();
    else if (name === 'check') renderCheckTab();
    else if (name === 'ai') renderAiTab();
    else if (name === 'report') renderReportTab();
    renderHeader();
    requestAnimationFrame(redrawDiagrams);
  }

  function closestEl(el, selector) {
    if (!el || !el.closest) return null;
    try { return el.closest(selector); } catch (e) { return null; }
  }

  function onClick(e) {
    var t = e.target;
    if (!t || !t.tagName) return;
    if (closestEl(t, '#btn-help')) { openHelp(); return; }
    if (closestEl(t, '[data-close-help]')) { closeHelp(); return; }
    var tab = closestEl(t, '.tab[data-tab]');
    if (tab) { showTab(tab.getAttribute('data-tab')); return; }
    var exMap = { 'btn-load-ex1': 'ex1', 'btn-load-ex2': 'ex2', 'btn-load-ex3': 'ex3', 'btn-load-check': 'check1' };
    for (var k in exMap) {
      if (closestEl(t, '#' + k)) { loadExample(exMap[k]); return; }
    }
    if (closestEl(t, '#btn-reset-project')) { resetProject(); return; }
    if (closestEl(t, '#btn-add-layer')) { addLayer(); return; }
    var rmLayer = closestEl(t, '[data-remove-layer]');
    if (rmLayer) { removeLayer(Number(rmLayer.getAttribute('data-remove-layer'))); return; }
    var setType = closestEl(t, '[data-set-type]');
    if (setType) { setSupportType(setType.getAttribute('data-set-type')); return; }
    var addBtn = closestEl(t, '[data-add]');
    if (addBtn) {
      var kind = addBtn.getAttribute('data-add');
      if (kind === 'anchor') addAnchor();
      else if (kind === 'nail') addNail();
      return;
    }
    var rmAnchor = closestEl(t, '[data-remove-anchor]');
    if (rmAnchor) { removeAnchor(Number(rmAnchor.getAttribute('data-remove-anchor'))); return; }
    var rmNail = closestEl(t, '[data-remove-nail]');
    if (rmNail) { removeNail(Number(rmNail.getAttribute('data-remove-nail'))); return; }
    if (closestEl(t, '#btn-run')) { runAllFlow(false); return; }
    if (closestEl(t, '#btn-run-force')) { runAllFlow(true); return; }
    if (closestEl(t, '#btn-adopt-emb')) { adoptSuggestedValues(); return; }
    if (closestEl(t, '#btn-selfcheck')) { runSelfCheck(); return; }
    var expand = closestEl(t, '[data-expand-subst]');
    if (expand) {
      e.stopPropagation();
      var tr = closestEl(expand, 'tr');
      if (tr) {
        var open = tr.classList.toggle('is-expanded');
        expand.textContent = open ? '收起' : '展开';
      }
      return;
    }
    var traceEl = closestEl(t, '[data-trace]');
    if (traceEl) {
      var code = traceEl.getAttribute('data-trace');
      if (code) { selectTrace(code); }
      return;
    }
    if (closestEl(t, '#btn-ai-send')) { sendAiChat(); return; }
    if (closestEl(t, '#btn-ai-save')) { saveAiKey(); return; }
    if (closestEl(t, '#btn-ai-clear')) { clearAiKey(); return; }
    if (closestEl(t, '#btn-ai-organize')) { aiQuickAction('organize'); return; }
    if (closestEl(t, '#btn-ai-review')) { aiQuickAction('review'); return; }
    if (closestEl(t, '#btn-ai-explain')) { aiQuickAction('explain'); return; }
    if (closestEl(t, '#btn-ai-report')) { aiQuickAction('reportText'); return; }
    if (closestEl(t, '#btn-export-word')) { exportWord(); return; }
    if (closestEl(t, '#btn-print')) { printReport(); return; }
    if (closestEl(t, '[data-action="report-body"]')) { showReportBody(); return; }
    if (closestEl(t, '#btn-run-regression')) { runBenchmarkRegression(); return; }
  }

  function isSelectEl(el) { return el && el.tagName === 'SELECT'; }

  function onFieldInput(e) {
    var t = e.target;
    if (!t || !t.getAttribute) return;
    if (!t.getAttribute('data-path')) return;
    if (isSelectEl(t)) return;
    applyField(t);
  }

  function onFieldChange(e) {
    var t = e.target;
    if (!t || !t.getAttribute) return;
    var path = t.getAttribute('data-path');
    if (!path) {
      if (t.id === 'rule-filter') { ui.ruleFilter = t.value; renderRuleTable(); }
      else if (t.id === 'trace-select') { ui.traceCode = t.value; renderTrace(); }
      return;
    }
    applyField(t);
  }

  function onKeydown(e) {
    if (e.key === 'Escape') { closeHelp(); return; }
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      var ai = $('#ai-input');
      if (ai && document.activeElement === ai) { e.preventDefault(); sendAiChat(); }
    }
  }

  function setInputValueIfIdle(path, value) {
    var el = document.querySelector('[data-path="' + path + '"]');
    if (el && document.activeElement !== el) el.value = (value === null || value === undefined) ? '' : value;
  }

  function syncElevation(changedPath) {
    var s = getState();
    var H = parseNum(s.section.H);
    var ground = parseNum(s.section.ground_elev);
    var pit = parseNum(s.section.pit_bottom_elev);
    if (changedPath === 'section.H') {
      if (H !== null && ground !== null) {
        s.section.pit_bottom_elev = +(ground - H).toFixed(2);
        setInputValueIfIdle('section.pit_bottom_elev', s.section.pit_bottom_elev);
      }
    } else if (ground !== null && pit !== null) {
      var h = +(ground - pit).toFixed(2);
      if (h > 0) {
        s.section.H = h;
        setInputValueIfIdle('section.H', h);
      }
    }
  }

  function syncFaceToAllNails() {
    var s = getState();
    var nails = s.scheme.nails || [];
    if (!nails.length) return;
    var face = clone(nails[0].face);
    for (var i = 1; i < nails.length; i++) nails[i].face = clone(face);
  }

  function applyField(el) {
    var path = el.getAttribute('data-path');
    if (!path) return;
    var vt = el.getAttribute('data-valuetype') || 'string';
    var raw = el.value;
    var val;
    if (vt === 'number') {
      if (raw === '' || raw === null || raw === undefined) val = null;
      else { val = Number(raw); if (!isFinite(val)) val = null; }
    } else {
      val = raw;
    }
    applyStatePath(path, val);
  }

  function applyStatePath(path, val) {
    var s = getState();
    setPath(s, path, val);
    if (path === 'section.H' || path === 'section.ground_elev' || path === 'section.pit_bottom_elev') {
      syncElevation(path);
    }
    if (path === 'section.support_type') {
      s.scheme.type = val;
      saveState();
      renderSchemeTab();
      renderLayerSummary();
      renderHeader();
      return;
    }
    if (path === 'scheme.type') {
      s.section.support_type = val;
      saveState();
      renderSchemeTab();
      renderLayerSummary();
      renderHeader();
      return;
    }
    if (path.indexOf('scheme.nails.0.face.') === 0) {
      syncFaceToAllNails();
    }
    saveStateSoon();
    renderHeader();
    if (path.indexOf('layers.') === 0) {
      renderLayerSummary();
      renderLayerTableCounterOnly();
    }
    if (path.indexOf('scheme.pile.') === 0 || path === 'section.H' || path === 'section.pit_bottom_elev') {
      updatePileDerived();
      renderLayerSummary();
    }
  }

  function renderLayerTableCounterOnly() {
    var s = getState();
    var el = $('#layer-count-note');
    if (el) el.textContent = '共 ' + ((s.layers || []).length) + ' 层';
  }

  /* =================================================================
   * 十、示例 / 重置 / 计算 / 自检
   * ================================================================= */
  function loadExample(id) {
    var store = getStore();
    if (!store || typeof store.loadExample !== 'function') {
      toast('示例数据模块未就绪（js/store.js / js/data/examples.js 未加载）', 'warn');
      return;
    }
    try {
      var result = store.loadExample(id);
      Promise.resolve(result).then(function () {
        try {
          ensureShape();
          ui.traceCode = null;
          ui.precheck = null;
          ui.regression = null;
          renderAll();
          showTab('input');
          var name = (getState().project && getState().project.name) || id;
          toast('已载入示例 ' + id + '：' + name, 'ok');
        } catch (err) {
          toast('载入示例后界面刷新失败：' + (err && err.message ? err.message : err), 'error');
        }
      }, function (err) {
        toast('载入示例失败：' + (err && err.message ? err.message : err), 'error');
      });
    } catch (e) {
      toast('载入示例失败：' + (e && e.message ? e.message : e), 'error');
    }
  }

  function resetProject() {
    if (!window.confirm('确定恢复默认参数吗？当前工程未导出的修改将丢失。')) return;
    var store = getStore();
    try {
      if (typeof store.reset === 'function') store.reset();
      else { store.state = defaultState(); store.save(); }
    } catch (e) {
      store.state = defaultState();
      try { store.save(); } catch (e2) { /* 忽略 */ }
    }
    ensureShape();
    ui.traceCode = null;
    ui.precheck = null;
    ui.regression = null;
    renderAll();
    toast('已恢复默认参数', 'ok');
  }

  async function runAllFlow(force) {
    if (ui.running) return;
    var engine = JK.engine;
    if (!engine || typeof engine.runAll !== 'function') {
      toast('计算引擎未就绪（js/engine.js 未加载）', 'error');
      return;
    }
    ui.running = true;
    var btn = $('#btn-run');
    var oldText = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '计算中…'; }
    var badgeEl = $('#run-status');
    if (badgeEl) { badgeEl.className = 'badge badge-running'; badgeEl.textContent = '计算中…'; }
    try {
      if (!force && typeof engine.precheck === 'function') {
        var pre = null;
        try { pre = engine.precheck(); } catch (e) { pre = null; }
        ui.precheck = pre;
        renderPrecheckArea(currentRun());
        var missing = (pre && pre.missing) || [];
        var errs = (pre && pre.errors) || [];
        if (missing.length || errs.length) {
          toast('预检未通过：缺参 ' + missing.length + ' 项' + (errs.length ? ('、错误 ' + errs.length + ' 项') : '') + '，请补齐后再计算（或点「忽略预检」）', 'warn');
          renderHeader();
          return;
        }
      }
      var run = await engine.runAll();
      if (!run) throw new Error('引擎未返回运行结果');
      ui.precheck = run.precheck || null;
      ui.lastRunId = run.run_id;
      ui.aiReportTexts = null; // 新一次计算后，旧 AI 报告文字作废
      renderHeader();
      showTab('calc');
      if (run.status === 'manual') toast('存在阻断级校验不通过，已转人工（灰·升级）', 'warn');
      else if (run.status === 'verified') toast('计算完成，校验全部通过', 'ok');
      else if (run.status === 'blocked') toast('参数不齐备，任务未启动：请查看预检缺项', 'error');
      else if (run.status === 'failed') toast('计算失败：请查看错误模块', 'error');
    } catch (e) {
      toast('计算异常：' + (e && e.message ? e.message : e), 'error');
      var st = getState();
      if (st) st.run = st.run || null;
      renderHeader();
    } finally {
      ui.running = false;
      if (btn) { btn.disabled = false; btn.textContent = oldText || '▶ 开始计算'; }
      var run2 = currentRun();
      updateRunBadge(run2 ? run2.status : 'idle', run2);
    }
  }

  function selectTrace(code) {
    if (!code) return;
    ui.traceCode = code;
    showTab('check');
  }

  /* ---------------- 界面自检 ---------------- */
  async function runSelfCheck() {
    var out = $('#selfcheck-output');
    var btn = $('#btn-selfcheck');
    if (btn) { btn.disabled = true; btn.textContent = '自检运行中…'; }
    var lines = [];
    var pass = 0, fail = 0, skip = 0;
    function line(s) { lines.push(s); }
    function flush() { if (out) out.textContent = lines.join('\n'); }
    function ok(name, extra) { pass++; line('  ✓ ' + name + (extra ? ' — ' + extra : '')); flush(); }
    function bad(name, extra) { fail++; line('  ✗ ' + name + (extra ? ' — ' + extra : '')); flush(); }
    function skipIt(name, extra) { skip++; line('  ○ ' + name + (extra ? ' — ' + extra : '')); flush(); }
    function moduleExists(fn) { try { return !!fn(); } catch (e) { return false; } }

    line('【基坑计算 AI 工具 · 界面自检】' + new Date().toLocaleString());
    line('页面：' + location.href);
    line('');

    // 1. 模块存在性
    line('一、模块存在性（window.JK 命名空间）');
    var calcModules = [
      ['ty', '土压力'], ['emb', '嵌固深度'], ['int', '桩身内力'], ['reb', '桩身配筋'], ['cro', '冠梁'],
      ['anc', '桩锚'], ['nail', '土钉墙'], ['stb', '稳定性'], ['dew', '降水']
    ];
    var required = [
      ['JK.data.formulas', '公式卡', function () { return JK.data && JK.data.formulas; }],
      ['JK.rules', '规则库', function () { return JK.rules; }],
      ['JK.data.examples', '示例工程', function () { return JK.data && JK.data.examples; }],
      ['JK.store', '状态与持久化', function () { return JK.store; }],
      ['JK.engine', '计算编排引擎', function () { return JK.engine; }],
      ['JK.report', '计算书导出', function () { return JK.report; }],
      ['JK.ui', '界面层', function () { return JK.ui; }]
    ];
    calcModules.forEach(function (m) {
      required.push(['JK.calc.' + m[0], '计算模块 ' + m[1], function () { return JK.calc && JK.calc[m[0]]; }]);
    });
    required.forEach(function (spec) {
      if (moduleExists(spec[2])) ok(spec[0] + '（' + spec[1] + '）');
      else bad(spec[0] + '（' + spec[1] + '）', '未加载');
    });
    if (moduleExists(function () { return JK.ai; })) ok('JK.ai（AI 接入，接口：' + Object.keys(JK.ai).slice(0, 6).join('、') + '）');
    else skipIt('JK.ai（AI 接入）', '未加载——不影响离线计算与导出');

    // 2. DOM 元素完整性
    line('');
    line('二、合同 §8 元素 id 完整性');
    var requiredIds = ['#app', '#tab-input', '#tab-scheme', '#tab-calc', '#tab-check', '#tab-ai', '#tab-report',
      '#btn-run', '#run-status', '#result-summary', '#trace-panel', '#ai-log', '#ai-input', '#btn-ai-send',
      '#btn-export-word', '#btn-load-ex1', '#btn-load-ex2', '#btn-load-ex3', '#btn-selfcheck', '#btn-adopt-emb'];
    var missingIds = requiredIds.filter(function (id) { return !$(id); });
    if (!missingIds.length) ok('全部 ' + requiredIds.length + ' 个必需 id 存在');
    else bad('缺少元素：' + missingIds.join('、'));

    // 3. 示例数据 + 引擎计算（例 1）
    line('');
    line('三、示例加载 → 预检 → 计算（例 1）');
    var saved = null;
    try { saved = JSON.stringify(getState()); } catch (e) { saved = null; }
    try {
      var E = JK.data && JK.data.examples;
      if (!E) {
        bad('示例数据 JK.data.examples', '未加载');
      } else {
        var allEx = ['ex1', 'ex2', 'ex3'].every(function (id) { return !!E[id]; });
        if (allEx) ok('示例工程 ex1 / ex2 / ex3 数据齐全', 'ex1 H=' + E.ex1.section.H + ' m，ex2 H=' + E.ex2.section.H + ' m，ex3 H=' + E.ex3.section.H + ' m');
        else bad('示例工程数据', '缺少 ex1/ex2/ex3 至少一项');
        if (typeof getStore().loadExample !== 'function') {
          bad('JK.store.loadExample', '接口不存在');
        } else {
          try {
            await Promise.resolve(getStore().loadExample('ex1'));
            ensureShape();
            var st = getState();
            ok('载入示例 1', (st.project.name || '—') + '，H=' + st.section.H + ' m，' + (st.layers || []).length + ' 层土');
          } catch (e) {
            bad('载入示例 1', e && e.message ? e.message : String(e));
          }
        }
      }

      // 预检
      if (JK.engine && typeof JK.engine.precheck === 'function') {
        try {
          var pre = JK.engine.precheck();
          var pMissing = (pre && pre.missing || []).length;
          var pWarn = (pre && pre.warnings || []).length;
          if (pMissing === 0) ok('参数预检（L1）', '缺参 0 · 警告 ' + pWarn + ' 项');
          else bad('参数预检（L1）', '缺参 ' + pMissing + ' 项');
        } catch (e) {
          bad('参数预检（L1）', e && e.message ? e.message : String(e));
        }
      } else {
        bad('JK.engine.precheck', '接口不存在');
      }

      // runAll
      var run = null;
      if (JK.engine && typeof JK.engine.runAll === 'function') {
        try {
          run = await JK.engine.runAll();
          if (run) ok('JK.engine.runAll()', 'status=' + run.status + '，结果 ' + ((run.results || []).length) + ' 条，校验 ' + ((run.checks || []).length) + ' 项');
          else bad('JK.engine.runAll()', '返回空对象');
        } catch (e) {
          bad('JK.engine.runAll()', e && e.message ? e.message : String(e));
        }
      } else {
        bad('JK.engine.runAll', '接口不存在');
      }

      if (run) {
        if (run.errors && run.errors.length) {
          line('  · 失败模块：' + run.errors.map(function (e) { return (e.module || '?') + '（' + String(e.detail || '').slice(0, 140) + '）'; }).join('；'));
          flush();
        }
        if (run.status === 'manual') {
          line('  · 运行状态 manual：存在校验不通过项，已转人工——界面按要求显著提示、规则表标红，不隐藏结论。');
          flush();
        }
        var resultCount = (run.results || []).length;
        if (resultCount > 20) ok('结果条数', resultCount + ' 条（>20）');
        else bad('结果条数', resultCount + ' 条（偏少，示例 1 应输出多层土压力与内力结果）');
        var ruleChecks = (run.checks || []).filter(function (c) { return (c.check_type || '') === '规则校验'; });
        if (ruleChecks.length >= 22) ok('规则校验（L3）', ruleChecks.length + ' 条（合同要求 22 条）');
        else bad('规则校验（L3）', '仅 ' + ruleChecks.length + ' 条，合同要求 22 条');
        var consChecks = (run.checks || []).filter(function (c) { return (c.check_type || '') === '守恒断言'; });
        if (consChecks.length) ok('守恒断言（L2）', consChecks.length + ' 项，通过 ' + consChecks.filter(function (c) { return c.conclusion === '通过'; }).length + ' 项');
        else skipIt('守恒断言（L2）', '本次运行无断言记录');
        if (run.trace && run.trace.length) ok('追溯 trace', run.trace.length + ' 条脚本执行记录');
        else bad('追溯 trace', '缺失');
        if (run.snapshot) ok('参数快照 snapshot', 'at=' + run.snapshot.at);
        else bad('参数快照 snapshot', '缺失');
        if (run.summary && Object.keys(run.summary).length) ok('汇总 run.summary', '含 hd/L/Mmax/Ks 等字段');
        else skipIt('汇总 run.summary', '为空（界面指标卡将回退读取 results）');

        // 计算书 HTML
        line('');
        line('四、计算书导出接口');
        var reportHasBuild = JK.report && (typeof JK.report.buildHTML === 'function' || typeof JK.report.build === 'function');
        if (reportHasBuild) {
          try {
            var html;
            if (typeof JK.report.buildHTML === 'function') html = JK.report.buildHTML(run);
            else {
              var built = JK.report.build(run);
              html = (built && typeof built === 'object') ? (built.html || '') : built;
            }
            if (html && typeof html.then === 'function') html = await html;
            if (typeof html === 'string' && html.length > 100) ok('计算书 HTML 生成', html.length + ' 字符');
            else bad('计算书 HTML 生成', '返回内容为空或过短');
          } catch (e) {
            bad('计算书 HTML 生成', e && e.message ? e.message : String(e));
          }
        } else {
          bad('JK.report.build', '接口不存在');
        }
        if (JK.report && typeof JK.report.exportWord === 'function') ok('JK.report.exportWord', '接口存在');
        else bad('JK.report.exportWord', '接口不存在');
        if (JK.report && typeof JK.report.print === 'function') ok('JK.report.print', '接口存在');
        else skipIt('JK.report.print', '接口不存在（回退浏览器打印）');
      } else {
        skipIt('计算书 HTML 检查', '因引擎未产出 run 而跳过');
      }
    } finally {
      // 恢复自检前的工程状态，避免污染用户数据
      if (saved) {
        try {
          getStore().state = JSON.parse(saved);
          getStore().save();
        } catch (e) { /* 忽略 */ }
      }
      try { ensureShape(); } catch (e) { /* 忽略 */ }
    }

    // 5. 恢复与汇总
    renderAll();
    line('');
    line('五、结果');
    line('  自检结束：通过 ' + pass + ' 项，失败 ' + fail + ' 项，跳过 ' + skip + ' 项。');
    line(fail ? '  ⚠ 存在失败项，请按上方 ✗ 逐项排查。' : '  ✓ 全部必需项通过。');
    line('  说明：自检已自动还原自检前的工程参数与最近运行结果。');
    flush();
    var summaryText = lines.join('\n');
    try {
      if (window.console && console.log) {
        console.log('%c[基坑AI工具·界面自检]', 'color:#2b6cb0;font-weight:bold;');
        console.log(summaryText);
      }
    } catch (e) { /* 忽略 */ }
    if (btn) { btn.disabled = false; btn.textContent = '⚙ 运行自检'; }
    toast('自检完成：通过 ' + pass + ' / 失败 ' + fail + ' / 跳过 ' + skip, fail ? 'warn' : 'ok');
  }

  /* =================================================================
   * 十一、使用说明 / Toast
   * ================================================================= */
  function openHelp() {
    var m = $('#help-modal');
    if (!m) return;
    m.setAttribute('aria-hidden', 'false');
    var closeBtn = $('#btn-help-close');
    if (closeBtn) closeBtn.focus();
  }

  function closeHelp() {
    var m = $('#help-modal');
    if (m) m.setAttribute('aria-hidden', 'true');
  }

  function toast(msg, type) {
    var host = $('#toast-host');
    if (!host) return;
    var div = document.createElement('div');
    div.className = 'toast' + (type ? ' toast-' + type : '');
    div.textContent = String(msg == null ? '' : msg);
    host.appendChild(div);
    setTimeout(function () {
      div.classList.add('is-out');
      setTimeout(function () { if (div.parentNode) div.parentNode.removeChild(div); }, 320);
    }, type === 'error' ? 5600 : 3400);
  }

  /* =================================================================
   * 十二、初始化入口
   * ================================================================= */
  function bindEvents() {
    document.addEventListener('click', onClick, false);
    document.addEventListener('input', onFieldInput, false);
    document.addEventListener('change', onFieldChange, false);
    document.addEventListener('keydown', onKeydown, false);
    window.addEventListener('resize', debounce(redrawDiagrams, 200));
  }

  function loadAiKeyIntoModule() {
    var key = getAiKey();
    if (key && JK.ai && typeof JK.ai.setKey === 'function') {
      try { JK.ai.setKey(key); } catch (e) { /* 忽略 */ }
    }
  }

  function init() {
    if (ui.inited) { renderAll(); return; }
    try {
      ensureStore();
      var store = getStore();
      try {
        if (typeof store.load === 'function') store.load();
      } catch (e) {
        store.state = defaultState();
        toast('读取本地项目失败，已使用默认参数', 'warn');
      }
      ensureShape();
      bindEvents();
      loadAiKeyIntoModule();
      renderAll();
      showTab('input');
      if (typeof store.subscribe === 'function') {
        try {
          store.subscribe(function (reason) { if (reason === 'run') renderHeader(); });
        } catch (e) { /* 忽略 */ }
      }
      ui.inited = true;
    } catch (e) {
      try { console.error('[JK.ui] 初始化失败：', e); } catch (e2) { /* 忽略 */ }
      var app = document.getElementById('app');
      if (app) {
        var d = document.createElement('div');
        d.className = 'callout callout-error';
        d.style.margin = '20px';
        d.textContent = '界面初始化失败：' + (e && e.message ? e.message : e) + '。请确认 js/ 目录下文件完整并按 index.html 的脚本顺序加载。';
        app.insertBefore(d, app.firstChild);
      }
    }
  }

  /* ---------------- 对外接口 ---------------- */
  JK.ui = {
    version: UI_VERSION,
    init: init,
    renderAll: renderAll,
    showTab: showTab,
    selectTrace: selectTrace,
    runAllFlow: runAllFlow,
    adoptSuggestedValues: adoptSuggestedValues,
    runSelfCheck: runSelfCheck,
    runBenchmarkRegression: runBenchmarkRegression,
    getUiState: function () { return ui; },
    toast: toast
  };

  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', function () { JK.ui.init(); });
  } else {
    JK.ui.init();
  }
})();
