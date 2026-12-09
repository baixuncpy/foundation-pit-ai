// 一键测试：逐个运行 tests 目录下的 *.test.mjs（独立 Node 进程，stdio inherit）
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const files = fs.readdirSync(DIR).filter(f => f.endsWith('.test.mjs')).sort();
let failed = 0;
const summary = [];
for (const f of files) {
  console.log('\n===== ' + f + ' =====');
  const r = spawnSync(process.execPath, [path.join(DIR, f)], { stdio: 'inherit' });
  if (r.status !== 0) { failed++; summary.push('FAIL ' + f + ' (exit ' + r.status + ')'); }
  else summary.push('PASS ' + f);
}
console.log('\n================ 测试汇总 ================');
summary.forEach(s => console.log(s));
console.log(failed ? ('\n共 ' + files.length + ' 个测试文件，失败 ' + failed + ' 个') : ('\n全部 ' + files.length + ' 个测试文件通过'));
process.exit(failed ? 1 : 0);
