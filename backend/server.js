const express = require('express');
const cors = require('cors');
const path = require('path');
const bcrypt = require('bcryptjs');
const {
  openPool,
  openSnapshotPool,
  listSnapshotsOf,
  dropSnapshots,
  createSnapshotSet,
  restoreSnapshotSet,
  findGroupProblems,
  loginExists,
  readCreateDates,
  createDatabases,
  dropCreatedDatabases
} = require('./utils/snapshotOperations');
const { generateAccessKey, hashAccessKey, readAccessKey, matchAllowedRequest } = require('./utils/accessKeys');
const { createMcpEndpoint } = require('./utils/mcpEndpoint');

// Standardized API response utility
const createApiResponse = (success, data = null, messages = {}) => {
  return {
    success,
    data,
    messages: {
      error: messages.error || [],
      warning: messages.warning || [],
      info: messages.info || [],
      success: messages.success || []
    },
    timestamp: new Date().toISOString()
  };
};

// Helper function for error responses
const createErrorResponse = (errorMessages, statusCode = 400, details = null) => {
  const response = {
    status: statusCode,
    ...createApiResponse(false, null, { error: Array.isArray(errorMessages) ? errorMessages : [errorMessages] })
  };

  // Include detailed error information in development mode
  if (process.env.NODE_ENV === 'development' && details) {
    response.details = details;
  }

  return response;
};

// Helper function for success responses
const createSuccessResponse = (data, successMessages = []) => {
  return createApiResponse(true, data, { success: Array.isArray(successMessages) ? successMessages : [successMessages] });
};

// Load environment variables from .env file
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
// Environment variables loaded from .env file

// Import metadata storage (SQLite-based, local storage)
const MetadataStorage = require('./utils/metadataStorageSqlite');
const metadataStorage = new MetadataStorage();

// Metadata is stored locally in SQLite (no SQL Server connection needed for metadata)
const metadataMode = 'sql'; // Always use SQLite for metadata storage


const app = express();
const PORT = process.env.PORT || (process.env.npm_lifecycle_event === 'dev' ? 3001 : 3000);

// Middleware
app.use(cors());
app.use(express.json());

// Prevent browser caching of API responses - always return fresh data
app.use('/api', (req, res, next) => {
  res.set({
    'Cache-Control': 'no-store, no-cache, must-revalidate, private',
    'Pragma': 'no-cache',
    'Expires': '0'
  });
  next();
});

// Handle Chrome DevTools Protocol discovery (prevents CSP console errors for all users)
// Chrome DevTools automatically checks for this endpoint when DevTools is opened
// Returning a proper response prevents confusing console errors for end users
app.get('/.well-known/appspecific/com.chrome.devtools.json', (req, res) => {
  // Return empty JSON - this satisfies Chrome's request without enabling the feature
  // This prevents CSP violations and console errors for users who open DevTools
  res.status(200).json({});
});

// Session storage for authenticated users (in-memory, cleared on server restart)
// Key: session token (random UUID), Value: { authenticated: true, timestamp: Date }
const authenticatedSessions = new Map();
const SESSION_TIMEOUT = 24 * 60 * 60 * 1000; // 24 hours

// Generate session token
function generateSessionToken() {
  return require('crypto').randomUUID();
}

// Clean up expired sessions
function cleanupExpiredSessions() {
  const now = Date.now();
  for (const [token, session] of authenticatedSessions.entries()) {
    if (now - session.timestamp > SESSION_TIMEOUT) {
      authenticatedSessions.delete(token);
    }
  }
}

// Run cleanup every hour
const sessionCleanupInterval = setInterval(cleanupExpiredSessions, 60 * 60 * 1000);

// Cleanup function for tests
function cleanupTimers() {
  if (sessionCleanupInterval) {
    clearInterval(sessionCleanupInterval);
  }
}

// Let an access key through only for snapshot work in the groups it was given
async function authorizeAccessKey(accessKey, req, res, next) {
  try {
    const key = metadataStorage.findAccessKey(hashAccessKey(accessKey));
    if (!key) {
      return res.status(401).json(createErrorResponse('Access key not recognized. It may have been revoked.', 401));
    }

    const wanted = matchAllowedRequest(req.method, req.path);
    if (!wanted) {
      return res.status(403).json(createErrorResponse(
        'Access keys can only work with snapshots. Ask a person to do this in SQL Parrot.',
        403
      ));
    }

    let groupId = wanted.scope === 'group' ? wanted.id : null;
    if (wanted.scope === 'snapshot') {
      const snapshot = (await metadataStorage.getAllSnapshots()).find(s => s.id === wanted.id);
      groupId = snapshot?.groupId ?? null;
    }
    if (wanted.scope && !key.groupIds.includes(groupId)) {
      return res.status(403).json(createErrorResponse(
        `This access key does not cover that ${wanted.scope}, or the ${wanted.scope} does not exist.`,
        403
      ));
    }

    req.accessKey = key;
    return next();
  } catch (error) {
    console.error('Error checking access key:', error);
    return res.status(500).json(createErrorResponse('Access key check failed', 500));
  }
}

// Snapshot work claims the databases it touches, and anything else that wants one of
// them is told it is busy. Claims are per database rather than per group, because the
// same database can be in two groups on different connection profiles.
const claimedDatabases = new Map(); // "server:port/database" -> { groupName, operation, startedAt }
let serverWideClaim = null; // same shape, for cleanups that act on every snapshot

const databaseKeys = (target) => (target.group.databases || []).map(
  db => `${target.config.server}:${target.config.port}/${db}`.toLowerCase()
);

const currentClaim = (target) =>
  serverWideClaim || databaseKeys(target).map(key => claimedDatabases.get(key)).find(Boolean) || null;

/** Claim a group's databases. Returns { release } or, if something has them, { busy }. */
function claimDatabases(target, operation) {
  const busy = currentClaim(target);
  if (busy) return { busy };
  const claim = { groupName: target.group.name, operation, startedAt: new Date().toISOString() };
  const keys = databaseKeys(target);
  keys.forEach(key => claimedDatabases.set(key, claim));
  return { release: () => keys.forEach(key => claimedDatabases.delete(key)) };
}

function sendBusy(res, claim) {
  const about = claim.groupName ? ` on group '${claim.groupName}'` : '';
  const message = `Busy: ${claim.operation}${about} has been running since ${claim.startedAt}. Nothing was changed. Try again when it is done.`;
  return res.status(409).json({
    success: false, error: message, message, busy: true, busyWith: claim, databasesChanged: false
  });
}

/** Run a handler that acts on the whole server, only while nothing else is running. */
function serverWide(operation, handler) {
  return async (req, res) => {
    const busy = serverWideClaim || claimedDatabases.values().next().value;
    if (busy) return sendBusy(res, busy);
    serverWideClaim = { groupName: null, operation, startedAt: new Date().toISOString() };
    try {
      return await handler(req, res);
    } finally {
      serverWideClaim = null;
    }
  };
}

/** Run a handler while holding the databases of the group that findGroupId points to. */
function holdingGroup(operation, findGroupId, handler) {
  return async (req, res) => {
    let claim = null;
    try {
      const groupId = await findGroupId(req);
      const target = groupId ? await getGroupTarget(groupId) : null;
      // No such group: the handler has its own answer for that
      claim = target && claimDatabases(target, operation);
    } catch (error) {
      // The group's connection cannot be worked out, so nothing can be running on it.
      // The handler reports that itself, or carries on if it does not need SQL Server,
      // as when a person moves the group to another connection.
      console.warn(`Could not look up the server before ${operation}: ${error.message}`);
    }
    if (claim?.busy) return sendBusy(res, claim.busy);
    try {
      return await handler(req, res);
    } finally {
      claim?.release();
    }
  };
}

const groupInPath = async (req) => req.params.id;
const groupOfSnapshot = async (req) =>
  (await metadataStorage.getAllSnapshots()).find(s => s.id === req.params.snapshotId)?.groupId;

// Password check middleware (UI Security - protects access to SQL Parrot UI)
async function requirePasswordAuth(req, res, next) {
  // Express matches routes case-insensitively, so this has to as well. Comparing
  // req.path as sent would let /API/groups through as if it were a static file.
  const requestPath = req.path.toLowerCase();

  // Skip auth for static files
  if (!requestPath.startsWith('/api/')) {
    return next();
  }

  // An access key always gets its own narrow permissions, even when no password is set
  const accessKey = readAccessKey(req);
  if (accessKey) {
    return authorizeAccessKey(accessKey, req, res, next);
  }

  // Skip auth for auth endpoints and health check
  if (requestPath.startsWith('/api/auth/') || requestPath === '/api/health') {
    return next();
  }

  try {
    // Check password status
    const passwordStatus = await metadataStorage.getPasswordStatus();

    // Deny when the status cannot be determined. A password may well be
    // configured, and letting requests through on an unreadable database would
    // drop the gate exactly when the app is least healthy.
    if (!passwordStatus.success) {
      return res.status(503).json(createErrorResponse(
        'Authentication unavailable - metadata storage could not be read',
        503
      ));
    }

    // If password not set or skipped, allow access
    if (passwordStatus.status === 'not-set' || passwordStatus.status === 'skipped') {
      return next();
    }

    // Check for session token
    const sessionToken = req.headers['x-session-token'] || req.cookies?.sessionToken;

    if (sessionToken && authenticatedSessions.has(sessionToken)) {
      const session = authenticatedSessions.get(sessionToken);
      // Check if session expired
      if (Date.now() - session.timestamp < SESSION_TIMEOUT) {
        // Update timestamp
        session.timestamp = Date.now();
        return next();
      } else {
        authenticatedSessions.delete(sessionToken);
      }
    }

    // No valid session - require password
    return res.status(401).json(createErrorResponse('Authentication required', 401));
  } catch (error) {
    console.error('Error in password auth middleware:', error);
    return res.status(500).json(createErrorResponse('Authentication check failed', 500));
  }
}

app.use(requirePasswordAuth);

// Tools for AI clients. Always needs an access key, even when no password is set
app.all('/mcp', createMcpEndpoint((req) => {
  const token = readAccessKey(req);
  const record = token && metadataStorage.findAccessKey(hashAccessKey(token));
  return record ? { token, record } : null;
}));

// API routes will be defined here

// Data file paths - REMOVED: No longer using JSON files

// Initialize SQLite metadata storage
// Track initialization state
let isInitialized = false;
let initializationError = null;

async function initializeMetadataStorage() {
  if (isInitialized) return true;

  try {
    // Initialize SQLite database and tables
    await metadataStorage.initialize();
    isInitialized = true;
    initializationError = null;
    return true;
  } catch (error) {
    console.error('❌ Failed to initialize metadata storage:', error.message);
    initializationError = error.message;
    isInitialized = false;
    throw error;
  }
}

// Helper functions - REMOVED: No longer using JSON files

async function addToHistory(operation) {
  try {
    const historyEntry = {
      ...operation,
      timestamp: new Date().toISOString()
    };

    // Add to SQL Server metadata storage
    await metadataStorage.addHistoryEntry(historyEntry);
  } catch (error) {
    console.error('Failed to add history entry:', error.message);
  }
}

// Snapshot management functions
async function getSnapshotsData() {
  try {
    const snapshots = await metadataStorage.getAllSnapshots();
    return { snapshots, metadata: { version: "1.0", lastUpdated: new Date().toISOString() } };
  } catch (error) {
    console.error('Error getting snapshots from metadata storage:', error);
    return { snapshots: [], metadata: { version: "1.0", lastUpdated: null } };
  }
}

function generateSnapshotId(groupName, snapshotName, timestamp = null) {
  const crypto = require('crypto');

  // Clean group name: lowercase, no spaces or special characters
  // Handle undefined/null groupName gracefully
  const cleanGroupName = (groupName || 'sf').toLowerCase().replace(/[^a-z0-9]/g, '');

  // Create a unique hash from snapshot name + timestamp
  const timeStr = timestamp || new Date().toISOString();
  const hashInput = `${snapshotName}_${timeStr}`;
  const hash = crypto.createHash('sha256').update(hashInput).digest('hex').substring(0, 8);

  return `${cleanGroupName}_${hash}`;
}

function generateDisplayName(snapshotName) {
  // Convert user input to display-friendly name
  return snapshotName.trim();
}

async function getNextSequenceForGroup(groupId) {
  // Use metadataStorage method for proper sequence calculation
  return metadataStorage.getNextSequence(groupId);
}

// The databases a snapshot actually covers, leaving out any that failed when it was taken
const coveredDatabases = (snapshot) =>
  (snapshot.databaseSnapshots || []).filter(d => d.success && d.snapshotName);

const snapshotDatabaseNames = (snapshot) => coveredDatabases(snapshot).map(d => d.snapshotName);

async function deleteAllSnapshots() {
  try {
    const config = await getSqlConfig();
    if (!config) {
      throw new Error('No SQL Server configuration found');
    }

    const pool = await openPool(config);

    // Get all snapshot databases
    const result = await pool.request().query(`
      SELECT name
      FROM sys.databases
      WHERE source_database_id IS NOT NULL
    `);

    const deletedSnapshots = [];
    for (const db of result.recordset) {
      try {
        await pool.request().query(`DROP DATABASE [${db.name}]`);
        deletedSnapshots.push(db.name);
      } catch (error) {
        console.error(`Error deleting snapshot ${db.name}:`, error.message);
      }
    }

    await pool.close();

    return deletedSnapshots;
  } catch (error) {
    console.error('Error deleting all snapshots:', error);
    throw error;
  }
}

async function deleteGroupSnapshots(groupId) {
  try {
    const snapshotsData = await getSnapshotsData();
    const groupSnapshots = snapshotsData.snapshots.filter(s => s.groupId === groupId);

    if (groupSnapshots.length === 0) {
      return { deletedCount: 0, deletedSnapshots: [] };
    }

    const target = await getGroupTarget(groupId);
    if (!target) {
      throw new Error('Group not found');
    }

    const pool = await openSnapshotPool(target.config);
    const { dropped } = await dropSnapshots(pool, groupSnapshots.flatMap(snapshotDatabaseNames));
    await pool.close();

    return { deletedCount: dropped.length, deletedSnapshots: dropped };
  } catch (error) {
    console.error('Error deleting group snapshots:', error);
    throw error;
  }
}

