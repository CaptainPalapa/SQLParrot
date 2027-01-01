// ABOUTME: What an access key can and cannot do, run against real SQLite storage
// ABOUTME: Also covers the command line tool and the MCP server, over HTTP to the same app

const fs = require('fs');
const os = require('os');
const path = require('path');

// The storage picks its file from the working directory
const repoDir = process.cwd();
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlparrot-keys-'));
process.chdir(workDir);

jest.mock('mssql');
const sql = require('mssql');
const request = require('supertest');
const { Client, StreamableHTTPClientTransport } = require('@modelcontextprotocol/client');
const { createFakeSqlServer } = require('./helpers/fakeSqlServer');
const MetadataStorage = require('../backend/utils/metadataStorageSqlite');
const app = require('../backend/server');
const cli = require('../cli/sqlparrot');

const PASSWORD = 'a-real-password';
let storage;
let server;
let session;
let mine;
let theirs;
let otherServer;
let key;
let fake;

const asPerson = (r) => r.set('X-Session-Token', session);
const asKey = (r, k = key) => r.set('Authorization', `Bearer ${k}`);

const snapshotFor = (id, group, sequence = 1) => ({
  id, groupId: group.id, groupName: group.name, displayName: id, sequence,
  databaseSnapshots: group.databases.map((d) => ({ database: d, snapshotName: `${id}_${d}`, success: true })),
});

function useSqlServer(options = {}) {
  fake = createFakeSqlServer(options);
  sql.connect = jest.fn(async () => fake.pool);
}

// Every snapshot in metadata also exists on the pretend server
async function serverSnapshots() {
  return (await storage.getAllSnapshots()).flatMap((s) =>
    s.databaseSnapshots.map((d) => ({ name: d.snapshotName, source: d.database })));
}

beforeAll(async () => {
  storage = new MetadataStorage();
  await storage.initialize();
  const profile = (name, host, isActive) => storage.createProfile({
    name, host, port: 1433, username: 'u', password: 'p', snapshotPath: '/snaps', isActive,
  }).profile;
  const first = profile('first', 'first-host', true);
  const second = profile('second', 'second-host', false);
  storage.setActiveProfile(first.id);

  mine = { id: 'group-mine', name: 'Mine', databases: ['db_a', 'db_b'], profileId: first.id };
  theirs = { id: 'group-theirs', name: 'Theirs', databases: ['db_private'], profileId: first.id };
  otherServer = { id: 'group-other', name: 'Other Server', databases: ['db_a'], profileId: second.id };
  for (const group of [mine, theirs, otherServer]) await storage.createGroup(group);

  server = app.listen(0);
});

beforeEach(async () => {
  useSqlServer();
  for (const s of await storage.getAllSnapshots()) await storage.deleteSnapshot(s.id);
  storage.getDb().exec('DELETE FROM group_errors');
});

afterAll(async () => {
  app.cleanupTimers();
  await new Promise((resolve) => server.close(resolve));
  storage.close();
  process.chdir(repoDir);
  fs.rmSync(workDir, { recursive: true, force: true });
});

describe('creating keys', () => {
  it('is refused until SQL Parrot has a password', async () => {
    const res = await request(app).post('/api/access-keys').send({ name: 'AI', groupIds: [mine.id] });
    expect(res.status).toBe(409);
  });

  it('gives the key once and stores only a hash', async () => {
    await request(app).post('/api/auth/set-password').send({ password: PASSWORD, confirm: PASSWORD }).expect(200);
    session = (await request(app).post('/api/auth/check-password').send({ password: PASSWORD })).body.data.sessionToken;

    const res = await asPerson(request(app).post('/api/access-keys'))
      .send({ name: 'AI', groupIds: [mine.id, otherServer.id] });
    expect(res.status).toBe(200);
    key = res.body.data.key;
    expect(key).toMatch(/^sqlp_.{40,}$/);

    const listed = await asPerson(request(app).get('/api/access-keys'));
    expect(listed.body.data).toHaveLength(1);
    expect(JSON.stringify(listed.body)).not.toContain(key);
    const row = storage.getDb().prepare('SELECT * FROM access_keys').get();
    expect(Object.values(row)).not.toContain(key);
  });

  it.each([
    ['no name', { groupIds: ['group-mine'] }],
    ['no groups', { name: 'x', groupIds: [] }],
    ['the password as the name', { name: PASSWORD, groupIds: ['group-mine'] }],
    ['an unknown group', { name: 'x', groupIds: ['nope'] }],
  ])('rejects %s', async (_label, body) => {
    expect((await asPerson(request(app).post('/api/access-keys')).send(body)).status).toBe(400);
  });
});

