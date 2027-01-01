// ABOUTME: SQL Server work behind snapshots: create a set, restore a set, drop a set
// ABOUTME: Every function takes an open pool; metadata and HTTP concerns stay in server.js

const sql = require('mssql');

// mssql gives up on a query after 15 seconds unless told otherwise. Abandoning a
// RESTORE halfway leaves the database unusable, so snapshot work gets far longer.
const DEFAULT_TIMEOUT_SECONDS = 30 * 60;

function snapshotTimeoutMs() {
  const seconds = Number(process.env.SNAPSHOT_TIMEOUT_SECONDS);
  return (seconds > 0 ? seconds : DEFAULT_TIMEOUT_SECONDS) * 1000;
}

const RETRY_DELAY_MS = 500;

const quoteName = (name) => `[${String(name).replace(/]/g, ']]')}]`;
const quoteText = (text) => `N'${String(text).replace(/'/g, "''")}'`;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Open a connection pool that belongs to the caller alone. sql.connect() hands
 * every caller the same global pool, so one request closing it would cut off
 * another request's restore partway through.
 */
async function openPool(config) {
  const pool = new sql.ConnectionPool(config);
  // Without a listener, a dropped connection would crash the whole process
  pool.on('error', (error) => console.error('SQL connection error:', error.message));
  return pool.connect();
}

const openSnapshotPool = (config) => openPool({ ...config, requestTimeout: snapshotTimeoutMs() });

function snapshotFilePath(basePath, fileName) {
  const separator = basePath.includes('\\') ? '\\' : '/';
  return `${basePath.replace(/[\\/]+$/, '')}${separator}${fileName}`;
}

/** Every snapshot on the server whose source is one of these databases. */
async function listSnapshotsOf(pool, databases) {
  if (databases.length === 0) return [];
  const result = await pool.request().query(`
    SELECT d.name AS snapshot_name, DB_NAME(d.source_database_id) AS source_db
    FROM sys.databases d
    WHERE d.source_database_id IS NOT NULL
    AND DB_NAME(d.source_database_id) IN (${databases.map(quoteText).join(', ')})
  `);
  return result.recordset;
}

/** Drop snapshot databases. Refuses anything that is not a snapshot. */
async function dropSnapshots(pool, names) {
  const dropped = [];
  const failed = [];
  for (const name of names) {
    try {
      await pool.request().query(`
        IF EXISTS (SELECT 1 FROM sys.databases WHERE name = ${quoteText(name)} AND source_database_id IS NOT NULL)
          DROP DATABASE ${quoteName(name)}
      `);
      dropped.push(name);
    } catch (error) {
      console.error(`Failed to drop snapshot ${name}: ${error.message}`);
      failed.push({ snapshotName: name, error: error.message });
    }
  }
  return { dropped, failed };
}

/**
 * Snapshot every database, or none: if one fails, the ones already made are
 * dropped, because a set that covers only some databases cannot be restored as one.
 */
async function createSnapshotSet(pool, { databases, snapshotId, basePath }) {
  const results = [];

  for (const database of databases) {
    const snapshotName = `${snapshotId}_${database}`;
    try {
      // Only data files (type 0) belong in a snapshot; log files are excluded
      const files = await pool.request().query(`
        SELECT name, physical_name
        FROM sys.master_files
        WHERE database_id = DB_ID(${quoteText(database)})
        AND type = 0
      `);
      if (files.recordset.length === 0) {
        throw new Error(`No data files found for database '${database}'. Cannot create snapshot.`);
      }

      const fileList = files.recordset
        .map((file) => `(NAME = ${quoteText(file.name)}, FILENAME = ${quoteText(snapshotFilePath(basePath, `${snapshotName}_${file.name}.ss`))})`)
        .join(', ');

      await pool.request().query(`
        CREATE DATABASE ${quoteName(snapshotName)}
        ON ${fileList}
        AS SNAPSHOT OF ${quoteName(database)}
      `);
      results.push({ database, snapshotName, success: true });
    } catch (error) {
      results.push({ database, error: error.message, success: false });
    }
  }

  const failed = results.filter((r) => !r.success);
  const created = results.filter((r) => r.success).map((r) => r.snapshotName);
  const leftovers = failed.length > 0 && created.length > 0
    ? (await dropSnapshots(pool, created)).failed.map((f) => f.snapshotName)
    : [];

  return { results, failed, leftovers };
}

