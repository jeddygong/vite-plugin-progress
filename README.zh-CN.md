# vite-plugin-progress

[![npm version](https://img.shields.io/npm/v/vite-plugin-progress.svg)](https://www.npmjs.com/package/vite-plugin-progress)
[![npm downloads](https://badgen.net/npm/dt/vite-plugin-progress)](https://www.npmjs.com/package/vite-plugin-progress)
[![MIT license](https://img.shields.io/github/license/jeddygong/vite-plugin-progress)](./LICENSE)
[![awesome-vite](https://awesome.re/badge.svg)](https://github.com/vitejs/awesome-vite)

**[English](./README.md) | 简体中文**

在终端显示 `vite build` 和 `vite build --watch` 的构建进度。在 CI 中，插件默认每轮输出一行结果。

[查看更新记录](./CHANGELOG.md)

![终端中的 Vite 构建进度条](./demo.gif)

## 兼容性

| 支持的 Vite 版本 | Node.js | 兼容性测试版本 |
| --- | --- | --- |
| `^5.0.0` | 18.x / 20+ | 5.0.0, 5.4.21 |
| `^6.0.1` | 18.x / 20.x / 22+ | 6.0.1, 6.4.6 |
| `^7.0.0` | 20.19+ (20.x) / 22.12+ | 7.0.0, 7.1.4, 7.3.8 |
| `^8.0.0` | 20.19+ (20.x) / 22.12+ | 8.0.0, 8.4.1, 8.4.3, 8.4.5 |

如果 Vite 5.0.0 配合新版 `@types/node` 报 `FSWatcher` 类型错误，建议升级到 Vite 5.4.21。5.0.0 的测试使用 TypeScript 5.3.3 和 `@types/node` 18.17.19。

Vite 6.0.0 构建 worker 时不会调用 `applyToEnvironment`，因此不在支持范围内，请使用 6.0.1 或更高版本。

## 从 0.0.7 迁移

- **运行环境**　Node.js 最低版本从 14 提高到 18。请按上表选用 Vite 5、6.0.1+、7 或 8。使用 Vite 7 或 8 时，Node.js 20.x 至少需要 20.19，也可以使用 22.12 及以上版本。
- **日志**　0.0.7 会把 Vite 的 `logLevel` 改成 `silent`。现在插件不再修改它，Vite 自身的输出会重新出现，插件自己的输出也遵循 `logLevel`。默认的 `info` 在交互式终端显示进度条，在 CI 或重定向时每个环境每轮只输出一行结果。`warn` 和 `error` 只提示失败，`silent` 关闭插件输出。
- **源码目录**　`srcDir` 改为相对 Vite 的 `root` 解析，不再相对当前工作目录。首次构建也不再扫描该目录。
- **输出目录**　成功提示会列出去重后的实际写入目录，包括 `output.dir` 覆盖的路径。`build.write: false` 时不显示目录。
- **缓存**　计数按项目和环境分开写入 `<cacheDir>/vite-plugin-progress/`，失败时保留上次成功记录。父客户端构建（含 Vite 5）缺少新缓存时会尝试读取项目下的 `node_modules/.progress/index.json`，无需手动迁移。
- **回调**　每个环境的全部输出成功后调用一次 `callback(bar)`，watch 重建也遵循此规则。Vite 8 的 watch 模式下，每个库格式分别调用。插件会等待回调返回的 Promise 完成，再显示 100%、更新缓存并报告成功。回调抛错或 Promise 被拒绝时，单次构建会以原始错误结束。`bar.interrupt(message)` 会在交互式进度条上方打印消息，进度条隐藏时这条消息也会隐藏。`bar` 提供 `ProgressBar` 类型中的成员，不再是 node-progress 实例。TypeScript 可直接推断 `bar.curr`、`bar.total` 和 `bar.complete`，也可从插件导入 `ProgressBar` 类型。

## 安装和使用

在已有 Vite 项目中任选一条命令安装。

```sh
npm install -D vite-plugin-progress
pnpm add -D vite-plugin-progress
yarn add -D vite-plugin-progress
```

在 `vite.config.ts` 或 `vite.config.js` 的插件列表中加入 `progress()`。

```ts
import { defineConfig } from 'vite'
import progress from 'vite-plugin-progress'

export default defineConfig({
  plugins: [progress()]
})
```

CommonJS 配置可以用 `const { default: progress } = require('vite-plugin-progress')` 加载插件。

在 Nuxt 3 项目中，将 `progress()` 加入 `nuxt.config.ts` 的 `vite.plugins`。

```ts
import progress from 'vite-plugin-progress'

export default defineNuxtConfig({
  vite: {
    plugins: [progress()]
  }
})
```

已在 `vite-plugin-progress@0.1.0`、Nuxt 3.21.11 和 Vite 7.3.8 下实测通过。执行 `nuxt build` 时，客户端与 SSR 两轮 Vite 构建会分别显示进度条、提示 `.nuxt/dist/client` 与 `.nuxt/dist/server` 输出目录，并在 `node_modules/.cache/vite/{client,server}/vite-plugin-progress/` 下各自保存缓存计数（随后的 Nitro 服务端打包不经过 Vite）。

## 自定义进度条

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

如需给文字上色，可先运行 `pnpm add -D picocolors`。

```ts
import colors from 'picocolors'
import progress from 'vite-plugin-progress'

export default {
  plugins: [progress({ format: `${colors.green('Building')} [:bar] :percent` })]
}
```

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `srcDir` | `src` | 首次估算时优先统计该目录中的模块。支持相对于 Vite `root` 的路径或绝对路径。 |
| `format` | 内置格式 | 优先显示进度条和百分比，空间足够时显示用时和历史计数。使用自定义格式时，先展开占位符、测量可见文字，再用剩余列绘制进度条。 |
| `width` | `40` | 进度条的最大列数。正小数向下取整，最少为 1 列。零、负数和非有限值使用默认宽度。 |
| `complete` / `incomplete` | `█` / `░` | 已完成和未完成部分的字符。传入空值时使用默认字符。 |
| `head` | 与 `complete` 相同 | 已完成部分的末尾字符。 |
| `curr` / `total` | `0` / `100` | 初始刻度向下取整并限制在 0 到 `total - 1` 之间，非有限值从 0 开始。总刻度必须是正的安全整数，其他值使用 100。 |
| `renderThrottle` | `16` | 两次刷新间的最短毫秒数。设为 `0` 关闭节流。负数和非有限值使用默认间隔。 |
| `clear` | `false` | 结束时清除进度条所在行。 |
| `stream` | `process.stderr` | 可传入有 `write(text)` 方法的输出流，自定义流的类型声明可以独立于 `@types/node` 使用。 |
| `callback` | 无 | 每个环境每轮构建成功后调用一次，参数为该环境的进度条实例。Vite 8 的 watch 模式下，每个库格式分别调用。 |

`format` 支持与 node-progress 相同的 `:bar`、`:current`、`:total`、`:percent`、`:elapsed`、`:eta` 和 `:rate`。用时和预计剩余时间以秒为单位，`:rate` 为每秒刻度数。`:transformCur` 和 `:chunkCur` 表示本轮的模块转换次数和 chunk 数量，`:transformTotal` 和 `:chunkTotal` 表示上次成功构建的计数，没有记录时为 0。

TypeScript 项目可以导入 `PluginOptions`、`ProgressBar`、`ProgressStream` 和 `ProgressPlugin` 类型。`progress()` 返回 `ProgressPlugin`，可以直接放进 Vite 的 `plugins`，其中的钩子属于内部实现。

## 常见问题

**怎样同时看到进度条、Vite 日志和压缩报告？**

使用 Vite 默认的 `info` 日志级别即可。Vite 的 logger 输出消息前，进度条会让出当前行，chunk 大小警告和 `vite-plugin-compression` 的 gzip 报告都可以正常阅读。

**为什么只看到一行结果，或者没有输出？**

插件只在构建时运行。在交互式终端使用默认的 `info` 日志级别执行 `pnpm exec vite build` 即可看到进度条。CI 或重定向输出时只打印结果。`warn` 和 `error` 只提示失败，`silent` 关闭插件输出。日志级别不影响回调和缓存。

**watch 模式下，构建失败后会怎样？**

运行 `pnpm exec vite build --watch` 后，每轮构建都会重新计数。所有产物处理完毕后才会显示 100% 并调用一次回调。失败时保留上次成功的计数，修复文件后可以继续构建。若 Vite 关闭本轮结果时完成回调抛错，插件会将错误交给 Vite 的日志器并继续监听。

watch 构建按最终生效的 `skipWrite` 设置判断是否写盘，内存构建成功时不显示输出目录。从 Vite 7.1.4 起，若 `build.watch` 未设置 `skipWrite`，Vite 也会读取 `build.rollupOptions.watch`（Vite 8 为 `build.rolldownOptions.watch`）中的设置。

Vite 8 会分别监听每个库格式，多个格式可能同时构建。这时插件与 Vite 自身的 watch 日志一致，按格式各输出一行结果，例如 `Build successful (es). Please see dist directory`，并在每个格式成功后各调用一次 `callback`。这类重建不显示进度条，也不更新缓存。如果变更文件只被一种格式监听，只有该格式会重建。如果多个格式写到同一个目录，重建时发现之前生成的文件被清除，可以在 watch 模式下设置 `build.emptyOutDir: false`，并在启动监听前自行清理旧产物。插件不会改动这个选项。

**客户端和 SSR 同时构建时，回调执行几次？**

Vite 6～8 的构建环境各自维护进度和缓存。客户端和 SSR 都成功时，`callback` 会执行两次。只有客户端成功时，回调只执行一次。同一环境输出多种格式时，所有格式都成功后才调用一次；Vite 8 的 watch 模式例外，见上文。并行构建时，回调顺序取决于各环境的完成时间。

在 Vite 5 中，并发调用 `build()` 可以共用 `progress()` 返回的实例。如果自行包装了构建钩子并在里面调用原钩子，请为每次并发构建创建独立实例。

**Vite 5 怎样等待 worker 的最后一个钩子？**

如果有 `options` 钩子会在构建中动态追加 worker 插件，请在父构建的 `plugins` 和 `worker.plugins` 中分别注册 `progress()`，这样进度插件能跟踪最终插件列表中的资源生成和关闭钩子。如果只在 worker 中注册，且后续追加的插件无法被跟踪，默认日志级别会提示 `Worker result unconfirmed`，并跳过本轮回调与缓存更新。

**首次构建如何估算进度？缓存损坏怎么办？**

插件根据 Vite 实际转换的模块估算进度，无需扫描源码目录。构建成功后，计数按项目 `root` 和环境分开保存在 `<cacheDir>/vite-plugin-progress/<hash>.json`。worker 缓存还会区分入口，父构建和各个 worker 各自保存计数。缓存缺失、损坏或无法写入都不会阻止构建。

## 示例与测试

开发本仓库建议使用 Node.js 22.12+ 和 pnpm 8。在仓库根目录先构建插件，再安装所选示例的依赖。每个示例都链接到本地插件。

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm --dir examples/vite-vanilla install --frozen-lockfile
pnpm run example:vanilla
```

| 示例目录 | Vite | 构建命令 |
| --- | --- | --- |
| [Vanilla JS](./examples/vite-vanilla) | 8.4.1 | `pnpm run example:vanilla` |
| [React](./examples/vite-react) | 8.4.1 | `pnpm run example:react` |
| [Vue 3](./examples/vite-vue3) | 8.4.1 | `pnpm run example:vue3` |
| [Vue 2](./examples/vite-vue2) （旧项目） | 7.3.8 | `pnpm run example:vue2` |

Vue 2 示例面向现有的 Vue 2.7 项目。插件的兼容性测试仍覆盖 Vite 5。Vue 2 已[结束官方维护](https://v2.vuejs.org/eol/)。

- `pnpm run check` 执行 ESLint、类型检查、插件构建、构建残留清理与打包校验、Vite 构建与 watch 测试，并在离线模拟环境中测试发布流程。
- `pnpm run test:compat` 把插件打包后装进临时项目，验证兼容性表中的 Vite 5～8 版本、ESM 与 CommonJS 类型以及 watch 重建。在命令后追加精确版本或 dist-tag（例如 `pnpm run test:compat latest`）可以测试其他版本。
- `pnpm run release:check` 在当前 Node.js 下运行这两组检查，不修改版本号，也不发布。
- 维护者可参考[发布与恢复说明](./RELEASE.md)。正式版从 `main` 发布，预发布版本使用 `next` 标签。

## 致谢

灵感来自 [progress-bar-webpack-plugin](https://github.com/clessg/progress-bar-webpack-plugin)。另见[插件的实现思路](https://juejin.cn/post/7110920974379253791)。

## 许可证

[MIT](./LICENSE)
