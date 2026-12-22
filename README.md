# vite-plugin-progress

[![npm version](https://img.shields.io/npm/v/vite-plugin-progress.svg)](https://www.npmjs.com/package/vite-plugin-progress)
[![npm downloads](https://badgen.net/npm/dt/vite-plugin-progress)](https://www.npmjs.com/package/vite-plugin-progress)
[![MIT license](https://img.shields.io/github/license/jeddygong/vite-plugin-progress)](./LICENSE)
[![awesome-vite](https://awesome.re/badge.svg)](https://github.com/vitejs/awesome-vite)

**English | [简体中文](./README.zh-CN.md)**

Show progress for `vite build` and `vite build --watch` in your terminal. In CI the plugin prints one result line per build by default.

[View the changelog](./CHANGELOG.md)

![Vite build progress in a terminal](./demo.gif)

## Compatibility

| Supported Vite range | Node.js | Vite versions in the test suite |
| --- | --- | --- |
| `^5.0.0` | 18.x / 20+ | 5.0.0, 5.4.21 |
| `^6.0.1` | 18.x / 20.x / 22+ | 6.0.1, 6.4.6 |
| `^7.0.0` | 20.19+ (20.x) / 22.12+ | 7.0.0, 7.1.4, 7.3.8 |
| `^8.0.0` | 20.19+ (20.x) / 22.12+ | 8.0.0, 8.4.1, 8.4.3, 8.4.5 |

If Vite 5.0.0 reports an `FSWatcher` type error with newer `@types/node`, try Vite 5.4.21. The 5.0.0 tests use TypeScript 5.3.3 and `@types/node` 18.17.19.

Vite 6.0.0 is outside the range because its worker builds do not call `applyToEnvironment`. Use 6.0.1 or later.

## Migrating from 0.0.7

- **Runtime** — The minimum Node.js version rises from 14 to 18. Choose Vite 5, 6.0.1+, 7 or 8 from the table above. Vite 7 and 8 require Node.js 20.19+ on the 20.x line or Node.js 22.12+.
- **Logging** — Version 0.0.7 set Vite's `logLevel` to `silent`. The plugin now leaves it unchanged, so Vite's own output appears again, and its own output follows `logLevel`. At the default `info` level, interactive terminals show the bar and CI or redirected streams get one result line per environment per build. With `warn` or `error`, only failures appear. Use `silent` to disable plugin output.
- **Source directory** — `srcDir` resolves against Vite's `root` instead of the working directory. The first build no longer scans it.
- **Output paths** — Success messages list each actual output directory once, including `output.dir` overrides. With `build.write: false`, the message omits directories.
- **Cache** — The plugin stores counts by project and environment under `<cacheDir>/vite-plugin-progress/`. Failures preserve the last successful counts. Parent client builds, including Vite 5, can read the project's `node_modules/.progress/index.json` if the new cache is missing. No manual migration is needed.
- **Callback** — Each environment calls `callback(bar)` once after all its outputs succeed, including on watch rebuilds. In Vite 8 watch mode, each library format calls it separately. The plugin waits for a returned promise before rendering 100%, updating the cache or reporting success. A thrown error or rejected promise fails a one-shot build. Use `bar.interrupt(message)` to print above an interactive bar. When the bar is hidden, the message is suppressed. The bar provides the members of the `ProgressBar` type instead of a node-progress instance. TypeScript infers `bar.curr`, `bar.total` and `bar.complete`. You can also import the `ProgressBar` type from the plugin.

## Getting started

Run one of these commands in your Vite project.

```sh
npm install -D vite-plugin-progress
pnpm add -D vite-plugin-progress
yarn add -D vite-plugin-progress
```

Add `progress()` to the plugins in `vite.config.ts` or `vite.config.js`.

```ts
import { defineConfig } from 'vite'
import progress from 'vite-plugin-progress'

export default defineConfig({
  plugins: [progress()]
})
```

For CommonJS use `const { default: progress } = require('vite-plugin-progress')`.

In Nuxt 3, register `progress()` under `vite.plugins` in `nuxt.config.ts`.

```ts
import progress from 'vite-plugin-progress'

export default defineNuxtConfig({
  vite: {
    plugins: [progress()]
  }
})
```

Verified with `vite-plugin-progress@0.1.0`, Nuxt 3.21.11 and Vite 7.3.8. During `nuxt build`, the client and SSR Vite builds each display a progress bar, report `.nuxt/dist/client` and `.nuxt/dist/server`, and store separate cached counts under `node_modules/.cache/vite/{client,server}/vite-plugin-progress/` (the final Nitro bundle runs outside Vite).

## Customizing the bar

```ts
progress({
  srcDir: 'client',
  format: 'Building [:bar] :percent | :elapseds',
  width: 60,
  complete: '=',
  head: '>',
  incomplete: '-'
})
```

For colored labels, install `picocolors` with `pnpm add -D picocolors`.

```ts
import colors from 'picocolors'
import progress from 'vite-plugin-progress'

export default {
  plugins: [progress({ format: `${colors.green('Building')} [:bar] :percent` })]
}
```

| Option | Default | Effect |
| --- | --- | --- |
| `srcDir` | `src` | Prefer modules in this directory for the first estimate. Use a path relative to Vite's `root` or an absolute path. |
| `format` | Built in | Prioritize the bar and percentage. Elapsed time and cached counts appear when they fit. For custom formats, the bar fills the columns left after expanding tokens and measuring the visible text. |
| `width` | `40` | Maximum width in columns. Positive fractions round down to at least one column. Zero, negative and non-finite values use the default. |
| `complete` / `incomplete` | `█` / `░` | Characters for completed and remaining ticks. Empty values use the defaults. |
| `head` | Same as `complete` | Last character of the completed section. |
| `curr` / `total` | `0` / `100` | The initial count rounds down and stays between 0 and `total - 1`. A non-finite count starts at 0. The total must be a positive safe integer and otherwise defaults to 100. |
| `renderThrottle` | `16` | Minimum milliseconds between updates. Use `0` to disable throttling. Negative and non-finite values use the default interval. |
| `clear` | `false` | Clear the bar's line when it finishes. |
| `stream` | `process.stderr` | Accepts a stream with a `write(text)` method. Custom streams can be typed independently of `@types/node`. |
| `callback` | None | Called once per successful environment build with that environment's progress bar. In Vite 8 watch mode, each library format calls it separately. |

`format` accepts the node-progress tokens `:bar`, `:current`, `:total`, `:percent`, `:elapsed`, `:eta` and `:rate`. Times are in seconds and `:rate` counts ticks per second. Use `:transformCur` and `:chunkCur` for this build's transform and chunk counts. The previous successful build supplies `:transformTotal` and `:chunkTotal`, which start at zero without a cache.

TypeScript projects can import the `PluginOptions`, `ProgressBar`, `ProgressStream` and `ProgressPlugin` types. `progress()` returns a `ProgressPlugin`, which Vite accepts in `plugins`. Its hooks are internal.

## FAQ

**How do I keep Vite and compression logs alongside the bar?**

Use Vite's default `info` log level. The bar clears its current line before Vite's logger prints a message, including chunk warnings and gzip reports from `vite-plugin-compression`.

**Why do I see one line or no output?**

The plugin runs only during builds. Run `pnpm exec vite build` in an interactive terminal with Vite's default `info` log level to see the bar. CI and redirected streams get a single result line. With `warn` or `error`, only failures appear. With `silent`, the plugin prints nothing. Callbacks and caching work at all log levels.

**What happens after a failed watch build?**

Run `pnpm exec vite build --watch` to start a new count on each rebuild. Progress reaches 100% and the callback fires once after all outputs complete. A failed build keeps the last successful counts. Fix the file to trigger another build. If the completion callback fails while Vite closes a watch result, the plugin sends the error to Vite’s logger and keeps watching.

Watch builds follow the effective `skipWrite` setting and report in-memory successes without an output directory. From Vite 7.1.4, Vite also reads this setting from `build.rollupOptions.watch`, or `build.rolldownOptions.watch` in Vite 8, when `build.watch` omits it.

Vite 8 watches each library format separately and can build formats at the same time. Like Vite's own watch log, the plugin then reports each format on its own line, such as `Build successful (es). Please see dist directory`, and calls `callback` once for each successful format. These rebuilds hide the bar and leave the cache unchanged. When only one format watches a changed file, only that format rebuilds. If one format clears another's files in a shared output directory, consider setting `build.emptyOutDir: false` for watch mode and cleaning stale files before starting the watcher. The plugin leaves this option unchanged.

**How often does the callback run for client and SSR builds?**

In Vite 6–8, each environment has its own progress and cache. When both the client and SSR builds succeed, `callback` runs twice. If only the client succeeds, it runs once. Multiple formats in one environment trigger one callback after all formats succeed, except in Vite 8 watch mode as described above. Parallel builds call back in completion order.

In Vite 5, concurrent programmatic `build()` calls can share the instance returned by `progress()`. If your code wraps a build hook and delegates to the original hook, create a fresh instance for each concurrent build.

**How do I track a worker's final hooks in Vite 5?**

If an `options` hook adds worker plugins during the build, register `progress()` in both the parent `plugins` list and `worker.plugins`. This lets progress observe the final worker plugins, including their asset emissions and closing hooks. If only the worker instance is installed and a later plugin escapes observation, progress prints `Worker result unconfirmed` at the default log level and skips the callback and cache update for that build.

**How does the estimate work without a cache?**

The first build uses modules as Vite transforms them, without scanning your source directory. Successful builds save counts in `<cacheDir>/vite-plugin-progress/<hash>.json`, keyed by project `root` and environment. Workers also use their entry in the cache key, keeping their counts separate from the parent and other workers. A missing, corrupt or unwritable cache never blocks the build.

## Examples and tests

Use Node.js 22.12+ and pnpm 8 for development. From the repository root, build the plugin and install dependencies for the example you want. Each example links to the local plugin.

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm --dir examples/vite-vanilla install --frozen-lockfile
pnpm run example:vanilla
```

| Example directory | Vite | Build command |
| --- | --- | --- |
| [Vanilla JS](./examples/vite-vanilla) | 8.4.1 | `pnpm run example:vanilla` |
| [React](./examples/vite-react) | 8.4.1 | `pnpm run example:react` |
| [Vue 3](./examples/vite-vue3) | 8.4.1 | `pnpm run example:vue3` |
| [Vue 2](./examples/vite-vue2) (legacy) | 7.3.8 | `pnpm run example:vue2` |

The Vue 2 example targets existing Vue 2.7 projects. The plugin's compatibility suite still covers Vite 5. Vue 2 has reached [end of life](https://v2.vuejs.org/eol/).

- `pnpm run check` runs ESLint, type checking, the plugin build, stale file cleanup and packaging checks, Vite build and watch tests, and simulated release tests.
- `pnpm run test:compat` installs the packed plugin in temporary projects and tests the listed Vite 5–8 versions, ESM and CommonJS types, and watch rebuilds. Append exact versions or dist-tags, such as `pnpm run test:compat latest`, to test other releases.
- `pnpm run release:check` runs both checks on the current Node.js version without changing the version or publishing.
- See the [release and recovery guide](./RELEASE.md) for maintainers. Stable releases come from `main`. Prereleases use the `next` tag.

## Thanks

Inspired by [progress-bar-webpack-plugin](https://github.com/clessg/progress-bar-webpack-plugin).

## License

[MIT](./LICENSE)