async function cleanupStaleSqlMetadata() {
  try {
    const verification = await verifySnapshotConsistency();

    if (verification.verified) {
      return { cleaned: 0, staleSnapshots: [] };
    }

    // Clean up both missing metadata entries AND inaccessible snapshots
    let cleanedCount = 0;
    const cleanedSnapshots = [];

    // Clean up stale metadata entries (snapshots in metadata that don't exist in SQL Server)
    if (verification.missingInSQL && verification.missingInSQL.length > 0) {

      // Get all snapshots from metadata to find the snapshot IDs
      const snapshotsData = await getSnapshotsData();
      const snapshotIdMap = new Map();

      snapshotsData.snapshots.forEach(snapshot => {
        snapshot.databaseSnapshots.forEach(dbSnapshot => {
          if (dbSnapshot.success && dbSnapshot.snapshotName) {
            // Map full snapshot name to snapshot ID
            snapshotIdMap.set(dbSnapshot.snapshotName, snapshot.id);
          }
        });
      });

      for (const snapshotName of verification.missingInSQL) {
        try {
          const snapshotId = snapshotIdMap.get(snapshotName);
          if (snapshotId) {
            const deleteResult = await metadataStorage.deleteSnapshot(snapshotId);
            if (deleteResult.success) {
              cleanedCount++;
              cleanedSnapshots.push(snapshotName);
            }
          }
        } catch (error) {
          console.error(`Failed to remove stale snapshot entry ${snapshotName}:`, error.message);
        }
      }
    }

    // Clean up inaccessible snapshots (snapshots that exist in SQL Server but are broken)
    if (verification.inaccessibleSnapshots && verification.inaccessibleSnapshots.length > 0) {
      const config = await getSqlConfig();
      if (config) {
        const pool = await openPool(config);

        for (const snapshotName of verification.inaccessibleSnapshots) {
          try {
            await pool.request().query(`DROP DATABASE [${snapshotName}]`);
            cleanedCount++;
            cleanedSnapshots.push(snapshotName);
          } catch (error) {
            console.error(`Failed to drop inaccessible snapshot ${snapshotName}:`, error.message);
          }
        }

        await pool.close();
      }
    }

    if (cleanedCount > 0) {
      await addToHistory({
        type: 'cleanup_stale_metadata',
        deletedCount: cleanedCount,
        message: `Cleaned up ${cleanedCount} stale/inaccessible snapshots`
      });
    }

    return { cleaned: cleanedCount, staleSnapshots: cleanedSnapshots };
  } catch (error) {
    console.error('Error cleaning up stale SQL metadata:', error);
    throw error;
  }
}

async function verifySnapshotConsistency() {
  try {
    const config = await getSqlConfig();
    if (!config) {
      return { verified: true, issues: [] };
    }

    const pool = await openPool(config);

    // Get all snapshot databases from SQL Server
    const sqlResult = await pool.request().query(`
      SELECT name, create_date, state_desc
      FROM sys.databases
      WHERE source_database_id IS NOT NULL
    `);

    // Get all snapshots from our SQL metadata
    const snapshotsData = await getSnapshotsData();
    const metadataSnapshots = snapshotsData.snapshots;

    const issues = [];
    let needsCleanup = false;

    // Check 1: Find snapshots in SQL Server that are not in our SQL metadata
    const sqlSnapshotNames = sqlResult.recordset.map(row => row.name);
    const metadataSnapshotNames = [];

    metadataSnapshots.forEach(snapshot => {
      snapshot.databaseSnapshots.forEach(dbSnapshot => {
        if (dbSnapshot.success && dbSnapshot.snapshotName) {
          metadataSnapshotNames.push(dbSnapshot.snapshotName);
        }
      });
    });

    const orphanedInSQL = sqlSnapshotNames.filter(name => !metadataSnapshotNames.includes(name));
    if (orphanedInSQL.length > 0) {
      issues.push(`Found ${orphanedInSQL.length} snapshots in SQL Server not tracked in metadata: ${orphanedInSQL.join(', ')}`);
      needsCleanup = true;
    }

    // Check 2: Find snapshots in SQL metadata that don't exist in SQL Server.
    // Reporting only - deletion happens only when the user explicitly runs
    // "Clean Stale Metadata" (cleanupStaleSqlMetadata), never as a side effect
    // of checking consistency. A snapshot can look momentarily "missing" here
    // if SQL Server hasn't finished recovering it yet (e.g. right after a
    // container/host restart), so verification must never delete on its own.
    const missingInSQL = metadataSnapshotNames.filter(name => !sqlSnapshotNames.includes(name));
    if (missingInSQL.length > 0) {
      issues.push(`Found ${missingInSQL.length} snapshot(s) in metadata that no longer exist in SQL Server: ${missingInSQL.join(', ')}`);
      needsCleanup = true;
    }

    // Check 3: Verify snapshot accessibility (files exist) - REMOVED
    // We should NOT be checking file accessibility - if SQL Server says they exist in sys.databases, that's enough
    const inaccessibleSnapshots = [];

    // Check 4: Verify the actual source databases (not just snapshot bookkeeping)
    // are healthy. A restore-from-snapshot interrupted mid-flight (e.g. a host
    // reboot during Discard Changes) can leave the real database stuck in a
    // non-ONLINE state (RESTORING, SUSPECT, etc.) even though every snapshot
    // record looks consistent - that's a bigger problem than a stale snapshot
    // and needs to show up here rather than only in the SQL Server error log.
    const groups = await metadataStorage.getAllGroups();
    const trackedDatabases = [...new Set(groups.flatMap(g => g.databases || []))];
    const unhealthyDatabases = [];

    if (trackedDatabases.length > 0) {
      const dbStateResult = await pool.request().query(`
        SELECT name, state_desc
        FROM sys.databases
        WHERE source_database_id IS NULL
      `);
      const dbStates = new Map(dbStateResult.recordset.map(row => [row.name, row.state_desc]));

      for (const dbName of trackedDatabases) {
        const state = dbStates.get(dbName);
        if (state && state !== 'ONLINE') {
          unhealthyDatabases.push({ database: dbName, state });
        }
      }

      if (unhealthyDatabases.length > 0) {
        issues.push(`Found ${unhealthyDatabases.length} database(s) not ONLINE: ${unhealthyDatabases.map(d => `${d.database} (${d.state})`).join(', ')} - likely an interrupted Discard Changes`);
        needsCleanup = true;
      }
    }

    await pool.close();

    if (needsCleanup) {
      return { verified: false, issues, orphanedInSQL, missingInSQL, inaccessibleSnapshots, unhealthyDatabases };
    } else {
      return { verified: true, issues: [] };
    }

  } catch (error) {
    console.error('Error verifying snapshot consistency:', error);
    return { verified: false, issues: [`Verification failed: ${error.message}`] };
  }
}

async function cleanupOrphanedSnapshots() {
  try {
    // First verify consistency
    const verification = await verifySnapshotConsistency();

    if (verification.verified) {
      return { cleaned: 0, orphans: [] };
    }

    const config = await getSqlConfig();
    if (!config) {
      return { cleaned: 0, orphans: [] };
    }

    const pool = await openPool(config);
    const cleanedSnapshots = [];
    const orphanedSnapshots = [];

    // Track orphaned snapshots (snapshots in SQL Server not tracked in metadata)
    if (verification.orphanedInSQL && verification.orphanedInSQL.length > 0) {
      orphanedSnapshots.push(...verification.orphanedInSQL);
    }

    // Clean up inaccessible snapshots
    if (verification.inaccessibleSnapshots && verification.inaccessibleSnapshots.length > 0) {
      for (const snapshotName of verification.inaccessibleSnapshots) {
        try {
          await pool.request().query(`DROP DATABASE [${snapshotName}]`);
          cleanedSnapshots.push(snapshotName);
        } catch (error) {
          console.error(`❌ Failed to drop inaccessible snapshot ${snapshotName}:`, error.message);
        }
      }
    }

    await pool.close();

    if (cleanedSnapshots.length > 0) {
      await addToHistory({
        type: 'startup_orphan_cleanup',
        deletedCount: cleanedSnapshots.length,
        deletedSnapshots: cleanedSnapshots.slice(0, 10)
      });

      // Startup cleanup completed
    } else {
      // Startup cleanup completed
    }

    return { cleaned: cleanedSnapshots.length, orphans: orphanedSnapshots };
  } catch (error) {
    console.error('Error during startup orphan cleanup:', error);
    return { cleaned: 0, orphans: [], error: error.message };
  }
}

// SQL Server connection

/**
 * Resolves environment variable references in profile values.
 * Supports ${VAR_NAME} syntax with fallback logic:
 * - ${SQL_SERVER_1} will use SQL_SERVER_1 if set, otherwise falls back to SQL_SERVER
 * - ${SQL_SERVER_2} requires SQL_SERVER_2 to be set (no fallback)
 *
 * @param {string} value - The profile value that may contain ${VAR_NAME} references
 * @param {string} fieldName - Name of the field (for error messages)
 * @returns {string} - Resolved value with env vars substituted
 * @throws {Error} - If a required env var is missing
 */
function resolveEnvVarSubstitution(value, fieldName = 'field') {
  if (!value || typeof value !== 'string') {
    return value;
  }

  // Match ${VAR_NAME} patterns
  const envVarPattern = /\$\{([^}]+)\}/g;
  let result = value;
  const missingVars = [];

  result = result.replace(envVarPattern, (match, varName) => {
    // Check if the exact variable exists
    if (process.env[varName] !== undefined) {
      return process.env[varName];
    }

    // For numbered variables (e.g., SQL_SERVER_1), try fallback to base name
    const numberedMatch = varName.match(/^(.+)_(\d+)$/);
    if (numberedMatch) {
      const [, baseName, number] = numberedMatch;
      // Only fallback for _1, not _2, _3, etc.
      if (number === '1' && process.env[baseName] !== undefined) {
        return process.env[baseName];
      }
    }

    // Variable not found
    missingVars.push(varName);
    return match; // Return original match so we can detect it
  });

  // Check if any substitutions failed
  if (missingVars.length > 0) {
    const missingList = missingVars.map(v => `\${${v}}`).join(', ');
    throw new Error(
      `Environment variable(s) not found for ${fieldName}: ${missingList}. ` +
      `Please ensure these variables are set in your .env file or environment.`
    );
  }

  return result;
}

function configFromProfile(profile) {
  const trustCertificate = resolveEnvVarSubstitution(
    profile.trustCertificate?.toString() || 'true',
    'trustCertificate'
  );
  return {
    server: resolveEnvVarSubstitution(profile.host, 'host'),
    port: parseInt(profile.port) || 1433,
    user: resolveEnvVarSubstitution(profile.username, 'username'),
    password: resolveEnvVarSubstitution(profile.password, 'password'),
    database: 'master',
    options: {
      encrypt: false,
      trustServerCertificate: trustCertificate === 'true'
    }
  };
}

function configFromEnvironment() {
  return {
    server: process.env.SQL_SERVER || 'localhost',
    port: parseInt(process.env.SQL_PORT) || 1433,
    user: process.env.SQL_USERNAME || '',
    password: process.env.SQL_PASSWORD || '',
    database: 'master',
    options: {
      encrypt: false,
      trustServerCertificate: true
    }
  };
}

// Read every time rather than cached: a cached copy kept pointing at the previous
// server after someone switched the active profile.
async function getSqlConfig() {
  const profile = metadataStorage.getActiveProfile();
  return profile ? configFromProfile(profile) : configFromEnvironment();
}

/**
 * Find a group and the server it lives on. A group belongs to one connection
 * profile, so its snapshots always go to that server, whichever profile happens
 * to be active on screen.
 * @returns {Object|null} { group, config, snapshotPath }, or null if there is no such group
 */
async function getGroupTarget(groupId) {
  const groups = await metadataStorage.getAllGroups();
  // getAllGroups only covers the active profile
  const group = groups.find(g => g.id === groupId) || metadataStorage.getGroupById(groupId);
  if (!group) return null;

  const profile = group.profileId
    ? metadataStorage.getProfile(group.profileId)
    : metadataStorage.getActiveProfile();
  if (group.profileId && !profile) {
    throw new Error(`The connection profile for group '${group.name}' no longer exists.`);
  }

  return {
    group,
    config: profile ? configFromProfile(profile) : configFromEnvironment(),
    snapshotPath: profile?.snapshotPath
      ? resolveEnvVarSubstitution(profile.snapshotPath, 'snapshotPath')
      : null
  };
}

// Note: File Management API helpers removed - external file API no longer supported

// Routes

// Health check endpoint - checks both metadata storage and SQL Server connection
app.get('/api/health', async (req, res) => {
  // If not initialized, try to initialize now
  if (!isInitialized) {
    try {
      await initializeMetadataStorage();
    } catch (error) {
      return res.status(503).json({
        status: 'error',
        initialized: false,
        connected: false,
        message: error.message
      });
    }
  }

  // Re-check after initialization attempt
  if (!isInitialized) {
    return res.status(503).json({
      status: 'error',
      initialized: false,
      connected: false,
      message: initializationError || 'Metadata storage not available'
    });
  }

  // Check SQL Server connection
  let sqlConnected = false;
  let sqlError = null;
  try {
    const config = await getSqlConfig();
    if (config && config.user) {
      const pool = await openPool(config);
      await pool.request().query('SELECT 1 as test');
      await pool.close();
      sqlConnected = true;
    } else {
      sqlError = 'No active profile with username configured';
    }
  } catch (error) {
    console.error('[/api/health] SQL connection error:', error.message);
    sqlError = error.message;
  }

  res.json({
    status: sqlConnected ? 'ok' : 'degraded',
    initialized: true,
    connected: sqlConnected,
    metadataStorage: 'ready',
    sqlServer: sqlConnected ? 'connected' : 'disconnected',
    sqlError: sqlError,
    message: sqlConnected
      ? 'All systems operational'
      : 'SQL Server not configured or unreachable - configure in Settings'
  });
});

// ===== UI Security Authentication Endpoints =====
// These endpoints protect access to SQL Parrot UI (NOT database profile passwords)

