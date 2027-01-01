// ABOUTME: Runs snapshot and rollback against a real SQL Server, on throwaway databases only
// ABOUTME: Usage: SQL_SERVER, SQL_PORT, SQL_USERNAME, SQL_PASSWORD, SNAPSHOT_PATH, then `npm run test:live`

// Kept out of Jest on purpose: it needs a live server. It creates three databases
// named sptest_<random>_* and a login named sptest_<random>_login, starts the backend with its own empty metadata store,
// and drops everything it created at the end. It never calls the verify or cleanup
// endpoints, because those act on every snapshot on the server.

const { spawn, execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sql = require('mssql');
const { Client, StreamableHTTPClientTransport } = require('@modelcontextprotocol/client');

const tag = crypto.randomBytes(4).toString('hex');
const DATABASES = [`sptest_${tag}_a`, `sptest_${tag}_b`, `sptest_${tag}_c`];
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

let personHeaders = {};

async function send(method, route, body, headers) {
  const response = await fetch(API + route, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body && JSON.stringify(body),
  });
  return { response, json: await response.json() };
}

async function api(method, route, body) {
  const { response, json } = await send(method, route, body, personHeaders);
  if (!response.ok || json.success === false) {
    throw new Error(`${method} ${route} returned ${response.status}: ${JSON.stringify(json)}`);
  }
  return json;
}

