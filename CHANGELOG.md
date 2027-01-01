# Changelog

All notable changes to SQL Parrot will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed
- **When your login ends, you are asked to log in again** instead of seeing "Authentication required" on whatever you click. This happens after a day, or when SQL Parrot restarts. A wrong password now says so, too.
- **Switching the active connection now takes effect right away.** Snapshot work kept going to the previously active SQL Server until SQL Parrot was restarted. It now always goes to the server the group belongs to.
- **A failed Discard Changes no longer leaves a database locked to one user.** It is always reopened, and SQL Parrot checks that every database is usable before reporting success.
- **Slow restores are no longer abandoned after 15 seconds.** The limit is 30 minutes, set by `SNAPSHOT_TIMEOUT_SECONDS`.
- **Discard Changes checks everything it can before touching a database**, and says which databases were restored if one fails. It also works after a group has been renamed.
- **Taking a snapshot is all or nothing.** If one database in the group fails, the others' snapshots are removed.
- **Two operations on the same database can no longer overlap.** The second is told it is busy.
- **A snapshot that could not be removed stays listed** instead of being forgotten and blocking later restores.

### Removed
- **The Windows desktop app.** SQL Parrot is now the web version only, run with Docker or npm. Releases no longer include installers; the last one with them is 1.10.2 (#121).
- **Codecov.** Coverage is no longer uploaded, and pull requests no longer get its comments and checks. Coverage still shows in the test output.

### Security
- **The password check now covers every way of writing an API address.** Some requests could get past it. Update if you rely on the password.
- **`env.example` said saved SQL Server passwords are encrypted. They are not.** It now says so. Keep the data folder private.
- **Vite bumped to 7.3.8 for CVE-2026-140097**, an actively exploited bug that lets anyone who can reach a Vite dev server read files or run code on the machine. The frontend dev server also stops listening on every network address (`host: true` removed), so `npm run dev` is reachable from this machine only. Docker builds never ran the dev server and are unaffected.
- **Dependencies refreshed across the root, backend and frontend.** This clears every known npm advisory, including `proxy-addr`, `body-parser`, `path-to-regexp` and `tedious` in the backend, which ship in the Docker image. Vitest moves to 4 and concurrently to 10; everything else stays within its major version.

### Added
- **Access for AI agents and test scripts.** A person creates a key in Settings and chooses its groups; the key can then take, restore and remove snapshots in those groups and nothing else. Use it over HTTP or with the new command line tool, `cli/sqlparrot.js`. See `docs/AI_ACCESS.md`.
- **An MCP server for AI clients**, built in at `/mcp`. It takes the same access keys and follows the same rules. See `docs/AI_ACCESS.md`.
- **An access key can be allowed to create its own test databases**, and to delete only those. Off by default. See `docs/AI_ACCESS.md`.
- **Group status** (`GET /api/groups/:id/status`): ready, busy or failed, with the newest snapshot and the last error.
- **A live test for snapshot and rollback** (`npm run test:live`). It runs against a real SQL Server on throwaway databases and stays out of the normal test suite.

## [1.10.2] - 2026-09-07
*Verify no longer deletes anything on its own*

### Fixed
- **Verify no longer deletes snapshot metadata as a side effect of checking it.** `verifySnapshotConsistency` silently removed any metadata entry it couldn't match to a database on SQL Server, and ran automatically on every server startup. A container restart racing SQL Server's own recovery could permanently erase a perfectly good snapshot's tracking record before the database had a chance to come back online. Verify now only reports what it finds; the existing "Clean Stale Metadata" button in the Verify dialog is the only thing that actually removes an entry, and only when clicked (#106).
- **Verify no longer reports the same orphaned or stale snapshot more than once.** The consistency check is server-wide, but the UI ran it once per group and merged every response together without deduplicating, so a single orphaned snapshot on the server showed up as one duplicate row per group. Dropping the "second" row then failed with "doesn't exist," because the first, identical row had already removed it. Verify now runs the check exactly once per click (#106).
- **Verify now checks whether the tracked databases are actually online, not just whether snapshot bookkeeping matches.** A Discard Changes interrupted mid-restore (a host reboot, a dropped connection) can leave the real database stuck in a non-ONLINE state such as RESTORING while every snapshot record still looks perfectly consistent. Verify now flags any tracked database that isn't ONLINE, calling it out as a likely interrupted Discard Changes, instead of reporting all clear (#106).

### Added
- Tests for all three fixes above, plus the "Clean Stale Metadata" cleanup path, which the auto-delete bug had made unreachable dead code until now (#106).

## [1.10.1] - 2026-07-23
*UI password gate fails closed; tests around the destructive operations*

### Security
- **The UI password gate now fails closed when the metadata database cannot be read.** `requirePasswordAuth` runs ahead of every API route and asks SQLite whether a password is configured; when that lookup failed it treated the answer as "no password set" and let the request through, so an unreadable database silently switched protection off. `getPasswordStatus` reached the same outcome more quietly by falling back to an empty settings object. Both now report the failure and the middleware answers 503, so a broken database denies API access rather than opening it. Fresh installs are unaffected — a new database reports no password and the gate stays open as before (#89).

### Added
- **Tests for the UI authentication surface**, which previously had none: the six `/api/auth` endpoints, the middleware that gates every API route, bcrypt hashing, and the session lifecycle (#89).
- **Tests for the operations that issue `DROP DATABASE`** — the bulk cleanup, group deletion, and the verify/cleanup endpoints — asserting which snapshots are dropped and, above all, which are not, so a regression here is caught before it deletes data (#90).
- **Storage behaviour tests against a real in-memory SQLite database**, covering history trimming at its boundaries and per-group snapshot sequence numbering (#89).

### Notes
- These raise backend coverage from 31% to 52% of statements. No change to the shipped runtime behaviour beyond the fail-closed fix above.

## [1.10.0] - 2026-07-22
*Docker image reduced from 1.58GB to 369MB*

### Changed
- **Multi-stage Docker build.** The image previously built and ran the app in a single stage, so everything needed to build it stayed in it: the 313MB `python3`/`make`/`g++` toolchain, `jest`, `playwright`, `eslint`, `vite`, and two copies of the Tauri CLI. Only the Express server, its production dependencies, and `frontend/dist` now reach the runtime stage. On disk 1.58GB → 369MB; `docker compose pull` drops from roughly 326MB to 79MB (#87).
- **The container runs `node server.js` directly** rather than through `npm run start:docker`. The working directory is unchanged, so the SQLite database still lands in `/app/backend/data`, and dropping the npm wrapper lets `SIGTERM` reach node for a clean shutdown (#87).

### Fixed
- **Fresh containers no longer start with a phantom connection profile.** `backend/config.json` was committed and copied into the image, and the pre-1.3.0 migration path imports whatever `config.json` it finds in the working directory into SQLite on startup — so every new container seeded itself with a "Default" profile from the machine that built the image. The file is no longer tracked or copied into the build context (#87).
- **Build context exclusions:** `backend/data` (the live SQLite database), `.env.safe`, and nested log files such as `backend/backend.log` were not matched by the previous `.dockerignore` patterns and could be baked into locally-built images (#87).

### Security
- **`better-sqlite3` ABI mismatches now fail the build.** The native module is compiled in one stage and copied into another, so all stages resolve a single `NODE_IMAGE` ARG to prevent drift, the build forces a source compile rather than a glibc-linked prebuilt binary that cannot load on musl, and the runtime stage loads the module and opens an in-memory database as a build-time check (#87).

## [1.9.1] - 2026-07-22
*Enforced linting, CI repairs, and a backend crash fix*

### Fixed
- **Snapshot listing crash:** the JSON-file fallback in `GET /api/groups/:id/snapshots` referenced an undefined `data` variable and threw a `ReferenceError` whenever that path was taken. Surfaced by the newly-enabled backend linting (#79).
- **Frontend lint failed after a coverage run:** the frontend ESLint config ignored only `dist`, so it linted Istanbul's generated report files under `frontend/coverage/` (#83).
- **Pre-commit hook rejected valid commits:** a lint-staged pattern without a slash matches a file's basename in any directory, so files such as `frontend/eslint.config.js` were also routed to the root config that ignores them, and the resulting "file ignored" warning failed the hook (#83).

### Added
- **Linting is now enforced.** ESLint 9 flat configs for the frontend, the backend, and the repo-root Node code (tests and scripts), a pre-commit hook via husky and lint-staged that lints only staged files, and a CI lint step covering all three (#78, #79, #80).
- **Codecov configuration:** project coverage gates against regression, while patch coverage reports without blocking (#82).
- **Rust build cache** for the Tauri release job, which previously recompiled the entire dependency tree on every release (#84).

### Changed
- **CI repairs:** removed a shell-injection pattern in the Dependabot helper that made it fail on every Dependabot pull request, and replaced an `npm ci` fallback that silently installed unlocked dependency versions when the lockfile was out of date (#81).
- **Removed the Slack notification jobs**, which could never fire; email release notifications are unaffected (#84).

## [1.9.0] - 2026-07-21
*Node 24 runtime upgrade and dependency refresh*

### Changed
- **Node 24:** Upgraded the runtime from Node 20 (end-of-life 2026-04-30) to Node 24 "Krypton" (Active LTS through April 2028). Updated the Docker base image and all CI workflows. Validated with a full Docker build (native `better-sqlite3` compile from source), the backend and frontend test suites, and a Tauri `cargo check` (#70).
- **Dependencies:** `better-sqlite3` 12.6.2 → 12.11.1, `mssql` 12.2.0 → 12.7.0, `nodemon` 3.1.11 → 3.1.14, `jest` 30.2.0 → 30.4.2, and the `tauri` crate 2.9.5 → 2.11.5 (#70).

### Security
- **Frontend build tooling and uuid:** `vite` 7.1.11 → 7.3.6, `vitest` 3.2.4 → 3.2.7, `postcss` 8.5.6 → 8.5.21, and `uuid` 9.0.1 → 11.1.1 for security patches (#69).

## [1.8.1] - 2026-07-21
*Favicon fix and version sync*

### Fixed
- **Favicon missing in Docker/web builds:** `frontend/public/` was excluded by a stray `public` rule in `.gitignore` (a Gatsby-era default), so `favicon.ico` was never committed. CI-built images served `index.html` in place of the icon and browsers fell back to a cached favicon from another app on the same host/port. Removed the ignore rule and committed the favicon assets.

### Changed
- **Smaller favicon:** The 32×32 icon link now points to a 32×32, ~2 KB PNG instead of a 1024×1024, 1.3 MB image.
- **Version sync:** Aligned `APP_VERSION`, `Cargo.toml`, and `tauri.conf.json` to the released version. These had lagged at 1.7.1 while `package.json` read 1.8.0, so the app displayed an out-of-date version.

## [1.8.0] - 2026-03-08
*Automatic checkpoint control, edit-group fixes, dependency updates*

### Added
- **Automatic checkpoint control:** Setting to control whether a checkpoint is created when using Discard Changes (#52). Checkbox in Settings; preference is persisted and applied when confirming discard.

### Fixed
- **Edit group / snapshot deletion:** Fix snapshot deletion and state when editing a group (e.g. profile change). Added tests and corrected settings copy so edit-group modal reflects current preferences.

### Changed
- **Dependencies:** Updated rollup, @tauri-apps/cli, react-dom, @testing-library/react (supersedes Dependabot PRs 43, 37, 25, 26); time and bytes in src-tauri (#39, #38); minimatch in frontend, backend, and top-level (#45, #46, #47, #51).

## [1.7.1] - 2026-03-01
*Bug fixes and documentation*

### Fixed
- **Group deletion:** Make group deletion resilient when SQL Server cleanup fails (#50). Deletion now succeeds and cleans up local state even if dropping snapshot databases on the server fails.
- **History:** Fix undefined group name in history entries (#48). Ensures `groupName` is always set for group-related operations so history list and storage stay consistent.

### Added
- **Documentation:** [AGENTS.md](AGENTS.md) with Cursor Cloud development environment instructions (#49).
- **Documentation:** README app screenshots (#44).

## [1.7.0] - 2026-02-17
*Keep Changes / Discard Changes, Size Feature Removal, Discard UX Improvements*

### Changed
- **Snapshot action labels (UI and docs)**
  - Renamed snapshot **Delete** to **Keep Changes** (green button): accept current database state and remove the snapshot
  - Renamed snapshot **Rollback** to **Discard Changes** (red button): restore database to the snapshot (destructive)
  - Updated confirmation dialogs, toasts, and error titles to use the new wording
  - API response messages updated in both Node and Rust backends for consistency
  - Documentation: [SNAPSHOT_BEHAVIOR.md](docs/SNAPSHOT_BEHAVIOR.md) and README now use Keep Changes / Discard Changes
- **Discard Changes UX**
  - Discard confirmation dialog shows "Going back further?" hint only when there is an earlier snapshot (e.g. hidden when discarding the oldest snapshot)
  - Clarified in modal that all snapshots are removed and you can only restore to one point; pick the snapshot for the point you want
  - Tooltip on Discard Changes button explains to use the earlier snapshot to go back further
  - Removed redundant inline hint above the snapshot list (guidance remains in dialog and tooltip)
- **Documentation**
  - [SNAPSHOT_BEHAVIOR.md](docs/SNAPSHOT_BEHAVIOR.md): added note on which snapshot to choose when discarding (SQL Server allows only one restore; use the earlier snapshot to go back further)
  - README: real-time monitoring now describes "creation dates and status" (snapshot size display removed)

### Removed
- **Database and snapshot size display**
  - Removed all code that queried or displayed database sizes (badge) and snapshot sizes (on-disk or logical). Size reporting was unreliable (DMV returns 0 for snapshot sparse files in many environments) and required extra queries; removed to simplify the product.

## [1.6.0] - 2026-01-10
*Express 5 Migration, Database Selector Improvements & Profile Management Enhancements*

### Changed
- **Express 5 Migration**
  - Upgraded Express from v4.22.1 to v5.2.1
  - Updated catch-all route from `*` to `/*splat` (Express 5 requirement)
  - Configured static middleware to allow dotfiles (for .well-known endpoints)
  - Added error handling to `app.listen` callback (Express 5 passes error as first arg)
- **Database Selector UI Improvements**
  - Added client-side pagination for database list (5, 10, 25, or All per page)
  - Implemented intelligent page numbering with ellipses for large page counts
  - Removed category grouping and separators (Global/User/Data Warehouse)
  - Removed "Category • Created date" metadata text for more compact list items
  - Removed "Select All Available" and "Deselect All Visible" action links
  - Reorganized pagination controls: items per page dropdown on left, page navigation on right
- Updated Codecov workflow to use GitHub App instead of token (requires Codecov GitHub App installation)

### Fixed
- **Modal Viewport Issues**
  - Fixed modal content being cut off at top and bottom in smaller browser windows
  - Modal now properly scrolls within viewport constraints with single scrollbar
  - All modal content (including action buttons) remains accessible regardless of window size
- **Rollback Improvements**
  - Fixed undefined `groupName` error in `generateSnapshotId` when creating checkpoint after rollback
  - Improved error messages when snapshot database doesn't exist (now lists existing snapshots)
  - Always refresh snapshots UI after rollback attempt (success or failure)
  - Show detailed per-database error messages in rollback failure modal
  - **Respect `autoCreateCheckpoint` setting** - checkpoint only created when enabled in settings
- **Settings Persistence**
  - Fixed `autoCreateCheckpoint` checkbox not persisting changes (backend now saves and returns the setting)
  - Added missing dependencies to settings auto-save `useEffect` to ensure immediate save
- **Profile Selector Refresh**
  - Fixed ProfileSelector not appearing immediately when second profile is created (now refreshes automatically)
  - Separated profile change callbacks from group change callbacks for proper refresh timing
- **Profile Change Validation**
  - Added warnings when changing group profile if snapshots or databases will be affected
  - Prevents accidental data loss when switching connection profiles

### Added
- **Group Profile Assignment**
  - Profile selector dropdown in group create/edit forms (when 2+ profiles exist)
  - Profile name display when only 1 profile exists (read-only)
  - Groups can be assigned to specific profiles during creation
  - Groups can have their profile changed when editing
  - Profile selector appears immediately in header when second profile is created (no refresh needed)
- Comprehensive test coverage for Express 5 compatibility
- Rollback error handling tests
- Settings API persistence tests
- Rollback checkpoint setting tests
- SettingsPanel component tests
- Group profile assignment tests (5 new backend tests)
- Rust/Tauri group profile assignment tests (4 new tests)
- Total test count: 130 tests (119 backend + 11 Rust, up from 110+)

## [1.5.2] - 2026-01-08
*Security Dependency Updates & Vulnerability Mitigation*

### Security
- **Fixed Critical Security Vulnerabilities**
  - Updated `qs` from 6.13.0/6.14.0 to 6.14.1 (fixes GHSA-6rw7-vpxm-498p - DoS via arrayLimit bypass)
  - Updated `jws` from 3.2.2 to 3.2.3 (fixes GHSA-869p-cjfg-cm3x - HMAC signature verification bypass)
  - Updated `js-yaml` from 4.1.0 to 4.1.1 (fixes GHSA-mh29-5h37-fv8m - prototype pollution)
  - Updated `glob` from 10.4.5 to 10.5.0 (fixes GHSA-5j98-mcp5-4vw2 - command injection)
- **Dependency Updates**
  - Updated `supertest` from 7.1.4 to 7.2.2
  - Updated `mssql` in backend from 12.0.0 to 12.2.0 (matching root package.json)

### Added
- **Security Vulnerability Tests** (`tests/security-vulnerabilities.spec.js`)
  - Tests for qs arrayLimit DoS protection (GHSA-6rw7-vpxm-498p)
  - Tests for js-yaml prototype pollution protection (GHSA-mh29-5h37-fv8m)
  - Tests for jws HMAC verification (GHSA-869p-cjfg-cm3x)
  - Tests for glob command injection protection (GHSA-5j98-mcp5-4vw2)
  - Integration tests for Express query parsing with qs protection
  - Version verification tests for all patched dependencies
- Total test count: 92 tests (81 backend + 11 security, up from 81)

### Changed
- All security vulnerabilities resolved via `npm audit fix`
- No npm overrides used (relying on upstream package updates for compatibility)

## [1.5.1] - 2026-01-08

### Changed
- Updated Codecov badge in README to link to GitHub App installation page for improved coverage reporting reliability

## [1.5.0] - 2026-01-08
*Tailwind CSS v4 Migration & Modal Improvements*

### Changed
- **Tailwind CSS v4 Migration**
  - Migrated from Tailwind CSS v3.4.19 to v4.1.18
  - Updated PostCSS configuration to use @tailwindcss/postcss plugin
  - Replaced @tailwind directives with @import 'tailwindcss'
  - Converted @layer components to @utility directives
  - Removed autoprefixer (now handled by Tailwind v4 internally)

### Fixed
- Modal backdrop blur now properly visible with improved opacity (60%) and subtle blur (1px)
- ESC key handling added to PasswordManagementModal and ThemeSelector
- All modals now consistently support ESC key to close

### Added
- Comprehensive test coverage for modal components (38 new tests)
  - Modal.test.jsx: 30 tests covering ConfirmationModal, InputModal, and generic Modal
  - PasswordManagementModal.test.jsx: 7 tests covering ESC key, validation, and form behavior
  - Updated ThemeSelector.test.jsx with ESC key test
- Total test count: 142 tests (70 backend + 72 frontend, up from 104)

## [1.4.0] - 2026-01-05
*Dependency Updates & Dependabot Configuration*

### Changed
- **Major Dependency Updates**
  - lucide-react: 0.294.0 → 0.562.0
  - dotenv: 16.6.1 → 17.2.3
  - tailwindcss: 3.4.18 → 4.1.18
  - bcryptjs: 2.4.3 → 3.0.3
  - concurrently: 8.2.2 → 9.2.1
  - express: 4.18.2 → 4.22.1
- **Minor/Patch Updates**
  - mssql: 12.0.0 → 12.2.0
  - nodemon: 3.1.10 → 3.1.11
  - eslint-plugin-react-refresh: 0.4.23 → 0.4.26

### Added
- Dependabot configuration to manage dependency updates
- Automated dependency update workflow

### Fixed
- All tests passing (104 tests: 70 backend + 34 frontend)

## [1.3.0] - 2025-12-31
*Multi-Profile Support & Profile-Specific Groups*

### Added
- **Multi-Profile Support**
  - Profile selector dropdown in header (appears when 2+ profiles exist)
  - Switch between SQL Server connections without navigating to Settings
  - Group count badges per profile (e.g., `[3]`)

- **Profile-Specific Groups**
  - Groups are now tied to specific profiles
  - Groups filtered by active profile in UI
  - Migration automatically assigns existing groups to active profile

- **Profile Management UI**
  - New Profiles panel for managing connection profiles
  - Create, edit, delete connection profiles
  - Auto-test connection before save (with "Save Anyway" option)
  - Edit profile in-place from connection error banner
  - Profile deletion warns about associated groups

- **Connection Status Improvements**
  - Replaced blocking full-screen overlay with inline status messages
  - Blur overlay on groups list when offline (content visible but disabled)
  - Manual retry button (removed auto-retry)
  - Can navigate to other tabs while connection is unavailable

- **Keyboard Accessibility**
  - ESC key closes all modals (profile, group, delete confirmation)

- **Windows Installer**
  - Uninstaller now offers option to remove SQLite database (profiles, settings, history)

### Changed
- History messages use more natural language

### Fixed
- Health check performs actual SQL connection test
- HTTP error codes now properly detected in API client

### Code Quality
- Removed 120+ verbose console.log statements
- Both Node.js and Rust backends have full feature parity

## [1.2.0] - 2025-12-29
*UI Password Protection*

### Added
- **UI Password Protection** (optional)
  - Password setup dialog on first launch
  - Password gate for protected sessions
  - Password management in Settings (change/remove)
  - Session-based authentication with timeout
  - Docker `UI_PASSWORD` environment variable support
  - Logout functionality

## [1.1.0] - 2025-12-29
*Tauri Desktop App & SQLite Migration*

### Added
- **Tauri v2 Desktop Application** (Windows)
  - Native .exe with full feature parity
  - Rust backend with SQL Server connectivity
  - No Docker/Node.js dependencies required

- **Local SQLite Metadata Storage**
  - No SQL Server metadata database required
  - Portable, zero-configuration setup
  - User attribution for all operations

- **API Abstraction Layer**
  - Same React UI works with both Docker and Desktop deployments
  - Automatic runtime detection

- Light/Dark mode toggle
- Auto-create checkpoint after rollback option
- Connection resilience with reconnection UI
- SQL Parrot icons and splash screens

### Changed
- License: MIT → AGPL v3 + Commercial dual license
- Improved Docker deployment experience

### Fixed
- Snapshot rollback uses proper SQL Server RESTORE command
- GroupsManager shows config prompt instead of auto-reconnect
- Max history entries limit enforced

## [1.0.0] - Initial Release

### Added
- Initial release features
- Snapshot management
- Group management
- History tracking
- Theme system with 7 accent colors

[Unreleased]: https://github.com/CaptainPalapa/SQLParrot/compare/v1.9.1...HEAD
[1.9.1]: https://github.com/CaptainPalapa/SQLParrot/compare/v1.9.0...v1.9.1
[1.8.0]: https://github.com/CaptainPalapa/SQLParrot/compare/v1.7.1...v1.8.0
[1.7.1]: https://github.com/CaptainPalapa/SQLParrot/compare/v1.7.0...v1.7.1
[1.7.0]: https://github.com/CaptainPalapa/SQLParrot/compare/v1.6.0...v1.7.0
[1.6.0]: https://github.com/CaptainPalapa/SQLParrot/compare/v1.5.1...v1.6.0
[1.5.2]: https://github.com/CaptainPalapa/SQLParrot/compare/v1.5.1...v1.5.2
[1.5.1]: https://github.com/CaptainPalapa/SQLParrot/compare/v1.5.0...v1.5.1
[1.5.0]: https://github.com/CaptainPalapa/SQLParrot/compare/v1.4.0...v1.5.0
[1.4.0]: https://github.com/CaptainPalapa/SQLParrot/compare/v1.3.2...v1.4.0
[1.3.0]: https://github.com/CaptainPalapa/SQLParrot/compare/v1.2.0...v1.3.0
[1.2.0]: https://github.com/CaptainPalapa/SQLParrot/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/CaptainPalapa/SQLParrot/compare/v1.0.0.0...v1.1.0
[1.0.0]: https://github.com/CaptainPalapa/SQLParrot/releases/tag/v1.0.0.0