async function disconnectEveryone(pool, database) {
  try {
    await pool.request().query(`
      DECLARE @sql NVARCHAR(MAX) = N'';
      SELECT @sql = @sql + N'KILL ' + CAST(session_id AS NVARCHAR(10)) + N'; '
      FROM sys.dm_exec_sessions
      WHERE database_id = DB_ID(${quoteText(database)}) AND session_id != @@SPID AND is_user_process = 1;
      IF @sql != N'' EXEC sp_executesql @sql;
    `);
  } catch (error) {
    // Needs an extra permission, and SINGLE_USER usually disconnects them anyway
    console.warn(`Could not kill connections to ${database}: ${error.message}`);
  }
}

/** Run a step up to three times, unless SQL Server was still working when we gave up. */
async function withRetries(label, step) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await step();
    } catch (error) {
      if (attempt >= 3 || error.code === 'ETIMEOUT') throw error;
      console.warn(`${label} failed, trying again: ${error.message}`);
      await wait(RETRY_DELAY_MS * attempt);
    }
  }
}

/** Restore one database, always trying to reopen it to everyone afterwards. */
async function restoreDatabase(pool, database, snapshotName) {
  const name = quoteName(database);
  try {
    await withRetries(`Restoring ${database}`, async () => {
      await disconnectEveryone(pool, database);
      // One batch, so a client that reconnects has the least chance to take the
      // single remaining connection before RESTORE needs it
      await pool.request().query(`
        ALTER DATABASE ${name} SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
        RESTORE DATABASE ${name} FROM DATABASE_SNAPSHOT = ${quoteText(snapshotName)};
      `);
    });
  } finally {
    // A failure here shows up in findUnusableDatabases, which looks at the result
    await withRetries(`Reopening ${database}`, async () => {
      await disconnectEveryone(pool, database);
      await pool.request().query(`ALTER DATABASE ${name} SET MULTI_USER WITH ROLLBACK IMMEDIATE`);
    }).catch((error) => console.error(`Could not reopen ${database}: ${error.message}`));
  }
}

/** Databases that are not online and open to everyone. */
async function findUnusableDatabases(pool, databases) {
  if (databases.length === 0) return [];
  const result = await pool.request().query(`
    SELECT name, state_desc, user_access_desc
    FROM sys.databases
    WHERE name IN (${databases.map(quoteText).join(', ')})
    AND (state_desc <> 'ONLINE' OR user_access_desc <> 'MULTI_USER')
  `);
  return result.recordset.map((row) => ({
    database: row.name,
    state: row.state_desc,
    access: row.user_access_desc,
  }));
}

/** Reasons a group cannot be used right now, in plain words. Empty when all is well. */
async function findGroupProblems(pool, databases, snapshotNames) {
  const existing = new Set((await pool.request().query('SELECT name FROM sys.databases')).recordset.map((r) => r.name.toLowerCase()));
  const missing = (names) => names.filter((name) => !existing.has(name.toLowerCase()));
  return [
    ...missing(databases).map((name) => `Database ${name} does not exist on SQL Server.`),
    ...missing(snapshotNames).map((name) => `Snapshot ${name} no longer exists on SQL Server.`),
    ...(await findUnusableDatabases(pool, databases)).map((u) => `Database ${u.database} is not usable (${u.state}, ${u.access}).`),
  ];
}

/**
 * Restore every database in a set. SQL Server cannot do this as one transaction,
 * so a failure is reported per database. The target snapshots survive a restore,
 * which makes running the whole set again safe.
 */
