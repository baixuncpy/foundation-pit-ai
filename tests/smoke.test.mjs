// 冒烟测试：数据/状态/预检/规则库（不依赖计算模块）
import { loadFiles, CORE, makeAsserter } from './loader.mjs';

const t = makeAsserter();
const { JK } = loadFiles(CORE);

// 1. 知识库数据完整
t.ok(JK.data && JK.data.examples && JK.data.formulas && JK.rules, '数据模块全部加载');
t.ok(JK.data.examples.ex1 && JK.data.examples.ex2 && JK.data.examples.ex3, '三个示例工程存在');
t.ok(JK.data.formulas.list.length >= 60, '公式卡数量 ≥ 60（实际 ' + JK.data.formulas.list.length + '）');
t.ok(!!JK.data.formulas.get('4.1.13'), '公式 4.1.13 可查');
t.ok(JK.rules.RULES.length === 22, '校验规则 22 条（实际 ' + JK.rules.RULES.length + '）');
t.ok(JK.rules.limitsFor(2).Khe === 1.6, '二级抗隆起限值 1.6');
t.ok(JK.rules.barArea(18) === 254.5, 'Φ18 面积 254.5 mm²');

// 2. 状态与示例
JK.store.init();
t.ok(/(例1|示例工程)/.test(JK.store.state.project.name), '默认载入示例工程/例1');
const ex2 = JK.store.loadExample && (JK.store.loadExample('ex2'), JK.store.state);
t.ok(ex2.section.H === 12 && ex2.scheme.anchors.length === 2, '例2 加载：H=12、两排锚杆');
JK.store.loadExample('ex1');
t.ok(JK.store.state.scheme.type === 'cantilever', '例1 支护类型=悬臂排桩');

// 3. 土层归一化与 ctx
const layers = JK.store.normalizeLayers();
t.ok(layers.length === 6, '例1 六层土');
t.near(layers.reduce((s, L) => s + L.thickness, 0), 29.8, 0.01, '层厚之和=29.8');
t.near(layers[2].top, 4.4, 0.01, '第3层顶埋深 4.4');
t.ok(layers[2].water_mode === 'fen' && layers[0].water_mode === 'he', '水土方式标记正确');
const ctx = JK.store.ctx();
t.ok(ctx.H === 5.4 && ctx.q === 20 && ctx.waterOut === 4.4 && ctx.waterIn === 6.0, 'ctx 基本参数');
t.ok(ctx.calcDepth === 10.0, 'ctx.calcDepth = H + hd = 10');

// 4. 预检
const pre = JK.engine.precheck();
t.ok(pre.missing.length === 0, '例1 预检无缺项（' + JSON.stringify(pre.missing) + '）');
t.ok(pre.warnings.length === 0, '例1 预检无警告（' + JSON.stringify(pre.warnings) + '）');

// 5. 缺参预检
const st = JK.store.state;
st.section.H = 0; st.load.q = -5;
const pre2 = JK.engine.precheck();
t.ok(pre2.missing.length >= 2, '缺参预检能报 missing（' + pre2.missing.length + '）');
JK.store.reset();

// 6. 规则引擎不抛异常（空结果 → 部分规则 skip）
const rules = JK.rules.runAll(JK.store.ctx(), []);
t.ok(rules.length === 22, '规则引擎返回 22 条记录');
t.ok(rules.every(r => typeof r.passed === 'boolean'), '每条规则均有结论');

// 7. 快照与持久化
const snap = JK.store.snapshot();
t.ok(snap.layers.length === 6 && snap.ctx.H === 5.4, '参数快照完整');
JK.store.save();
const raw = JK.store.exportProject();
t.ok(raw.indexOf('jkapp-project-v1') >= 0, '项目导出格式正确');

// 8. 引擎查询辅助
t.ok(JK.engine.statusText('verified') === '已核验', '状态中文映射');
t.ok(typeof JK.engine.runModule === 'function' && typeof JK.engine.runAll === 'function', '引擎接口存在');

const r = t.result();
console.log('\n冒烟测试：通过 ' + r.pass + ' 项' + (r.fail ? '，失败 ' + r.fail + ' 项' : '，全部通过'));
if (r.fail) { r.failures.forEach(f => console.log('  - ' + f)); process.exit(1); }
