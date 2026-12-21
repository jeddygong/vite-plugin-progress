import path from 'node:path';
import { Writable } from 'node:stream';
import type { Plugin, ResolvedConfig, Rolldown } from 'vite';
import colors from 'picocolors';
import progress from 'progress';
import { createAssetTracker } from './assets';
import { getCacheData, getCachePath, setCacheData } from './cache';
import { mapPlugins, wrapHooks } from './hooks';
import { watchClose } from './watch-close';
import {
    legacyWorkerSetup, observeWorkerOutput, prepareLegacyWorkers, registerLegacyWorkerSetup,
    workerAssets, workerOutputGenerated,
} from './worker';
import { isWriteError, observeWatchErrors, withErrorLogger } from './watch-logger';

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

/** An output stream for the bar. Only `write` is required; terminal methods enable redrawing. */
export interface ProgressStream {
    write(text: string): void;
    isTTY?: boolean | undefined;
    columns?: number | undefined;
    cursorTo?(column: number): void;
    clearLine?(direction?: -1 | 0 | 1): void;
}

export interface PluginOptions {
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
    stream?: ProgressStream | undefined;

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
     * Called after all outputs finish. Returned promises settle before the success report.
     */
    callback?: ((bar: ProgressBar) => unknown) | undefined;
}

/** The plugin returned by `progress()`. Vite accepts it in `plugins`; its hooks are internal. */
export interface ProgressPlugin {
    name: string;
    enforce: 'pre';
    apply: 'build';
}

// node-progress writes a newline on completion even for non-terminal streams.
// Give the completion callback a usable progress bar even when output is hidden.
const quietStream = Object.assign(new Writable({
    write(_chunk, _encoding, done) { done(); },
}), {
    // interrupt() calls both terminal methods even when rendering is disabled.
    clearLine: () => true,
    cursorTo: () => true,
});

const phase = {
    transform: 0.05,
    render: 0.70,
    generate: 0.90,
    write: 0.95,
    finalize: 0.99,
};

// Hooks of progress and its observers that read the current round.
const roundHooks = [
    'buildStart', 'transform', 'buildEnd', 'outputOptions', 'renderStart', 'renderChunk', 'renderError',
    'generateBundle', 'writeBundle', 'closeBundle',
];

class BuildProgressBar extends progress {
    private readonly startedAt = Date.now();
    private start = new Date(this.startedAt);

    override render(tokens?: ProgressTokens, force?: boolean): void {
        // node-progress reads start when rendering. tick() skips its initialization
        // for a nonzero curr and resets it on every tick while curr stays zero.
        // Keep this round's start and allow one millisecond for the first rate calculation.
        this.start.setTime(Math.min(this.startedAt, Date.now() - 1));
        super.render(tokens, force);
    }
}