describe('what a key can reach', () => {
  it('lists only its own groups', async () => {
    const res = await asKey(request(app).get('/api/groups'));
    expect(res.body.data.groups).toEqual([mine, otherServer].map(({ id, name, databases }) => ({ id, name, databases })));
  });

  it.each([
    ['get', '/api/databases'],
    ['get', '/api/profiles'],
    ['get', '/api/settings'],
    ['get', '/api/history'],
    ['get', '/api/access-keys'],
    ['post', '/api/access-keys'],
    ['post', '/api/groups'],
    ['put', '/api/groups/group-mine'],
    ['delete', '/api/groups/group-mine'],
    ['post', '/api/profiles/x/activate'],
    ['post', '/api/snapshots/cleanup'],
    ['post', '/api/snapshots/verify'],
    ['post', '/api/snapshots/cleanup-orphaned'],
    ['post', '/api/auth/set-password'],
    ['post', '/api/auth/skip-password'],
    ['post', '/API/Snapshots/Cleanup'],
  ])('cannot %s %s', async (method, route) => {
    const res = await asKey(request(app)[method](route)).send({});
    expect(res.status).toBe(403);
    expect(fake.log).toEqual([]);
  });

  it('cannot see, snapshot, restore or delete in a group it was not given', async () => {
    await storage.addSnapshot(snapshotFor('private_1', theirs));
    const attempts = await Promise.all([
      asKey(request(app).get(`/api/groups/${theirs.id}/snapshots`)),
      asKey(request(app).get(`/api/groups/${theirs.id}/status`)),
      asKey(request(app).post(`/api/groups/${theirs.id}/snapshots`)).send({ snapshotName: 'x' }),
      asKey(request(app).post('/api/snapshots/private_1/rollback')),
      asKey(request(app).delete('/api/snapshots/private_1')),
      asKey(request(app).delete('/api/snapshots/no-such-snapshot')),
    ]);
    expect(attempts.map((r) => r.status)).toEqual(attempts.map(() => 403));
    expect(fake.log).toEqual([]);
  });

  it('is refused once unknown, rather than treated as no key', async () => {
    expect((await asKey(request(app).get('/api/groups'), 'sqlp_wrong')).status).toBe(401);
  });

  it('works on the server its group belongs to, not the one active on screen', async () => {
    await asKey(request(app).post(`/api/groups/${otherServer.id}/snapshots`)).send({ snapshotName: 'x' }).expect(200);
    expect(sql.connect.mock.calls.map(([c]) => c.server)).toEqual(['second-host']);
  });

  it('is named in the history', async () => {
    await asKey(request(app).post(`/api/groups/${mine.id}/snapshots`)).send({ snapshotName: 'x' }).expect(200);
    const details = storage.getDb().prepare("SELECT details FROM history WHERE operation_type = 'create_snapshots'").all();
    expect(details.some((d) => JSON.parse(d.details).accessKeyName === 'AI')).toBe(true);
  });
});

describe('the password gate', () => {
  it.each(['/api/groups', '/API/groups', '/Api/Groups'])('still guards %s without a session', async (route) => {
    expect((await request(app).get(route)).status).toBe(401);
  });
});

