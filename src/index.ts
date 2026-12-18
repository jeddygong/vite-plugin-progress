import path from 'node:path';
import { Writable } from 'node:stream';
import type { Plugin } from 'vite';
import colors from 'picocolors';
import progress from 'progress';
import { getCacheData, getCachePath, setCacheData } from './cache';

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
     * Called with the progress bar once per successful build, including watch rebuilds.
     */
    // eslint-disable-next-line @typescript-eslint/ban-types
    callback?: Function | undefined;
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

/**
 * Show build progress for each Vite build, including rebuilds in watch mode.
 * @param options Progress bar appearance, output stream and source directory.
 * @returns A plugin that reports build progress through the configured stream.
 */
export default function viteProgressBar(options: PluginOptions = {}) {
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
    let root: string;
    let sourceDirectory: string;
    let cachePath: string;
    let outDir: string;
    let logLevel: string;
    let interactive = false;
    let pendingOutputs = 0;
    let completedOutput: 'memory' | 'disk' | undefined;
    let cacheTransformCount = 0;
    let cacheChunkCount = 0;
    let transformCount = 0;
    let chunkCount = 0;
    let sourceCount = 0;

    // closeBundle can receive no error even when an output hook failed.
    // Only complete a build once all its outputs have reached their last hook.
    const completion: Plugin = {
        name: 'vite-plugin-progress:completion',
        generateBundle: {
            order: 'post',
            handler(_options, _bundle, isWrite) {
                updateProgress(isWrite ? phase.write : phase.finalize);
                if (!isWrite) {
                    pendingOutputs--;
                    completedOutput = 'memory';
                }
            },
        },
        writeBundle: {
            order: 'post',
            sequential: true,
            handler() {
                pendingOutputs--;
                completedOutput = 'disk';
                updateProgress(phase.finalize);
            },
        },
        closeBundle: {
            order: 'post',
            sequential: true,
            handler(error) {
                finishBuild(!error && pendingOutputs === 0 && !!completedOutput);
            },
        },
    };

    const plugin = {
        name: 'vite-plugin-progress',
        enforce: 'pre' as const,
        apply: 'build' as const,

        configResolved(config: { root: string; cacheDir: string; logLevel?: string; build: { outDir: string } }) {
            root = config.root;
            const directory = path.resolve(root, srcDir || 'src');
            sourceDirectory = path.join(directory, path.sep).replaceAll('\\', '/');
            cachePath = getCachePath(root, config.cacheDir);
            outDir = config.build.outDir;
            logLevel = config.logLevel ?? 'info';
        },

        // Append the completion hooks after other plugins, even those with order: 'post'.
        options: {
            order: 'post' as const,
            handler<T extends { plugins?: unknown }>(input: T): T {
                const plugins = Array.isArray(input.plugins) ? input.plugins : [input.plugins];
                return { ...input, plugins: [...plugins, completion] };
            },
        },

        /**
         * Start a new progress bar for each build in the same watch process.
         * @returns Nothing.
         */
        buildStart() {
            // Rolldown can start each library format before closing the shared bundle.
            if (bar) return;
            pendingOutputs = 0;
            completedOutput = undefined;
            transformCount = 0;
            chunkCount = 0;
            sourceCount = 0;

            interactive = logLevel === 'info' && canRedraw(stream);
            ({ cacheTransformCount, cacheChunkCount } = getCacheData(cachePath, root));
            const cachedTotal = cacheTransformCount + cacheChunkCount;

            const transforms = cachedTotal ? `${colors.magenta('Transforms:')} :transformCur/:transformTotal | ` : '';
            const chunks = cachedTotal ? `${colors.magenta('Chunks:')} :chunkCur/:chunkTotal | ` : '';
            const defaultFormat = `${colors.green('Building')} ${colors.cyan('[:bar]')} :percent | ${transforms}${chunks}Time: :elapseds`;
            bar = new progress(format || defaultFormat, { ...settings, stream: interactive ? stream : quietStream });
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

        // renderStart runs per output after buildStart in both Rollup and Rolldown.
        renderStart() {
            pendingOutputs++;
            updateProgress(phase.render);
        },
    };
    // Keep the public declarations independent of Vite's ESM-only plugin types.
    return plugin satisfies Plugin;

    function tokens() {
        return {
            transformTotal: cacheTransformCount,
            transformCur: transformCount,
            chunkTotal: cacheChunkCount,
            chunkCur: chunkCount,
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
        const message = completedOutput === 'disk' ? `Build successful. Please see ${outDir} directory` : 'Build successful.';
        stream.write((interactive ? colors.cyan(colors.bold(message)) : message) + '\n');
    }
}
