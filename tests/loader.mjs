// 测试加载器：在 Node 的 vm 沙箱里按 index.html 的加载顺序执行全部经典脚本，返回 window.JK
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const APP_SCRIPTS = [
  'js/data/formulas.js',
  'js/data/rules.js',
  'js/data/examples.js',
  'js/calc/ty.js',
  'js/calc/emb.js',
  'js/calc/int.js',
  'js/calc/reb.js',
  'js/calc/cro.js',
  'js/calc/anc.js',
  'js/calc/nail.js',
  'js/calc/stb.js',
  'js/calc/dew.js',
  'js/store.js',
  'js/engine.js',
  'js/ai.js',
  'js/report.js',
  'js/ui.js'
];

export function loadApp(opts = {}) {
  const storage = new Map();
  const sandbox = {
    console,
    performance: { now: () => Date.now() },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    JSON,
    Math,
    Date,
    Number,
    String,
    Array,
    Object,
    parseInt,
    parseFloat,
    isFinite,
    isNaN,
    localStorage: {
      getItem: k => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: k => storage.delete(k)
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    alert: () => {},
    confirm: () => false,
    prompt: () => null,
    location: { href: 'http://127.0.0.1:8765/', protocol: 'http:', hostname: '127.0.0.1', port: '8765' },
    navigator: { userAgent: 'node-test' }
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.document = opts.document || {
    readyState: 'loading',
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    createElement: () => ({ style: {}, classList: { add() {}, remove() {}, toggle() {} }, appendChild() {}, addEventListener() {}, setAttribute() {} }),
    body: { appendChild: () => {}, classList: { add() {}, remove() {} } },
    documentElement: { style: {} }
  };
  const context = vm.createContext(sandbox);
  const missing = [];
  for (const rel of APP_SCRIPTS) {
    const full = path.join(ROOT, rel);
    if (!fs.existsSync(full)) { missing.push(rel); continue; }
    try {
      vm.runInContext(fs.readFileSync(full, 'utf8'), context, { filename: rel });
    } catch (e) {
      e.message = rel + ' 加载失败：' + e.message;
      throw e;
    }
  }
  return { JK: sandbox.JK, window: sandbox, storage, missing, context };
}

// 允许测试只加载部分脚本（例如只测某个模块）
export function loadFiles(rels, opts = {}) {
  const storage = new Map();
  const sandbox = {
    console, performance: { now: () => Date.now() }, JSON, Math, Date, Number, String, Array, Object,
    parseInt, parseFloat, isFinite, isNaN, setTimeout, clearTimeout,
    localStorage: { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)), removeItem: k => storage.delete(k) }
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  const context = vm.createContext(sandbox);
  for (const rel of rels) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), context, { filename: rel });
  }
  return { JK: sandbox.JK, window: sandbox, storage };
}

export const CORE = [
  'js/data/formulas.js',
  'js/data/rules.js',
  'js/data/examples.js',
  'js/store.js',
  'js/engine.js'
];

// 断言工具
export function near(actual, expected, tolPct = 1, label = '') {
  const ok = typeof actual === 'number' && isFinite(actual) && Math.abs(actual - expected) <= Math.abs(expected) * tolPct / 100 + 1e-9;
  return { ok, label, actual, expected, tolPct };
}
export function makeAsserter() {
  let pass = 0, fail = 0;
  const failures = [];
  return {
    ok(cond, label) {
      if (cond) { pass++; return true; }
      fail++; failures.push(label || '未命名断言'); console.error('  ✗ ' + (label || '断言失败')); return false;
    },
    near(actual, expected, tolPct, label) {
      const r = near(actual, expected, tolPct, label);
      if (r.ok) { pass++; return true; }
      fail++; failures.push(label + '：实际 ' + actual + '，期望 ' + expected + '（容差 ' + tolPct + '%）');
      console.error('  ✗ ' + failures[failures.length - 1]);
      return false;
    },
    result() { return { pass, fail, failures }; }
  };
}
