import { Writable } from 'node:stream';
import colors from 'picocolors';
import progress from 'progress';
import type { Settings } from './settings';
import type { ProgressBar, ProgressStream } from './types';

type ProgressTokens = Record<string, unknown>;

export const phase = {
    transform: 0.05,
    render: 0.70,
    generate: 0.90,
    write: 0.95,
    finalize: 0.99,
};

// node-progress writes a newline on completion even for non-terminal streams.
// Give the completion callback a usable progress bar even when output is hidden.
const quietStream = Object.assign(new Writable({
    write(_chunk, _encoding, done) { done(); },
}), {
    // interrupt() calls both terminal methods even when rendering is disabled.
    clearLine: () => true,
    cursorTo: () => true,
});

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

export function canRedraw(stream: ProgressStream): boolean {
    const { CI } = process.env;
    return (!CI || CI === 'false' || CI === '0') && stream.isTTY === true &&
        Number.isInteger(stream.columns) && (stream.columns ?? 0) > 0 &&
        typeof stream.cursorTo === 'function' && typeof stream.clearLine === 'function';
}

// With no previous count, approach the phase boundary more slowly as work accumulates.
export function phaseProgress(start: number, end: number, count: number, previous: number): number {
    const fraction = previous ? Math.min(count / previous, 1) : 1 - 1 / Math.sqrt(count + 1);
    return start + (end - start) * fraction;
}

export function defaultFormat(columns: number, cached: boolean): string {
    // node-progress counts escape sequences and unexpanded tokens when sizing
    // the bar. Reserve room for the bar before adding optional detail.
    const bar = `${colors.green('Building')} ${colors.cyan('[:bar]')} :percent`;
    const time = ' | Time: :elapseds';
    const counts = ' | Transforms: :transforms | Chunks: :chunks';
    const formats = [bar + time, 'Building [:bar] :percent', '[:bar] :percent'];
    if (cached) formats.unshift(bar + counts + time);
    return formats.find(line => line.replace(':bar', '').length + 8 <= columns) ?? ':bar :percent';
}

/** Without a stream, the bar counts and accepts callbacks but writes nothing. */
export function createBar(template: string, settings: Settings['bar'], stream?: ProgressStream): ProgressBar {
    // @types/progress requires a full Node writable. Rendering only uses
    // write() and the terminal methods checked by canRedraw().
    return new BuildProgressBar(template, { ...settings, stream: (stream ?? quietStream) as NodeJS.WritableStream });
}
