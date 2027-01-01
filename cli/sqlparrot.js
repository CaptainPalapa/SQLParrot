#!/usr/bin/env node
// ABOUTME: Command line tool for snapshots, meant for AI agents and test scripts
// ABOUTME: Talks to a running SQL Parrot with an access key; needs only Node.js, no install

const http = require('http');
const https = require('https');
const { parseArgs } = require('util');

const HELP = `Usage: sqlparrot <command> [options]

Commands
  groups                        List the groups this key can use
  status <group>                Is the group ready, busy or failed?
  list <group>                  List a group's snapshots, newest first
  snapshot <group> [name]       Take a snapshot of every database in the group
  rollback <group> [snapshot]   Put every database back to a snapshot (default: the newest)
  delete <group> <snapshot>     Remove a snapshot and keep the databases as they are

Only for a key that may create databases
  create <group> <database...>  Create empty databases, as a new group
  drop <group>                  Delete a group this key created, with its databases

<group> and <snapshot> can be a name or an id.

A rollback throws away everything since the snapshot, disconnects anyone using the
databases, and removes the group's other snapshots. The snapshot itself is kept, so
you can roll back to it again and again.

Options
  --json   Print JSON
  --help   Show this help

Environment
  SQLPARROT_URL     Where SQL Parrot is running (default: http://localhost:3000)
  SQLPARROT_KEY     Access key, created in SQL Parrot under Settings

Exit codes
  0  Done
  1  Failed or refused. The databases were not changed.
  2  The command was typed wrong
  3  The databases may be partly restored. Do not run tests; run the rollback again.
     "status" also gives this when a group is marked failed.
  4  Busy: something else is using these databases. Nothing was changed; try later.
`;

const EXIT = { ok: 0, failed: 1, usage: 2, unknownState: 3, busy: 4 };

class CliError extends Error {
  constructor(message, exitCode = EXIT.failed) {
    super(message);
    this.exitCode = exitCode;
  }
}

// http.request rather than fetch: fetch gives up after five minutes without a
// response, and a restore of a large database can take longer than that
function send(method, route, body, { url, key }) {
  let target;
  try {
    target = new URL(route, url);
  } catch (error) {
    throw new CliError(`SQLPARROT_URL is not a valid address: ${url}`, EXIT.usage);
  }
  const payload = body ? JSON.stringify(body) : null;
  const headers = { Authorization: `Bearer ${key}` };
  if (payload) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(payload);
  }

  return new Promise((resolve, reject) => {
    const client = target.protocol === 'https:' ? https : http;
    const request = client.request(target, { method, headers }, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { text += chunk; });
      response.on('error', reject);
      response.on('end', () => {
        try {
          resolve({ status: response.statusCode, body: JSON.parse(text) });
        } catch (error) {
          reject(new Error(`SQL Parrot sent an unreadable answer (HTTP ${response.statusCode})`));
        }
      });
    });
    request.on('error', reject);
    request.end(payload);
  });
}

async function call(method, route, body, connection) {
  let answer;
  try {
    answer = await send(method, route, body, connection);
  } catch (error) {
    if (error instanceof CliError) throw error;
    const reason = error.message || error.code;
    if (error.code === 'ECONNREFUSED' || error.code === 'ENOTFOUND') {
      throw new CliError(`Could not reach SQL Parrot at ${connection.url}: ${reason}`);
    }
    // The connection broke after the request may have arrived
    const isRollback = route.endsWith('/rollback');
    throw new CliError(
      `Lost contact with SQL Parrot: ${reason}`,
      isRollback ? EXIT.unknownState : EXIT.failed
    );
  }
  const { status, body: result } = answer;
  if (status >= 400 || result.success === false) {
    const message = result.error || result.message || result.messages?.error?.[0] || `HTTP ${status}`;
    if (result.busy) throw new CliError(message, EXIT.busy);
    throw new CliError(message, result.databasesChanged ? EXIT.unknownState : EXIT.failed);
  }
  return result;
}

function pick(items, wanted, nameOf, kind) {
  const byId = items.find((item) => item.id === wanted);
  if (byId) return byId;
  const matches = items.filter((item) => nameOf(item).toLowerCase() === wanted.toLowerCase());
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new CliError(`More than one ${kind} is named "${wanted}". Use its id: ${matches.map((m) => m.id).join(', ')}`);
  }
  const known = items.map(nameOf).join(', ') || 'none';
  throw new CliError(`No ${kind} named "${wanted}". Available: ${known}`);
}

const describeSnapshot = (s) => ({
  id: s.id,
  name: s.displayName,
  createdAt: s.createdAt,
  databases: (s.databaseSnapshots || []).filter((d) => d.success).map((d) => d.database),
});

