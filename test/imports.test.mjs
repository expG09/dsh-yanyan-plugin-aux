/**
 * 静态自检：`*Sync` 用到的函数必须真的 import 进来。
 *
 * 为什么要有这个：2026-11-29 的 2.9.1 里，`openSync` / `closeSync` / `copyFileSync`
 * 都被写进了代码，但 import 列表那几次替换其实没匹配上——替换脚本照样打印"已加"，
 * 于是插件跑起来只留一行 `openSync is not defined` 到诊断日志，交接写不进去，
 * 而异常被吞掉了、界面上完全看不出来。这类错误 `node --check` 也查不出（语法合法）。
 *
 * 跑法：`node test/imports.test.mjs`
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

/** 从某个文件里收集「用到的 *Sync(」与「import 进来的 *Sync」。 */
function scan(relPath) {
  const text = readFileSync(join(root, relPath), 'utf8');
  const used = new Set();
  for (const m of text.matchAll(/\b([A-Za-z]+Sync)\s*\(/g)) used.add(m[1]);
  const imported = new Set();
  // 单行与多行 import 都要认：先抓 `import { ... } from '...'` 整块，再按逗号拆
  for (const block of text.matchAll(/import\s*\{([\s\S]*?)\}\s*from\s*['"][^'"]+['"]/g)) {
    for (const part of block[1].split(',')) {
      const name = part.trim().split(/\s+as\s+/).pop();
      if (/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) imported.add(name);
    }
  }
  return { used: [...used].sort(), imported: [...imported].sort() };
}

for (const file of ['index.js', 'lib/handover.js', 'lib/settings.js', 'lib/rotate-schedule.js']) {
  test(`${file}：用到的 *Sync 都已 import`, () => {
    const { used, imported } = scan(file);
    const missing = used.filter((fn) => !imported.includes(fn));
    assert.deepEqual(missing, [], `${file} 缺少 import：${missing.join(', ')}`);
  });
}

test('index.js：用了 node:fs 但 import 块存在', () => {
  const text = readFileSync(join(root, 'index.js'), 'utf8');
  assert.ok(text.includes("from 'node:fs'"), 'index.js 应有一处 node:fs import');
});

console.log(`PASS ${passed}`);