async function restoreSnapshotSet(pool, targets) {
  const restored = [];
  const failed = [];
  for (const { database, snapshotName } of targets) {
    try {
      await restoreDatabase(pool, database, snapshotName);
      restored.push(database);
    } catch (error) {
      console.error(`Failed to restore ${database}: ${error.message}`);
      // tedious puts the reason in precedingErrors and "RESTORE terminated" on top
      const reasons = (error.precedingErrors || []).map((e) => e.message);
      failed.push({ database, snapshotName, error: [...reasons, error.message].join(' ') });
    }
  }
  let unusable;
  try {
    unusable = await findUnusableDatabases(pool, targets.map((t) => t.database));
  } catch (error) {
    unusable = targets.map((t) => ({ database: t.database, state: 'UNKNOWN', access: 'UNKNOWN' }));
  }
  return { restored, failed, unusable };
}

/** Is there such a login on the server? */
async function loginExists(pool, login) {
  const result = await pool.request().query(`SELECT SUSER_ID(${quoteText(login)}) AS id`);
  return result.recordset[0].id !== null;
}

/** When each of these databases was created. A missing database is left out. */
async function readCreateDates(pool, names) {
  const result = await pool.request().query(`
    SELECT name, CONVERT(VARCHAR(30), create_date, 126) AS create_date
    FROM sys.databases
    WHERE name IN (${names.map(quoteText).join(', ')}) AND source_database_id IS NULL
  `);
  return new Map(result.recordset.map((row) => [row.name.toLowerCase(), row.create_date]));
}

/**
 * Create empty databases, or none. The login, if given, becomes an owner of each.
 * @returns {Array<{name: string, createDate: string}>}
 */
async function createDatabases(pool, names, login) {
  const created = [];
  try {
    for (const name of names) {
      await pool.request().query(`CREATE DATABASE ${quoteName(name)}`);
      const createDate = (await readCreateDates(pool, [name])).get(name.toLowerCase());
      created.push({ name, createDate });
      if (login) {
        // Our own login already owns the database, and a sysadmin can use every one
        await pool.request().query(`
          IF SUSER_SID(${quoteText(login)}) <> SUSER_SID() AND ISNULL(IS_SRVROLEMEMBER('sysadmin', ${quoteText(login)}), 0) = 0
            EXEC ${quoteName(name)}.sys.sp_executesql ${quoteText(`
              CREATE USER ${quoteName(login)} FOR LOGIN ${quoteName(login)};
              ALTER ROLE db_owner ADD MEMBER ${quoteName(login)};`)}
        `);
      }
    }
    return created;
  } catch (error) {
    const { failed } = await dropCreatedDatabases(pool, created);
    if (failed.length > 0) {
      error.message += ` Could not remove these again: ${failed.map((f) => f.name).join(', ')}.`;
    }
    throw error;
  }
}

/**
 * Drop databases made by createDatabases. Each is dropped only if its creation date
 * still matches, so one that replaced it under the same name is never touched.
 */
async function dropCreatedDatabases(pool, databases) {
  const dropped = [];
  const failed = [];
  for (const { name, createDate } of databases) {
    const stillOurs = `EXISTS (SELECT 1 FROM sys.databases WHERE name = ${quoteText(name)}
      AND CONVERT(VARCHAR(30), create_date, 126) = ${quoteText(createDate)})`;
    try {
      await withRetries(`Dropping ${name}`, () => pool.request().query(`
        IF ${stillOurs}
        BEGIN
          IF DATABASEPROPERTYEX(${quoteText(name)}, 'Status') = 'ONLINE'
            ALTER DATABASE ${quoteName(name)} SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
          DROP DATABASE ${quoteName(name)};
        END
      `));
      dropped.push(name);
    } catch (error) {
      failed.push({ name, error: error.message });
      await pool.request().query(`IF ${stillOurs} ALTER DATABASE ${quoteName(name)} SET MULTI_USER WITH ROLLBACK IMMEDIATE`)
        .catch((reopenError) => console.error(`Could not reopen ${name}: ${reopenError.message}`));
    }
  }
  return { dropped, failed };
}

module.exports = {
  loginExists,
  readCreateDates,
  createDatabases,
  dropCreatedDatabases,
  openPool,
  openSnapshotPool,
  listSnapshotsOf,
  dropSnapshots,
  createSnapshotSet,
  restoreSnapshotSet,
  findGroupProblems,
};