// Get password status
app.get('/api/auth/password-status', async (req, res) => {
  try {
    const passwordStatus = await metadataStorage.getPasswordStatus();

    if (!passwordStatus.success) {
      return res.status(500).json(createErrorResponse('Failed to get password status', 500));
    }

    // Check if UI_PASSWORD env var is being ignored
    let envVarIgnored = false;
    if (process.env.UI_PASSWORD && passwordStatus.passwordSet) {
      // Compare env var password with stored hash
      try {
        const settingsResult = await metadataStorage.getSettings();
        const settings = settingsResult.success ? settingsResult.settings : {};
        const storedHash = settings.passwordHash;

        if (storedHash) {
          const envVarMatches = await bcrypt.compare(process.env.UI_PASSWORD, storedHash);
          if (!envVarMatches) {
            envVarIgnored = true;
          }
        }
      } catch (error) {
        console.error('Error checking env var password:', error);
      }
    }

    const response = {
      status: passwordStatus.status,
      passwordSet: passwordStatus.passwordSet,
      passwordSkipped: passwordStatus.passwordSkipped,
      envVarIgnored
    };

    const messages = {};
    if (envVarIgnored) {
      messages.warning = ['UI_PASSWORD in environment variables is being ignored because a password was already set via the UI. Remove UI_PASSWORD from your .env/docker-compose.yml or reset the SQLite database to use it.'];
    }

    res.json(createApiResponse(true, response, messages));
  } catch (error) {
    console.error('Error getting password status:', error);
    res.status(500).json(createErrorResponse('Failed to get password status', 500));
  }
});

// Check password (verify and create session)
app.post('/api/auth/check-password', async (req, res) => {
  try {
    const { password } = req.body;

    if (!password) {
      return res.status(400).json(createErrorResponse('Password is required', 400));
    }

    const passwordStatus = await metadataStorage.getPasswordStatus();

    if (!passwordStatus.passwordSet) {
      return res.status(400).json(createErrorResponse('Password not set', 400));
    }

    // Get stored hash
    const settingsResult = await metadataStorage.getSettings();
    const settings = settingsResult.success ? settingsResult.settings : {};
    const storedHash = settings.passwordHash;

    if (!storedHash) {
      return res.status(500).json(createErrorResponse('Password hash not found', 500));
    }

    // Verify password
    const isValid = await bcrypt.compare(password, storedHash);

    if (!isValid) {
      return res.status(401).json(createErrorResponse('Invalid password', 401));
    }

    // Create session token
    const sessionToken = generateSessionToken();
    authenticatedSessions.set(sessionToken, {
      authenticated: true,
      timestamp: Date.now()
    });

    res.json(createSuccessResponse(
      { authenticated: true, sessionToken },
      ['Password verified']
    ));
  } catch (error) {
    console.error('Error checking password:', error);
    res.status(500).json(createErrorResponse('Password verification failed', 500));
  }
});

// Set password (initial setup only)
app.post('/api/auth/set-password', async (req, res) => {
  try {
    const { password, confirm } = req.body;

    if (!password || !confirm) {
      return res.status(400).json(createErrorResponse('Password and confirmation are required', 400));
    }

    if (password !== confirm) {
      return res.status(400).json(createErrorResponse('Passwords do not match', 400));
    }

    if (password.length < 6) {
      return res.status(400).json(createErrorResponse('Password must be at least 6 characters', 400));
    }

    // Check if password already exists
    const passwordStatus = await metadataStorage.getPasswordStatus();
    if (passwordStatus.passwordSet) {
      return res.status(400).json(createErrorResponse('Password already set. Use change-password endpoint instead.', 400));
    }

    // Hash password
    const saltRounds = 10;
    const passwordHash = await bcrypt.hash(password, saltRounds);

    // Store hash
    const result = await metadataStorage.setPasswordHash(passwordHash);

    if (!result.success) {
      return res.status(500).json(createErrorResponse('Failed to set password', 500));
    }

    res.json(createSuccessResponse(
      { passwordSet: true },
      ['Password set successfully']
    ));
  } catch (error) {
    console.error('Error setting password:', error);
    res.status(500).json(createErrorResponse('Failed to set password', 500));
  }
});

// Change password (requires current password)
app.post('/api/auth/change-password', async (req, res) => {
  try {
    const { currentPassword, newPassword, confirm } = req.body;

    if (!currentPassword || !newPassword || !confirm) {
      return res.status(400).json(createErrorResponse('Current password, new password, and confirmation are required', 400));
    }

    if (newPassword !== confirm) {
      return res.status(400).json(createErrorResponse('New passwords do not match', 400));
    }

    if (newPassword.length < 6) {
      return res.status(400).json(createErrorResponse('Password must be at least 6 characters', 400));
    }

    // Verify current password
    const passwordStatus = await metadataStorage.getPasswordStatus();
    if (!passwordStatus.passwordSet) {
      return res.status(400).json(createErrorResponse('Password not set. Use set-password endpoint instead.', 400));
    }

    const settingsResult = await metadataStorage.getSettings();
    const settings = settingsResult.success ? settingsResult.settings : {};
    const storedHash = settings.passwordHash;

    if (!storedHash) {
      return res.status(500).json(createErrorResponse('Password hash not found', 500));
    }

    const currentPasswordValid = await bcrypt.compare(currentPassword, storedHash);
    if (!currentPasswordValid) {
      return res.status(401).json(createErrorResponse('Current password is incorrect', 401));
    }

    // Hash new password
    const saltRounds = 10;
    const newPasswordHash = await bcrypt.hash(newPassword, saltRounds);

    // Update hash
    const result = await metadataStorage.setPasswordHash(newPasswordHash);

    if (!result.success) {
      return res.status(500).json(createErrorResponse('Failed to change password', 500));
    }

    res.json(createSuccessResponse(
      { passwordChanged: true },
      ['Password changed successfully']
    ));
  } catch (error) {
    console.error('Error changing password:', error);
    res.status(500).json(createErrorResponse('Failed to change password', 500));
  }
});

// Remove password protection (requires current password)
app.post('/api/auth/remove-password', async (req, res) => {
  try {
    const { currentPassword } = req.body;

    if (!currentPassword) {
      return res.status(400).json(createErrorResponse('Current password is required', 400));
    }

    // Verify current password
    const passwordStatus = await metadataStorage.getPasswordStatus();
    if (!passwordStatus.passwordSet) {
      return res.status(400).json(createErrorResponse('Password not set', 400));
    }

    const settingsResult = await metadataStorage.getSettings();
    const settings = settingsResult.success ? settingsResult.settings : {};
    const storedHash = settings.passwordHash;

    if (!storedHash) {
      return res.status(500).json(createErrorResponse('Password hash not found', 500));
    }

    const currentPasswordValid = await bcrypt.compare(currentPassword, storedHash);
    if (!currentPasswordValid) {
      return res.status(401).json(createErrorResponse('Current password is incorrect', 401));
    }

    // Without a password every endpoint is open, so a key would no longer limit anything
    if (metadataStorage.getAccessKeys().length > 0) {
      return res.status(409).json(createErrorResponse(
        'Access keys rely on the password. Revoke every access key before removing it.',
        409
      ));
    }

    // Remove password
    const result = await metadataStorage.removePassword();

    if (!result.success) {
      return res.status(500).json(createErrorResponse('Failed to remove password', 500));
    }

    res.json(createSuccessResponse(
      { passwordRemoved: true },
      ['Password protection removed']
    ));
  } catch (error) {
    console.error('Error removing password:', error);
    res.status(500).json(createErrorResponse('Failed to remove password', 500));
  }
});

// Skip password protection (first launch only)
app.post('/api/auth/skip-password', async (req, res) => {
  try {
    // Check if password already exists
    const passwordStatus = await metadataStorage.getPasswordStatus();
    if (passwordStatus.passwordSet) {
      return res.status(400).json(createErrorResponse('Password already set. Cannot skip.', 400));
    }

    // Skip password
    const result = await metadataStorage.skipPassword();

    if (!result.success) {
      return res.status(500).json(createErrorResponse('Failed to skip password', 500));
    }

    res.json(createSuccessResponse(
      { skipped: true },
      ['Password protection skipped']
    ));
  } catch (error) {
    console.error('Error skipping password:', error);
    res.status(500).json(createErrorResponse('Failed to skip password', 500));
  }
});

// Get all groups
app.get('/api/groups', async (req, res) => {
  try {
    // Get groups from SQL Server metadata storage
    const groups = req.accessKey
      ? req.accessKey.groupIds
        .map(id => metadataStorage.getGroupById(id))
        .filter(Boolean)
        .map(({ id, name, databases }) => ({ id, name, databases }))
      : await metadataStorage.getAllGroups();
    res.json(createSuccessResponse({ groups }));
  } catch (error) {
    console.error('Error reading groups:', error);
    res.status(500).json(createErrorResponse(
      `Failed to load groups: ${error.message}`,
      500,
      error.stack
    ));
  }
});

// Create a new group
app.post('/api/groups', async (req, res) => {
  try {
    const { name, databases, profileId } = req.body;

    // Use database-based groups
    try {
      // Get existing groups for validation
      const dbResult = await metadataStorage.getGroups();
      if (!dbResult.success) {
        return res.status(500).json(createErrorResponse(
          `Failed to access groups database: ${dbResult.error || 'Unknown error'}`,
          500,
          dbResult.details
        ));
      }

      const existingGroups = dbResult.groups || [];

      // Check for duplicate group name
      const existingGroup = existingGroups.find(g => g.name.toLowerCase() === name.toLowerCase());
      if (existingGroup) {
        return res.status(400).json(createErrorResponse(
          `Group name '${name}' already exists. Cannot create a duplicate group.`
        ));
      }

      // Check for overlapping databases
      const overlappingDatabases = [];
      existingGroups.forEach(group => {
        group.databases.forEach(dbName => {
          if (databases.includes(dbName)) {
            overlappingDatabases.push({ database: dbName, group: group.name });
          }
        });
      });

      if (overlappingDatabases.length > 0) {
        const overlappingList = overlappingDatabases
          .map(item => `${item.database} (in "${item.group}")`)
          .join(', ');
        return res.status(400).json(createErrorResponse(
          `The following databases are already assigned to other groups: ${overlappingList}`
        ));
      }

      const newGroup = {
        id: `group-${Date.now()}`,
        name,
        databases: databases || [],
        profileId: profileId || null // Use provided profileId or let createGroup use active profile
      };

      const createResult = await metadataStorage.createGroup(newGroup);
      if (!createResult.success) {
        return res.status(500).json(createErrorResponse(
          `Failed to create group in database: ${createResult.error || 'Unknown error'}`,
          500,
          createResult.details
        ));
      }

      await addToHistory({
        type: 'create_group',
        groupName: name,
        databaseCount: databases?.length || 0
      });

      res.json(createSuccessResponse(newGroup, [`Group '${name}' created successfully`]));
    } catch (error) {
      console.error('Error creating group in database:', error);
      return res.status(500).json(createErrorResponse(
        `Failed to create group in database: ${error.message}`,
        500,
        error.stack
      ));
    }
  } catch (error) {
    console.error('Error creating group:', error);
    res.status(500).json(createErrorResponse(
      `Failed to create group: ${error.message}`,
      500,
      error.stack
    ));
  }
});

// Update a group
app.put('/api/groups/:id', holdingGroup('changing the group', groupInPath, async (req, res) => {
  try {
    const { id } = req.params;
    const { name, databases, deleteSnapshots = false, profileId } = req.body;
    const groups = await metadataStorage.getAllGroups();

    const groupIndex = groups.findIndex(g => g.id === id);
    if (groupIndex === -1) {
      return res.status(404).json(createErrorResponse(
        'Group not found. It may have been deleted by another user.',
        404
      ));
    }

    const originalGroup = groups[groupIndex];

    // Check for duplicate group name (excluding current group)
    const existingGroup = groups.find(g => g.id !== id && g.name.toLowerCase() === name.toLowerCase());
    if (existingGroup) {
      return res.status(400).json(createErrorResponse(
        `Group name '${name}' already exists. Please choose a different name.`
      ));
    }

    // Check for overlapping databases (excluding current group)
    const overlappingDatabases = [];
    groups.forEach(group => {
      if (group.id === id) return; // Skip current group
      group.databases.forEach(dbName => {
        if (databases.includes(dbName)) {
          overlappingDatabases.push({ database: dbName, group: group.name });
        }
      });
    });

    if (overlappingDatabases.length > 0) {
      const overlappingList = overlappingDatabases
        .map(item => `${item.database} (in "${item.group}")`)
        .join(', ');
      return res.status(400).json(createErrorResponse(
        `The following databases are already assigned to other groups: ${overlappingList}`
      ));
    }

    // Check if snapshots exist and database members were changed
    const snapshotsData = await getSnapshotsData();
    const groupSnapshots = snapshotsData.snapshots.filter(s => s.groupId === id);
    const hasSnapshots = groupSnapshots.length > 0;

    const databasesChanged = JSON.stringify(originalGroup.databases.sort()) !== JSON.stringify(databases.sort());

    // Only require snapshot deletion when database members change, not when just renaming
    if (hasSnapshots && databasesChanged && !deleteSnapshots) {
      return res.status(400).json({
        error: 'Changing database members requires snapshot deletion',
        requiresConfirmation: true,
        snapshotCount: groupSnapshots.length,
        databaseCount: originalGroup.databases.length,
        totalSnapshots: groupSnapshots.length * originalGroup.databases.length
      });
    }

    // Delete snapshots if confirmed and database members changed
    if (hasSnapshots && databasesChanged && deleteSnapshots) {
      try {
        await deleteGroupSnapshots(id);
      } catch (snapshotError) {
        console.error('Error deleting SQL Server snapshots (continuing with metadata cleanup):', snapshotError.message);
      }
      // Remove snapshot metadata from SQLite (same as DELETE group flow)
      for (const snapshot of groupSnapshots) {
        try {
          await metadataStorage.deleteSnapshot(snapshot.id);
        } catch (metaError) {
          console.error(`Error deleting snapshot metadata ${snapshot.id}:`, metaError.message);
        }
      }
    }

    // Update group using SQL metadata storage
    const updatedGroup = { ...groups[groupIndex], name, databases };
    // Include profileId if provided (allows changing group's profile)
    if (profileId !== undefined) {
      updatedGroup.profileId = profileId;
    }
    const updateResult = await metadataStorage.updateGroup(id, updatedGroup);
    if (!updateResult.success) {
      return res.status(500).json(createErrorResponse(
        `Failed to update group: ${updateResult.error || 'Unknown error'}`,
        500,
        updateResult.details
      ));
    }

    await addToHistory({
      type: 'update_group',
      groupName: name,
      databaseCount: databases?.length || 0,
      snapshotsDeleted: hasSnapshots && databasesChanged && deleteSnapshots ? groupSnapshots.length : 0
    });

    const successMessage = hasSnapshots && databasesChanged && deleteSnapshots
      ? `Group '${name}' updated successfully and ${groupSnapshots.length} snapshots were deleted`
      : `Group '${name}' updated successfully`;

    res.json(createSuccessResponse(updatedGroup, [successMessage]));
  } catch (error) {
    console.error('Error updating group:', error);
    res.status(500).json(createErrorResponse(
      'Failed to update group due to an internal server error',
      500
    ));
  }
}));