describe('snapshots and rollback', () => {
  it('keeps nothing when one database cannot be snapshotted', async () => {
    useSqlServer({ failures: [{ match: /AS SNAPSHOT OF \[db_b\]/, error: new Error('disk full') }] });
    const res = await asKey(request(app).post(`/api/groups/${mine.id}/snapshots`)).send({ snapshotName: 'x' });
    expect(res.status).toBe(400);
    expect(fake.dropped()).toEqual([expect.stringMatching(/_db_a$/)]);
    expect(await storage.getAllSnapshots()).toEqual([]);
  });

  it('says so when only some databases were restored, reopens them all, and keeps the snapshot', async () => {
    await storage.addSnapshot(snapshotFor('s1', mine));
    useSqlServer({
      snapshots: await serverSnapshots(),
      failures: [{ match: /RESTORE DATABASE \[db_b\]/, error: new Error('no access') }],
    });
    const res = await asKey(request(app).post('/api/snapshots/s1/rollback'));
    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ databasesChanged: true, restoredDatabases: ['db_a'] });
    expect(fake.reopened()).toEqual(['db_a', 'db_b']);
    expect(fake.dropped()).toEqual([]);
    expect(await storage.getAllSnapshots()).toHaveLength(1);
  });

  it('does not report success when a database is left locked', async () => {
    await storage.addSnapshot(snapshotFor('s1', mine));
    useSqlServer({
      snapshots: await serverSnapshots(),
      unusable: [{ name: 'db_a', state_desc: 'ONLINE', user_access_desc: 'SINGLE_USER' }],
    });
    const res = await asKey(request(app).post('/api/snapshots/s1/rollback'));
    expect(res.status).toBe(500);
    expect(res.body.databasesChanged).toBe(true);
    expect(res.body.error).toContain('db_a (ONLINE, SINGLE_USER)');
  });

  it('touches nothing when a snapshot it does not own is in the way', async () => {
    await storage.addSnapshot(snapshotFor('s1', mine));
    await storage.addSnapshot(snapshotFor('elsewhere', { ...otherServer, databases: ['db_a'] }));
    useSqlServer({ snapshots: await serverSnapshots() });
    const res = await asKey(request(app).post('/api/snapshots/s1/rollback'));
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ databasesChanged: false, externalSnapshots: [{ snapshotName: 'elsewhere_db_a' }] });
    expect(fake.dropped()).toEqual([]);
    expect(fake.restored()).toEqual([]);
  });

  describe('while a restore is running', () => {
    let finishRestore;
    let restoring;

    beforeEach(async () => {
      await storage.addSnapshot(snapshotFor('s1', mine));
      await storage.addSnapshot(snapshotFor('t1', theirs));
      useSqlServer({ snapshots: await serverSnapshots() });
      const gate = new Promise((resolve) => { finishRestore = resolve; });
      const started = new Promise((resolve) => {
        sql.connect = jest.fn(async () => {
          resolve();
          await gate;
          return fake.pool;
        });
      });
      restoring = asKey(request(app).post('/api/snapshots/s1/rollback')).then((r) => r);
      await started;
      sql.connect = jest.fn(async () => fake.pool);
    });

    it('tells everyone else those databases are busy', async () => {
      const answers = await Promise.all([
        asKey(request(app).post('/api/snapshots/s1/rollback')),
        asKey(request(app).post(`/api/groups/${mine.id}/snapshots`)).send({ snapshotName: 'x' }),
        asKey(request(app).delete('/api/snapshots/s1')),
        asPerson(request(app).delete(`/api/groups/${mine.id}`)),
        asPerson(request(app).post('/api/snapshots/cleanup')),
      ]);
      expect(answers.map((r) => [r.status, r.body.busy])).toEqual(answers.map(() => [409, true]));
      expect(sql.connect).not.toHaveBeenCalled();
      const status = await asKey(request(app).get(`/api/groups/${mine.id}/status`));
      expect(status.body.data).toMatchObject({ state: 'busy', busyWith: { operation: 'restoring a snapshot' } });

      finishRestore();
      expect((await restoring).status).toBe(200);
      await asKey(request(app).post('/api/snapshots/s1/rollback')).expect(200);
    });

    it('leaves groups with other databases alone', async () => {
      await asPerson(request(app).delete('/api/snapshots/t1')).expect(200);
      finishRestore();
      await restoring;
    });
  });

  it('keeps the snapshot for a key, and replaces it for someone at the screen', async () => {
    await storage.addSnapshot(snapshotFor('older', mine, 1));
    await storage.addSnapshot(snapshotFor('s1', mine, 2));
    useSqlServer({ snapshots: await serverSnapshots() });
    const ids = async () => (await storage.getAllSnapshots()).map((s) => s.id);

    await asKey(request(app).post('/api/snapshots/s1/rollback')).expect(200);
    expect(fake.dropped()).toEqual(['older_db_a', 'older_db_b']);
    expect(await ids()).toEqual(['s1']);

    useSqlServer({ snapshots: await serverSnapshots() });
    await asPerson(request(app).post('/api/snapshots/s1/rollback')).expect(200);
    expect(fake.dropped()).toEqual(['s1_db_a', 's1_db_b']);
    expect(await ids()).toEqual([expect.stringMatching(/^mine_/)]);
  });

  it('marks a half-restored group failed until a restore succeeds', async () => {
    await storage.addSnapshot(snapshotFor('s1', mine));
    const failures = [{ match: /RESTORE DATABASE \[db_b\]/, error: new Error('no access') }];
    const snapshots = await serverSnapshots();
    useSqlServer({ snapshots, failures });
    const status = async () => (await asKey(request(app).get(`/api/groups/${mine.id}/status`))).body.data;

    await asKey(request(app).post('/api/snapshots/s1/rollback')).expect(500);
    expect(await status()).toMatchObject({ state: 'failed', lastError: expect.stringContaining('db_b: no access') });
    await asKey(request(app).post(`/api/groups/${mine.id}/snapshots`)).send({ snapshotName: 'x' }).expect(409);
    await asKey(request(app).delete('/api/snapshots/s1')).expect(409);

    useSqlServer({ snapshots, databases: mine.databases });
    await asKey(request(app).post('/api/snapshots/s1/rollback')).expect(200);
    expect(await status()).toMatchObject({ state: 'ready', lastError: null, snapshot: { id: 's1' } });
  });
});

