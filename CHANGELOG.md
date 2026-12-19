# Changelog

## Unreleased

### Compatibility

- The plugin now supports Vite `^5.0.0`, `^6.4.0`, `^7.3.0` and `^8.0.0`. The minimum Node.js version increases from 14 to 18. Vite 7 and 8 require Node.js `^20.19.0 || >=22.12.0`.
- The ESM and CommonJS entries both provide types for the completion callback. TypeScript projects can import the plugin and supply a custom output stream with `types: []`.

### Build progress

- Each build environment reports its own progress. Interactive terminals show the bar, CI and redirected streams receive one result line at the default log level, and `silent` suppresses plugin output. A callback can use `bar.interrupt()` in any of these modes.
- Successful builds cache transform and chunk counts under Vite's `cacheDir`. Failed builds preserve the last successful counts. Disk builds report the directories that received output.
- Fixed premature success messages and callbacks when a late output or close hook fails, including dynamically added hooks and validation errors from in-memory builds.
- Fixed false success when a later library format rejects its output options or a worker fails during generation, asset validation or closing.
- Completion callbacks can return a promise. Callback failures preserve the previous successful counts and reach Vite's caller or watch logger.
- Worker counts are stored separately for each entry and the parent build. In-memory builds preserve private-field getters on output plugins.
- Fixed missing or delayed watch results when rebuilds overlap, writes fail or `watch.skipWrite` is enabled. A late close from an earlier build can no longer replace the newest successful cache.
- Vite 7 respects the effective Rollup watch `skipWrite` setting. Vite 8 reports rebuilds triggered by a dependency watched by only one library format.
- Concurrent Vite 5 builds can reuse a progress plugin instance. Each project receives its own completion callback and cached counts.
- Watch builds on Vite 5–7 report a failure when Rollup rejects incompatible output options before rendering.
- Fixed elapsed time and rate for bars with a positive starting count, and normalized numeric options before rendering.

### Release tooling

- Release checks verify the packed plugin against Vite 5–8. The release script checks version precedence before updating the npm release channel.
- The release prompt shows the normalized package version and npm tag for confirmation. Both packaged READMEs link to the examples and release guide at the release's Git tag.

## 0.0.7 — 2023-03-31

- Fixed cache initialization when the cache directory already exists and the counts file is missing. [Changes since 0.0.6](https://github.com/jeddygong/vite-plugin-progress/compare/v0.0.6...v0.0.7)
