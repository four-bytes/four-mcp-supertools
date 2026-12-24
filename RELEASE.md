# Release Process

This project uses [release-please](https://github.com/googleapis/release-please) for automated releases.

## How it works

The Release workflow is started by hand (Actions tab, "Run workflow"); a push to `main` starts nothing.

1. A run analyzes the commits on `main` with release-please
2. It creates or updates a release PR with version bumps and changelog updates
3. A run after the release PR is merged creates the GitHub release and publishes the package to npm

## Manual release

In exceptional cases, a manual release can be done:

```bash
npm version <major|minor|patch>
bun run build
npm publish --access public
```

## Versioning

This project follows [Semantic Versioning](https://semver.org/).
