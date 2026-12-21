import path from 'node:path';
import type { Plugin, ResolvedConfig, Rolldown } from 'vite';
import { createAssetTracker } from './assets';
import { BuildProgressBar, canRedraw, defaultFormat, phase, phaseProgress } from './bar';
import { getCacheData, getCachePath } from './cache';
import { mapPlugins, wrapHooks } from './hooks';
import { prepareLegacyOutputs } from './legacy';
import type { BundleOptions } from './legacy';
import { createReporter } from './report';
import type { ReportTarget } from './report';
import { watchFormats } from './rolldown-watch';
import { Round } from './round';
import type { OutputLocation } from './round';
import type { Settings } from './settings';
import { watchClose } from './watch-close';
import { observeWatchErrors, withErrorLogger } from './watch-logger';
import { observeWorkerOutput, workerAssets, workerOutputGenerated } from './worker';

type Logger = ResolvedConfig['logger'];

// The resolved configuration of one build, fixed once Vite resolves it.
interface Target extends ReportTarget {
    sourceDirectory: string;
    cacheForInput(input: object): string;
    legacyCacheRoot: string | undefined;
    build: ResolvedConfig['build'];
    worker: ResolvedConfig['worker'] | undefined;
    rolldownWatch: boolean;
    assets: ReturnType<typeof createAssetTracker> | undefined;
}

const outputCompletions = new WeakSet<object>();

function plannedOutputs(build: ResolvedConfig['build']): number {
    // Vite schedules these writes from its build config, independently of later
    // Rollup options hooks. Library mode defaults to two formats in Vite 5–8.
    const { output } = build.rolldownOptions ?? build.rollupOptions;
    if (Array.isArray(output)) return output.length;
    return build.lib ? build.lib.formats?.length ?? 2 : 1;
}

export type Build = ReturnType<typeof createBuild>;

