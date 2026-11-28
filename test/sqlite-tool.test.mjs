import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sqliteTool } from '../backend/tools/sqlite-tool.mjs';

const run = promisify(execFile);

async function makeDb() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-sqlite-tool-'));
  const db = path.join(dir, 't.db');
  await run('sqlite3', [db, 'CREATE TABLE t(x); INSERT INTO t VALUES (1);']);
  return { dir, db };
}

test('sqlite query keeps a hostile query literal — no shell injection', async () => {
  const { dir, db } = await makeDb();
  const marker = path.join(dir, 'INJECTED');
  // A query whose only "threat" is shell syntax. Under interpolation the shell would expand
  // $(touch …) before sqlite3 ran; with an argv array it is inert SQL text.
  const query = `SELECT '$(touch ${marker})';`;
  const res = await sqliteTool({ db_path: db, query });
  assert.equal(res.ok, true);
  assert.ok(JSON.stringify(res.data).includes('$(touch'), 'query text must survive literally');
  await assert.rejects(fs.access(marker), 'the injected command must never run');
});

test('sqlite query keeps backtick command substitution literal', async () => {
  const { dir, db } = await makeDb();
  const marker = path.join(dir, 'INJECTED2');
  // Wrapped in a SQL string literal so the query is valid SQL, but the backticks would still
  // be command substitution for a shell interpolating the query into a command string.
  const query = `SELECT '\`touch ${marker}\`';`;
  const res = await sqliteTool({ db_path: db, query });
  assert.equal(res.ok, true);
  assert.ok(JSON.stringify(res.data).includes('`touch'), 'query text must survive literally');
  await assert.rejects(fs.access(marker), 'the injected backtick command must never run');
});

test('sqlite query runs a normal multi-statement script and returns rows', async () => {
  const { db } = await makeDb();
  const res = await sqliteTool({ db_path: db, query: 'CREATE TABLE u(a); INSERT INTO u VALUES (7); SELECT * FROM u;' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.data, [{ a: 7 }]);
});

test('sqlite tool reports failures instead of throwing', async () => {
  const res = await sqliteTool({ db_path: '/nonexistent-dir-for-test/no.db', query: 'SELECT 1;' });
  assert.equal(res.ok, false);
  assert.ok(res.error.length > 0);
  const missing = await sqliteTool({ query: 'SELECT 1;' });
  assert.equal(missing.ok, false);
  assert.ok(missing.error.includes('required'));
});