async function run(argv, env) {
  let args;
  try {
    args = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    throw new CliError(error.message, EXIT.usage);
  }
  const { values: options, positionals } = args;
  const [command, ...params] = positionals;

  if (options.help) return { data: null, text: HELP };
  if (!command) throw new CliError(HELP, EXIT.usage);

  const expected = { groups: [0, 0], status: [1, 1], list: [1, 1], snapshot: [1, 2], rollback: [1, 2], delete: [2, 2], create: [2, Infinity], drop: [1, 1] }[command];
  if (!expected) throw new CliError(`Unknown command "${command}". Try --help.`, EXIT.usage);
  if (params.length < expected[0] || params.length > expected[1]) {
    throw new CliError(`Wrong number of arguments for "${command}". Put names with spaces in quotes. Try --help.`, EXIT.usage);
  }
  if (!env.SQLPARROT_KEY) {
    throw new CliError('Set SQLPARROT_KEY to an access key. Create one in SQL Parrot under Settings.', EXIT.usage);
  }

  const connection = { url: env.SQLPARROT_URL || 'http://localhost:3000', key: env.SQLPARROT_KEY };
  const api = (method, route, body) => call(method, route, body, connection);

  if (command === 'create') {
    const [name, ...databases] = params;
    const { data } = await api('POST', '/api/created-groups', { name, databases });
    const access = data.databaseLogin ? ` SQL Server login "${data.databaseLogin}" can use them.` : '';
    return { data, text: `Created ${databases.join(', ')} as group "${data.group.name}".${access}` };
  }

  const { groups } = (await api('GET', '/api/groups')).data;
  if (command === 'groups') {
    return {
      data: groups,
      text: groups.map((g) => `${g.name}  (${g.databases.join(', ')})`).join('\n') || 'This key has no groups.',
    };
  }

  const group = pick(groups, params[0], (g) => g.name, 'group');
  if (command === 'drop') {
    const { data } = await api('DELETE', `/api/created-groups/${encodeURIComponent(group.id)}`);
    return { data, text: `Deleted group "${group.name}" and its databases: ${data.deleted.join(', ')}.` };
  }
  const groupRoute = `/api/groups/${encodeURIComponent(group.id)}/snapshots`;

  if (command === 'status') {
    const { data } = await api('GET', `/api/groups/${encodeURIComponent(group.id)}/status`);
    const lines = [`${data.name}: ${data.state}`];
    lines.push(data.snapshot ? `Snapshot: "${data.snapshot.name}" (${data.snapshot.createdAt})` : 'No snapshot.');
    if (data.busyWith) lines.push(`Busy with: ${data.busyWith.operation}, since ${data.busyWith.startedAt}`);
    if (data.lastError) lines.push(`Last error: ${data.lastError}`);
    const exitCode = { ready: EXIT.ok, busy: EXIT.busy, failed: EXIT.unknownState }[data.state];
    return { data, text: lines.join('\n'), exitCode };
  }

  if (command === 'snapshot') {
    const snapshotName = params[1] || `CLI ${new Date().toISOString()}`;
    const result = describeSnapshot((await api('POST', groupRoute, { snapshotName })).data.snapshot);
    return { data: result, text: `Took snapshot "${result.name}" of ${result.databases.join(', ')}.` };
  }

  const snapshots = (await api('GET', groupRoute)).data.snapshots
    .filter((s) => !s.isOrphaned)
    .sort((a, b) => b.sequence - a.sequence);

  if (command === 'list') {
    const data = snapshots.map(describeSnapshot);
    return { data, text: data.map((s) => `${s.name}  (${s.createdAt}, ${s.id})`).join('\n') || 'No snapshots.' };
  }

  if (command === 'rollback' && snapshots.length === 0) {
    throw new CliError(`Group "${group.name}" has no snapshots to go back to.`);
  }
  const snapshot = params[1] ? pick(snapshots, params[1], (s) => s.displayName, 'snapshot') : snapshots[0];
  const snapshotRoute = `/api/snapshots/${encodeURIComponent(snapshot.id)}`;

  if (command === 'delete') {
    await api('DELETE', snapshotRoute);
    return { data: describeSnapshot(snapshot), text: `Removed snapshot "${snapshot.displayName}". The databases were not changed.` };
  }

  const answer = await api('POST', `${snapshotRoute}/rollback`, { keepSnapshot: true });
  const data = { restoredTo: describeSnapshot(snapshot), databases: answer.restoredDatabases };
  return { data, text: `Put ${data.databases.join(', ')} back to "${snapshot.displayName}". The snapshot was kept.` };
}

async function main() {
  const json = process.argv.includes('--json');
  try {
    const { data, text, exitCode } = await run(process.argv.slice(2), process.env);
    console.log(json && data ? JSON.stringify(data, null, 2) : text);
    process.exitCode = exitCode ?? EXIT.ok;
  } catch (error) {
    const exitCode = error.exitCode ?? EXIT.failed;
    if (json) console.log(JSON.stringify({ error: error.message, exitCode }, null, 2));
    else console.error(error.message);
    process.exitCode = exitCode;
  }
}

if (require.main === module) main();

module.exports = { run, EXIT };
