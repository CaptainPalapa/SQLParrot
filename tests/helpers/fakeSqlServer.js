// ABOUTME: A pretend SQL Server for route tests: answers by what a query says, not by call order
// ABOUTME: Use as sql.connect = jest.fn(async () => fake.pool), then look at fake.log

/**
 * @param {Object} options
 * @param {Array<{name: string, source: string}>} options.snapshots Snapshots that exist
 * @param {Array<string>} options.databases Ordinary databases that exist
 * @param {Array<{match: RegExp, error: Error}>} options.failures Queries that should fail
 * @param {Array<Object>} options.unusable Rows for the "is every database usable" check
 */
function createFakeSqlServer({ snapshots = [], databases = [], failures = [], unusable = [] } = {}) {
  const log = [];
  const query = jest.fn(async (text) => {
    log.push(text);
    const failure = failures.find(({ match }) => match.test(text));
    if (failure) throw failure.error;
    if (/AS snapshot_name/.test(text)) {
      const asked = snapshots.filter((s) => text.includes(`N'${s.source}'`));
      return { recordset: asked.map((s) => ({ snapshot_name: s.name, source_db: s.source })) };
    }
    if (/^SELECT name FROM sys\.databases$/.test(text)) {
      return { recordset: [...databases, ...snapshots.map((s) => s.name)].map((name) => ({ name })) };
    }
    if (/FROM sys\.master_files/.test(text)) {
      return { recordset: [{ name: 'data', physical_name: '/data/file.mdf' }] };
    }
    if (/user_access_desc <> 'MULTI_USER'/.test(text)) return { recordset: unusable };
    return { recordset: [] };
  });
  const pool = { request: jest.fn(() => ({ query })), close: jest.fn(async () => {}) };
  const names = (pattern) => log.flatMap((text) => [...text.matchAll(pattern)].map((m) => m[1]));

  return {
    pool,
    log,
    dropped: () => names(/DROP DATABASE \[([^\]]+)\]/g),
    restored: () => names(/RESTORE DATABASE \[([^\]]+)\]/g),
    reopened: () => names(/ALTER DATABASE \[([^\]]+)\] SET MULTI_USER/g),
    created: () => names(/CREATE DATABASE \[([^\]]+)\]/g),
  };
}

module.exports = { createFakeSqlServer };