export function createBuild(settings: Settings) {
    const { stream } = settings;
    const reporter = createReporter(settings);
    let target: Target;
    let sequence = 0;
    const newRound = (format?: string) => new Round(++sequence, !settings.format, format);
    let round = newRound();
    const formats = watchFormats(newRound, current => { round = current; });
    let watchLogger: Logger | undefined;
    let standalonePlugins: WeakSet<object> | undefined;
    let skipOutputs = false;

    function finish(success: boolean, current = round) {
        return reporter.finish(current, success, target);
    }

    function settled(current: Round, error?: unknown) {
        const generated = !target.worker || workerOutputGenerated(current.workerOutput);
        return !error && generated && current.outputsSettled(skipOutputs);
    }

    function completeOutput(destination: 'memory' | 'disk', output: object, context: Rolldown.PluginContext) {
        if (!round.checkedOutput(output)) return;
        if (destination === 'memory' && !target.worker && target.assets && !target.assets.ready(context)) return;
        // A later output can fail to load its plugins before outputOptions
        // runs. The previous output alone must never settle the whole build.
        round.completeOutput();
        round.advance(phase.finalize);
    }

    // closeBundle can receive no error even when an output hook failed.
    // Each output must reach the end of both the input and any output-only plugins.
    const outputCompletion = {
        name: 'vite-plugin-progress:output',
        renderStart(output, input) {
            round.renderStart(output, input.cwd);
        },
        generateBundle: {
            order: 'post',
            handler(output, _bundle, isWrite) {
                if (isWrite) {
                    round.generated(output);
                    round.advance(phase.write);
                } else {
                    if (target.worker) round.workerOutput = output;
                    completeOutput('memory', output, this);
                }
            },
        },
        writeBundle: {
            order: 'post',
            sequential: true,
            handler(output) {
                round.written(output);
                completeOutput('disk', output, this);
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
                finish(false, current);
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
            finish(false);
            throw error;
        } finally {
            activeOutputOptionsHooks--;
        }
    });
    const trackLog = wrapHooks(['onLog'], observeLog);

    function observeLog<Args extends unknown[], Result>(handler: (...args: Args) => Result) {
        return function (this: unknown, ...args: Args) {
            try {
                return handler.apply(this, args);
            } catch (error) {
                // Rollup can reject a generated chunk after generateBundle
                // without reporting that error to renderError or closeBundle.
                round.outputRejected();
                throw error;
            }
        };
    }

    function trackPlugins<T>(plugins: T): T {
        const tracked = target.assets ? trackLog(target.assets.track(plugins)) : plugins;
        return target.watching ? watchOutputOptions(watchOutputs(tracked)) : tracked;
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
        const { root, cacheDir, build, logger } = config;
        const worker = config.isWorker ? config.worker : undefined;
        const watching = !worker && !!build.watch;
        target = {
            sourceDirectory: path.join(path.resolve(root, settings.srcDir), path.sep).replaceAll('\\', '/'),
            // Even Vite 5.0 exposes the worker entry in the normalized bundler
            // input. Its resolved Vite config does not yet have a bundleChain.
            cacheForInput: input => getCachePath(root, cacheDir, environment, worker ? Reflect.get(input, 'input') : undefined),
            legacyCacheRoot: !worker && environment === 'client' ? root : undefined,
            outDir: build.outDir,
            resolvedOutDir: path.resolve(root, build.outDir),
            logLevel: config.logLevel ?? 'info',
            logger,
            build,
            worker,
            watching,
            rolldownWatch: watching && !!build.rolldownOptions,
            // Rolldown rejects missing sources at emitFile. Disk builds already
            // wait for writeBundle, which runs after Rollup validates assets.
            assets: worker
                ? build.rolldownOptions ? undefined : workerAssets
                : build.write === false && !build.rolldownOptions ? createAssetTracker() : undefined,
        };
        standalonePlugins = worker && mode === 'legacy' ? new WeakSet() : undefined;
        if (watching && mode !== 'environment') {
            // Vite 5 uses the resolved logger directly.
            Object.assign(config, { logger: withErrorLogger(logger, observeWatchErrors(logger, watchOutputError)) });
        }
        if (worker) return;
        if (mode === 'legacy') prepareLegacyOutputs(build, trackOutputs);
        else trackOutputs(build.rolldownOptions ?? build.rollupOptions);
    }

    function watchOutputError(error: unknown) {
        // Each Rolldown format writes its own output. Fail the round that was writing.
        const rounds = formats.rounds();
        for (const current of rounds.length ? rounds : [round]) {
            if (!current.bar) continue;
            // Rollup can reject normalized options before renderStart, without any
            // error hook. Vite forwards its watcher ERROR to the build logger.
            const invalidOptions = current.outputsAwaitingRender > 0 && activeOutputOptionsHooks === 0 &&
                error instanceof Error && error.name === 'RollupError' && Reflect.get(error, 'code') === 'INVALID_OPTION';
            if (invalidOptions || current.writeFailed(error)) finish(false, current);
        }
    }

    const completion: Plugin = {
        ...outputCompletion,
        name: 'vite-plugin-progress:completion',
        closeBundle: {
            order: 'post',
            sequential: true,
            handler(error) {
                const complete = settled(round, error);
                if (complete && round.unobservedPlugins) return reporter.unconfirmed(round, target);
                return finish(complete);
            },
        },
    };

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
                const { watching, rolldownWatch, worker, assets } = target;
                // Vite 7.1.4+ merges rollupOptions.watch with build.watch; earlier versions replace it.
                // Rollup skips output hooks entirely, whereas Rolldown still generates in memory.
                skipOutputs = watching && !rolldownWatch && !!input.watch && input.watch.skipWrite === true;
                // Vite reads the shared worker output after resolving the worker's plugins.
                if (worker) observeWorkerOutput(worker.rolldownOptions ?? worker.rollupOptions, !!assets);
                // Vite has expanded library formats into concrete outputs here.
                const format = rolldownWatch && Array.isArray(input.output) && input.output.length > 1 ? formats.create() : undefined;
                const closing = watching
                    ? watchClose(() => format?.current() ?? round, current => finish(false, current), current => finish(settled(current), current))
                    : undefined;
                const start = {
                    name: 'vite-plugin-progress:output-start',
                    ...closing?.start,
                    ...(watching && !rolldownWatch && {
                        renderStart: { order: 'pre' as const, handler() { round.outputsAwaitingRender--; } },
                    }),
                    ...format?.start,
                    // Even an earlier user plugin with order: 'pre' can reject a
                    // later format before renderStart. Invalidate the prior output first.
                    outputOptions: {
                        order: 'pre' as const,
                        handler() {
                            round.outputRejected();
                            if (watching && !rolldownWatch) round.outputsAwaitingRender++;
                        },
                    },
                };
                const tracked = trackPlugins(input.plugins);
                const original = (closing?.track ?? trackClose)(tracked);
                const plugins = Array.isArray(original) ? original : [original];
                const end = closing ? { ...completion, closeBundle: closing.end, ...format?.end } : completion;
                const configured = [start, ...plugins, end];
                const known = standalonePlugins;
                return {
                    ...input,
                    plugins: known ? mapPlugins(configured, plugin => {
                        known.add(plugin);
                        return plugin;
                    }) : format ? format.bind(configured) : configured,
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
            const { watching, worker, logLevel } = target;
            if (!watching && round.bar) return;
            // In Vite 7+ applyToEnvironment receives a preliminary environment.
            // buildStart exposes the actual watcher environment and its logger.
            const environment = (this as { environment?: { config: ResolvedConfig; logger: Logger } }).environment;
            const logger = environment?.logger;
            if (watching && logger && logger !== watchLogger) {
                logger.error = observeWatchErrors(logger, watchOutputError);
                watchLogger = logger;
            }
            round = formats.roundFor(input) ?? newRound();
            if (round.started) return;
            round.started = true;
            const known = standalonePlugins;
            if (known) round.unobservedPlugins = (input as { plugins: Plugin[] }).plugins.some(plugin => !known.has(plugin));
            if (!watching && !worker) round.expectedOutputs = plannedOutputs(environment?.config.build ?? target.build);
            // Concurrent formats would overwrite each other's bar. Their counts
            // also differ from a full build, so they leave the cache unchanged.
            const terminal = !round.format && logLevel === 'info' && canRedraw(stream) ? stream : undefined;
            round.interactive = terminal !== undefined;
            if (!round.format) {
                round.cachePath = target.cacheForInput(input);
                Object.assign(round, getCacheData(round.cachePath, target.legacyCacheRoot));
            }
            const columns = stream.columns ?? 80;
            const template = settings.format || defaultFormat(columns, round.cacheTransformCount + round.cacheChunkCount > 0);
            round.bar = new BuildProgressBar(template, settings.bar, terminal);
            round.advance(phase.transform);
        },

        /**
         * Count transformed modules and advance the current build estimate.
         * On the first build, use observed source modules without walking the filesystem.
         */
        transform(_code: string, id: string) {
            round.transformCount++;
            if (!round.interactive) return null;
            if (!round.cacheTransformCount && id.startsWith(target.sourceDirectory)) round.sourceCount++;
            round.advance(phaseProgress(phase.transform, phase.render, round.sourceCount || round.transformCount, round.cacheTransformCount));
            return null;
        },

        /**
         * Count each rendered chunk for this build.
         * @returns Null to keep Vite's chunk unchanged.
         */
        renderChunk() {
            round.chunkCount++;
            if (round.interactive) round.advance(phaseProgress(phase.render, phase.generate, round.chunkCount, round.cacheChunkCount));
            return null;
        },

        writeBundle: {
            order: 'pre' as const,
            handler(output: OutputLocation) {
                // At this point the bundler has written this output. User plugins
                // may log their own recoverable file errors in writeBundle/closeBundle.
                round.wrote(output);
            },
        },

        generateBundle() {
            round.advance(phase.generate);
        },

        /**
         * End a failed transformation before Vite prints its original diagnostic.
         * @param error The module build error, when present.
         * @returns Nothing.
         */
        buildEnd(error?: Error) {
            if (error) finish(false);
        },

        renderError() {
            finish(false);
        },

        renderStart() {
            round.advance(phase.render);
        },
    };
    // Each build has its own marker, so other instances' setups never replace this one.
    return { configure, hooks, setup: setup as Plugin };
}
