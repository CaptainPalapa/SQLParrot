# Snapshots for AI agents and test scripts

An AI agent or a test script can take, restore and remove snapshots by itself, but only in the groups a person has chosen for it. Use this to put test data back between test runs.

There are three ways in, with the same rules: an MCP server for AI clients, a small command line tool, and the HTTP API behind both.

## Set it up (a person does this once)

1. In **Settings**, set a password. Without one, anything that can reach SQL Parrot has full access, so SQL Parrot will not create keys.
2. Create a **group** holding every database the tests change. They are snapshotted and restored together. A database can be in one group per connection, so if two sets of tests share a database, put all of their databases in one group.
3. In **Settings → AI and Script Access**, create a key and choose its groups. Copy it straight away: it is shown once.

Only choose groups of test databases. A restore throws away everything since the snapshot, for everyone using that database, and nobody is asked first.

### What a key can and cannot do

| Can | Cannot |
|---|---|
| List its groups and their databases | See or touch any other group |
| Check whether a group is ready, busy or failed | Change or delete those groups |
| Take, list, restore and remove snapshots | Change connections, settings, passwords or keys |

These limits only hold if the agent has no other way in. Do not give it the SQL Server login, and keep it away from SQL Parrot's `data` folder and `.env` file, which contain that login.

A key works with the SQL Server its group was created on, whichever connection is active on screen. Every action is recorded in the history with the key's name.

### Letting it create its own databases

Off unless you tick **Also let it create its own test databases** when you make the key. It applies to the connection that is active at that moment. The key can then also:

- create empty databases, up to 20 at a time. Each set becomes a group that only this key gets access to;
- delete those databases, and no others. SQL Parrot checks each one's creation date, so a database that later takes the same name is left alone.

SQL Parrot creates empty databases and does not run scripts in them. Give the key the name of the **SQL Server login** your tests connect with, and that login becomes owner of each database the key creates, so it can build the tables. Use a login with no rights to your real databases.

SQL Parrot's own login needs the right to create databases, which snapshots need too. If you revoke the key or delete the group on screen, the databases stay on the server and are yours to remove.

## MCP

SQL Parrot is itself the MCP server, at `/mcp`. There is nothing to install. In Claude Code:

```bash
claude mcp add --transport http sqlparrot http://localhost:3000/mcp --header "Authorization: Bearer sqlp_..."
```

Any other client that supports MCP over HTTP needs the same address and header.

| Tool | What it does |
|---|---|
| `list_groups` | List the groups this key can use |
| `group_status` | Ready, busy or failed, with the newest snapshot and the last error |
| `list_snapshots` | List a group's snapshots, newest first |
| `take_snapshot` | Take a snapshot of every database in the group |
| `rollback` | Put every database back (default: the newest snapshot) |
| `delete_snapshot` | Remove a snapshot and leave the databases alone |
| `create_databases` | Create empty databases as a new group. Only for a key that may. |
| `delete_databases` | Delete a group this key created, with its databases and snapshots |

A tool answers when the work is finished, and reports progress every 10 seconds to clients that ask for it. If the client gives up first, the work carries on; check `group_status` before doing anything else.

`rollback`, `delete_snapshot` and `delete_databases` are marked as destructive, so many clients ask a person before each one. Allow them in the client if the agent should work alone.

## Command line

Needs Node.js 18.3 or later, and nothing to install. Copy `cli/sqlparrot.js` anywhere, or run it from this repository.

```bash
export SQLPARROT_URL=http://localhost:3000
export SQLPARROT_KEY=sqlp_...

node cli/sqlparrot.js groups
node cli/sqlparrot.js snapshot "My tests" "clean data"
# ... run tests that change data ...
node cli/sqlparrot.js rollback "My tests"
```

