# vite-plugin-progress

[![npm version](https://img.shields.io/npm/v/vite-plugin-progress.svg)](https://www.npmjs.com/package/vite-plugin-progress)
[![npm downloads](https://badgen.net/npm/dt/vite-plugin-progress)](https://www.npmjs.com/package/vite-plugin-progress)
[![MIT license](https://img.shields.io/github/license/jeddygong/vite-plugin-progress)](./LICENSE)
[![awesome-vite](https://awesome.re/badge.svg)](https://github.com/vitejs/awesome-vite)

**English | [简体中文](./README.zh-CN.md)**

Show progress for `vite build` and `vite build --watch` in your terminal. In CI the plugin prints one result line per build by default.

![Vite build progress in a terminal](https://raw.githubusercontent.com/jeddygong/vite-plugin-progress/main/demo.gif)

## Compatibility

| Supported Vite range | Node.js | Vite versions in the test suite |
| --- | --- | --- |
| `^5.0.0` | 18.x / 20+ | 5.0.0, 5.4.21 |
| `^6.4.0` | 18.x / 20.x / 22+ | 6.4.0, 6.4.6 |
| `^7.3.0` | 20.19+ (20.x) / 22.12+ | 7.3.0, 7.3.8 |
| `^8.0.0` | 20.19+ (20.x) / 22.12+ | 8.0.0, 8.4.1, 8.4.3 |

If Vite 5.0.0 reports an `FSWatcher` type error with newer `@types/node`, try Vite 5.4.21. The 5.0.0 tests use TypeScript 5.3.3 and `@types/node` 18.17.19.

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
| `format` | Built in | Show the bar, percentage and elapsed time. Add module and chunk counts when cached counts exist. |
| `width` | `40` | Maximum width of the bar in columns. |
| `complete` / `incomplete` | `█` / `░` | Characters for completed and remaining ticks. |
| `head` | Same as `complete` | Last character of the completed section. |
| `curr` / `total` | `0` / `100` | Initial and total ticks. |
| `renderThrottle` | `16` | Minimum milliseconds between updates. Set to `0` to disable throttling. |
| `clear` | `false` | Clear the bar's line when it finishes. |
| `stream` | `process.stderr` | Output stream for the plugin. |
| `callback` | None | Called once per successful build with the progress bar instance. |

`format` accepts the [node-progress](https://github.com/tj/node-progress#tokens) tokens `:bar`, `:current`, `:total`, `:percent`, `:elapsed`, `:eta` and `:rate`. Times are in seconds. Use `:transformCur` and `:chunkCur` for this build's transform and chunk counts. The previous successful build supplies `:transformTotal` and `:chunkTotal`, which start at zero without a cache.

## FAQ

**Why do I see one line or no output?**

The plugin runs only during builds. Run `pnpm exec vite build` in an interactive terminal with Vite's default `info` log level to see the bar. CI and redirected streams get a single result line. With `warn` or `error`, only failures appear. With `silent`, the plugin prints nothing. Callbacks and caching work at all log levels.

**What happens after a failed watch build?**

Run `pnpm exec vite build --watch` to start a new count on each rebuild. Progress reaches 100% and the callback fires once after all outputs complete. A failed build keeps the last successful counts. Fix the file to trigger another build.

**How does the estimate work without a cache?**

The first build uses modules as Vite transforms them, without scanning your source directory. Successful builds save counts in `<cacheDir>/vite-plugin-progress/<hash>.json`, keyed by project `root`. On upgrade, the plugin can read `node_modules/.progress/index.json` under the project root if the new file is missing. A missing, corrupt or unwritable cache never blocks the build.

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
| [Vue 2](./examples/vite-vue2) (legacy) | 5.4.21 | `pnpm run example:vue2` |

- `pnpm run check` runs ESLint, type checking, the plugin build and local Vite build tests.
- `pnpm run test:compat` installs the packed plugin in temporary projects and tests the listed Vite 5–8 versions, ESM and CommonJS types, and watch rebuilds.
- `pnpm run release:check` runs both checks on the current Node.js version without changing the version or publishing.

## Thanks

Inspired by [progress-bar-webpack-plugin](https://github.com/clessg/progress-bar-webpack-plugin).

## License

[MIT](./LICENSE)
