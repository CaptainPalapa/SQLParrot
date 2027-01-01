// ABOUTME: The MCP server: snapshot tools an AI client can call at /mcp with an access key
// ABOUTME: Each tool runs the command line tool's code against our own API, so the rules are the same

const { createMcpHandler, McpServer } = require('@modelcontextprotocol/server');
const { toNodeHandler } = require('@modelcontextprotocol/node');
const { z } = require('zod');
const { run, EXIT } = require('../../cli/sqlparrot');

const INSTRUCTIONS = `Snapshots of SQL Server databases, for putting test data back between test runs.
A person decides which groups of databases you can use. Take a snapshot once from known good data, run tests, roll back, repeat, and delete the snapshot when finished.
A rollback throws away every change since the snapshot, for everyone using those databases.
If a call times out or the connection drops, the work may still be running. Check group_status before doing anything else.`;

// What the outcome means for the caller, which the error text alone does not say
const ADVICE = {
  [EXIT.unknownState]: 'The databases may be partly restored or unusable. Do not run tests or trust the data. Run rollback again.',
  [EXIT.busy]: 'Nothing was changed. Check group_status and try again when it is no longer busy.',
};

const PROGRESS_INTERVAL_MS = 10000;

const group = z.string().min(1).describe('Group name or id, from list_groups');
const snapshot = z.string().min(1).describe('Snapshot name or id, from list_snapshots');

const TOOLS = {
  list_groups: {
    command: 'groups',
    description: 'List the groups of databases you can use, with the databases in each.',
    annotations: { readOnlyHint: true },
  },
  group_status: {
    command: 'status',
    description: 'Is the group ready, busy or failed? Also gives its newest snapshot and last error. Do not run tests unless it is ready.',
    input: { group },
    annotations: { readOnlyHint: true },
  },
  list_snapshots: {
    command: 'list',
    description: "List a group's snapshots, newest first.",
    input: { group },
    annotations: { readOnlyHint: true },
  },
  take_snapshot: {
    command: 'snapshot',
    description: 'Take a snapshot of every database in the group. If one database fails, none are kept.',
    input: { group, name: z.string().min(1).describe('A name to find it by later, such as "clean data"') },
    annotations: { destructiveHint: false },
  },
  rollback: {
    command: 'rollback',
    description: 'Put every database in the group back to a snapshot. This throws away everything since the snapshot, disconnects anyone using the databases, and removes the group\'s other snapshots. The snapshot itself is kept, so you can roll back to it again.',
    input: { group, snapshot: snapshot.optional().describe('Snapshot name or id. Leave out for the newest.') },
    annotations: { destructiveHint: true, idempotentHint: true },
  },
  delete_snapshot: {
    command: 'delete',
    description: 'Remove a snapshot. The databases stay as they are now, and can no longer be put back to it.',
    input: { group, snapshot },
    annotations: { destructiveHint: true },
  },
};

// Offered only to a key that may create databases
const CREATE_TOOLS = {
  create_databases: {
    command: 'create',
    description: 'Create empty databases of your own, as a new group. You can then snapshot, roll back and finally delete them.',
    input: {
      group: z.string().min(1).describe('Name for the new group'),
      databases: z.array(z.string().min(1)).min(1).describe('Names of the databases to create: letters, digits and underscores'),
    },
    annotations: { destructiveHint: false },
  },
  delete_databases: {
    command: 'drop',
    description: 'Permanently delete a group you created, with its databases and snapshots. Refused for any other group.',
    input: { group },
    annotations: { destructiveHint: true },
  },
};

// Clients give up on a silent call, often after a minute, and a restore can take longer
function reportProgress({ mcpReq }) {
  const progressToken = mcpReq._meta?.progressToken;
  if (progressToken === undefined) return () => {};
  const startedAt = Date.now();
  const timer = setInterval(() => {
    const seconds = Math.round((Date.now() - startedAt) / 1000);
    mcpReq.notify({
      method: 'notifications/progress',
      params: { progressToken, progress: seconds, message: `Still working after ${seconds} seconds` },
    }).catch(() => {}); // the client has gone; the work carries on without it
  }, PROGRESS_INTERVAL_MS);
  return () => clearInterval(timer);
}

function buildServer({ authInfo }) {
  const server = new McpServer({ name: 'sql-parrot', version: '1.0.0' }, { instructions: INSTRUCTIONS });
  const env = { SQLPARROT_URL: authInfo.extra.url, SQLPARROT_KEY: authInfo.token };

  const tools = authInfo.extra.mayCreate ? { ...TOOLS, ...CREATE_TOOLS } : TOOLS;

  for (const [name, { command, description, input = {}, annotations }] of Object.entries(tools)) {
    const inputSchema = z.object(input);
    server.registerTool(name, { description, inputSchema, annotations: { ...annotations, openWorldHint: false } }, async (args, ctx) => {
      const stopReporting = reportProgress(ctx);
      try {
        const params = Object.keys(input).flatMap((field) => args[field]).filter((value) => value !== undefined);
        // "--" so that a name starting with a dash is not read as an option
        const { text, exitCode } = await run([command, '--', ...params], env);
        return { content: [{ type: 'text', text: [text, ADVICE[exitCode]].filter(Boolean).join('\n') }] };
      } catch (error) {
        const text = [error.message, ADVICE[error.exitCode]].filter(Boolean).join('\n');
        return { content: [{ type: 'text', text }], isError: true };
      } finally {
        stopReporting();
      }
    });
  }
  return server;
}

/** An Express handler for /mcp. findKey(req) gives { token, record }, or null to refuse. */
function createMcpEndpoint(findKey) {
  // "sse" answers at once and keeps the connection alive while a restore runs
  const handle = toNodeHandler(createMcpHandler(buildServer, { responseMode: 'sse' }));

  return async (req, res) => {
    const key = findKey(req);
    if (!key) {
      return res.status(401).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'Send a valid SQL Parrot access key as "Authorization: Bearer sqlp_...". A person creates one in SQL Parrot under Settings.' },
      });
    }
    req.auth = {
      token: key.token,
      clientId: key.record.name,
      scopes: [],
      extra: {
        url: `http://127.0.0.1:${req.socket.localPort}`,
        mayCreate: Boolean(key.record.createProfileId),
      },
    };
    return handle(req, res, req.body);
  };
}

module.exports = { createMcpEndpoint };