describe('the command line tool', () => {
  const run = (...args) => cli.run(args, {
    SQLPARROT_URL: `http://127.0.0.1:${server.address().port}`,
    SQLPARROT_KEY: key,
  });

  it('lists groups, takes a snapshot and rolls back to it by name', async () => {
    expect((await run('groups')).data.map((g) => g.name)).toEqual(['Mine', 'Other Server']);

    const taken = await run('snapshot', 'mine', 'Before tests');
    expect(taken.data).toMatchObject({ name: 'Before tests', databases: ['db_a', 'db_b'] });

    useSqlServer({ snapshots: await serverSnapshots() });
    const back = await run('rollback', 'Mine', 'before tests');
    expect(back.data.databases).toEqual(['db_a', 'db_b']);
    expect((await run('list', 'Mine')).data.map((s) => s.name)).toEqual(['Before tests']);
  });

  it('goes back to the newest snapshot by default', async () => {
    await storage.addSnapshot(snapshotFor('older', mine, 1));
    await storage.addSnapshot(snapshotFor('newer', mine, 2));
    useSqlServer({ snapshots: await serverSnapshots() });
    expect((await run('rollback', 'Mine')).data).toMatchObject({ restoredTo: { id: 'newer' } });
  });

  it('uses exit code 3 when the databases may be partly restored', async () => {
    await storage.addSnapshot(snapshotFor('s1', mine));
    useSqlServer({
      snapshots: await serverSnapshots(),
      failures: [{ match: /RESTORE DATABASE \[db_b\]/, error: new Error('no access') }],
    });
    await expect(run('rollback', 'Mine')).rejects.toMatchObject({ exitCode: 3 });
  });

  it('uses exit code 1 when nothing was changed', async () => {
    await expect(run('rollback', 'Mine')).rejects.toMatchObject({ exitCode: 1 });
    await expect(run('snapshot', 'Theirs')).rejects.toMatchObject({ exitCode: 1 });
    await expect(cli.run(['groups'], { SQLPARROT_URL: 'http://127.0.0.1:1', SQLPARROT_KEY: key }))
      .rejects.toMatchObject({ exitCode: 1 });
  });

  it('uses exit code 2 for a mistyped command or a missing key', async () => {
    await expect(run('rolback', 'Mine')).rejects.toMatchObject({ exitCode: 2 });
    await expect(run('rollback')).rejects.toMatchObject({ exitCode: 2 });
    await expect(run('groups', '--nope')).rejects.toMatchObject({ exitCode: 2 });
    await expect(cli.run(['groups'], {})).rejects.toMatchObject({ exitCode: 2 });
  });
});