function canRedraw(stream: ProgressStream): boolean {
    const { CI } = process.env;
    return (!CI || CI === 'false' || CI === '0') && stream.isTTY === true &&
        Number.isInteger(stream.columns) && (stream.columns ?? 0) > 0 &&
        typeof stream.cursorTo === 'function' && typeof stream.clearLine === 'function';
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
type BuildEnvironment = { name: string; config: BuildConfig };
type BundleOptions = { output?: Rolldown.OutputOptions | Rolldown.OutputOptions[] };
type PrepareOutputs = (bundle: BundleOptions) => void;
const legacyOutputPreparers = new WeakMap<ResolvedConfig['build'], Set<PrepareOutputs>>();
const outputCompletions = new WeakSet<object>();

function plannedOutputs(build: ResolvedConfig['build']): number {
    // Vite schedules these writes from its build config, independently of later
    // Rollup options hooks. Library mode defaults to two formats in Vite 5–8.
    const { output } = build.rolldownOptions ?? build.rollupOptions;
    if (Array.isArray(output)) return output.length;
    return build.lib ? build.lib.formats?.length ?? 2 : 1;
}

function prepareLegacyOutputs(build: ResolvedConfig['build'], prepare: PrepareOutputs) {
    const registered = legacyOutputPreparers.get(build);
    if (registered) {
        registered.add(prepare);
        return;
    }
    const preparers = new Set([prepare]);
    legacyOutputPreparers.set(build, preparers);
    let rollupOptions = build.rollupOptions;
    // Vite 5 copies each output before running options hooks, and it awaits
    // configResolved hooks in parallel. Prepare the outputs when Vite reads them.
    Object.defineProperty(build, 'rollupOptions', {
        configurable: true,
        enumerable: true,
        get() {
            for (const prepare of preparers) prepare(rollupOptions);
            return rollupOptions;
        },
        set(options: typeof rollupOptions) {
            rollupOptions = options;
        },
    });
}

/**
 * Show build progress for each Vite build, including rebuilds in watch mode.
 * @param options Progress bar appearance, output stream and source directory.
 * @returns A plugin that reports build progress through the configured stream.
 */
export default function viteProgressBar(options: PluginOptions = {}): ProgressPlugin {
    const legacy = createBuildPlugin(options);
    const environments = new WeakMap<BuildEnvironment, ReturnType<typeof createBuildPlugin>>();

    function environmentBuild(environment: BuildEnvironment) {
        let build = environments.get(environment);
        if (!build) {
            build = createBuildPlugin(options);
            build.configure(environment.config as ResolvedConfig, environment.name, 'environment');
            environments.set(environment, build);
        }
        return build;
    }

    const environmentSetup: Plugin = {
        ...legacy.setup,
        applyToEnvironment(environment) {
            return environmentBuild(environment).setup;
        },
    };
    const plugin = {
        ...legacy.hooks,
        enforce: 'pre' as const,
        apply: 'build' as const,
        configResolved: {
            order: 'post' as const,
            handler(config: BuildConfig) {
                const resolved = config as ResolvedConfig & { mainConfig?: ResolvedConfig };
                const plugins = resolved.plugins as Plugin[];
                if (!('environments' in config) && !resolved.isWorker) {
                    // Vite 5 runs the resolved plugins directly. Give each caller its
                    // own build hooks even when concurrent configs share this plugin.
                    // A wrapper can delegate to the original hooks. Keep that whole
                    // set together: a delegated hook still closes over the original state.
                    const index = plugins.findIndex(entry => Reflect.get(entry, legacyWorkerSetup) === legacy.setup &&
                        Object.entries(legacy.hooks).every(([key, hook]) => key === 'name' || Reflect.get(entry, key) === hook));
                    const build = index >= 0 ? createBuildPlugin(options) : legacy;
                    build.configure(resolved, 'client', 'legacy');
                    prepareLegacyWorkers(resolved.worker);
                    if (index >= 0) {
                        const original = plugins[index];
                        const scoped = { ...original, ...build.hooks, name: original.name };
                        plugins[index] = Object.setPrototypeOf(scoped, Object.getPrototypeOf(original));
                    }
                    plugins.push(build.setup);
                    return;
                }
                // The bundler selects options hooks before calling any of them.
                // Register after the resolved plugins so post options can add hooks
                // before we install the completion plugin.
                // Vite 5 and 6 expose the parent list in a worker's configResolved.
                // Install their worker setup when the actual worker list is available.
                if (!resolved.isWorker || resolved.plugins !== resolved.mainConfig?.plugins) {
                    plugins.push(environmentSetup);
                }
                // A Vite 5 worker's resolved config exposes its parent's list.
                if (!('environments' in config)) legacy.configure(resolved, 'client', 'legacy');
            },
        },
        applyToEnvironment(environment: BuildEnvironment) {
            // A builder may reuse the top-level plugin for concurrent environments.
            const build = environmentBuild(environment);
            const config = environment.config as ResolvedConfig;
            // Vite 6 exposes the real worker list here, after configResolved.
            if (config.isWorker && !config.plugins.includes(environmentSetup) && !config.plugins.includes(build.setup)) {
                (config.plugins as Plugin[]).push(build.setup);
            }
            return build.hooks;
        },
    };
    registerLegacyWorkerSetup(plugin, legacy.setup);
    return plugin satisfies Plugin;
}

function createBuildPlugin(options: PluginOptions) {
    const { format, srcDir, callback, total = 100, curr = 0, width = 40, renderThrottle = 16, ...barOptions } = options;
    const stream = barOptions.stream || process.stderr;
    const ticks = Number.isSafeInteger(total) && total > 0 ? total : 100;
    const settings = {
        complete: '\u2588',
        incomplete: '\u2591',
        ...barOptions,
        total: ticks,
        curr: Number.isFinite(curr) ? Math.min(Math.max(0, Math.trunc(curr)), ticks - 1) : 0,
        width: Number.isFinite(width) && width > 0 ? Math.max(1, Math.trunc(width)) : 40,
        renderThrottle: Number.isFinite(renderThrottle) && renderThrottle >= 0 ? renderThrottle : 16,
    };

    let sequence = 0;
    function newRound(format?: string) {
        return {
            id: ++sequence,
            // Set when Rolldown watches this output format separately from the others.
            format,
            bar: undefined as progress | undefined,
            started: false,
            outputDirs: new Set<string>(),
            generators: new Map<string, number>(),
            diskWrites: new Map<string, string>(),
            interactive: false,
            cacheTransformCount: 0,
            cacheChunkCount: 0,
            transformCount: 0,
            chunkCount: 0,
            sourceCount: 0,
            pendingChecks: 0,
            expectedOutputs: 1,
            completedOutputs: 0,
            outputsAwaitingRender: 0,
            outputComplete: false,
            workerOutput: undefined as object | undefined,
        };
    }
    type Round = ReturnType<typeof newRound>;
    let round = newRound();
    let lastCached = 0;
    let legacyCacheRoot: string | undefined;
    let sourceDirectory: string;
    let cachePath: string;
    let cacheForInput: (options: object) => string;
    let outDir: string;
    let resolvedOutDir: string;
    let outputBase: string;
    let logLevel: string;
    let buildLogger: ResolvedConfig['logger'];
    let configuredBuild: ResolvedConfig['build'];
    let watching = false;
    let worker: ResolvedConfig['worker'] | undefined;
    let standalonePlugins: WeakSet<object> | undefined;
    let unobservedWorkerPlugins = false;
    const formatRounds = new WeakMap<object, Round>();
    const formatWatches = new Set<{ round: Round }>();
    let rolldownWatch = false;
    let skipOutputs = false;
    let assets: ReturnType<typeof createAssetTracker> | undefined;

    type OutputLocation = { dir?: string; file?: string; format: string };
    function outputKey({ dir, file, format }: OutputLocation) {
        return JSON.stringify([dir, file, format]);
    }

    function completeOutput(target: 'memory' | 'disk', context: Rolldown.PluginContext) {
        round.pendingChecks--;
        if (round.pendingChecks !== 0) return;
        if (target === 'memory' && !worker && assets && !assets.ready(context)) return;
        // A later output can fail to load its plugins before outputOptions
        // runs. The previous output alone must never settle the whole build.
        round.completedOutputs++;
        round.outputComplete = round.completedOutputs >= round.expectedOutputs;
        updateProgress(phase.finalize);
    }

    // closeBundle can receive no error even when an output hook failed.
    // Each output must reach the end of both the input and any output-only plugins.
    const outputCompletion = {
        name: 'vite-plugin-progress:output',
        renderStart(output, input) {
            // Rollup resolves relative outputs from the process cwd. Rolldown can override it.
            outputBase = input.cwd ?? process.cwd();
            round.pendingChecks++;
            if (watching) {
                const key = outputKey(output);
                round.generators.set(key, (round.generators.get(key) ?? 0) + 1);
            }
        },
        generateBundle: {
            order: 'post',
            handler(output, _bundle, isWrite) {
                if (isWrite) {
                    if (watching) {
                        // Output plugins can still run after the input plugins' last
                        // generateBundle. Only the final observer precedes the disk write.
                        const key = outputKey(output);
                        const remaining = (round.generators.get(key) ?? 1) - 1;
                        if (remaining) round.generators.set(key, remaining);
                        else {
                            round.generators.delete(key);
                            const directory = output.dir ?? path.dirname(output.file ?? '.');
                            round.diskWrites.set(key, path.resolve(outputBase, directory));
                        }
                    }
                    updateProgress(phase.write);
                } else {
                    if (worker) round.workerOutput = output;
                    completeOutput('memory', this);
                }
            },
        },
        writeBundle: {
            order: 'post',
            sequential: true,
            handler({ dir, file }) {
                const directory = file ? path.dirname(file) : dir;
                if (directory) round.outputDirs.add(path.resolve(outputBase, directory));
                completeOutput('disk', this);
            },
        },
    } satisfies Plugin;
    outputCompletions.add(outputCompletion);

    function observeHookFailures(names: string[]) {
        return wrapHooks(names, handler => async function (...args) {
            const current = round;
            try {
                return await handler.apply(this, args);
            } catch (error) {
                finishBuild(false, current);
                throw error;
            }
        });
    }

    // A rejected closeBundle can prevent the completion hook from running.
    const trackClose = observeHookFailures(['closeBundle']);
    // Vite's watcher closes successful bundles only. Observe errors in the same round.
    const watchOutputs = observeHookFailures(['generateBundle', 'writeBundle']);
    // Rollup's outputOptions hook is synchronous, including its error path.
    let activeOutputOptionsHooks = 0;
    const watchOutputOptions = wrapHooks(['outputOptions'], handler => function (...args) {
        activeOutputOptionsHooks++;
        try {
            return handler.apply(this, args);
        } catch (error) {
            finishBuild(false);
            throw error;
        } finally {
            activeOutputOptionsHooks--;
        }
    });
    const trackLog = wrapHooks(['onLog'], observeLog);

    function trackPlugins<T>(plugins: T): T {
        const tracked = assets ? trackLog(assets.track(plugins)) : plugins;
        return watching ? watchOutputOptions(watchOutputs(tracked)) : tracked;
    }

    // Even post hooks on input plugins run before post hooks on output.plugins.
    function trackOutput(output: Rolldown.OutputOptions): Rolldown.OutputOptions {
        if (!output.plugins) return output;
        const plugins = Array.isArray(output.plugins) ? output.plugins : [output.plugins];
        const isCompletion = (plugin: unknown) => !!plugin && typeof plugin === 'object' && outputCompletions.has(plugin);
        const current = plugins.indexOf(outputCompletion);
        if (current >= 0 && plugins.slice(current + 1).every(isCompletion)) return output;
        const tracked = trackPlugins(plugins.filter(plugin => !isCompletion(plugin)));
        const others = plugins.filter(plugin => plugin !== outputCompletion && isCompletion(plugin));
        return { ...output, plugins: [...tracked, ...others, outputCompletion] };
    }

    function trackOutputs(bundle: BundleOptions) {
        const { output } = bundle;
        if (!output) return;
        // Preserve the single object form for library format expansion.
        if (Array.isArray(output)) {
            const tracked = output.map(trackOutput);
            if (tracked.some((item, index) => item !== output[index])) bundle.output = tracked;
        } else {
            const tracked = trackOutput(output);
            if (tracked !== output) bundle.output = tracked;
        }
    }

    function configure(config: ResolvedConfig, environment: string, mode: 'legacy' | 'environment') {
        const { root, cacheDir, build, logLevel: level } = config;
        sourceDirectory = path.join(path.resolve(root, srcDir || 'src'), path.sep).replaceAll('\\', '/');
        // Even Vite 5.0 exposes the worker entry in the normalized bundler
        // input. Its resolved Vite config does not yet have a bundleChain.
        cacheForInput = options => getCachePath(root, cacheDir, environment, config.isWorker ? Reflect.get(options, 'input') : undefined);
        legacyCacheRoot = !config.isWorker && environment === 'client' ? root : undefined;
        outDir = build.outDir;
        resolvedOutDir = path.resolve(root, outDir);
        logLevel = level ?? 'info';
        buildLogger = config.logger;
        configuredBuild = build;
        worker = config.isWorker ? config.worker : undefined;
        standalonePlugins = worker && mode === 'legacy' ? new WeakSet() : undefined;
        watching = !worker && !!build.watch;
        rolldownWatch = watching && !!build.rolldownOptions;
        if (watching && mode !== 'environment') {
            // Vite 5 uses the resolved logger directly.
            const logger = config.logger;
            Object.assign(config, { logger: withErrorLogger(logger, observeWatchErrors(logger, watchOutputError)) });
        }

        // Rolldown rejects missing sources at emitFile. Disk builds already
        // wait for writeBundle, which runs after Rollup validates assets.
        if (worker) {
            assets = build.rolldownOptions ? undefined : workerAssets;
            return;
        }
        assets = build.write === false && !build.rolldownOptions ? createAssetTracker() : undefined;
        if (mode === 'legacy') prepareLegacyOutputs(build, trackOutputs);
        else trackOutputs(build.rolldownOptions ?? build.rollupOptions);
    }

    let watchLogger: ResolvedConfig['logger'] | undefined;
    function watchOutputError(error: unknown) {
        // Each Rolldown format writes its own output. Fail the round that was writing.
        const rounds = formatWatches.size ? [...formatWatches].map(watch => watch.round) : [round];
        for (const current of rounds) {
            if (!current.bar) continue;
            // Rollup can reject normalized options before renderStart, without any
            // error hook. Vite forwards its watcher ERROR to the build logger.
            const invalidOptions = current.outputsAwaitingRender > 0 && activeOutputOptionsHooks === 0 &&
                error instanceof Error && error.name === 'RollupError' && Reflect.get(error, 'code') === 'INVALID_OPTION';
            if (invalidOptions || isWriteError(error, current.diskWrites.values())) finishBuild(false, current);
        }
    }

    const completion: Plugin = {
        ...outputCompletion,
        name: 'vite-plugin-progress:completion',
        closeBundle: {
            order: 'post',
            sequential: true,
            handler(error) {
                const generated = !worker || workerOutputGenerated(round.workerOutput);
                const complete = !error && generated && round.pendingChecks === 0 && round.outputComplete;
                if (complete && unobservedWorkerPlugins && round.bar) {
                    // Later options hooks can add a post close or an asset that Rollup
                    // validates after generateBundle. Neither error reaches closeBundle.
                    round.bar.terminate();
                    round.bar = undefined;
                    if (logLevel === 'info' || logLevel === 'warn') {
                        stream.write('Worker result unconfirmed. Enable progress in the parent Vite 5 build to track dynamically added plugins.\n');
                    }
                    return;
                }
                return finishBuild(complete);
            },
        },
    };

    function formatClosed(current: Round) {
        return finishBuild(current.pendingChecks === 0 && (current.outputComplete || skipOutputs), current);
    }

    function observeLog<Args extends unknown[], Result>(handler: (...args: Args) => Result) {
        return function (this: unknown, ...args: Args) {
            try {
                return handler.apply(this, args);
            } catch (error) {
                // Rollup can reject a generated chunk after generateBundle
                // without reporting that error to renderError or closeBundle.
                round.outputComplete = false;
                throw error;
            }
        };
    }

    type LogHook = (...args: never[]) => void;
    type BuildInput = {
        plugins?: unknown;
        output?: unknown;
        watch?: false | { skipWrite?: boolean | undefined; onInvalidate?(id: string): void } | undefined;
        onLog?: LogHook;
        onwarn?: LogHook;
    };
    const setupMarker = Symbol();
    const setup = {
        name: 'vite-plugin-progress:setup',
        [setupMarker]: true,

        options: {
            order: 'post' as const,
            handler<T extends BuildInput>(input: T): T {
                // Vite 7 merges rollupOptions.watch with build.watch; Vite 5–6 replace it.
                // Rollup skips output hooks entirely, whereas Rolldown still generates in memory.
                skipOutputs = watching && !rolldownWatch && !!input.watch && input.watch.skipWrite === true;
                // Vite reads the shared worker output after resolving the worker's plugins.
                if (worker) observeWorkerOutput(worker.rolldownOptions ?? worker.rollupOptions, !!assets);
                // Vite has expanded library formats into concrete outputs here. Rolldown
                // calls this hook for each output and watches them in concurrent tasks.
                // Like Vite's own watch log, report each format separately.
                const formatWatch = rolldownWatch && Array.isArray(input.output) && input.output.length > 1
                    ? { round: newRound(), format: 'es' }
                    : undefined;
                // Progress hooks are synchronous. Point them at this format's round on each call.
                const bindRound = wrapHooks(roundHooks, handler => function (...args) {
                    if (formatWatch) round = formatWatch.round;
                    return handler.apply(this, args);
                });
                const closing = watching ? watchClose(() => formatWatch?.round ?? round, current => finishBuild(false, current), formatClosed) : undefined;
                const start = {
                    name: 'vite-plugin-progress:output-start',
                    ...closing?.start,
                    ...(watching && !rolldownWatch && {
                        renderStart: { order: 'pre' as const, handler() { round.outputsAwaitingRender--; } },
                    }),
                    ...(formatWatch && {
                        closeWatcher() { formatWatches.delete(formatWatch); },
                        buildStart: { order: 'pre' as const, handler(input: object) {
                            round = formatWatch.round = newRound(formatWatch.format);
                            formatRounds.set(input, round);
                        } },
                    }),
                    // Even an earlier user plugin with order: 'pre' can reject a
                    // later format before renderStart. Invalidate the prior output first.
                    outputOptions: {
                        order: 'pre' as const,
                        handler() {
                            round.outputComplete = false;
                            if (watching && !rolldownWatch) round.outputsAwaitingRender++;
                        },
                    },
                };
                const tracked = trackPlugins(input.plugins);
                const original = (closing?.track ?? trackClose)(tracked);
                const plugins = Array.isArray(original) ? original : [original];
                const end = closing ? {
                    ...completion, closeBundle: closing.end,
                    ...(formatWatch && {
                        outputOptions: {
                            order: 'post' as const,
                            handler(output: Rolldown.OutputOptions) {
                                // Rolldown resolves each task's output once, before its first build.
                                formatWatch.format = output.format ?? 'es';
                                return output.plugins ? { ...output, plugins: bindRound(output.plugins) } : output;
                            },
                        },
                    }),
                } : completion;
                const configured = [start, ...plugins, end];
                const known = standalonePlugins;
                if (formatWatch) formatWatches.add(formatWatch);
                return {
                    ...input,
                    plugins: known ? mapPlugins(configured, plugin => {
                        known.add(plugin);
                        return plugin;
                    }) : formatWatch ? bindRound(configured) : configured,
                    ...(assets && input.onLog && { onLog: observeLog(input.onLog) }),
                    ...(assets && input.onwarn && { onwarn: observeLog(input.onwarn) }),
                };
            },
        },

    } satisfies Plugin & Record<typeof setupMarker, true>;

    const hooks = {
        name: 'vite-plugin-progress',

        options: {
            order: 'post' as const,
            handler<T extends BuildInput>(input: T) {
                // Legacy worker builds do not expose their plugin list to configResolved.
                if (Array.isArray(input.plugins) && input.plugins.some(plugin => plugin?.[setupMarker])) {
                    standalonePlugins = undefined;
                    return;
                }
                return setup.options.handler(input);
            },
        },

        /**
         * Start a new progress bar for each build in the same watch process.
         * @returns Nothing.
         */
        buildStart(this: unknown, input: object) {
            if (!watching && round.bar) return;
            const known = standalonePlugins;
            if (known) unobservedWorkerPlugins = (input as { plugins: Plugin[] }).plugins.some(plugin => !known.has(plugin));
            // In Vite 7+ applyToEnvironment receives a preliminary environment.
            // buildStart exposes the actual watcher environment and its logger.
            const environment = (this as { environment?: { config: ResolvedConfig; logger: ResolvedConfig['logger'] } }).environment;
            const logger = environment?.logger;
            if (watching && logger && logger !== watchLogger) {
                logger.error = observeWatchErrors(logger, watchOutputError);
                watchLogger = logger;
            }
            round = formatRounds.get(input) ?? newRound();
            if (round.started) return;
            round.started = true;
            if (!watching && !worker) round.expectedOutputs = plannedOutputs(environment?.config.build ?? configuredBuild);
            // Concurrent formats would overwrite each other's bar. Their counts
            // also differ from a full build, so they leave the cache unchanged.
            round.interactive = !round.format && logLevel === 'info' && canRedraw(stream);
            if (!round.format) {
                cachePath = cacheForInput(input);
                Object.assign(round, getCacheData(cachePath, legacyCacheRoot));
            }
            const columns = stream.columns ?? 80;
            const template = format || defaultFormat(columns, round.cacheTransformCount + round.cacheChunkCount > 0);
            // @types/progress requires a full Node writable. Rendering only uses
            // write() and the terminal methods checked by canRedraw().
            const barStream = round.interactive ? stream as NodeJS.WritableStream : quietStream;
            round.bar = new BuildProgressBar(template, { ...settings, stream: barStream });
            updateProgress(phase.transform);
        },

        /**
         * Count transformed modules and advance the current build estimate.
         * On the first build, use observed source modules without walking the filesystem.
         */
        transform(_code: string, id: string) {
            round.transformCount++;
            if (!round.interactive) return null;
            if (!round.cacheTransformCount && id.startsWith(sourceDirectory)) round.sourceCount++;
            updateProgress(phaseProgress(phase.transform, phase.render, round.sourceCount || round.transformCount, round.cacheTransformCount));
            return null;
        },

        /**
         * Count each rendered chunk for this build.
         * @returns Null to keep Vite's chunk unchanged.
         */
        renderChunk() {
            round.chunkCount++;
            if (round.interactive) updateProgress(phaseProgress(phase.render, phase.generate, round.chunkCount, round.cacheChunkCount));
            return null;
        },

        writeBundle: {
            order: 'pre' as const,
            handler(output: { dir?: string; file?: string; format: string }) {
                // At this point the bundler has written this output. User plugins
                // may log their own recoverable file errors in writeBundle/closeBundle.
                if (watching) round.diskWrites.delete(outputKey(output));
            },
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

        renderStart() {
            updateProgress(phase.render);
        },
    };
    return { configure, hooks, setup };

    function tokens(round: Round) {
        return {
            transformTotal: round.cacheTransformCount,
            transformCur: round.transformCount,
            chunkTotal: round.cacheChunkCount,
            chunkCur: round.chunkCount,
            ...(!format && {
                transforms: `${round.transformCount}/${round.cacheTransformCount}`,
                chunks: `${round.chunkCount}/${round.cacheChunkCount}`,
            }),
        };
    }

    function updateProgress(ratio: number): void {
        if (!round.interactive || !round.bar) return;
        // Later outputs can start a new render phase after the first one was written.
        const target = Math.floor(ratio * round.bar.total);
        round.bar.tick(Math.max(0, target - round.bar.curr), tokens(round));
    }

    /**
     * Report one outcome per build even when multiple hooks report the same failure.
     * @param success Whether every output completed.
     */
    function finishBuild(success: boolean, current = round) {
        if (!current.bar) return;
        const currentBar = current.bar;
        current.bar = undefined;

        if (!success) return reportFailure(currentBar, current);
        return completeBuild(currentBar, current);
    }

    function reportFailure(bar: progress, current: Round) {
        bar.terminate();
        if (logLevel !== 'silent') {
            const message = `Build failed${label(current)}. Please check the error message`;
            stream.write((current.interactive ? colors.red(colors.bold(message)) : message) + '\n');
        }
    }

    async function completeBuild(bar: progress, current: Round) {
        if (callback) {
            // Keep the callback's completed bar and receiver. Render 100% only
            // once the callback has accepted this build.
            bar.curr = bar.total;
            bar.complete = true;
            try {
                await callback.call(bar, bar);
            } catch (error) {
                reportFailure(bar, current);
                if (!watching) throw error;
                // Vite starts a watch result's close without awaiting the promise.
                // Deliver the original diagnostic through Vite and allow the next edit.
                const diagnostic = error instanceof Error ? error : new Error(String(error), { cause: error });
                buildLogger.error(diagnostic.message, { error: diagnostic });
                return;
            }
        }

        bar.update(1, tokens(current));
        if (!current.format && current.id > lastCached) {
            lastCached = current.id;
            setCacheData(cachePath, { cacheTransformCount: current.transformCount, cacheChunkCount: current.chunkCount });
        }
        if (logLevel !== 'info') return;
        const directories = [...current.outputDirs].sort();
        let message = `Build successful${label(current)}.`;
        if (directories.length === 1) {
            const directory = directories[0] === resolvedOutDir ? outDir : directories[0];
            message += ` Please see ${directory} directory`;
        } else if (directories.length > 1) {
            message += ` Output written to ${directories.join(', ')}`;
        }
        stream.write((current.interactive ? colors.cyan(colors.bold(message)) : message) + '\n');
    }

    function label(current: Round) {
        return current.format ? ` (${current.format})` : '';
    }
}