// The list VSR-GO's test runner needs, done with an access key and the command line tool
async function checkAccessKeys({ group, query, values, setValue, all, mine }) {
  const usable = () => query(`
    SELECT COUNT(*) AS n FROM sys.databases
    WHERE name IN ('${DATABASES.join("','")}') AND state_desc = 'ONLINE' AND user_access_desc = 'MULTI_USER'`);
  const outside = `sptest_${tag}_outside`;
  await query(`CREATE DATABASE [${outside}]`);

  const password = crypto.randomBytes(12).toString('hex');
  await api('POST', '/api/auth/set-password', { password, confirm: password });
  personHeaders = { 'X-Session-Token': (await api('POST', '/api/auth/check-password', { password })).data.sessionToken };
  const privateGroup = (await api('POST', '/api/groups', { name: `sptest${tag}private`, databases: [outside] })).data;
  const { key } = (await api('POST', '/api/access-keys', { name: 'live-test', groupIds: [group.id] })).data;
  const asKey = (method, route, body) => send(method, route, body, { Authorization: `Bearer ${key}` });
  const cliWith = (accessKey, ...args) => new Promise((resolve) => {
    execFile(process.execPath, [path.join(__dirname, '..', 'cli', 'sqlparrot.js'), ...args, '--json'],
      { env: { ...process.env, SQLPARROT_URL: API, SQLPARROT_KEY: accessKey } },
      (error, stdout) => resolve({ code: error ? error.code : 0, out: JSON.parse(stdout) }));
  });
  const cli = (...args) => cliWith(key, ...args);

  await setValue('start');
  check('key: snapshot three databases', (await cli('snapshot', group.name, 'start')).code, 0);
  const status = (await cli('status', group.name)).out;
  check('key: the group is ready', [status.state, status.snapshot.name], ['ready', 'start']);
  for (const round of [1, 2]) {
    await setValue(`changed ${round}`);
    check(`key: restore ${round} from the same snapshot`, (await cli('rollback', group.name)).code, 0);
    check(`key: restore ${round} brings the data back`, await values(), all('start'));
  }

  const mcp = new Client({ name: 'live-test', version: '1' });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(`${API}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${key}` } },
  }));
  await setValue('changed over MCP');
  const overMcp = await mcp.callTool({ name: 'rollback', arguments: { group: group.name, snapshot: 'start' } });
  check('key: restore over MCP', overMcp.isError ?? false, false);
  check('key: restore over MCP brings the data back', await values(), all('start'));
  await mcp.close();

  // A program that reconnects the moment it is cut off, as a web app's pool does
  let hammering = true;
  let connections = 0;
  const hammer = Array.from({ length: 4 }, async () => {
    while (hammering) {
      try {
        const pool = await new sql.ConnectionPool({ ...connection, database: DATABASES[0], pool: { max: 1 } }).connect();
        pool.on('error', () => {});
        connections++;
        while (hammering) await pool.request().query('SELECT COUNT(*) FROM dbo.items');
        await pool.close();
      } catch (error) {
        await wait(5);
      }
    }
  });
  while (connections < 4) await wait(20);
  await setValue('changed 3');
  const busyRestore = await cli('rollback', group.name);
  hammering = false;
  await Promise.all(hammer);
  check('key: restore while another program keeps reconnecting', [busyRestore.code, busyRestore.out.error], [0, undefined]);
  check('key: its data is back too', await values(), all('start'));
  check('key: every database is open again', (await usable())[0].n, 3);

  const { snapshot } = status;
  const both = await Promise.all([1, 2].map(() => asKey('POST', `/api/snapshots/${snapshot.id}/rollback`)));
  check('key: of two requests at once, one runs and one is told it is busy',
    both.map(({ response, json }) => [response.status, json.busy ?? false]).sort(), [[200, false], [409, true]]);

  const refused = await asKey('POST', `/api/groups/${privateGroup.id}/snapshots`, { snapshotName: 'no' });
  check('key: a database outside its groups is refused', refused.response.status, 403);
  check('key: and got no snapshot', await mine(), 3);

  // SQL Server refuses to restore a database that is offline
  const failing = DATABASES[1];
  await setValue('changed 4');
  await query(`ALTER DATABASE [${failing}] SET OFFLINE WITH ROLLBACK IMMEDIATE`);
  const partial = await cli('rollback', group.name);
  console.log(`      it said: ${partial.out.error}`);
  check('key: a failed database gives exit code 3 and is named', [partial.code, partial.out.error.includes(failing)], [3, true]);
  await query(`ALTER DATABASE [${failing}] SET ONLINE`);
  check('key: the others were restored', await values(), DATABASES.map((d) => Array(2).fill(d === failing ? 'changed 4' : 'start')));
  check('key: no database was left locked', (await usable())[0].n, 3);
  const failed = (await cli('status', group.name)).out;
  console.log(`      status says: ${failed.lastError}`);
  check('key: the group stays marked failed', failed.state, 'failed');
  check('key: running it again works', (await cli('rollback', group.name)).code, 0);
  check('key: and everything is back', await values(), all('start'));
  check('key: the group is ready again', (await cli('status', group.name)).out.state, 'ready');

  // A key that makes its own databases, for a login with no other rights
  const login = `sptest_${tag}_login`;
  const loginPassword = `${crypto.randomBytes(12).toString('hex')}!Aa`;
  await query(`CREATE LOGIN [${login}] WITH PASSWORD = '${loginPassword}'`);
  const [profile] = (await api('GET', '/api/profiles')).data;
  const creator = (await api('POST', '/api/access-keys', { name: 'creator', createProfileId: profile.id, databaseLogin: login })).data.key;
  const creatorCli = (...args) => cliWith(creator, ...args);
  const ownDb = `sptest_${tag}_own`;
  const exists = async () => (await query(`SELECT COUNT(*) AS n FROM sys.databases WHERE name = '${ownDb}'`))[0].n;
  check('creator: an existing database is refused', [(await creatorCli('create', 'Own', ownDb, outside)).code, await exists()], [1, 0]);
  check('creator: creates a database', [(await creatorCli('create', 'Own', ownDb)).code, await exists()], [0, 1]);
  const asLogin = async (text) => {
    const pool = await new sql.ConnectionPool({ ...connection, user: login, password: loginPassword, database: ownDb }).connect();
    try {
      return (await pool.request().query(text)).recordset;
    } finally {
      await pool.close();
    }
  };
  await asLogin("CREATE TABLE dbo.items (value NVARCHAR(50)); INSERT INTO dbo.items VALUES ('start')");
  check('creator: snapshots it', (await creatorCli('snapshot', 'Own', 'built')).code, 0);
  await asLogin("UPDATE dbo.items SET value = 'changed'");
  check('creator: rolls it back', (await creatorCli('rollback', 'Own')).code, 0);
  check('creator: the login still works, and the data is back', await asLogin('SELECT value FROM dbo.items'), [{ value: 'start' }]);
  check('creator: deletes it, with its snapshot', [(await creatorCli('drop', 'Own')).code, await exists()], [0, 0]);

  check('creator: creates it again', (await creatorCli('create', 'Own', ownDb)).code, 0);
  await query(`DROP DATABASE [${ownDb}]`);
  await query(`CREATE DATABASE [${ownDb}]`);
  check('creator: leaves alone a database that took its place', [(await creatorCli('drop', 'Own')).code, await exists()], [1, 1]);

  await api('DELETE', `/api/groups/${privateGroup.id}`);
  const halfGroup = (await api('POST', '/api/groups', { name: `sptest${tag}half`, databases: [outside, `sptest_${tag}_missing`] })).data;
  const before = await mine();
  const { response } = await send('POST', `/api/groups/${halfGroup.id}/snapshots`, { snapshotName: 'half' }, personHeaders);
  check('a group with one bad database keeps no snapshot at all', [response.status, await mine()], [400, before]);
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
  const all = (value) => DATABASES.map(() => [value, value]);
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
    check('first snapshot covers every database', await mine(), 3);
    await setValue('second');
    await snap('second');
    check('second snapshot adds three more', await mine(), 6);
    await setValue('unwanted');

    // An open session on the database must not block the rollback.
    const busy = await new sql.ConnectionPool({ ...connection, database: DATABASES[0] }).connect();
    busy.on('error', () => {});
    await busy.request().query('SELECT 1');

    await api('POST', `/api/snapshots/${first.id}/rollback`);
    await busy.close().catch(() => {});
    check('rollback restores every database', await values(), all('original'));
    const states = await query(`
      SELECT state_desc, user_access_desc FROM sys.databases WHERE name IN ('${DATABASES.join("','")}')`);
    check('every database is online and open to all users', states,
      DATABASES.map(() => ({ state_desc: 'ONLINE', user_access_desc: 'MULTI_USER' })));

    const left = (await api('GET', `/api/groups/${group.id}/snapshots`));
    const list = Array.isArray(left) ? left : left.data?.snapshots || left.data || left.snapshots || [];
    for (const s of list) await api('DELETE', `/api/snapshots/${s.id}`);
    check('deleting the remaining snapshots leaves none', await mine(), 0);

    await checkAccessKeys({ group, query, values, setValue, all, mine });
  } finally {
    if (backend && backend.exitCode === null) {
      backend.kill();
      await wait(500);
    }
    const leftovers = await query(`
      SELECT name FROM sys.databases WHERE name LIKE '%sptest[_]${tag}%'
      ORDER BY CASE WHEN source_database_id IS NULL THEN 1 ELSE 0 END`);
    for (const { name } of leftovers) await query(`DROP DATABASE [${name}]`);
    await query(`IF SUSER_ID('sptest_${tag}_login') IS NOT NULL DROP LOGIN [sptest_${tag}_login]`);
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
