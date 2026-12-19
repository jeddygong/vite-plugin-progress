import path from 'node:path';
import { Writable } from 'node:stream';
import type { Plugin, ResolvedConfig, Rolldown } from 'vite';
import colors from 'picocolors';
import progress from 'progress';
import { createAssetTracker } from './assets';
import { getCacheData, getCachePath, setCacheData } from './cache';
import { wrapHooks } from './hooks';

type ProgressTokens = Record<string, unknown>;

/** The node-progress instance passed to callback, without a consumer dependency on @types/progress. */
export interface ProgressBar {
    curr: number;
    total: number;
    complete: boolean;
    tick(tokens?: ProgressTokens): void;
    tick(count?: number, tokens?: ProgressTokens): void;
    update(ratio: number, tokens?: ProgressTokens): void;
    render(tokens?: ProgressTokens, force?: boolean): void;
    interrupt(message: string): void;
    terminate(): void;
}

interface PluginOptions {
    /**
     * total number of ticks to complete
     * @default 100
     */
    total?: number;
    /**
     * The format of the progress bar
     */
    format?: string;

    /**
     * Source directory used for the first progress estimate, relative to Vite's root or absolute.
     * @default 'src'
     */
    srcDir?: string;

    /**
     * current completed index
     */
    curr?: number | undefined;

    /**
     * head character defaulting to complete character
     */
    head?: string | undefined;

    /**
     * Maximum width of the progress bar in columns.
     * @default 40
     */
    width?: number | undefined;

    /**
     * minimum time between updates in milliseconds defaulting to 16
     */
    renderThrottle?: number | undefined;

    /**
     * The output stream defaulting to stderr.
     */
    stream?: NodeJS.WritableStream | undefined;

    /**
     * Completion character, defaults to "█".
     */
    complete?: string | undefined;

    /**
     * Incomplete character, defaults to "░".
     */
    incomplete?: string | undefined;

    /**
     * Option to clear the bar on completion defaulting to false.
     */
    clear?: boolean | undefined;

    /**
     * Called once per successful environment build, including watch rebuilds.
     */
    callback?: ((bar: ProgressBar) => void) | undefined;
}

// node-progress writes a newline on completion even for non-terminal streams.
// Keep its callback and progress object intact when the bar is hidden.
const quietStream = new Writable({
    write(_chunk, _encoding, done) { done(); },
});

const phase = {
    transform: 0.05,
    render: 0.70,
    generate: 0.90,
    write: 0.95,
    finalize: 0.99,
};

function canRedraw(stream: NodeJS.WritableStream): boolean {
    const terminal = stream as Partial<NodeJS.WriteStream>;
    const { CI } = process.env;
    return (!CI || CI === 'false' || CI === '0') && terminal.isTTY === true &&
        Number.isInteger(terminal.columns) && (terminal.columns ?? 0) > 0 &&
        typeof terminal.cursorTo === 'function' && typeof terminal.clearLine === 'function';
}

// With no previous count, approach the phase boundary more slowly as work accumulates.
function phaseProgress(start: number, end: number, count: number, previous: number): number {
    const fraction = previous ? Math.min(count / previous, 1) : 1 - 1 / Math.sqrt(count + 1);
    return start + (end - start) * fraction;
}

function defaultFormat(columns: number, cached: boolean): string {
    // node-progress counts escape sequences and unexpanded tokens when sizing
    // the bar. Reserve room for the bar before adding optional detail.
    const bar = `${colors.green('Building')} ${colors.cyan('[:bar]')} :percent`;
    const time = ' | Time: :elapseds';
    const counts = ' | Transforms: :transforms | Chunks: :chunks';
    const formats = [bar + time, 'Building [:bar] :percent', '[:bar] :percent'];
    if (cached) formats.unshift(bar + counts + time);
    return formats.find(line => line.replace(':bar', '').length + 8 <= columns) ?? ':bar :percent';
}

// Keep the public declarations independent of Vite's ESM-only types.
type BuildConfig = { root: string; cacheDir: string; logLevel?: string; build: { outDir: string } };

/**
 * Show build progress for each Vite build, including rebuilds in watch mode.
 * @param options Progress bar appearance, output stream and source directory.
 * @returns A plugin that reports build progress through the configured stream.
 */
export default function viteProgressBar(options: PluginOptions = {}) {
    const legacy = createBuildPlugin(options);
    const plugin = {
        ...legacy.hooks,
        enforce: 'pre' as const,
        apply: 'build' as const,
        configResolved: {
            order: 'post' as const,
            handler(config: BuildConfig) {
                // Vite 5 runs the top-level plugin directly.
                if (!('environments' in config)) legacy.configure(config as ResolvedConfig, 'client');
            },
        },
        applyToEnvironment({ name, config }: { name: string; config: BuildConfig }) {
            // A builder may reuse the top-level plugin for concurrent environments.
            const environment = createBuildPlugin(options);
            environment.configure(config as ResolvedConfig, name);
            return environment.hooks;
        },
    };
    return plugin satisfies Plugin;
}

