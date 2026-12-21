# Changelog

## Unreleased

### Compatibility

- The plugin now supports Vite `^5.0.0`, `^6.4.0`, `^7.3.0` and `^8.0.0`. The minimum Node.js version increases from 14 to 18. Vite 7 and 8 require Node.js `^20.19.0 || >=22.12.0`.
- The ESM and CommonJS entries both provide types for the completion callback. TypeScript projects can import the plugin and supply a custom output stream with `types: []`.

### Build progress

- Each build environment reports its own progress. Interactive terminals show the bar, CI and redirected streams receive one result line at the default log level, and `silent` suppresses plugin output. A callback can use `bar.interrupt()` in any of these modes.
- Successful builds cache transform and chunk counts under Vite's `cacheDir`. Failed builds preserve the last successful counts. Disk builds report the directories that received output.
- Fixed premature success messages and callbacks when a late output or close hook fails, including dynamically added hooks and validation errors from in-memory builds.
- Fixed false success when a later library format fails to load an output plugin or rejects its output options, and when a worker fails during generation, asset validation or closing.
- Completion callbacks can return a promise. Callback failures preserve the previous successful counts and reach Vite's caller or watch logger.
- Worker counts are stored separately for each entry and the parent build. Watch and in-memory builds preserve private-field getters on output plugins even when progress wraps multiple hooks.
- Fixed missing or delayed watch results when rebuilds overlap, writes fail or `watch.skipWrite` is enabled. A late close from an earlier build can no longer replace the newest successful cache.
- Vite 7 respects the effective Rollup watch `skipWrite` setting. Vite 8 reports rebuilds triggered by a dependency watched by only one library format and waits for all affected formats when a file changes in a shared watched directory.
- Vite 8 watch rebuilds report completion when a directory subscription is excluded but its child file is watched, and when a batch of edits affects partially overlapping sets of library formats.
- Vite 8 watch progress uses Rolldown's own path matching for include and exclude patterns, including complex globs and frozen Unicode regular expressions. Registering a file before it exists no longer makes another format's rebuild wait for it.
- Multi-format watch builds using polling now group edits reported through a symlink and its target. An in-place edit to a hard-linked file waits for both subscribed formats, while replacing one link rebuilds that format independently.
- Wrapped object-form hooks retain the execution order and module filters exposed by the original hook, including inherited getters and proxy-backed properties.
- On Vite 8.0.0, an atomic save now reports one watch result when one library format polls a directory and another polls its direct child file.
- Concurrent Vite 5 builds can reuse a progress plugin instance. Each project receives its own completion callback and cached counts.
- Watch builds on Vite 5–7 report a failure when Rollup rejects incompatible output options before rendering.
- Fixed elapsed time and rate for bars with a positive starting count, and normalized numeric options before rendering.

### Release tooling

- Release checks verify the packed plugin against Vite 5–8. The release script checks version precedence before updating the npm release channel.
- The release prompt shows the normalized package version and npm tag for confirmation. Both packaged READMEs link to the examples and release guide at the release's Git tag.

## 0.0.7 — 2023-03-31

- Fixed cache initialization when the cache directory already exists and the counts file is missing. [Changes since 0.0.6](https://github.com/jeddygong/vite-plugin-progress/compare/v0.0.6...v0.0.7)
