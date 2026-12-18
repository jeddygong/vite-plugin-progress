# vite-plugin-progress

[![npm version](https://img.shields.io/npm/v/vite-plugin-progress.svg)](https://www.npmjs.com/package/vite-plugin-progress)
[![npm downloads](https://badgen.net/npm/dt/vite-plugin-progress)](https://www.npmjs.com/package/vite-plugin-progress)
[![MIT license](https://img.shields.io/github/license/jeddygong/vite-plugin-progress)](./LICENSE)
[![awesome-vite](https://awesome.re/badge.svg)](https://github.com/vitejs/awesome-vite)

**[English](./README.md) | 简体中文**

在终端显示 `vite build` 和 `vite build --watch` 的构建进度。在 CI 中，插件默认每轮输出一行结果。

![终端中的 Vite 构建进度条](https://raw.githubusercontent.com/jeddygong/vite-plugin-progress/main/demo.gif)

## 兼容性

| 支持的 Vite 版本 | Node.js | 兼容性测试版本 |
| --- | --- | --- |
| `^5.0.0` | 18.x / 20+ | 5.0.0, 5.4.21 |
| `^6.4.0` | 18.x / 20.x / 22+ | 6.4.0, 6.4.6 |
| `^7.3.0` | 20.19+ (20.x) / 22.12+ | 7.3.0, 7.3.8 |
| `^8.0.0` | 20.19+ (20.x) / 22.12+ | 8.0.0, 8.4.1, 8.4.3 |

如果 Vite 5.0.0 配合新版 `@types/node` 报 `FSWatcher` 类型错误，建议升级到 Vite 5.4.21。5.0.0 的测试使用 TypeScript 5.3.3 和 `@types/node` 18.17.19。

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
| `format` | 内置格式 | 显示进度条、百分比和用时。有历史数据时还会显示模块和 chunk 数量。 |
| `width` | `40` | 进度条的最大列数。 |
| `complete` / `incomplete` | `█` / `░` | 已完成和未完成部分的字符。 |
| `head` | 与 `complete` 相同 | 已完成部分的末尾字符。 |
| `curr` / `total` | `0` / `100` | 初始刻度与总刻度。 |
| `renderThrottle` | `16` | 两次刷新间的最短毫秒数。设为 `0` 关闭节流。 |
| `clear` | `false` | 结束时清除进度条所在行。 |
| `stream` | `process.stderr` | 插件的输出流。 |
| `callback` | 无 | 每轮构建成功后调用一次，参数为进度条实例。 |

`format` 支持 [node-progress](https://github.com/tj/node-progress#tokens) 的 `:bar`、`:current`、`:total`、`:percent`、`:elapsed`、`:eta` 和 `:rate`。用时和预计剩余时间以秒为单位。`:transformCur` 和 `:chunkCur` 表示本轮的模块转换次数和 chunk 数量，`:transformTotal` 和 `:chunkTotal` 表示上次成功构建的计数，没有记录时为 0。

## 常见问题

**为什么只看到一行结果，或者没有输出？**

插件只在构建时运行。在交互式终端使用默认的 `info` 日志级别执行 `pnpm exec vite build` 即可看到进度条。CI 或重定向输出时只打印结果。`warn` 和 `error` 只提示失败，`silent` 关闭插件输出。日志级别不影响回调和缓存。

**watch 模式下，构建失败后会怎样？**

运行 `pnpm exec vite build --watch` 后，每轮构建都会重新计数。所有产物处理完毕后才会显示 100% 并调用一次回调。失败时保留上次成功的计数，修复文件后可以继续构建。

**首次构建如何估算进度？缓存损坏怎么办？**

插件根据 Vite 实际转换的模块估算进度，无需扫描源码目录。构建成功后，计数按项目 `root` 分开保存在 `<cacheDir>/vite-plugin-progress/<hash>.json`。升级后如果没有新缓存，插件会尝试读取项目里的 `node_modules/.progress/index.json`。缓存缺失、损坏或无法写入都不会阻止构建。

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
| [Vue 2](./examples/vite-vue2) （旧项目） | 5.4.21 | `pnpm run example:vue2` |

- `pnpm run check` 执行 ESLint、类型检查、插件构建和本地 Vite 构建测试。
- `pnpm run test:compat` 把插件打包后装进临时项目，验证兼容性表中的 Vite 5～8 版本、ESM 与 CommonJS 类型以及 watch 重建。
- `pnpm run release:check` 在当前 Node.js 下运行这两组检查，不修改版本号，也不发布。

## 致谢

灵感来自 [progress-bar-webpack-plugin](https://github.com/clessg/progress-bar-webpack-plugin)。另见[插件的实现思路](https://juejin.cn/post/7110920974379253791)。

## 许可证

[MIT](./LICENSE)
