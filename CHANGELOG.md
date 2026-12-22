# Changelog

## 0.1.0 — 2026-12-22

### Breaking changes

- **Runtime** — Node.js 18 or later is required (previously 14). The Vite peer range narrows from `>2.0.0-0` to `^5.0.0 || ^6.0.1 || ^7.0.0 || ^8.0.0`, so Vite 2–4 and 6.0.0 are no longer supported. Vite 7 and 8 require Node.js `^20.19.0 || >=22.12.0`.
- **Logging** — The plugin no longer sets Vite's `logLevel` to `silent`, so Vite's own build output appears again. The plugin's output follows `logLevel`: at `info`, interactive terminals show the bar while CI and redirected streams receive one result line per build; `warn` and `error` show only failures; `silent` prints nothing.
- **Callback** — `callback(bar)` runs once per successful environment build, after all of its outputs complete, instead of when the bar fills. Client and SSR builds call it once each. In Vite 8 watch mode, each library format calls it separately. The plugin waits for a returned promise before rendering 100%, updating the cache or reporting success. A thrown error or rejected promise fails a one-shot build. In watch mode the error goes to Vite's logger. `bar` provides the members of the `ProgressBar` type instead of a node-progress instance.
- **Cache** — Counts move from `node_modules/.progress/index.json` to `<cacheDir>/vite-plugin-progress/<hash>.json`, keyed by project root and environment. Parent client builds read the old file until the first successful build writes the new one.
- **Source directory** — `srcDir` resolves against Vite's `root` instead of the working directory. The first estimate counts modules as Vite transforms them instead of scanning the directory.

### Added

- Vite 5–8 support, including the Environment API, Rolldown-based Vite 8 and Web Workers. Each environment and worker entry reports its own progress and keeps its own cache.
- `vite build --watch` reports every rebuild with its own progress, result line and callback, including overlapping rebuilds, failed writes and `watch.skipWrite`.
- Vite 8 watches library formats separately. Each format reports its own result line, such as `Build successful (es).`, without a bar and without updating the cache.
- Disk builds list each directory that received output. In-memory builds (`build.write: false`) report success without a directory.
- The default format adapts to the terminal width. Custom formats keep their template and fill the remaining columns with the bar.
- The ESM and CommonJS entries both ship type declarations and export the `PluginOptions`, `ProgressBar`, `ProgressStream` and `ProgressPlugin` types. `progress()` returns a `ProgressPlugin` instead of Vite's `PluginOption`. It keeps its hooks internal and does not depend on Vite's types. A custom `stream` only needs a `write(text)` method and type-checks without `@types/node`.
- Concurrent programmatic Vite 5 builds can share one plugin instance. Each build gets its own bar, callback and cache.

### Changed

- The plugin draws the bar itself and uses `string-width` to measure terminal columns. Existing formats and tokens are supported.

### Fixed

- Vite diagnostics and plugins that use Vite's logger, including `vite-plugin-compression`, get a clear line while the interactive bar is active.
- The bar uses the displayed width of colored text and expanded counters. Long counts in the default format give way to the bar in narrow terminals.
- A failure in a later output, write or close hook, a later library format, asset validation or a worker no longer reports success, runs the callback or overwrites the cache. Failed builds keep the last successful counts.
- Elapsed time and rate are correct when `curr` starts above zero. Numeric options are normalized before rendering. Empty `complete` and `incomplete` characters use the documented `█` and `░` instead of `=` and `-`.
- Removed `engines.pnpm` from the published `package.json` so Yarn 1 installs no longer warn about an invalid engine.

### Release tooling

- Release checks test the packed plugin against Vite 5–8. The release script confirms the normalized version and npm tag, checks version precedence for each tag and publishes before tagging.
- A weekly workflow tests the packed plugin against Vite's `latest` release and any newer `beta`.
- CI also runs lint, type checks and tests on Windows and macOS.
- Both packaged READMEs link to the examples and release guide at the release's Git tag.

## 0.0.7 — 2023-03-31

- Fixed cache initialization when the cache directory already exists and the counts file is missing. [Changes since 0.0.6](https://github.com/jeddygong/vite-plugin-progress/compare/v0.0.6...v0.0.7)