function createBuildPlugin(options: PluginOptions) {
    const { format, srcDir, total = 100, curr = 0, ...barOptions } = options;
    const stream = barOptions.stream || process.stderr;
    const ticks = Number.isSafeInteger(total) && total > 0 ? total : 100;
    const settings = {
        width: 40,
        complete: '\u2588',
        incomplete: '\u2591',
        ...barOptions,
        total: ticks,
        curr: Math.min(Math.max(0, curr), ticks - 1),
    };

    let bar: progress | undefined;
    let legacyCacheRoot: string | undefined;
    let sourceDirectory: string;
    let cachePath: string;
    let outDir: string;
    let resolvedOutDir: string;
    let outputBase: string;
    const outputDirs = new Set<string>();
    let logLevel: string;
    let interactive = false;
    let watching = false;
    let watchGroup: { count: number; started: Set<object>; failed: boolean } | undefined;
    let pendingChecks = 0;
    let assets: ReturnType<typeof createAssetTracker> | undefined;
    let outputComplete = false;
    let cacheTransformCount = 0;
    let cacheChunkCount = 0;
    let transformCount = 0;
    let chunkCount = 0;
    let sourceCount = 0;

    function completeOutput(target: 'memory' | 'disk', context: Rolldown.PluginContext) {
        pendingChecks--;
        if (pendingChecks !== 0) return;
        if (target === 'memory' && assets && !assets.ready(context)) return;
        outputComplete = true;
        updateProgress(phase.finalize);
    }

    // closeBundle can receive no error even when an output hook failed.
    // Each output must reach the end of both the input and any output-only plugins.
    const outputCompletion = {
        name: 'vite-plugin-progress:output',
        renderStart(_output, input) {
            // Rollup resolves relative outputs from the process cwd. Rolldown can override it.
            outputBase = input.cwd ?? process.cwd();
            pendingChecks++;
        },
        generateBundle: {
            order: 'post',
            handler(_options, _bundle, isWrite) {
                if (isWrite) updateProgress(phase.write);
                else completeOutput('memory', this);
            },
        },
        writeBundle: {
            order: 'post',
            sequential: true,
            handler({ dir, file }) {
                const directory = file ? path.dirname(file) : dir;
                if (directory) outputDirs.add(path.resolve(outputBase, directory));
                completeOutput('disk', this);
            },
        },
    } satisfies Plugin;

    // Vite's watcher closes successful bundles only. Observe failed output hooks
    // in the same round and let the watcher receive the original error.
    const watchOutputs = wrapHooks(['generateBundle', 'writeBundle'], handler => async function (...args) {
        const currentBar = bar;
        try {
            return await handler.apply(this, args);
        } catch (error) {
            if (bar === currentBar) finishBuild(false);
            throw error;
        }
    });

    function trackPlugins<T>(plugins: T): T {
        const tracked = assets ? assets.track(plugins) : plugins;
        return watching ? watchOutputs(tracked) : tracked;
    }

    // Even post hooks on input plugins run before post hooks on output.plugins.
    function trackOutput(output: Rolldown.OutputOptions): Rolldown.OutputOptions {
        if (!output.plugins) return output;
        const original = trackPlugins(output.plugins);
        const plugins = Array.isArray(original) ? original : [original];
        return { ...output, plugins: [...plugins, outputCompletion] };
    }

    function configure({ root, cacheDir, build, logLevel: level }: ResolvedConfig, environment: string) {
        sourceDirectory = path.join(path.resolve(root, srcDir || 'src'), path.sep).replaceAll('\\', '/');
        cachePath = getCachePath(root, cacheDir, environment);
        legacyCacheRoot = environment === 'client' ? root : undefined;
        outDir = build.outDir;
        resolvedOutDir = path.resolve(root, outDir);
        logLevel = level ?? 'info';
        watching = !!build.watch;
        if (watching && build.rolldownOptions) watchGroup = { count: 1, started: new Set(), failed: false };

        // Rolldown rejects missing sources at emitFile. Disk builds already
        // wait for writeBundle, which runs after Rollup validates assets.
        assets = build.write === false && !build.rolldownOptions ? createAssetTracker() : undefined;
        const bundle = build.rolldownOptions ?? build.rollupOptions;
        const output = bundle?.output;
        // Preserve the single object form for library format expansion.
        if (output) bundle.output = Array.isArray(output) ? output.map(trackOutput) : trackOutput(output);
    }

    const completion: Plugin = {
        ...outputCompletion,
        name: 'vite-plugin-progress:completion',
        closeBundle: {
            order: 'post',
            sequential: true,
            handler(error) {
                finishBuild(!error && pendingChecks === 0 && outputComplete);
            },
        },
    };

    const hooks = {
        name: 'vite-plugin-progress',

        // Run closeBundle after other input plugins, even those with order: 'post'.
        options: {
            order: 'post' as const,
            handler<T extends { plugins?: unknown; output?: unknown }>(input: T): T {
                // Vite has expanded library formats into concrete outputs here.
                if (watchGroup && Array.isArray(input.output)) watchGroup.count = input.output.length;
                assets?.reset();
                const original = trackPlugins(input.plugins);
                const plugins = Array.isArray(original) ? original : [original];
                return { ...input, plugins: [...plugins, completion] };
            },
        },

        /**
         * Start a new progress bar for each build in the same watch process.
         * @returns Nothing.
         */
        buildStart(input: object) {
            // A failed disk write can bypass both writeBundle and closeBundle.
            if (watching && pendingChecks > 0) finishBuild(false);
            // Rolldown creates a separate watcher input per format. Formats can
            // rebuild in either order, each with its own closeBundle.
            if (watchGroup) {
                const { started, count } = watchGroup;
                if (started.size === count || started.has(input)) {
                    started.clear();
                    watchGroup.failed = false;
                }
                started.add(input);
                if (watchGroup.failed) return;
            }
            // Rolldown can start each library format before closing the shared bundle.
            if (bar) return;
            pendingChecks = 0;
            outputComplete = false;
            outputDirs.clear();
            transformCount = 0;
            chunkCount = 0;
            sourceCount = 0;

            interactive = logLevel === 'info' && canRedraw(stream);
            ({ cacheTransformCount, cacheChunkCount } = getCacheData(cachePath, legacyCacheRoot));
            const columns = (stream as Partial<NodeJS.WriteStream>).columns ?? 80;
            const template = format || defaultFormat(columns, cacheTransformCount + cacheChunkCount > 0);
            bar = new progress(template, { ...settings, stream: interactive ? stream : quietStream });
            updateProgress(phase.transform);
        },

        /**
         * Count transformed modules and advance the current build estimate.
         * On the first build, use observed source modules without walking the filesystem.
         */
        transform(_code: string, id: string) {
            transformCount++;
            if (!interactive) return null;
            if (!cacheTransformCount && id.startsWith(sourceDirectory)) sourceCount++;
            updateProgress(phaseProgress(phase.transform, phase.render, sourceCount || transformCount, cacheTransformCount));
            return null;
        },

        /**
         * Count each rendered chunk for this build.
         * @returns Null to keep Vite's chunk unchanged.
         */
        renderChunk() {
            chunkCount++;
            if (interactive) updateProgress(phaseProgress(phase.render, phase.generate, chunkCount, cacheChunkCount));
            return null;
        },

        generateBundle() {
            updateProgress(phase.generate);
        },

        /**
         * End a failed transformation before Vite prints its original diagnostic.
         * @param error The module build error, when present.
         * @returns Nothing.
         */
        buildEnd(error?: Error) {
            if (error) finishBuild(false);
        },

        renderError() {
            finishBuild(false);
        },

        // A later output can fail in outputOptions before reaching renderStart.
        outputOptions: {
            order: 'pre' as const,
            handler() {
                outputComplete = false;
            },
        },

        renderStart() {
            updateProgress(phase.render);
        },
    };
    return { configure, hooks };

    function tokens() {
        return {
            transformTotal: cacheTransformCount,
            transformCur: transformCount,
            chunkTotal: cacheChunkCount,
            chunkCur: chunkCount,
            ...(!format && {
                transforms: `${transformCount}/${cacheTransformCount}`,
                chunks: `${chunkCount}/${cacheChunkCount}`,
            }),
        };
    }

    function updateProgress(ratio: number): void {
        if (!interactive || !bar) return;
        // Later outputs can start a new render phase after the first one was written.
        const target = Math.floor(ratio * bar.total);
        bar.tick(Math.max(0, target - bar.curr), tokens());
    }

    /**
     * Report one outcome per build even when multiple hooks report the same failure.
     * @param success Whether every output completed.
     * @returns Nothing.
     */
    function finishBuild(success: boolean): void {
        if (!bar) return;
        if (watchGroup && watchGroup.started.size < watchGroup.count) {
            if (success) return;
            watchGroup.failed = true;
        }
        const currentBar = bar;
        bar = undefined;

        if (!success) {
            currentBar.terminate();
            if (logLevel !== 'silent') {
                const message = 'Build failed. Please check the error message';
                stream.write((interactive ? colors.red(colors.bold(message)) : message) + '\n');
            }
            return;
        }

        setCacheData(cachePath, { cacheTransformCount: transformCount, cacheChunkCount: chunkCount });
        // update(1) terminates the bar and invokes the user's callback.
        currentBar.update(1, tokens());
        if (logLevel !== 'info') return;
        const directories = [...outputDirs].sort();
        let message = 'Build successful.';
        if (directories.length === 1) {
            const directory = directories[0] === resolvedOutDir ? outDir : directories[0];
            message += ` Please see ${directory} directory`;
        } else if (directories.length > 1) {
            message += ` Output written to ${directories.join(', ')}`;
        }
        stream.write((interactive ? colors.cyan(colors.bold(message)) : message) + '\n');
    }
}
