# Version Bump Checklist

**IMPORTANT:** When bumping the version number, you MUST update it in ALL of these locations:

## Required Updates

- [ ] **`package.json`** (root) - Update `"version"` field
- [ ] **`frontend/src/constants/version.js`** - Update `APP_VERSION` constant
- [ ] **`CHANGELOG.md`** - Add new version entry with changes

`npm run bump X.Y.Z` (i.e. `node scripts/bump-version.js X.Y.Z`) handles all of
the above. It inserts a placeholder CHANGELOG entry, so the remaining manual
step is replacing that placeholder with the real changes.

## Verification Steps

After updating all version numbers:

- [ ] Run `npm test` to ensure tests still pass
- [ ] Run `cd frontend && npm run build` to verify frontend builds
- [ ] Check that About panel displays correct version (if running dev server)

## Git Workflow

1. Update all version files
2. Update CHANGELOG.md
3. Commit with message: `chore: bump version to X.Y.Z`
4. Create and push tag: `git tag -a vX.Y.Z -m "vX.Y.Z: [description]" && git push origin vX.Y.Z`

## Notes

- The version in `frontend/src/constants/version.js` is displayed in the About panel
- All versions should match exactly (e.g., "1.4.0" not "1.4" or "v1.4.0")

