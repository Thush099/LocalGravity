import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runCommandTool } from '../backend/tools/exec-tool.mjs';

const node = JSON.stringify(process.execPath);
const run = (script, more = {}) => runCommandTool({ command: `${node} -e ${JSON.stringify(script.replace(/\s*\n\s*/g, ' '))}`, cwd: os.tmpdir(), ...more });

test('long output keeps its start and its end, and says what was left out', async () => {
  const result = await run(`
    console.log('FIRST LINE');
    for (let i = 0; i < 20000; i++) console.log('line ' + i);
    console.log('LAST LINE');
    console.error('WARNING ' + 'e'.repeat(50000) + ' the real error');
    process.exitCode = 1;
  `);
  assert.equal(result.ok, false);
  assert.match(result.output, /FIRST LINE\nline 0\n/);
  assert.match(result.output, /line 19999\nLAST LINE/);
  assert.match(result.output, /WARNING e+/);
  assert.match(result.output, /the real error/);
  assert.equal(result.output.match(/[\d,]+ characters left out/g).length, 2);
  assert.ok(result.output.length < 66000, `${result.output.length} characters`);
});

test('output that fits is passed on unchanged', async () => {
  const text = 'x'.repeat(31990);
  const result = await run(`process.stdout.write('x'.repeat(31990))`);
  assert.equal(result.output, `Exit code: 0\n\nSTDOUT:\n${text}`);
});

test('a letter split between two pieces of output arrives whole', async () => {
  const seen = [];
  const result = await run(
    `process.stdout.write(Buffer.from([0xc3])); setTimeout(() => process.stdout.write(Buffer.from([0xa9, 0x21])), 200);`,
    { onStdout: (text) => seen.push(text) }
  );
  assert.match(result.output, /é!/);
  assert.equal(seen.join(''), 'é!');
});

test('a command that times out still shows its latest output', async () => {
  const result = await run(`console.log('START' + 'x'.repeat(60000) + 'STUCK HERE'); setInterval(() => {}, 1000);`, { timeout_ms: 3000 });
  assert.equal(result.ok, false);
  assert.match(result.output, /timed out[\s\S]*STARTx[\s\S]*xSTUCK HERE/);
});

test('a missing folder is named as the problem', async () => {
  const missing = path.join(await fs.realpath(os.tmpdir()), 'lg-no-such-folder');
  const result = await runCommandTool({ command: 'pwd', cwd: missing });
  assert.equal(result.ok, false);
  assert.ok(result.output.includes(`Folder does not exist: ${missing}`), result.output);
});