// Delete a group
app.delete('/api/groups/:id', holdingGroup('deleting the group', groupInPath, async (req, res) => {
  try {
    const { id } = req.params;

    if (metadataMode === 'sql') {
      // Use database-based groups
      try {
        // Get the group first to get its details
        const dbResult = await metadataStorage.getGroups();
        if (!dbResult.success) {
          return res.status(500).json(createErrorResponse('Failed to access groups database'));
        }

        const existingGroups = dbResult.groups || [];
        const groupToDelete = existingGroups.find(g => g.id === id);

        if (!groupToDelete) {
          return res.status(404).json(createErrorResponse(
            'Group not found. It may have already been deleted.',
            404
          ));
        }

        // Try to delete SQL Server snapshot databases (best effort - don't block on connection/config failures)
        let snapshotResult = { deletedCount: 0, deletedSnapshots: [] };
        try {
          snapshotResult = await deleteGroupSnapshots(id);
        } catch (snapshotError) {
          console.error('Error deleting SQL Server snapshots (continuing with metadata cleanup):', snapshotError.message);
        }

        // Delete snapshot metadata from SQLite (required before deleting group for FK consistency)
        const groupSnapshots = await metadataStorage.getSnapshotsForGroup(id);
        for (const snapshot of groupSnapshots) {
          try {
            await metadataStorage.deleteSnapshot(snapshot.id);
          } catch (metaError) {
            console.error(`Error deleting snapshot metadata ${snapshot.id}:`, metaError.message);
          }
        }

        // Delete the group from database
        const deleteResult = await metadataStorage.deleteGroup(id);
        if (!deleteResult.success) {
          return res.status(500).json(createErrorResponse('Failed to delete group from database'));
        }

        await addToHistory({
          type: 'delete_group',
          groupName: groupToDelete.name,
          snapshotsDeleted: snapshotResult.deletedCount
        });

        const successMessage = snapshotResult.deletedCount > 0
          ? `Group '${groupToDelete.name}' deleted successfully along with ${snapshotResult.deletedCount} snapshots`
          : `Group '${groupToDelete.name}' deleted successfully`;

        res.json(createSuccessResponse(
          { snapshotsDeleted: snapshotResult.deletedCount },
          [successMessage]
        ));
        return;
      } catch (error) {
        console.error('Error deleting group from database:', error);
        return res.status(500).json(createErrorResponse('Failed to delete group from database'));
      }
    }

    // Use JSON file approach
    const groups = await metadataStorage.getAllGroups();

    const groupIndex = groups.findIndex(g => g.id === id);
    if (groupIndex === -1) {
      return res.status(404).json(createErrorResponse(
        'Group not found. It may have already been deleted.',
        404
      ));
    }

    const deletedGroup = groups[groupIndex];

    // Try to delete SQL Server snapshot databases (best effort - don't block on connection/config failures)
    let snapshotResult = { deletedCount: 0, deletedSnapshots: [] };
    try {
      snapshotResult = await deleteGroupSnapshots(id);
    } catch (snapshotError) {
      console.error('Error deleting SQL Server snapshots (continuing with metadata cleanup):', snapshotError.message);
    }

    // Delete snapshot metadata from SQLite (required before deleting group for FK consistency)
    const groupSnapshots = await metadataStorage.getSnapshotsForGroup(id);
    for (const snapshot of groupSnapshots) {
      try {
        await metadataStorage.deleteSnapshot(snapshot.id);
      } catch (metaError) {
        console.error(`Error deleting snapshot metadata ${snapshot.id}:`, metaError.message);
      }
    }

    // Delete group using SQL metadata storage
    const deleteResult = await metadataStorage.deleteGroup(id);
    if (!deleteResult.success) {
      return res.status(500).json(createErrorResponse(
        `Failed to delete group: ${deleteResult.error || 'Unknown error'}`,
        500,
        deleteResult.details
      ));
    }

    await addToHistory({
      type: 'delete_group',
      groupName: deletedGroup.name,
      snapshotsDeleted: snapshotResult.deletedCount
    });

    const successMessage = snapshotResult.deletedCount > 0
      ? `Group '${deletedGroup.name}' deleted successfully along with ${snapshotResult.deletedCount} snapshots`
      : `Group '${deletedGroup.name}' deleted successfully`;

    res.json(createSuccessResponse(
      { snapshotsDeleted: snapshotResult.deletedCount },
      [successMessage]
    ));
  } catch (error) {
    console.error('Error deleting group:', error);
    res.status(500).json(createErrorResponse(
      'Failed to delete group due to an internal server error',
      500
    ));
  }
}));

// Get operation history
app.get('/api/history', async (req, res) => {
  try {
    const dbResult = await metadataStorage.getHistory();
    if (dbResult.success && dbResult.history) {
      res.json({ operations: dbResult.history });
    } else {
      res.json({ operations: [] });
    }
  } catch (error) {
    res.status(500).json({ error: 'Failed to read history' });
  }
});

// Clear operation history
app.delete('/api/history', async (req, res) => {
  try {
    const dbResult = await metadataStorage.clearHistory();
    if (dbResult.success) {
      res.json(createSuccessResponse(null, ['History cleared successfully']));
    } else {
      res.status(500).json(createErrorResponse('Failed to clear history'));
    }
  } catch (error) {
    res.status(500).json({ error: 'Failed to clear history' });
  }
});

// Get settings (without sensitive data)
app.get('/api/settings', async (req, res) => {
  try {
    const dbResult = await metadataStorage.getSettings();
    const settings = dbResult.success && dbResult.settings ? dbResult.settings : {};

    // Convert database settings to expected format
    const formattedSettings = {
      preferences: {
        maxHistoryEntries: settings.maxHistoryEntries || 100,
        defaultGroup: settings.defaultGroup || '',
        autoCreateCheckpoint: settings.autoCreateCheckpoint ?? true
      },
      autoVerification: {
        enabled: settings.autoVerificationEnabled || false,
        intervalMinutes: settings.autoVerificationIntervalMinutes || 15
      },
      connection: {
        server: '',
        port: 1433,
        username: '***masked***',
        password: '***masked***',
        trustServerCertificate: true
      },
      fileApi: {
        configured: false
      },
      environment: {
        userName: metadataStorage.userName
      }
    };

    res.json(formattedSettings);
  } catch (error) {
    res.status(500).json({ error: 'Failed to read settings' });
  }
});

// Update settings (only non-sensitive data)
app.put('/api/settings', async (req, res) => {
  try {
    const settings = req.body;

    if (metadataMode === 'sql') {
      // Use database-based settings
      try {
        // Get current settings to check for maxHistoryEntries change and preserve password fields
        const currentDbResult = await metadataStorage.getSettings();
        const currentSettings = currentDbResult.settings || {};
        const oldMaxHistoryEntries = currentSettings.maxHistoryEntries || 100;
        const newMaxHistoryEntries = settings.preferences?.maxHistoryEntries || 100;

        // Convert settings to database format, preserving password fields
        const dbSettings = {
          maxHistoryEntries: settings.preferences?.maxHistoryEntries || 100,
          defaultGroup: settings.preferences?.defaultGroup || '',
          autoCreateCheckpoint: settings.preferences?.autoCreateCheckpoint ?? true,
          autoVerificationEnabled: settings.autoVerification?.enabled || false,
          autoVerificationIntervalMinutes: settings.autoVerification?.intervalMinutes || 15,
          // Preserve password fields (not updated through this endpoint)
          passwordHash: currentSettings.passwordHash || null,
          passwordSkipped: currentSettings.passwordSkipped || false
        };

        const dbResult = await metadataStorage.updateSettings(dbSettings);
        if (dbResult.success) {
          // If maxHistoryEntries decreased, trim the history
          if (newMaxHistoryEntries < oldMaxHistoryEntries) {
            const trimResult = await metadataStorage.trimHistoryEntries(newMaxHistoryEntries);
            if (trimResult.success && trimResult.trimmed > 0) {
              // History was trimmed successfully; no further action needed here.
            }
          }

          // Return the updated settings
          const responseSettings = {
            preferences: {
              maxHistoryEntries: dbSettings.maxHistoryEntries,
              defaultGroup: dbSettings.defaultGroup,
              autoCreateCheckpoint: dbSettings.autoCreateCheckpoint
            },
            autoVerification: {
              enabled: dbSettings.autoVerificationEnabled,
              intervalMinutes: dbSettings.autoVerificationIntervalMinutes
            },
            connection: {
              server: '',
              port: 1433,
              username: '',
              password: '',
              trustServerCertificate: true
            },
            fileApi: {
              configured: false
            }
          };

          res.json(responseSettings);
          return;
        }
      } catch (error) {
        console.error('❌ Failed to update settings in database:', error.message);
        res.status(500).json({ error: 'Failed to update settings in database' });
      }
    } else {
      // This shouldn't happen - metadataMode is always 'sql'
      res.status(500).json({ error: 'Metadata storage not configured' });
    }
  } catch (error) {
    res.status(500).json({ error: 'Failed to update settings' });
  }
});

