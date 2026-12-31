# Release Process

This project uses [release-please](https://github.com/googleapis/release-please) for automated releases.

## How it works

The Release workflow is started by hand (Actions tab, "Run workflow"); a push to `main` starts nothing.

1. A run analyzes the commits on `main` with release-please
2. It creates or updates a release PR with version bumps and changelog updates
3. A run after the release PR is merged creates the GitHub release and publishes the package to npm

## Claude Code plugin bundle

The committed bundle in `claude-plugin/server/` changes with a release only, so it is not
part of the gate of an ordinary change. The marketplace takes the folder from `main`:
whatever is merged there reaches new installs.

Before the release PR is merged, on its branch:

```bash
bun run sync:claude-plugin                      # rebuild the bundle with the new version
bun run check:claude-plugin                     # must pass
bun scripts/check-claude-plugin.ts --selftest   # must pass
```

Commit the bundle into the release PR. The check requires `claude-plugin/.claude-plugin/plugin.json`
to carry the same version as `package.json`.

Sync last: another run of the release workflow can rewrite the release branch, after which
sync and check have to be repeated. A manual release needs the same three commands, with
`plugin.json` set to the new version by hand.

## Manual release

In exceptional cases, a manual release can be done:

```bash
npm version <major|minor|patch>
bun run build
npm publish --access public
```

## Versioning

This project follows [Semantic Versioning](https://semver.org/).