| Command | What it does |
|---|---|
| `groups` | List the groups this key can use |
| `status <group>` | Ready, busy or failed, with the newest snapshot and the last error |
| `list <group>` | List snapshots, newest first |
| `snapshot <group> [name]` | Take a snapshot of every database in the group |
| `rollback <group> [snapshot]` | Put every database back (default: the newest snapshot) |
| `delete <group> <snapshot>` | Remove a snapshot and leave the databases alone |
| `create <group> <database...>` | Create empty databases as a new group. Only for a key that may. |
| `drop <group>` | Delete a group this key created, with its databases and snapshots |

Add `--json` for output a program can read. Every command waits until the work is finished.

| Exit code | Meaning |
|---|---|
| 0 | Done |
| 1 | Failed or refused. The databases were not changed. |
| 2 | The command was typed wrong |
| 3 | The databases may be partly restored. **Do not run tests.** Run the rollback again. |
| 4 | Busy. Nothing was changed; try again later. |

## HTTP API

Send the key with every request: `Authorization: Bearer sqlp_...`

| Request | What it does |
|---|---|
| `GET /api/groups` | The key's groups, in `data.groups` |
| `GET /api/groups/:groupId/status` | `data.state` (`ready`, `busy`, `failed`), `data.snapshot`, `data.busyWith`, `data.lastError` |
| `GET /api/groups/:groupId/snapshots` | Snapshots, in `data.snapshots` |
| `POST /api/groups/:groupId/snapshots` | Take a snapshot. Body: `{"snapshotName": "clean data"}` |
| `POST /api/snapshots/:snapshotId/rollback` | Restore |
| `DELETE /api/snapshots/:snapshotId` | Remove a snapshot |
| `POST /api/created-groups` | Create databases as a new group. Body: `{"name": "My tests", "databases": ["test_a"]}` |
| `DELETE /api/created-groups/:groupId` | Delete a group this key created, with its databases and snapshots |

A request is answered only when the work is finished, so give it a long timeout. Anything other than HTTP 200 is a failure, with the reason in `error` or `messages.error`. On a failed restore, check `databasesChanged`:

- `false`: nothing was touched.
- `true`: some databases may have been restored and others not. Run the restore again before trusting the data. If the connection drops before you get an answer, treat it the same way.

`409` with `"busy": true` means something else is using one of those databases. Nothing was changed.

## How it behaves

- **A restore keeps its snapshot**, so you can go back to the same one before every test. It removes the group's *other* snapshots, because SQL Server only restores a database that has exactly one. This differs from **Discard Changes** on screen, which replaces the snapshot with an "Automatic" one.
- **A restore disconnects everyone** using those databases, then lets them back in, even if it fails. Applications must be able to reconnect.
- **Taking a snapshot is all or nothing.** If one database fails, none are kept.
- **A restore is not.** SQL Server restores databases one by one. If one fails, the group is marked `failed` until a restore succeeds. Until then a key can restore the group, but not take or remove its snapshots.
- **Only single operations are protected from each other.** SQL Parrot does not know when a test run starts or ends, so do not run two test runs against the same group at once: one would reset the other's data.
- **Full-text indexes are not restored.** See [SNAPSHOT_BEHAVIOR.md](SNAPSHOT_BEHAVIOR.md#full-text-search-warning).

## A pattern for test runs

```bash
node sqlparrot.js status "My tests"             # stop unless this gives 0
node sqlparrot.js snapshot "My tests" "clean"   # once, from known good data
for suite in receiving picking shipping; do
  run-tests "$suite"
  node sqlparrot.js rollback "My tests" "clean" || exit 1
done
node sqlparrot.js delete "My tests" "clean"     # when finished
```

Remove the snapshot when you are done. While it exists it takes up disk space, and SQL Server refuses to restore a backup over that database.

## SQL Server on another machine

- The snapshot folder in the connection profile is a folder on the **SQL Server** machine. Its service account needs to write there. SQL Parrot never opens those files.
- SQL Parrot signs in with a SQL Server login, not a Windows one, over TCP on a fixed port.
- It connects without encryption, so a server that requires encryption will refuse it.
- See [permissions](../README.md#-sql-server-permissions-required) for the login's rights.