// Test SQL Server connection
// Accepts connection parameters from request body, or uses active profile if password is empty
app.post('/api/test-connection', async (req, res) => {
  try {
    const { host, port, username, password, trustCertificate, profileId } = req.body;

    let config;

    // Resolve environment variable substitutions in provided values
    let resolvedHost = host;
    let resolvedUsername = username;
    let resolvedPassword = password;
    let resolvedTrustCert = trustCertificate;

    try {
      if (host) resolvedHost = resolveEnvVarSubstitution(host, 'host');
      if (username) resolvedUsername = resolveEnvVarSubstitution(username, 'username');
      if (password) resolvedPassword = resolveEnvVarSubstitution(password, 'password');
      if (trustCertificate !== undefined) {
        const trustCertStr = trustCertificate?.toString() || 'true';
        resolvedTrustCert = resolveEnvVarSubstitution(trustCertStr, 'trustCertificate') === 'true';
      }
    } catch (error) {
      return res.status(400).json({
        success: false,
        error: error.message
      });
    }

    // If password is empty or whitespace, try to use saved password from profile (either active or the one being edited)
    // Check for empty string, null, undefined, or whitespace-only
    const isEmptyPassword = !resolvedPassword || (typeof resolvedPassword === 'string' && resolvedPassword.trim() === '');

    if (isEmptyPassword && host && port && username) {
      // If profileId is provided (editing mode), prioritize that profile
      if (profileId) {
        const profile = metadataStorage.getProfile(profileId);
        if (profile && profile.password) {
          // Resolve env vars in profile password
          let profilePassword;
          try {
            profilePassword = resolveEnvVarSubstitution(profile.password, 'password');
          } catch (error) {
            return res.status(400).json({
              success: false,
              error: `Profile password references missing environment variable: ${error.message}`
            });
          }
          // When editing, use saved password from the profile being edited
          config = {
            server: resolvedHost,
            port: parseInt(port) || 1433,
            user: resolvedUsername,
            password: profilePassword,
            database: 'master',
            options: {
              encrypt: false,
              trustServerCertificate: resolvedTrustCert !== false
            }
          };
        } else {
          // Profile not found - allow test without password
          config = {
            server: resolvedHost,
            port: parseInt(port) || 1433,
            user: resolvedUsername,
            password: '', // Empty password - let SQL Server handle it
            database: 'master',
            options: {
              encrypt: false,
              trustServerCertificate: resolvedTrustCert !== false
            }
          };
        }
      } else {
        // No profileId - try active profile
        const profile = metadataStorage.getActiveProfile();
        if (profile) {
          // Resolve env vars in profile values for comparison
          let profileHost, profileUsername;
          try {
            profileHost = resolveEnvVarSubstitution(profile.host, 'host');
            profileUsername = resolveEnvVarSubstitution(profile.username, 'username');
          } catch (error) {
            // If profile has env var issues, continue without matching
          }

          if (profile && profileHost === resolvedHost && profile.port === port && profileUsername === resolvedUsername) {
            // Use saved password from active profile if connection details match
            let profilePassword;
            try {
              profilePassword = resolveEnvVarSubstitution(profile.password, 'password');
            } catch (error) {
              return res.status(400).json({
                success: false,
                error: `Active profile password references missing environment variable: ${error.message}`
              });
            }
            config = {
              server: profileHost,
              port: profile.port,
              user: profileUsername,
              password: profilePassword,
              database: 'master',
              options: {
                encrypt: false,
                trustServerCertificate: profile.trustCertificate
              }
            };
          } else {
            // No matching profile found - allow test without password (maybe no password needed)
            config = {
              server: resolvedHost,
              port: parseInt(port) || 1433,
              user: resolvedUsername,
              password: '', // Empty password - let SQL Server handle it
              database: 'master',
              options: {
                encrypt: false,
                trustServerCertificate: resolvedTrustCert !== false
              }
            };
          }
        } else {
          // No active profile - allow test without password
          config = {
            server: resolvedHost,
            port: parseInt(port) || 1433,
            user: resolvedUsername,
            password: '', // Empty password - let SQL Server handle it
            database: 'master',
            options: {
              encrypt: false,
              trustServerCertificate: resolvedTrustCert !== false
            }
          };
        }
      }
    } else if (resolvedHost && port && resolvedUsername && resolvedPassword) {
      // Use provided credentials
      config = {
        server: resolvedHost,
        port: parseInt(port) || 1433,
        user: resolvedUsername,
        password: resolvedPassword,
        database: 'master',
        options: {
          encrypt: false,
          trustServerCertificate: resolvedTrustCert !== false
        }
      };
    } else {
      // Fallback to active profile
      const profile = metadataStorage.getActiveProfile();
      if (!profile) {
        return res.status(400).json({
          success: false,
          error: 'No connection profile configured. Please provide connection details or configure a profile.'
        });
      }
      // Resolve env vars in profile
      let profileHost, profileUsername, profilePassword, profileTrustCert;
      try {
        profileHost = resolveEnvVarSubstitution(profile.host, 'host');
        profileUsername = resolveEnvVarSubstitution(profile.username, 'username');
        profilePassword = resolveEnvVarSubstitution(profile.password, 'password');
        const trustCertStr = profile.trustCertificate?.toString() || 'true';
        profileTrustCert = resolveEnvVarSubstitution(trustCertStr, 'trustCertificate') === 'true';
      } catch (error) {
        return res.status(400).json({
          success: false,
          error: `Active profile references missing environment variable: ${error.message}`
        });
      }
      config = {
        server: profileHost,
        port: profile.port,
        user: profileUsername,
        password: profilePassword,
        database: 'master',
        options: {
          encrypt: false,
          trustServerCertificate: profileTrustCert
        }
      };
    }

    // Allow empty password - SQL Server might not require it (Windows auth, etc.)
    // Only require password if we're not using a saved profile
    if (!config) {
      return res.status(400).json({
        success: false,
        error: 'Connection configuration is required.'
      });
    }

    const pool = await openPool(config);

    // Test basic connection and get SQL Server version
    const versionResult = await pool.request().query('SELECT @@VERSION as version');
    const version = versionResult.recordset[0].version.split('\n')[0]; // First line

    // Get database count (user databases only, excluding snapshots)
    let databaseCount = 0;
    try {
      const dbResult = await pool.request().query(`
        SELECT COUNT(*) as database_count
        FROM sys.databases
        WHERE database_id > 4
        AND state = 0  -- Only online databases
        AND source_database_id IS NULL  -- Exclude snapshot databases
      `);
      databaseCount = dbResult.recordset[0].database_count;
    } catch (dbError) {
      // Continue without database count
    }

    await pool.close();

    res.json({
      success: true,
      data: version, // SQL Server version string
      message: databaseCount > 0 ?
        `Connection successful - ${databaseCount} databases found` :
        'Connection successful',
      databaseCount: databaseCount
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Get databases list
app.get('/api/databases', async (req, res) => {
  try {
    const config = await getSqlConfig();
    if (!config) {
      return res.status(400).json({ error: 'No SQL Server configuration found' });
    }

    const pool = await openPool(config);

    // Get user databases (exclude system databases, snapshots, and sqlparrot metadata database)
    const result = await pool.request().query(`
      SELECT
        name,
        database_id,
        create_date,
        collation_name
      FROM sys.databases
      WHERE database_id > 4  -- Exclude system databases (master, tempdb, model, msdb)
      AND state = 0  -- Only online databases
      AND source_database_id IS NULL  -- Exclude snapshot databases
      AND name != 'sqlparrot'  -- Exclude metadata database
      ORDER BY name
    `);

    await pool.close();

    // Categorize databases
    const databases = result.recordset.map(db => {
      let category = 'User';
      if (db.name.toLowerCase().includes('global')) {
        category = 'Global';
      } else if (db.name.toLowerCase().includes('dw') || db.name.toLowerCase().includes('datawarehouse')) {
        category = 'Data Warehouse';
      }

      return {
        name: db.name,
        category,
        databaseId: db.database_id,
        createDate: db.create_date,
        collation: db.collation_name
      };
    });

    // Sort by category priority, then by name within category
    const categoryOrder = { 'Global': 0, 'User': 1, 'Data Warehouse': 2 };
    databases.sort((a, b) => {
      if (categoryOrder[a.category] !== categoryOrder[b.category]) {
        return categoryOrder[a.category] - categoryOrder[b.category];
      }
      return a.name.localeCompare(b.name);
    });

    res.json({ databases });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get metadata storage status
app.get('/api/metadata/status', async (req, res) => {
  try {
    const status = await metadataStorage.getStatus();
    res.json(createSuccessResponse(status));
  } catch (error) {
    console.error('Error getting metadata status:', error);
    res.status(500).json(createErrorResponse('Failed to get metadata status', 500));
  }
});

// Test metadata storage connection and permissions
app.get('/api/metadata/test', async (req, res) => {
  try {
    const config = await getSqlConfig();
    if (!config) {
      return res.status(400).json(createErrorResponse('No SQL Server configuration found'));
    }

    const pool = await openPool(config);

    // Test basic connection
    await pool.request().query('SELECT 1 as test');

    // Test CREATE DATABASE permission
    let canCreateDatabase = false;
    try {
      await pool.request().query(`
        SELECT HAS_PERMS_BY_NAME('master', 'DATABASE', 'CREATE DATABASE') as can_create_db
      `);
      const permResult = await pool.request().query(`
        SELECT HAS_PERMS_BY_NAME('master', 'DATABASE', 'CREATE DATABASE') as can_create_db
      `);
      canCreateDatabase = permResult.recordset[0].can_create_db === 1;
    } catch {
      // Best-effort permission probe; leave canCreateDatabase as-is on failure.
    }

    // Check if sqlparrot database exists
    let sqlparrotExists = false;
    try {
      const dbCheck = await pool.request().query(`
        SELECT name FROM sys.databases WHERE name = 'sqlparrot'
      `);
      sqlparrotExists = dbCheck.recordset.length > 0;
    } catch {
      // Best-effort existence check; leave sqlparrotExists false on failure.
    }

    await pool.close();

    res.json(createSuccessResponse({
      connection: 'success',
      canCreateDatabase,
      sqlparrotExists,
      config: {
        server: config.server,
        port: config.port,
        user: config.user,
        database: config.database
      }
    }));

  } catch (error) {
    console.error('Error testing metadata storage:', error);
    res.status(500).json(createErrorResponse(`Connection test failed: ${error.message}`, 500));
  }
});

// Initialize metadata storage system manually
app.post('/api/metadata/initialize', async (req, res) => {
  try {
    const initResult = await metadataStorage.initialize();

    if (initResult.success) {
      res.json(createSuccessResponse(initResult, [
        `Metadata storage initialized: ${initResult.mode} mode`
      ]));
    } else {
      res.status(500).json(createErrorResponse(`Initialization failed: ${initResult.message}`, 500));
    }
  } catch (error) {
    console.error('Error initializing metadata storage:', error);
    res.status(500).json(createErrorResponse(`Initialization failed: ${error.message}`, 500));
  }
});

// Sync metadata between SQL Server and JSON
app.post('/api/metadata/sync', async (req, res) => {
  try {
    const config = await getSqlConfig();
    if (!config) {
      return res.status(400).json(createErrorResponse('No SQL Server configuration found'));
    }

    const pool = await openPool(config);
    const syncResult = await metadataStorage.performSync(pool);
    await pool.close();

    res.json(createSuccessResponse(syncResult, [
      `Sync completed: ${syncResult.resolved.length} conflicts resolved`
    ]));
  } catch (error) {
    console.error('Error syncing metadata:', error);
    res.status(500).json(createErrorResponse('Failed to sync metadata', 500));
  }
});

// Verify snapshot consistency
app.post('/api/snapshots/verify', async (req, res) => {
  try {
    const verification = await verifySnapshotConsistency();

    res.json({
      success: true,
      verified: verification.verified,
      issues: verification.issues,
      orphanedInSQL: verification.orphanedInSQL || [],
      missingInSQL: verification.missingInSQL || [],
      inaccessibleSnapshots: verification.inaccessibleSnapshots || [],
      unhealthyDatabases: verification.unhealthyDatabases || [],
      message: verification.verified ?
        'All snapshots are consistent' :
        `Found ${verification.issues.length} consistency issues`
    });
  } catch (error) {
    console.error('Error verifying snapshot consistency:', error);
    res.status(500).json({
      success: false,
      verified: false,
      message: error.message,
      issues: [`Verification failed: ${error.message}`]
    });
  }
});

// Clean up orphaned snapshots based on verification
app.post('/api/snapshots/cleanup-orphaned', serverWide('a cleanup', async (req, res) => {
  try {
    const cleanup = await cleanupOrphanedSnapshots();

    res.json({
      success: true,
      cleaned: cleanup.cleaned,
      orphans: cleanup.orphans,
      message: cleanup.cleaned > 0 ?
        `Cleaned up ${cleanup.cleaned} orphaned snapshots` :
        'No orphaned snapshots found'
    });
  } catch (error) {
    console.error('Error cleaning up orphaned snapshots:', error);
    res.status(500).json({ success: false, message: error.message });
  }
}));

// Clean up stale SQL metadata
app.post('/api/snapshots/cleanup-metadata', serverWide('a cleanup', async (req, res) => {
  try {
    const cleanup = await cleanupStaleSqlMetadata();

    res.json({
      success: true,
      cleaned: cleanup.cleaned,
      staleSnapshots: cleanup.staleSnapshots,
      message: cleanup.cleaned > 0 ?
        `Cleaned up ${cleanup.cleaned} stale SQL metadata entries` :
        'SQL metadata is consistent with SQL Server'
    });
  } catch (error) {
    console.error('Error cleaning up stale SQL metadata:', error);
    res.status(500).json({ success: false, message: error.message });
  }
}));

// Clean up all existing snapshots (migration endpoint)
app.post('/api/snapshots/cleanup', serverWide('a cleanup', async (req, res) => {
  try {
    const deletedSnapshots = await deleteAllSnapshots();

    await addToHistory({
      type: 'cleanup_snapshots',
      deletedCount: deletedSnapshots.length,
      deletedSnapshots: deletedSnapshots.slice(0, 10) // Limit for history
    });

    res.json({
      success: true,
      deletedCount: deletedSnapshots.length,
      message: `Cleaned up ${deletedSnapshots.length} existing snapshots`
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
}));

// Test endpoint to validate snapshot integrity with different methods
app.get('/api/test/snapshot-validation/:snapshotName', async (req, res) => {
  const snapshotName = req.params.snapshotName;

  try {
    const config = await getSqlConfig();
    const pool = await openPool(config);

    const results = {
      snapshotName,
      tests: {}
    };

    // Test 1: Simple query test
    try {
      await pool.request().query(`SELECT COUNT(*) FROM [${snapshotName}].sys.tables`);
      results.tests.simpleQuery = { success: true, message: 'Simple query succeeded' };
    } catch (error) {
      results.tests.simpleQuery = { success: false, message: error.message };
    }

    // Test 2: File existence check
    try {
      const fileResult = await pool.request().query(`
        SELECT name, physical_name, state_desc
        FROM [${snapshotName}].sys.database_files
      `);
      results.tests.fileCheck = {
        success: true,
        message: 'File check succeeded',
        files: fileResult.recordset
      };
    } catch (error) {
      results.tests.fileCheck = { success: false, message: error.message };
    }

    // Test 3: Snapshot state check
    try {
      const stateResult = await pool.request().query(`
        SELECT name, state_desc, is_read_only
        FROM sys.databases
        WHERE name = '${snapshotName}'
      `);
      results.tests.stateCheck = {
        success: true,
        message: 'State check succeeded',
        state: stateResult.recordset[0]
      };
    } catch (error) {
      results.tests.stateCheck = { success: false, message: error.message };
    }

    // Test 4: DBCC CHECKDB
    const dbccStartTime = Date.now();
    try {
      await pool.request().query(`DBCC CHECKDB('${snapshotName}') WITH NO_INFOMSGS`);
      const dbccEndTime = Date.now();
      results.tests.dbccCheck = {
        success: true,
        message: 'DBCC CHECKDB succeeded',
        duration: dbccEndTime - dbccStartTime
      };
    } catch (error) {
      const dbccEndTime = Date.now();
      results.tests.dbccCheck = {
        success: false,
        message: error.message,
        duration: dbccEndTime - dbccStartTime
      };
    }

    await pool.close();
    res.json(results);

  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});


// Batch test endpoint to run DBCC CHECKDB against all snapshots
app.get('/api/test/dbcc-all-snapshots', async (req, res) => {
  const startTime = Date.now();

  try {
    const config = await getSqlConfig();
    const pool = await openPool(config);

    // Get all snapshot databases
    const dbResult = await pool.request().query(`
      SELECT name
      FROM sys.databases
      WHERE source_database_id IS NOT NULL
    `);

    const snapshots = dbResult.recordset.map(db => db.name);

    const results = {
      totalSnapshots: snapshots.length,
      snapshots: [],
      totalDuration: 0,
      averageDuration: 0,
      startTime: new Date().toISOString()
    };

    let totalDbccTime = 0;

    for (const snapshotName of snapshots) {
      const snapshotStartTime = Date.now();

      try {
        await pool.request().query(`DBCC CHECKDB('${snapshotName}') WITH NO_INFOMSGS`);
        const snapshotEndTime = Date.now();
        const duration = snapshotEndTime - snapshotStartTime;
        totalDbccTime += duration;

        results.snapshots.push({
          name: snapshotName,
          success: true,
          duration: duration,
          message: 'DBCC CHECKDB succeeded'
        });
      } catch (error) {
        const snapshotEndTime = Date.now();
        const duration = snapshotEndTime - snapshotStartTime;
        totalDbccTime += duration;

        results.snapshots.push({
          name: snapshotName,
          success: false,
          duration: duration,
          message: error.message
        });
      }
    }

    await pool.close();

    const endTime = Date.now();
    results.totalDuration = endTime - startTime;
    results.dbccDuration = totalDbccTime;
    results.averageDuration = Math.round(totalDbccTime / snapshots.length);
    results.endTime = new Date().toISOString();

    res.json(results);

  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Delete a specific snapshot (valid snapshots only)
app.delete('/api/snapshots/:snapshotId', holdingGroup('removing a snapshot', groupOfSnapshot, async (req, res) => {
  try {
    const { snapshotId } = req.params;

    // Get snapshot details from SQL metadata storage
    const snapshots = await metadataStorage.getAllSnapshots();
    const snapshot = snapshots.find(s => s.id === snapshotId);

    if (!snapshot) {
      return res.status(404).json({ success: false, message: 'Snapshot not found' });
    }

    const target = await getGroupTarget(snapshot.groupId);
    const groupName = target?.group.name;

    if (req.accessKey && metadataStorage.getGroupError(snapshot.groupId)?.failed) {
      return res.status(409).json({
        success: false,
        error: `Group '${groupName}' was left partly restored, and its snapshot is the way back. Restore it first.`
      });
    }

    const startedAt = Date.now();
    const pool = await openSnapshotPool(target?.config ?? await getSqlConfig());
    let droppedDatabases;
    try {
      const { dropped, failed } = await dropSnapshots(pool, snapshotDatabaseNames(snapshot));
      if (failed.length > 0) {
        // Keep the record, or the snapshot would linger untracked and block later restores
        const message = `Could not remove ${failed.length} of the snapshot's databases: ${failed.map(f => `${f.snapshotName}: ${f.error}`).join('; ')}`;
        return res.status(500).json({ success: false, error: message, message });
      }
      droppedDatabases = dropped;
    } finally {
      await pool.close();
    }

    // Remove snapshot from SQL metadata storage
    const deleteResult = await metadataStorage.deleteSnapshot(snapshotId);
    if (!deleteResult.success) {
      return res.status(500).json({
        success: false,
        message: `Failed to keep changes (metadata): ${deleteResult.error}`
      });
    }

    // Log to history (groupName captured before delete)
    await addToHistory({
      type: 'delete_snapshot',
      ...accessKeyAttribution(req),
      durationMs: Date.now() - startedAt,
      groupName: groupName ?? snapshot.groupName,
      snapshotName: snapshot.displayName,
      snapshotId: snapshot.id,
      results: (snapshot.databaseSnapshots || [])
        .filter(ds => ds.success && ds.database)
        .map(ds => ({ database: ds.database, success: true }))
    });

    res.json({
      success: true,
      message: `Kept changes — snapshot "${snapshot.displayName}" removed.`,
      droppedDatabases: droppedDatabases.length
    });

  } catch (error) {
    console.error('Error deleting snapshot:', error);
    res.status(500).json({ success: false, message: error.message });
  }
}));

const accessKeyAttribution = (req) => (req.accessKey ? { accessKeyName: req.accessKey.name } : {});

/**
 * SQL Server will only restore a database when the target is its one remaining
 * snapshot. Sort the others into those this group owns, which a rollback removes,
 * and those it must leave alone, which block the rollback.
 */
async function findOtherSnapshots(pool, snapshot) {
  const existing = await listSnapshotsOf(pool, coveredDatabases(snapshot).map(d => d.database));
  const targetNames = new Set(snapshotDatabaseNames(snapshot));
  const groupNames = new Set(
    (await metadataStorage.getAllSnapshots())
      .filter(s => s.groupId === snapshot.groupId)
      .flatMap(snapshotDatabaseNames)
  );
  const others = existing.filter(row => !targetNames.has(row.snapshot_name));
  return {
    existingNames: new Set(existing.map(row => row.snapshot_name)),
    ownNames: others.filter(row => groupNames.has(row.snapshot_name)).map(row => row.snapshot_name),
    external: others.filter(row => !groupNames.has(row.snapshot_name))
  };
}

const describeExternal = (external) => ({
  externalSnapshots: external.map(s => ({ snapshotName: s.snapshot_name, sourceDatabase: s.source_db })),
  dropCommands: external.map(s => `DROP DATABASE [${s.snapshot_name.replace(/]/g, ']]')}];`)
});

// Pre-check for external snapshots before rollback
app.get('/api/snapshots/:snapshotId/check-external', async (req, res) => {
  try {
    const { snapshotId } = req.params;

    const snapshots = await metadataStorage.getAllSnapshots();
    const snapshot = snapshots.find(s => s.id === snapshotId);

    if (!snapshot) {
      return res.status(404).json({ success: false, message: 'Snapshot not found' });
    }

    const target = await getGroupTarget(snapshot.groupId);
    const pool = await openPool(target?.config ?? await getSqlConfig());
    let external;
    try {
      ({ external } = await findOtherSnapshots(pool, snapshot));
    } finally {
      await pool.close();
    }

    if (external.length > 0) {
      return res.json({ success: true, hasExternalSnapshots: true, ...describeExternal(external) });
    }

    res.json({ success: true, hasExternalSnapshots: false });
  } catch (error) {
    console.error('Error checking for external snapshots:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// Rollback to a specific snapshot
//
// `databasesChanged` in every failure answers the question a caller has to ask next:
// false means nothing was touched, true means some databases may have been restored
// and others not, so the group is not in a known state until a retry succeeds.
app.post('/api/snapshots/:snapshotId/rollback', holdingGroup('restoring a snapshot', groupOfSnapshot, async (req, res) => {
  let pool;
  let databasesChanged = false;
  const fail = (status, message, extra = {}) =>
    res.status(status).json({ success: false, error: message, message, databasesChanged, ...extra });

  try {
    const { snapshotId } = req.params;

    // Get snapshot details from SQL metadata storage
    const snapshots = await metadataStorage.getAllSnapshots();
    const snapshot = snapshots.find(s => s.id === snapshotId);

    if (!snapshot) {
      return fail(404, 'Snapshot not found');
    }

    const target = await getGroupTarget(snapshot.groupId);
    if (!target) {
      return fail(404, 'The group this snapshot belongs to no longer exists');
    }
    const { group } = target;

    // Keeping the snapshot lets the next restore go back to the very same one, which is
    // what repeated test runs need. Someone at the screen gets the older behavior:
    // the snapshot is used up and an "Automatic" one takes its place.
    const keepSnapshot = typeof req.body?.keepSnapshot === 'boolean' ? req.body.keepSnapshot : Boolean(req.accessKey);

    // A request can override the auto-create checkpoint setting for this action
    const settingsResult = await metadataStorage.getSettings();
    const settings = settingsResult.success && settingsResult.settings ? settingsResult.settings : {};
    const autoCreateCheckpoint = !keepSnapshot && ((typeof req.body?.autoCreateCheckpoint === 'boolean')
      ? req.body.autoCreateCheckpoint
      : (settings.autoCreateCheckpoint ?? true));

    // Everything that can be refused is checked before any database is touched
    if (autoCreateCheckpoint && !target.snapshotPath) {
      return fail(400, 'No snapshot path configured in the connection profile. Please configure a snapshot path in your profile settings.');
    }

    const covered = coveredDatabases(snapshot);
    if (covered.length === 0) {
      return fail(409, `Snapshot "${snapshot.displayName}" does not contain any databases.`);
    }
    const uncovered = group.databases.filter(db => !covered.some(d => d.database === db));
    if (req.accessKey && uncovered.length > 0) {
      return fail(409, `Snapshot "${snapshot.displayName}" does not cover ${uncovered.join(', ')}, so the group would be left half restored.`);
    }

    pool = await openSnapshotPool(target.config);
    const { existingNames, ownNames, external } = await findOtherSnapshots(pool, snapshot);

    if (external.length > 0) {
      return fail(409, 'Cannot discard changes: external snapshots exist on the target databases. SQL Server requires all snapshots to be removed before restoring.', {
        ...describeExternal(external),
        hint: 'Remove these snapshots manually using the SQL commands provided, then retry the rollback.'
      });
    }

    const missing = covered.filter(d => !existingNames.has(d.snapshotName));
    if (missing.length > 0) {
      return fail(409, `Cannot discard changes: ${missing.map(d => d.snapshotName).join(', ')} no longer exists on SQL Server. Nothing was changed.`, {
        failedRollbacks: missing.map(d => ({
          database: d.database,
          snapshotName: d.snapshotName,
          error: `Snapshot database '${d.snapshotName}' does not exist`
        }))
      });
    }

    const removal = await dropSnapshots(pool, ownNames);
    if (removal.failed.length > 0) {
      return fail(500, `Could not remove other snapshots of this group, so no database was restored: ${removal.failed.map(f => `${f.snapshotName}: ${f.error}`).join('; ')}`);
    }

    // Recorded before starting, so a crash halfway still leaves the group marked failed
    const startedAt = Date.now();
    metadataStorage.setGroupError(group.id, 'A restore was interrupted before it finished. Restore the group again.', { failed: true });
    databasesChanged = true;
    const { restored, failed, unusable } = await restoreSnapshotSet(pool, covered);

    if (failed.length > 0 || unusable.length > 0) {
      const problems = [
        failed.length > 0 && `Discard changes failed for ${failed.map(f => f.database).join(', ')}.`,
        restored.length > 0 && `Already restored: ${restored.join(', ')}.`,
        unusable.length > 0 && `Not usable right now: ${unusable.map(u => `${u.database} (${u.state}, ${u.access})`).join(', ')}.`,
        'The group is not in a known state. The snapshot is still there, so you can run this again.',
        failed.length > 0 && `SQL Server said: ${failed.map(f => `${f.database}: ${f.error}`).join('; ')}`
      ].filter(Boolean).join(' ');
      metadataStorage.setGroupError(group.id, problems, { failed: true });

      await addToHistory({
        type: 'restore_snapshot_failed',
        ...accessKeyAttribution(req),
        groupName: group.name,
        snapshotName: snapshot.displayName,
        snapshotId: snapshot.id,
        durationMs: Date.now() - startedAt,
        results: [
          ...restored.map(database => ({ database, success: true })),
          ...failed.map(({ database, error }) => ({ database, error, success: false }))
        ]
      });
      return fail(500, problems, {
        failedRollbacks: failed,
        unusableDatabases: unusable,
        rolledBackDatabases: restored.length,
        restoredDatabases: restored
      });
    }

    metadataStorage.clearGroupError(group.id);

    // The target snapshots survive the restore, so unless they are wanted, remove them
    const targetNames = snapshotDatabaseNames(snapshot);
    const targetRemoval = await dropSnapshots(pool, keepSnapshot ? [] : targetNames);
    const keptNames = new Set(keepSnapshot ? targetNames : targetRemoval.failed.map(f => f.snapshotName));
    const droppedSnapshots = ownNames.length + targetRemoval.dropped.length;

    // Forget the snapshots that are gone. One that could not be dropped stays listed.
    for (const groupSnapshot of snapshots.filter(s => s.groupId === snapshot.groupId)) {
      if (!snapshotDatabaseNames(groupSnapshot).some(name => keptNames.has(name))) {
        await metadataStorage.deleteSnapshot(groupSnapshot.id);
      }
    }

    await addToHistory({
      type: 'restore_snapshot',
      ...accessKeyAttribution(req),
      groupName: group.name,
      snapshotName: snapshot.displayName,
      snapshotId: snapshot.id,
      rolledBackDatabases: restored,
      droppedSnapshots,
      durationMs: Date.now() - startedAt,
      results: restored.map(db => ({ database: db, success: true }))
    });

    const outcome = {
      rolledBackDatabases: restored.length,
      restoredDatabases: restored,
      droppedSnapshots,
      checkpointCreated: false
    };
    const message = `Discarded changes — restored to snapshot "${snapshot.displayName}".`;

    if (keepSnapshot) {
      return res.json({
        success: true,
        message: `${message} The snapshot was kept, so you can restore to it again.`,
        ...outcome,
        snapshotKept: true
      });
    }

    if (!autoCreateCheckpoint) {
      return res.json({
        success: true,
        message: `${message} All snapshots have been removed.`,
        ...outcome,
        note: 'Auto-create checkpoint is disabled'
      });
    }

    // Create a new checkpoint at the restored state
    const checkpointDisplayName = `Automatic - ${new Date().toLocaleString()}`;
    const checkpointId = generateSnapshotId(group.name, checkpointDisplayName);
    const checkpoint = await createSnapshotSet(pool, {
      databases: group.databases,
      snapshotId: checkpointId,
      basePath: target.snapshotPath
    });

    if (checkpoint.failed.length > 0) {
      const warning = `The databases were restored, but the new automatic snapshot failed: ${checkpoint.failed.map(f => `${f.database}: ${f.error}`).join('; ')}`;
      console.error(warning);
      return res.json({ success: true, message: `${message} ${warning}`, ...outcome, checkpointError: warning });
    }

    const sequence = await getNextSequenceForGroup(group.id);
    await metadataStorage.addSnapshot({
      id: checkpointId,
      groupId: snapshot.groupId,
      groupName: group.name,
      displayName: checkpointDisplayName,
      sequence,
      createdAt: new Date().toISOString(),
      databaseCount: group.databases.length,
      databaseSnapshots: checkpoint.results
    });

    await addToHistory({
      type: 'create_automatic_checkpoint',
      ...accessKeyAttribution(req),
      groupName: group.name,
      originalSnapshotName: snapshot.displayName,
      checkpointSnapshotName: checkpointDisplayName,
      checkpointId,
      sequence,
      results: checkpoint.results
    });

    res.json(createSuccessResponse({
      ...outcome,
      checkpointCreated: true,
      checkpointSnapshot: {
        id: checkpointId,
        displayName: checkpointDisplayName,
        sequence,
        databaseCount: checkpoint.results.length
      }
    }, [`${message} All snapshots have been removed and automatic checkpoint created.`]));

  } catch (error) {
    console.error('Error rolling back snapshot:', error);
    fail(500, error.message);
  } finally {
    if (pool) await pool.close();
  }
}));

// Cleanup invalid snapshot (remove from SQL Server)
app.post('/api/snapshots/:snapshotId/cleanup', holdingGroup('removing a snapshot', groupOfSnapshot, async (req, res) => {
  try {
    const { snapshotId } = req.params;

    // Get snapshot details
    const snapshotsData = await getSnapshotsData();
    const snapshot = snapshotsData.snapshots.find(s => s.id === snapshotId);

    if (!snapshot) {
      return res.status(404).json({ success: false, message: 'Snapshot not found' });
    }

    const config = await getSqlConfig();
    const pool = await openPool(config);

    // Drop all snapshot databases for this snapshot (even if they're invalid)
    const droppedDatabases = [];
    for (const dbSnapshot of snapshot.databaseSnapshots) {
      if (dbSnapshot.success && dbSnapshot.snapshotName) {
        try {
          await pool.request().query(`DROP DATABASE [${dbSnapshot.snapshotName}]`);
          droppedDatabases.push(dbSnapshot.snapshotName);
        } catch (error) {
          console.error(`Failed to cleanup snapshot database ${dbSnapshot.snapshotName}: ${error.message}`);
        }
      }
    }

    await pool.close();

    // Remove snapshot from SQLite metadata
    await metadataStorage.deleteSnapshot(snapshotId);

    res.json({
      success: true,
      message: `Snapshot "${snapshot.displayName}" cleaned up successfully`,
      droppedDatabases: droppedDatabases.length
    });

  } catch (error) {
    console.error('Error cleaning up snapshot:', error);
    res.status(500).json({ success: false, message: error.message });
  }
}));

// Note: External API cleanup endpoint removed - external file API no longer supported

// Note: N8N webhook endpoint removed - external file API no longer supported

// Get snapshots for a group
app.get('/api/groups/:id/snapshots', async (req, res) => {
  try {
    const { id } = req.params;

    const target = await getGroupTarget(id);
    if (!target) {
      return res.status(404).json({ error: 'Group not found' });
    }
    const { group } = target;

    const snapshotsData = await getSnapshotsData();
    let groupSnapshots = snapshotsData.snapshots
      .filter(s => s.groupId === id)
      .sort((a, b) => b.sequence - a.sequence); // Most recent first

    // Check for orphaned checkpoint snapshots in SQL Server that aren't in our data files
    try {
      const { config } = target;
      if (config) {
        const pool = await openPool(config);

        // Get all snapshot databases that match our group's naming pattern
        const result = await pool.request().query(`
          SELECT name, create_date, state_desc
          FROM sys.databases
          WHERE source_database_id IS NOT NULL
          AND name LIKE '${id}_%'
        `);

        // Get managed snapshot names
        const managedSnapshotNames = new Set();
        groupSnapshots.forEach(snapshot => {
          snapshot.databaseSnapshots.forEach(dbSnapshot => {
            if (dbSnapshot.success) {
              managedSnapshotNames.add(dbSnapshot.snapshotName);
            }
          });
        });

        // Find orphaned checkpoint snapshots
        const orphanedCheckpoints = result.recordset.filter(db =>
          !managedSnapshotNames.has(db.name) &&
          db.name.includes('_checkpoint_')
        );

        if (orphanedCheckpoints.length > 0) {

          // Group orphaned snapshots by checkpoint ID
          const checkpointGroups = {};
          orphanedCheckpoints.forEach(db => {
            // Extract checkpoint ID from snapshot name (e.g., "group-123_checkpoint_456_mycompany_dev_global" -> "group-123_checkpoint_456")
            const checkpointIdMatch = db.name.match(/^(.+_checkpoint_\d+)_/);
            if (checkpointIdMatch) {
              const checkpointId = checkpointIdMatch[1];
              if (!checkpointGroups[checkpointId]) {
                checkpointGroups[checkpointId] = [];
              }
              checkpointGroups[checkpointId].push(db);
            }
          });

          // Create snapshot entries for orphaned checkpoints
          Object.entries(checkpointGroups).forEach(([checkpointId, databases]) => {
            const checkpointSnapshot = {
              id: checkpointId,
              groupId: id,
              groupName: group.name,
              displayName: `Checkpoint (orphaned)`,
              sequence: 0, // Mark as orphaned with sequence 0
              createdAt: databases[0].create_date,
              databaseCount: databases.length,
              databaseSnapshots: databases.map(db => ({
                database: db.name.split('_').slice(-1)[0], // Extract database name from end
                snapshotName: db.name,
                success: true
              })),
              isOrphaned: true
            };

            groupSnapshots.unshift(checkpointSnapshot); // Add at beginning
          });
        }

        await pool.close();

        return res.json(createSuccessResponse({
          snapshots: groupSnapshots
        }));
      }
    } catch (error) {
      console.error('Error checking for orphaned checkpoints:', error.message);
      // Continue with normal operation if checkpoint detection fails
    }

    // No SQL connection (e.g. no config): return snapshots only
    res.json(createSuccessResponse({
      snapshots: groupSnapshots
    }));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Is a group ready to use? Asks SQL Server rather than trusting our own records.
app.get('/api/groups/:id/status', async (req, res) => {
  try {
    const target = await getGroupTarget(req.params.id);
    if (!target) {
      return res.status(404).json(createErrorResponse('Group not found', 404));
    }
    const { group } = target;
    const recorded = metadataStorage.getGroupError(group.id);
    const newest = (await metadataStorage.getSnapshotsForGroup(group.id))[0]; // sorted newest first

    let state = recorded?.failed ? 'failed' : 'ready';
    let lastError = recorded?.error ?? null;
    const busyWith = currentClaim(target);

    if (busyWith) {
      state = 'busy';
    } else {
      try {
        const pool = await openPool(target.config);
        try {
          const problems = await findGroupProblems(pool, group.databases, newest ? snapshotDatabaseNames(newest) : []);
          if (problems.length > 0) {
            state = 'failed';
            lastError = [lastError, ...problems].filter(Boolean).join(' ');
          }
        } finally {
          await pool.close();
        }
      } catch (error) {
        state = 'failed';
        lastError = `Could not check SQL Server: ${error.message}`;
      }
    }

    res.json(createSuccessResponse({
      id: group.id,
      name: group.name,
      databases: group.databases,
      state,
      snapshot: newest ? { id: newest.id, name: newest.displayName, createdAt: newest.createdAt } : null,
      busyWith,
      lastError
    }));
  } catch (error) {
    console.error('Error getting group status:', error);
    res.status(500).json(createErrorResponse(`Failed to get group status: ${error.message}`, 500));
  }
});

// Create snapshot for a group
app.post('/api/groups/:id/snapshots', holdingGroup('taking a snapshot', groupInPath, async (req, res) => {
  try {
    const { id } = req.params;
    const { snapshotName } = req.body || {};

    if (typeof snapshotName !== 'string' || !snapshotName.trim()) {
      return res.status(400).json({ error: 'A snapshot name is required' });
    }

    const target = await getGroupTarget(id);
    if (!target) {
      return res.status(404).json({ error: 'Group not found' });
    }
    const { group } = target;

    if (!group.databases?.length) {
      return res.status(400).json({ error: `Group '${group.name}' has no databases` });
    }

    if (req.accessKey && metadataStorage.getGroupError(id)?.failed) {
      return res.status(409).json({
        error: `Group '${group.name}' was left partly restored, so a new snapshot would capture that. Restore it first.`
      });
    }

    // Check 9-snapshot limit
    const snapshotsData = await getSnapshotsData();
    const groupSnapshots = snapshotsData.snapshots.filter(s => s.groupId === id);
    if (groupSnapshots.length >= 9) {
      return res.status(400).json({
        error: 'Maximum of 9 snapshots allowed per group. Please delete some snapshots before creating new ones.'
      });
    }

    if (!target.snapshotPath) {
      return res.status(400).json({
        error: 'No snapshot path configured in the connection profile. Please configure a snapshot path in your profile settings.'
      });
    }

    const sequence = await getNextSequenceForGroup(id);
    const snapshotId = generateSnapshotId(group.name, snapshotName);
    const displayName = generateDisplayName(snapshotName);

    const startedAt = Date.now();
    const pool = await openSnapshotPool(target.config);
    let outcome;
    try {
      outcome = await createSnapshotSet(pool, {
        databases: group.databases,
        snapshotId,
        basePath: target.snapshotPath
      });
    } finally {
      await pool.close();
    }
    const { results, failed, leftovers } = outcome;

    await addToHistory({
      type: 'create_snapshots',
      ...accessKeyAttribution(req),
      groupName: group.name,
      snapshotName: displayName,
      snapshotId: snapshotId,
      sequence: sequence,
      durationMs: Date.now() - startedAt,
      results
    });

    if (failed.length > 0) {
      const errorMessages = failed.map(r => `${r.database}: ${r.error}`).join('; ');
      const cleanup = leftovers.length > 0
        ? ` These could not be removed again: ${leftovers.join(', ')}.`
        : ' No snapshot was kept.';
      const error = `Snapshot creation failed for ${failed.length} database(s): ${errorMessages}.${cleanup}`;
      metadataStorage.setGroupError(id, error, { failed: false });
      return res.status(400).json({ error, details: failed });
    }

    const newSnapshot = {
      id: snapshotId,
      groupId: id,
      groupName: group.name,
      displayName: displayName,
      sequence: sequence,
      createdAt: new Date().toISOString(),
      databaseCount: group.databases.length,
      databaseSnapshots: results
    };
    await metadataStorage.addSnapshot(newSnapshot);
    metadataStorage.clearGroupError(id);

    res.json(createSuccessResponse({
      snapshot: newSnapshot,
      results: results
    }, [`Snapshot "${displayName}" created successfully`]));
  } catch (error) {
    console.error('Snapshot creation error:', error);
    res.status(500).json({
      error: `Snapshot creation failed: ${error.message}`,
      details: error.stack
    });
  }
}));

// Test snapshot path configuration (shows configured path only)
app.get('/api/test-snapshot-path', async (req, res) => {
  try {
    // Get active profile from SQLite
    const profile = metadataStorage.getActiveProfile();

    if (profile && profile.snapshotPath) {
      try {
        // Resolve environment variable substitutions
        const resolvedPath = resolveEnvVarSubstitution(profile.snapshotPath, 'snapshotPath');
        res.json({
          success: true,
          snapshotPath: resolvedPath,
          configured: true
        });
      } catch (error) {
        // If env var substitution fails, return error
        res.status(400).json({
          success: false,
          error: error.message
        });
      }
    } else {
      res.status(400).json({
        success: false,
        error: 'No snapshot path configured in active profile. Please configure a snapshot path in your profile settings.'
      });
    }
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Get information about non-managed snapshots
app.get('/api/snapshots/unmanaged', async (req, res) => {
  try {
    // Fetching unmanaged snapshots
    const config = await getSqlConfig();
    if (!config) {
      return res.status(400).json({ error: 'No SQL Server configuration found' });
    }

    // Always create a fresh connection to get current data
    const pool = await openPool(config);

    // Get all snapshot databases
    const result = await pool.request().query(`
      SELECT name, create_date, state_desc
      FROM sys.databases
      WHERE source_database_id IS NOT NULL
    `);

    await pool.close();

    // Found total snapshots in SQL Server

    // Get our managed snapshots (fresh read)
    const snapshotsData = await getSnapshotsData();
    const managedSnapshotNames = new Set();

    snapshotsData.snapshots.forEach(snapshot => {
      snapshot.databaseSnapshots.forEach(dbSnapshot => {
        if (dbSnapshot.success) {
          managedSnapshotNames.add(dbSnapshot.snapshotName);
        }
      });
    });

    // Found managed snapshots

    // Find unmanaged snapshots
    const unmanagedSnapshots = result.recordset.filter(db =>
      !managedSnapshotNames.has(db.name)
    );

    // Found unmanaged snapshots

    res.json(createSuccessResponse({
      unmanagedCount: unmanagedSnapshots.length,
      unmanagedSnapshots: unmanagedSnapshots.map(db => ({
        name: db.name,
        createDate: db.create_date
      }))
    }));
  } catch (error) {
    console.error('Error fetching unmanaged snapshots:', error);
    res.status(500).json({ error: error.message });
  }
});

// Note: Health check endpoint consolidated above - this duplicate removed

// Note: N8N API health check endpoint removed - external file API no longer supported

// ===== Access Key Routes =====
// Keys cannot call these: matchAllowedRequest in utils/accessKeys.js leaves them out

// List access keys. The key itself is only ever shown once, when it is created.
app.get('/api/access-keys', async (req, res) => {
  try {
    res.json(createSuccessResponse(metadataStorage.getAccessKeys()));
  } catch (error) {
    console.error('Error listing access keys:', error);
    res.status(500).json(createErrorResponse('Failed to list access keys', 500));
  }
});

app.post('/api/access-keys', async (req, res) => {
  try {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const groupIds = Array.isArray(req.body?.groupIds) ? [...new Set(req.body.groupIds)] : [];

    if (!name) {
      return res.status(400).json(createErrorResponse('A name is required'));
    }
    const createProfileId = req.body?.createProfileId || null;
    const databaseLogin = (createProfileId && typeof req.body.databaseLogin === 'string' && req.body.databaseLogin.trim()) || null;
    if (groupIds.length === 0 && !createProfileId) {
      return res.status(400).json(createErrorResponse('Choose at least one group, or let the key create its own databases'));
    }
    if (!groupIds.every(id => typeof id === 'string' && metadataStorage.getGroupById(id))) {
      return res.status(400).json(createErrorResponse('One of the chosen groups does not exist'));
    }

    // Without a password, leaving the key off a request would give full access
    const passwordStatus = await metadataStorage.getPasswordStatus();
    if (!passwordStatus.passwordSet) {
      return res.status(409).json(createErrorResponse(
        'Set a password for SQL Parrot first. Without one, anything that can reach it has full access and a key would not limit it.',
        409
      ));
    }

    // A browser or password manager can put the password in the wrong field. The name is
    // shown on screen and kept in the history, so the password must never become one.
    const { settings } = await metadataStorage.getSettings();
    if (settings?.passwordHash && await bcrypt.compare(name, settings.passwordHash)) {
      return res.status(400).json(createErrorResponse(
        "That name is SQL Parrot's password. Choose another, because key names are shown on screen. If you didn't type it, your browser or password manager filled it in."
      ));
    }

    if (createProfileId) {
      const profile = metadataStorage.getProfile(createProfileId);
      if (!profile) {
        return res.status(400).json(createErrorResponse('The chosen connection does not exist'));
      }
      if (databaseLogin) {
        const pool = await openPool(configFromProfile(profile));
        try {
          if (!await loginExists(pool, databaseLogin)) {
            return res.status(400).json(createErrorResponse(`There is no SQL Server login named '${databaseLogin}'`));
          }
        } finally {
          await pool.close();
        }
      }
    }

    const key = generateAccessKey();
    const record = metadataStorage.createAccessKey({ name, groupIds, keyHash: hashAccessKey(key), createProfileId, databaseLogin });
    await addToHistory({ type: 'create_access_key', accessKeyName: name });
    res.json(createSuccessResponse({ ...record, key }, [`Access key '${name}' created`]));
  } catch (error) {
    console.error('Error creating access key:', error);
    res.status(500).json(createErrorResponse('Failed to create access key', 500));
  }
});

// Databases a key creates for itself. Each set is a group like any other, except that
// the key may also delete it. Letters, digits and underscores keep the names safe to
// use in file names, and short enough for a snapshot's name to fit.
const CREATED_DATABASE_NAME = /^[a-z][a-z0-9_]{0,59}$/i;
const MAX_CREATED_DATABASES = 20;

app.post('/api/created-groups', async (req, res) => {
  const refuse = (status, message) => res.status(status).json(createErrorResponse(message, status));
  let claim = null;
  let pool = null;
  try {
    const key = req.accessKey;
    if (!key?.createProfileId) {
      return refuse(403, 'This needs an access key that may create databases. A person allows that when making the key.');
    }
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const databases = Array.isArray(req.body?.databases) ? req.body.databases : [];
    const lower = (text) => String(text).toLowerCase();

    if (!name || name.length > 60) return refuse(400, 'A group name of up to 60 characters is required');
    if (databases.length === 0) return refuse(400, 'Name at least one database to create');
    const badName = databases.find(db => typeof db !== 'string' || !CREATED_DATABASE_NAME.test(db));
    if (badName !== undefined) {
      return refuse(400, `'${badName}' cannot be used. A database name starts with a letter, and has up to 60 letters, digits and underscores.`);
    }
    if (new Set(databases.map(lower)).size < databases.length) return refuse(400, 'Each database can be named only once');

    const profile = metadataStorage.getProfile(key.createProfileId);
    if (!profile) return refuse(409, 'The connection this key creates databases on no longer exists.');
    const config = configFromProfile(profile);

    const claimed = claimDatabases({ group: { name, databases }, config }, 'creating databases');
    if (claimed.busy) return sendBusy(res, claimed.busy);
    claim = claimed;

    const total = metadataStorage.getCreatedDatabases(key.id).length + databases.length;
    if (total > MAX_CREATED_DATABASES) {
      return refuse(409, `A key can have ${MAX_CREATED_DATABASES} databases of its own at a time. Delete some first.`);
    }
    const groups = metadataStorage.getGroupsOnProfile(profile.id);
    if (groups.some(g => lower(g.name) === lower(name))) return refuse(409, `There is already a group named '${name}'.`);
    const wanted = new Set(databases.map(lower));
    const taken = groups.flatMap(g => g.databases).find(db => wanted.has(lower(db)));
    if (taken) return refuse(409, `Database '${taken}' already belongs to a group.`);

    pool = await openSnapshotPool(config);
    const created = await createDatabases(pool, databases, key.databaseLogin);
    let group;
    try {
      group = metadataStorage.addCreatedGroup({ keyId: key.id, profileId: profile.id, name, databases: created });
    } catch (error) {
      await dropCreatedDatabases(pool, created);
      throw error;
    }

    await addToHistory({
      type: 'create_databases', ...accessKeyAttribution(req), groupName: name, databaseCount: databases.length, databases
    });
    res.json(createSuccessResponse({ group, databaseLogin: key.databaseLogin }));
  } catch (error) {
    console.error('Error creating databases:', error);
    refuse(500, `Could not create the databases, so none were kept: ${error.message}`);
  } finally {
    claim?.release();
    await pool?.close();
  }
});

app.delete('/api/created-groups/:id', holdingGroup('deleting databases', groupInPath, async (req, res) => {
  const refuse = (status, message) => res.status(status).json(createErrorResponse(message, status));
  let pool = null;
  try {
    const { id } = req.params;
    const created = req.accessKey ? metadataStorage.getCreatedDatabases(req.accessKey.id).filter(d => d.groupId === id) : [];
    if (created.length === 0) {
      return refuse(403, 'Only the key that created these databases can delete them this way.');
    }
    const { group, config } = await getGroupTarget(id);
    const names = created.map(d => d.name);
    if (JSON.stringify([...group.databases].sort()) !== JSON.stringify([...names].sort())) {
      return refuse(409, `A person has changed which databases are in '${group.name}', so a person has to delete it.`);
    }

    pool = await openSnapshotPool(config);
    const createDates = await readCreateDates(pool, names);
    const replaced = created.filter(d => (createDates.get(d.name.toLowerCase()) ?? d.createDate) !== d.createDate);
    if (replaced.length > 0) {
      return refuse(409, `Nothing was deleted. These are not the databases this key created, though they have the same name: ${replaced.map(d => d.name).join(', ')}`);
    }
    const snapshots = await metadataStorage.getSnapshotsForGroup(id);
    const ownNames = new Set(snapshots.flatMap(snapshotDatabaseNames));
    const external = (await listSnapshotsOf(pool, names)).filter(s => !ownNames.has(s.snapshot_name));
    if (external.length > 0) {
      return refuse(409, `Nothing was deleted. Snapshots made outside SQL Parrot are in the way: ${external.map(s => s.snapshot_name).join(', ')}`);
    }

    const { failed: keptSnapshots } = await dropSnapshots(pool, [...ownNames]);
    if (keptSnapshots.length > 0) {
      return refuse(500, `Could not remove the snapshots, so the databases were kept: ${keptSnapshots.map(f => f.error).join(' ')}`);
    }
    for (const snapshot of snapshots) await metadataStorage.deleteSnapshot(snapshot.id);

    const { dropped, failed } = await dropCreatedDatabases(pool, created);
    if (failed.length > 0) {
      return refuse(500, `Could not delete ${failed.map(f => `${f.name} (${f.error})`).join(', ')}. Deleted: ${dropped.join(', ') || 'none'}. You can run this again.`);
    }
    metadataStorage.clearGroupError(id);
    const removed = await metadataStorage.deleteGroup(id);
    if (!removed.success) throw new Error(removed.error);

    await addToHistory({
      type: 'delete_databases', ...accessKeyAttribution(req), groupName: group.name, databaseCount: names.length, databases: names
    });
    res.json(createSuccessResponse({ deleted: names }));
  } catch (error) {
    console.error('Error deleting created databases:', error);
    refuse(500, `Could not delete the databases: ${error.message}`);
  } finally {
    await pool?.close();
  }
}));

app.delete('/api/access-keys/:id', async (req, res) => {
  try {
    const accessKey = metadataStorage.getAccessKeys().find(key => key.id === req.params.id);
    if (!accessKey) {
      return res.status(404).json(createErrorResponse('Access key not found', 404));
    }
    metadataStorage.deleteAccessKey(accessKey.id);
    await addToHistory({ type: 'delete_access_key', accessKeyName: accessKey.name });
    res.json(createSuccessResponse({ revoked: true }, ['Access key revoked']));
  } catch (error) {
    console.error('Error revoking access key:', error);
    res.status(500).json(createErrorResponse('Failed to revoke access key', 500));
  }
});

// ===== Profile Management Routes =====

// Get all profiles (without passwords) with group counts
app.get('/api/profiles', async (req, res) => {
  try {
    const profiles = metadataStorage.getProfiles();
    const groupCounts = metadataStorage.getGroupCountsByProfile();

    // Add group count to each profile
    const profilesWithCounts = profiles.map(profile => ({
      ...profile,
      groupCount: groupCounts.counts?.[profile.id] || 0
    }));

    res.json({ success: true, data: profilesWithCounts });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Get a single profile by ID (without password)
app.get('/api/profiles/:id', async (req, res) => {
  try {
    const profile = metadataStorage.getProfile(req.params.id);
    if (!profile) {
      return res.status(404).json({ success: false, error: 'Profile not found' });
    }
    // Don't return password for security (frontend should never receive passwords)
    const { password, ...profileWithoutPassword } = profile;
    res.json({ success: true, data: profileWithoutPassword });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Create a new profile
app.post('/api/profiles', async (req, res) => {
  try {
    const result = metadataStorage.createProfile(req.body);
    if (result.success) {
      res.json({ success: true, data: result.profile });
    } else {
      res.status(400).json({ success: false, error: result.error });
    }
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Update an existing profile
app.put('/api/profiles/:id', async (req, res) => {
  try {
    const result = metadataStorage.updateProfile(req.params.id, req.body);
    if (result.success) {
      res.json({ success: true, data: result.profile });
    } else {
      res.status(400).json({ success: false, error: result.error });
    }
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Delete a profile
app.delete('/api/profiles/:id', async (req, res) => {
  try {
    const result = metadataStorage.deleteProfile(req.params.id);
    if (result.success) {
      res.json({ success: true });
    } else {
      res.status(400).json({ success: false, error: result.error });
    }
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Set a profile as active
app.post('/api/profiles/:id/activate', async (req, res) => {
  try {
    const result = metadataStorage.setActiveProfile(req.params.id);
    if (result.success) {
      res.json({ success: true });
    } else {
      res.status(400).json({ success: false, error: result.error });
    }
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Get current connection profile (without password) - for backward compatibility
app.get('/api/connection', async (req, res) => {
  try {
    const profile = metadataStorage.getActiveProfile();

    if (!profile) {
      return res.json({ success: true, data: null });
    }

    res.json({
      success: true,
      data: {
        name: profile.name,
        host: profile.host,
        port: profile.port,
        username: profile.username,
        trust_certificate: profile.trustCertificate,
        snapshot_path: profile.snapshotPath
        // Note: password is not returned for security
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Save connection profile (DEPRECATED - use create_profile or update_profile instead)
// Kept for backward compatibility
app.post('/api/save-connection', async (req, res) => {
  try {
    const { host, port, username, password, trustCertificate, snapshotPath } = req.body;

    if (!host || !port || !username || !password) {
      return res.status(400).json({
        success: false,
        error: 'Host, port, username, and password are required'
      });
    }

    // Try to find existing profile by host/port/username
    const profiles = metadataStorage.getProfiles();
    const existingProfile = profiles.find(p =>
      p.host === host && p.port === port && p.username === username
    );

    if (existingProfile) {
      // Update existing profile
      const result = metadataStorage.updateProfile(existingProfile.id, {
        host,
        port: parseInt(port) || 1433,
        username,
        password,
        trustCertificate: trustCertificate !== false,
        snapshotPath: snapshotPath || '/var/opt/mssql/snapshots',
        isActive: true
      });

      if (result.success) {
        res.json({ success: true });
      } else {
        res.status(400).json({
          success: false,
          error: result.error || 'Failed to update profile'
        });
      }
    } else {
      // Create new profile
      const result = metadataStorage.createProfile({
        name: 'Migrated',
        platformType: 'Microsoft SQL Server',
        host,
        port: parseInt(port) || 1433,
        username,
        password,
        trustCertificate: trustCertificate !== false,
        snapshotPath: snapshotPath || '/var/opt/mssql/snapshots',
        isActive: true
      });

      if (result.success) {
        res.json({ success: true });
      } else {
        res.status(400).json({
          success: false,
          error: result.error || 'Failed to create profile'
        });
      }
    }
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Serve static files from frontend/dist (must be before catch-all route)
const frontendDistPath = path.join(__dirname, '..', 'frontend', 'dist');
// Express 5 defaults dotfiles to 'ignore', but we need to serve .well-known files
app.use(express.static(frontendDistPath, {
  dotfiles: 'allow'
}));

// Catch-all handler: serve index.html for any non-API routes (for client-side routing)
// This must be after all API routes
// Express 5 requires named wildcards - use /*splat instead of *
app.get('/*splat', (req, res) => {
  // Don't serve index.html for API routes, or for the sign-in documents an MCP client
  // looks for under .well-known when its key is refused
  if (req.path.startsWith('/api/') || req.path.startsWith('/.well-known/')) {
    return res.status(404).json({
      success: false,
      error: 'API endpoint not found'
    });
  }

  // Serve index.html for all other routes (React Router will handle routing)
  const indexPath = path.join(frontendDistPath, 'index.html');
  res.sendFile(indexPath, (err) => {
    if (err) {
      console.error('Error serving index.html:', err);
      res.status(500).send('Error loading application');
    }
  });
});

// Export app for testing
module.exports = app;

// Export cleanup function for tests
module.exports.cleanupTimers = cleanupTimers;

// Start server only if not in test environment
if (process.env.NODE_ENV !== 'test') {
  // Express 5 passes error as first argument to callback if server fails to start
  const server = app.listen(PORT, async (err) => {
    if (err) {
      console.error('Failed to start server:', err);
      process.exit(1);
    }
    
    console.log(`SQL Parrot backend running on port ${PORT}`);

    // Initialize SQLite metadata storage (local, should always work)
    try {
      await initializeMetadataStorage();

      // Handle UI_PASSWORD environment variable
      if (process.env.UI_PASSWORD) {
        try {
          const passwordStatus = await metadataStorage.getPasswordStatus();

          if (!passwordStatus.passwordSet) {
            // No password set - hash and store env var password
            const saltRounds = 10;
            const passwordHash = await bcrypt.hash(process.env.UI_PASSWORD, saltRounds);
            await metadataStorage.setPasswordHash(passwordHash);
          } else {
            // Password already exists - check if env var matches
            const settingsResult = await metadataStorage.getSettings();
            const settings = settingsResult.success ? settingsResult.settings : {};
            const storedHash = settings.passwordHash;

            if (storedHash) {
              const envVarMatches = await bcrypt.compare(process.env.UI_PASSWORD, storedHash);
              if (!envVarMatches) {
                console.warn('⚠️ UI_PASSWORD in environment variables is being ignored because a password was already set via the UI.');
                console.warn('   The stored password takes precedence. Remove UI_PASSWORD from your .env/docker-compose.yml or reset the SQLite database to use it.');
              }
            }
          }
        } catch (error) {
          console.error('❌ Error handling UI_PASSWORD:', error.message);
        }
      }

      // Run orphan cleanup on startup
      try {
        await cleanupOrphanedSnapshots();
      } catch (error) {
        console.error('Startup cleanup failed:', error.message);
      }
    } catch (error) {
      console.error('❌ Failed to initialize SQLite metadata storage:', error.message);
      console.error('   The application may not function correctly.');
    }
  });

  // Handle port conflicts - fail immediately instead of port hopping
  server.on('error', (error) => {
    if (error.code === 'EADDRINUSE') {
      console.error(`❌ FATAL ERROR: Port ${PORT} is already in use!`);
      console.error(`   Another process is already running on port ${PORT}.`);
      console.error(`   Please stop the conflicting process or use a different port.`);
      console.error(`   To stop SQL Parrot processes, run: scripts\\stop-dev.cmd`);
      console.error('');
      console.error(`   Error details: ${error.message}`);
      process.exit(1);
    } else {
      console.error(`❌ Server error: ${error.message}`);
      process.exit(1);
    }
  });
}
