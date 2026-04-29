# Publishing to npm

Operator playbook. Each package in `packages/` is independently versioned and independently published. The `@cliwant` npm scope is owned by the cliwant org's npm account.

## Prerequisites (one-time)

1. **npm account** for the cliwant org. Verify with `npm whoami`. If you're not logged in: `npm login` and use the org-owned account credentials.
2. **2FA enabled** on the npm account. Required for publish-package.
3. **Maintainer access** to `@cliwant/*` scope. To verify:
   ```bash
   npm access list packages @cliwant
   ```
4. **Local clean checkout**. Branch should be `main`, no uncommitted changes:
   ```bash
   git status
   git pull origin main
   ```
5. CI green on the commit you're about to release. Check at https://github.com/cliwant/agent-tools/actions.

## Per-release flow

For each package you want to publish (run from inside `packages/<name>`):

### 1. Bump the version

Edit `package.json` `version`. Follow semver:
- Patch (`0.1.0 → 0.1.1`): bug fixes, no API change.
- Minor (`0.1.x → 0.2.0`): backward-compatible additions.
- Major (`0.x → 1.0`): breaking changes (and the package leaves preview).

```bash
cd packages/mcp-memory-tiers
npm version patch  # or `minor` or `major`
```

This auto-updates `package.json` + creates a git tag `v0.1.1`.

### 2. Update the CHANGELOG

Move items from `## [Unreleased]` into `## [0.1.1] — YYYY-MM-DD`. Add a new empty `## [Unreleased]` at the top.

### 3. Run the release gate

```bash
npm run build
npm test
```

Both must be green. The `prepublishOnly` script also runs them on `npm publish`, but running explicitly first means you fix issues before pushing the tag.

### 4. Publish

```bash
npm publish --access public
```

The first publish to a scoped package needs `--access public` because npm defaults scoped packages to private. Subsequent publishes inherit that.

**2FA**: npm will prompt for your OTP. If you're using `auth=automation` (CI), use a granular token with publish scope and skip the prompt. We do NOT publish from CI in v0.x; the operator pushes the button.

### 5. Push tags

```bash
git push origin main --follow-tags
```

The `npm version` command created the tag locally; this pushes it to GitHub. The release shows up at https://github.com/cliwant/agent-tools/releases/tag/v0.1.1.

### 6. Verify

From a clean machine (or `npm install -g` in a temporary directory):

```bash
mkdir /tmp/verify-cliwant && cd /tmp/verify-cliwant
npm install @cliwant/mcp-memory-tiers
ls node_modules/@cliwant/mcp-memory-tiers/dist  # should have built artifacts
echo '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | npx mcp-memory-tiers
```

You should see the `tools/list` JSON response.

## Rollback

If a published version is broken, **deprecate** instead of unpublishing (npm penalizes unpublishes within 72h and bans for many cases beyond that):

```bash
npm deprecate @cliwant/mcp-memory-tiers@0.1.1 "Critical bug — please upgrade to 0.1.2"
```

Then publish a fixed `0.1.2` immediately.

## Multi-package release

When two packages need to ship together (e.g. memory-tiers + llm-gateway with a shared protocol bump):

1. Bump both `version`s in their respective `package.json`.
2. Update both CHANGELOGs.
3. Run `npm run build && npm test` in both.
4. Publish in dependency order (memory-tiers first if llm-gateway depends on it; otherwise either order).
5. Push tags for both with one `git push origin main --follow-tags`.

## Pre-release / RC

For a release candidate:

```bash
npm version prerelease --preid=rc   # e.g. 0.2.0-rc.1
npm publish --access public --tag next
```

Users get the RC via `npm install @cliwant/mcp-memory-tiers@next` and the default `npm install` still hits the stable `latest` tag.

## v1.0 readiness checklist

Before promoting any package to 1.0, make sure:

- [ ] Tool surface stable for ≥ 60 days (no breaking changes in last 60d)
- [ ] CI green on all 6 matrix cells (Linux/Mac/Windows × Node 20/22)
- [ ] Real-user usage signal (≥ 5 external installs, verifiable via npm download stats or community feedback)
- [ ] CHANGELOG covers the API drift since 0.1
- [ ] Migration guide written if any 0.x → 1.0 breaking change
