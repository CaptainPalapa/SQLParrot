// ABOUTME: Runs snapshot and rollback against a real SQL Server, on throwaway databases only
// ABOUTME: Usage: SQL_SERVER, SQL_PORT, SQL_USERNAME, SQL_PASSWORD, SNAPSHOT_PATH, then `npm run test:live`

// Kept out of Jest on purpose: it needs a live server. It creates two databases
// named sptest_<random>_*, starts the backend with its own empty metadata store,
// and drops everything it created at the end. It never calls the verify or cleanup
// endpoints, because those act on every snapshot on the server.

const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sql = require('mssql');

const tag = crypto.randomBytes(4).toString('hex');
const DATABASES = [`sptest_${tag}_a`, `sptest_${tag}_b`];
const API_PORT = process.env.LIVE_TEST_API_PORT || '3999';
const API = `http://127.0.0.1:${API_PORT}`;
const SNAPSHOT_PATH = process.env.SNAPSHOT_PATH || '/var/opt/mssql/snapshots';

const connection = {
  server: process.env.SQL_SERVER || 'localhost',
  port: Number(process.env.SQL_PORT) || 1433,
  user: process.env.SQL_USERNAME,
  password: process.env.SQL_PASSWORD,
  options: { encrypt: false, trustServerCertificate: true },
};

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `\n      expected ${JSON.stringify(expected)}\n      actual   ${JSON.stringify(actual)}`}`);
  if (!ok) throw new Error(`Check failed: ${label}`);
}

async function api(method, route, body) {
  const response = await fetch(API + route, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  const json = await response.json();
  if (!response.ok || json.success === false) {
    throw new Error(`${method} ${route} returned ${response.status}: ${JSON.stringify(json)}`);
  }
  return json;
}

async function main() {
  if (!connection.user || !connection.password) {
    throw new Error('Set SQL_USERNAME and SQL_PASSWORD first.');
  }

  // Outside the pool that backend/server.js uses, so its restores cannot close this one.
  const admin = await new sql.ConnectionPool(connection).connect();
  const query = async (text) => (await admin.request().query(text)).recordset;
  const others = () => query(`
    SELECT name, state_desc, user_access_desc, DB_NAME(source_database_id) AS source
    FROM sys.databases WHERE name NOT LIKE '%sptest[_]${tag}%' ORDER BY name`);
  const values = async () => {
    const result = [];
    for (const db of DATABASES) {
      result.push((await query(`SELECT value FROM [${db}].dbo.items ORDER BY id`)).map((r) => r.value));
    }
    return result;
  };
  const setValue = async (value) => {
    for (const db of DATABASES) await query(`UPDATE [${db}].dbo.items SET value = '${value}'`);
  };

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlparrot-live-'));
  fs.mkdirSync(path.join(workDir, 'data'));
  let backend;
  let before;

  try {
    before = await others();
    console.log((await query('SELECT @@VERSION AS v'))[0].v.split('\n')[0]);
    console.log(`Throwaway databases: ${DATABASES.join(', ')}`);

    for (const db of DATABASES) {
      await query(`CREATE DATABASE [${db}]`);
      await query(`CREATE TABLE [${db}].dbo.items (id INT PRIMARY KEY, value NVARCHAR(50))`);
      await query(`INSERT INTO [${db}].dbo.items VALUES (1, 'original'), (2, 'original')`);
    }

    // No SQL_* values: the backend runs a server-wide cleanup when it starts with a
    // connection configured. The profile is added after startup instead.
    const env = {
      ...process.env, PORT: API_PORT, NODE_ENV: 'production', UI_PASSWORD: '',
      SQL_SERVER: '', SQL_USERNAME: '', SQL_PASSWORD: '',
    };
    const log = fs.openSync(path.join(workDir, 'backend.log'), 'w');
    backend = spawn(process.execPath, [path.join(__dirname, '..', 'backend', 'server.js')], {
      cwd: workDir, env, stdio: ['ignore', log, log],
    });
    for (let i = 0; ; i++) {
      try {
        await fetch(`${API}/api/health`);
        break;
      } catch (error) {
        if (i > 40 || backend.exitCode !== null) {
          throw new Error(`Backend did not start:\n${fs.readFileSync(path.join(workDir, 'backend.log'), 'utf8')}`);
        }
        await wait(500);
      }
    }
    await wait(1500);

    const profiles = (await api('GET', '/api/profiles')).data || [];
    check('test backend starts with no saved connection', profiles.length, 0);
    await api('POST', '/api/profiles', {
      name: 'live-test', host: connection.server, port: connection.port,
      username: connection.user, password: connection.password,
      trustCertificate: true, snapshotPath: SNAPSHOT_PATH, isActive: true,
    });

    const group = (await api('POST', '/api/groups', { name: `sptest${tag}`, databases: DATABASES })).data;
    const snap = async (name) => (await api('POST', `/api/groups/${group.id}/snapshots`, { snapshotName: name })).data.snapshot;
    const mine = async () => (await query(`
      SELECT name FROM sys.databases WHERE source_database_id IS NOT NULL AND name LIKE '%sptest[_]${tag}%'`)).length;

    const first = await snap('first');
    check('first snapshot covers both databases', await mine(), 2);
    await setValue('second');
    await snap('second');
    check('second snapshot adds two more', await mine(), 4);
    await setValue('unwanted');

    // An open session on the database must not block the rollback.
    const busy = await new sql.ConnectionPool({ ...connection, database: DATABASES[0] }).connect();
    busy.on('error', () => {});
    await busy.request().query('SELECT 1');

    await api('POST', `/api/snapshots/${first.id}/rollback`);
    await busy.close().catch(() => {});
    check('rollback restores both databases', await values(), [['original', 'original'], ['original', 'original']]);
    const states = await query(`
      SELECT state_desc, user_access_desc FROM sys.databases WHERE name IN ('${DATABASES.join("','")}')`);
    check('both databases are online and open to all users', states,
      DATABASES.map(() => ({ state_desc: 'ONLINE', user_access_desc: 'MULTI_USER' })));

    const left = (await api('GET', `/api/groups/${group.id}/snapshots`));
    const list = Array.isArray(left) ? left : left.data?.snapshots || left.data || left.snapshots || [];
    for (const s of list) await api('DELETE', `/api/snapshots/${s.id}`);
    check('deleting the remaining snapshots leaves none', await mine(), 0);
  } finally {
    if (backend && backend.exitCode === null) {
      backend.kill();
      await wait(500);
    }
    const leftovers = await query(`
      SELECT name FROM sys.databases WHERE name LIKE '%sptest[_]${tag}%'
      ORDER BY CASE WHEN source_database_id IS NULL THEN 1 ELSE 0 END`);
    for (const { name } of leftovers) await query(`DROP DATABASE [${name}]`);
    const after = before && (await others());
    await admin.close();
    fs.rmSync(workDir, { recursive: true, force: true });
    if (before) check('every other database and snapshot is unchanged', after, before);
  }
  console.log('All live checks passed.');
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