describe('the MCP server', () => {
  const url = () => new URL(`http://127.0.0.1:${server.address().port}/mcp`);
  const clients = [];

  async function connect(versionNegotiation) {
    const client = new Client({ name: 'test', version: '1' }, { versionNegotiation });
    await client.connect(new StreamableHTTPClientTransport(url(), {
      requestInit: { headers: { Authorization: `Bearer ${key}` } },
    }));
    clients.push(client);
    return async (name, args = {}, options = {}) => {
      const result = await client.callTool({ name, arguments: args }, options);
      return { text: result.content[0].text, isError: Boolean(result.isError) };
    };
  }

  afterEach(() => Promise.all(clients.splice(0).map((client) => client.close())));

  it('needs a valid key', async () => {
    const post = () => request(app).post('/mcp').send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect((await post()).status).toBe(401);
    expect((await asPerson(post())).status).toBe(401);
    expect((await asKey(post(), 'sqlp_wrong')).status).toBe(401);
    // Clients look here for a way to sign in; the web page would confuse them
    expect((await request(app).get('/.well-known/oauth-protected-resource')).status).toBe(404);
  });

  it.each([
    ['current clients', { mode: { pin: '2026-07-28' } }],
    ['clients on the 2025 protocol', { mode: 'legacy' }],
  ])('takes a snapshot and rolls back for %s', async (_label, versionNegotiation) => {
    const call = await connect(versionNegotiation);
    expect((await call('list_groups')).text).toBe('Mine  (db_a, db_b)\nOther Server  (db_a)');

    // A name that looks like an option is still a name
    expect((await call('take_snapshot', { group: 'mine', name: '--json' })).isError).toBe(false);
    useSqlServer({ snapshots: await serverSnapshots() });
    expect(await call('rollback', { group: 'Mine' }))
      .toEqual({ text: 'Put db_a, db_b back to "--json". The snapshot was kept.', isError: false });
    expect((await call('list_snapshots', { group: 'Mine' })).text).toContain('--json');

    useSqlServer({ snapshots: await serverSnapshots(), databases: mine.databases });
    expect((await call('delete_snapshot', { group: 'Mine', snapshot: '--json' })).isError).toBe(false);
    expect((await call('group_status', { group: 'Mine' })).text).toContain('Mine: ready\nNo snapshot.');
  });

  it('cannot reach a group the key does not cover', async () => {
    const call = await connect();
    const refused = await call('take_snapshot', { group: 'group-theirs', name: 'x' });
    expect(refused.isError).toBe(true);
    expect(refused.text).not.toContain('db_private');
    expect(sql.connect).not.toHaveBeenCalled();
  });

  it('says what to do when the databases may be partly restored', async () => {
    await storage.addSnapshot(snapshotFor('s1', mine));
    useSqlServer({
      snapshots: await serverSnapshots(),
      failures: [{ match: /RESTORE DATABASE \[db_b\]/, error: new Error('no access') }],
    });
    const call = await connect();
    const failed = await call('rollback', { group: 'Mine' });
    expect(failed.isError).toBe(true);
    expect(failed.text).toMatch(/db_b: no access[^]*Do not run tests/);
    expect((await call('group_status', { group: 'Mine' })).text).toMatch(/Mine: failed[^]*Do not run tests/);
  });

  it('finishes a restore after the client gives up waiting', async () => {
    await storage.addSnapshot(snapshotFor('s1', mine));
    useSqlServer({ snapshots: await serverSnapshots(), databases: mine.databases });
    let letGo;
    const gate = new Promise((resolve) => { letGo = resolve; });
    const answer = fake.pool.request().query;
    fake.pool.request = () => ({
      query: async (text) => {
        if (/RESTORE DATABASE/.test(text)) await gate;
        return answer(text);
      },
    });

    const call = await connect();
    await expect(call('rollback', { group: 'Mine' }, { timeout: 500 })).rejects.toThrow();
    const busy = await call('take_snapshot', { group: 'Mine', name: 'x' });
    expect(busy).toEqual({ isError: true, text: expect.stringMatching(/Busy[^]*try again when it is no longer busy/) });

    letGo();
    let status;
    do status = (await call('group_status', { group: 'Mine' })).text; while (status.includes('Mine: busy'));
    expect(status).toContain('Mine: ready');
    expect(fake.restored()).toHaveLength(2);
  });
});

