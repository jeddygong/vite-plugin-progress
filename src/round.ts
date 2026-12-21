import path from 'node:path';
import type { ProgressBar } from './types';
import { isWriteError } from './watch-logger';

export type OutputLocation = { dir?: string; file?: string; format: string };

function outputKey({ dir, file, format }: OutputLocation) {
    return JSON.stringify([dir, file, format]);
}

/** One build of an environment, or of one format in a Rolldown watch. */
export class Round {
    bar: ProgressBar | undefined;
    started = false;
    interactive = false;
    cachePath: string | undefined;
    cacheTransformCount = 0;
    cacheChunkCount = 0;
    transformCount = 0;
    chunkCount = 0;
    sourceCount = 0;
    // Set when a legacy worker runs plugins that progress did not observe.
    unobservedPlugins = false;
    workerOutput: object | undefined;
    expectedOutputs = 1;
    outputsAwaitingRender = 0;
    readonly outputDirs = new Set<string>();
    private outputBase = process.cwd();
    // Rollup and Rolldown pass the same normalized options object to every
    // hook of one output. Count each output's observers separately, so the
    // result never depends on Vite generating its outputs one at a time.
    private readonly pendingChecks = new Map<object, number>();
    private completedOutputs = 0;
    private outputComplete = false;
    private readonly generators = new Map<string, number>();
    private readonly diskWrites = new Map<string, string>();

    /**
     * @param detailed Whether the default format's count tokens are available.
     * @param format Set when Rolldown watches this output format separately from the others.
     */
    constructor(readonly id: number, private readonly detailed: boolean, readonly format?: string) {}

    /** Take the bar, so only the first report of this round reaches the stream. */
    take(): ProgressBar | undefined {
        const { bar } = this;
        this.bar = undefined;
        return bar;
    }

    tokens() {
        return {
            transformTotal: this.cacheTransformCount,
            transformCur: this.transformCount,
            chunkTotal: this.cacheChunkCount,
            chunkCur: this.chunkCount,
            ...(this.detailed && {
                transforms: `${this.transformCount}/${this.cacheTransformCount}`,
                chunks: `${this.chunkCount}/${this.cacheChunkCount}`,
            }),
        };
    }

    advance(ratio: number): void {
        if (!this.interactive || !this.bar) return;
        // Later outputs can start a new render phase after the first one was written.
        const target = Math.floor(ratio * this.bar.total);
        this.bar.tick(Math.max(0, target - this.bar.curr), this.tokens());
    }

    renderStart(output: OutputLocation, cwd: string | undefined) {
        // Rollup resolves relative outputs from the process cwd. Rolldown can override it.
        this.outputBase = cwd ?? process.cwd();
        this.pendingChecks.set(output, (this.pendingChecks.get(output) ?? 0) + 1);
        const key = outputKey(output);
        this.generators.set(key, (this.generators.get(key) ?? 0) + 1);
    }

    generated(output: OutputLocation) {
        // Output plugins can still run after the input plugins' last
        // generateBundle. Only the final observer precedes the disk write.
        const key = outputKey(output);
        const remaining = (this.generators.get(key) ?? 1) - 1;
        if (remaining) this.generators.set(key, remaining);
        else {
            this.generators.delete(key);
            const directory = output.dir ?? path.dirname(output.file ?? '.');
            this.diskWrites.set(key, path.resolve(this.outputBase, directory));
        }
    }

    /** The bundler has written this output. Later errors come from plugins. */
    wrote(output: OutputLocation) {
        this.diskWrites.delete(outputKey(output));
    }

    writeFailed(error: unknown): boolean {
        return isWriteError(error, this.diskWrites.values());
    }

    written({ dir, file }: { dir?: string; file?: string }) {
        const directory = file ? path.dirname(file) : dir;
        if (directory) this.outputDirs.add(path.resolve(this.outputBase, directory));
    }

    /** @returns Whether this output has reached its last observer. */
    checkedOutput(output: object): boolean {
        const remaining = (this.pendingChecks.get(output) ?? 0) - 1;
        if (remaining > 0) this.pendingChecks.set(output, remaining);
        else this.pendingChecks.delete(output);
        return remaining === 0;
    }

    completeOutput() {
        this.completedOutputs++;
        this.outputComplete = this.completedOutputs >= this.expectedOutputs;
    }

    outputRejected() {
        this.outputComplete = false;
    }

    /** @param skipped Whether the watcher skips output generation. */
    outputsSettled(skipped: boolean): boolean {
        return this.pendingChecks.size === 0 && (this.outputComplete || skipped);
    }
}