describe('databases a key creates', () => {
  let creator;
  const create = (body, k = creator) => asKey(request(app).post('/api/created-groups'), k).send(body);
  const remove = (id, k = creator) => asKey(request(app).delete(`/api/created-groups/${id}`), k);
  const groupsOf = async (k) => (await asKey(request(app).get('/api/groups'), k)).body.data.groups;

  beforeEach(async () => {
    creator = (await asPerson(request(app).post('/api/access-keys'))
      .send({ name: 'Creator', groupIds: [], createProfileId: mine.profileId, databaseLogin: 'tester' }).expect(200)).body.data.key;
  });

  afterEach(async () => {
    const extra = storage.getAccessKeys().filter((k) => k.name === 'Creator');
    extra.forEach((k) => storage.deleteAccessKey(k.id));
    for (const g of storage.getGroupsOnProfile(mine.profileId)) {
      if (g.id !== mine.id && g.id !== theirs.id) await storage.deleteGroup(g.id);
    }
  });

  it('is refused for a key without that permission', async () => {
    expect((await create({ name: 'New', databases: ['new_a'] }, key)).status).toBe(403);
    expect((await asPerson(request(app).post('/api/created-groups')).send({ name: 'New', databases: ['new_a'] })).status).toBe(403);
    expect((await remove(mine.id, key)).status).toBe(403);
    expect(fake.created()).toEqual([]);
    expect(fake.dropped()).toEqual([]);
  });

  it('remembers and lists the login', async () => {
    const listed = (await asPerson(request(app).get('/api/access-keys'))).body.data.find((k) => k.name === 'Creator');
    expect(listed).toMatchObject({ createProfileId: mine.profileId, databaseLogin: 'tester' });
  });

  it('refuses to make a key for a login that does not exist', async () => {
    const res = await asPerson(request(app).post('/api/access-keys'))
      .send({ name: 'x', createProfileId: mine.profileId, databaseLogin: 'nobody' });
    expect([res.status, res.body.messages.error[0]]).toEqual([400, "There is no SQL Server login named 'nobody'"]);
  });

  it('creates them as a group only that key can use, then deletes them', async () => {
    const res = await create({ name: 'New', databases: ['new_a', 'new_b'] });
    expect(res.status).toBe(200);
    expect(fake.created()).toEqual(['new_a', 'new_b']);
    expect(fake.log.join()).toContain('CREATE USER [tester] FOR LOGIN [tester]');
    const { id } = res.body.data.group;
    expect((await groupsOf(creator)).map((g) => g.name)).toEqual(['New']);
    expect((await groupsOf(key)).map((g) => g.name)).not.toContain('New');
    expect((await remove(id, key)).status).toBe(403);

    await remove(id).expect(200);
    expect(fake.dropped()).toEqual(['new_a', 'new_b']);
    expect(await groupsOf(creator)).toEqual([]);
  });

  it.each([
    ['a name that could break out of its quotes', { name: 'New', databases: ['x] DROP'] }, 400],
    ['the same name twice', { name: 'New', databases: ['new_a', 'NEW_A'] }, 400],
    ['a database in a person\'s group', { name: 'New', databases: ['DB_Private'] }, 409],
    ['a group name in use', { name: 'mine', databases: ['new_a'] }, 409],
    ['too many', { name: 'New', databases: Array.from({ length: 21 }, (_, i) => `new_${i}`) }, 409],
  ])('refuses %s', async (_label, body, status) => {
    expect((await create(body)).status).toBe(status);
    expect(fake.created()).toEqual([]);
  });

  it('keeps none when one cannot be created, and never drops one that was already there', async () => {
    useSqlServer({ failures: [{ match: /CREATE DATABASE \[existing\]/, error: new Error("Database 'existing' already exists") }] });
    const res = await create({ name: 'New', databases: ['new_a', 'existing'] });
    expect([res.status, res.body.messages.error[0]]).toEqual([500, expect.stringContaining('already exists')]);
    expect(fake.dropped()).toEqual(['new_a']);
    expect(await groupsOf(creator)).toEqual([]);
  });

  it('deletes nothing when a database was replaced or the group was changed', async () => {
    const { id } = (await create({ name: 'New', databases: ['new_a', 'new_b'] })).body.data.group;

    useSqlServer({ createDates: { new_b: '2030-01-01T00:00:00' } });
    expect((await remove(id)).status).toBe(409);

    useSqlServer();
    await storage.updateGroup(id, { name: 'New', databases: ['new_a', 'new_b', 'db_real'] });
    expect((await remove(id)).status).toBe(409);
    expect(fake.dropped()).toEqual([]);
  });

  it('works from the command line and over MCP', async () => {
    const env = { SQLPARROT_URL: `http://127.0.0.1:${server.address().port}`, SQLPARROT_KEY: creator };
    expect((await cli.run(['create', 'New', 'new_a'], env)).text)
      .toBe('Created new_a as group "New". SQL Server login "tester" can use them.');
    expect((await cli.run(['drop', 'new'], env)).text).toBe('Deleted group "New" and its databases: new_a.');

    const connect = async (k) => {
      const client = new Client({ name: 'test', version: '1' });
      await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', env.SQLPARROT_URL), {
        requestInit: { headers: { Authorization: `Bearer ${k}` } },
      }));
      return client;
    };
    const limited = await connect(key);
    expect((await limited.listTools()).tools.map((t) => t.name)).not.toContain('create_databases');
    await limited.close();
    const client = await connect(creator);
    const call = (name, args) => client.callTool({ name, arguments: args });
    expect((await call('create_databases', { group: 'New', databases: ['new_a', 'new_b'] })).content[0].text).toContain('Created new_a, new_b');
    expect((await call('delete_databases', { group: 'New' })).isError).toBeFalsy();
    await client.close();
  });
});

describe('ending a key', () => {
  it('keeps the password in place while a key exists', async () => {
    const res = await request(app).post('/api/auth/remove-password').send({ currentPassword: PASSWORD });
    expect(res.status).toBe(409);
  });

  it('stops working as soon as it is revoked', async () => {
    const [{ id }] = (await asPerson(request(app).get('/api/access-keys'))).body.data;
    await asPerson(request(app).delete(`/api/access-keys/${id}`)).expect(200);
    expect((await asKey(request(app).get('/api/groups'))).status).toBe(401);
  });
});
