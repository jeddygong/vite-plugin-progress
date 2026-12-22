import colors from 'picocolors';
import stringWidth from 'string-width';
import type { Settings } from './settings';
import type { ProgressBar, ProgressStream } from './types';

type ProgressTokens = Record<string, unknown>;
type Terminal = Required<Pick<ProgressStream, 'write' | 'columns' | 'cursorTo' | 'clearLine'>>;
const visibleFrames = new WeakMap<ProgressStream, string>();

export function clearProgressLine(stream: ProgressStream): void {
    if (!visibleFrames.delete(stream)) return;
    stream.cursorTo?.(0);
    stream.clearLine?.(1);
}

export const phase = {
    transform: 0.05,
    render: 0.70,
    generate: 0.90,
    write: 0.95,
    finalize: 0.99,
};

export function canRedraw(stream: ProgressStream): stream is ProgressStream & Terminal {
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

export function defaultFormats(cached: boolean): string[] {
    const bar = `${colors.green('Building')} ${colors.cyan('[:bar]')} :percent`;
    const time = ' | Time: :elapseds';
    const counts = ' | Transforms: :transforms | Chunks: :chunks';
    const formats = [bar + time, 'Building [:bar] :percent', '[:bar] :percent', ':bar :percent'];
    if (cached) formats.unshift(bar + counts + time);
    return formats;
}

// Like node-progress, fill only the first occurrence of each token.
function fill(line: string, token: string, value: unknown): string {
    return line.replace(`:${token}`, () => String(value));
}

function expand(line: string, tokens: ProgressTokens): string {
    for (const [key, value] of Object.entries(tokens)) line = fill(line, key, value);
    return line;
}

function repeatCells(symbol: string, columns: number): string {
    const width = stringWidth(symbol);
    return width ? symbol.repeat(Math.floor(columns / width)) : '';
}

/**
 * Renders node-progress formats and tokens. Without a terminal, the bar
 * still counts and accepts callbacks but writes nothing.
 */
export class BuildProgressBar implements ProgressBar {
    curr: number;
    total: number;
    complete = false;
    readonly renderThrottle: number;
    private readonly startedAt = Date.now();
    private lastRender = -Infinity;
    private tokens: ProgressTokens = {};

    constructor(private readonly formats: string[], private readonly settings: Settings['bar'], private readonly terminal?: Terminal) {
        this.curr = settings.curr;
        this.total = settings.total;
        this.renderThrottle = settings.renderThrottle;
    }

    tick(count?: number | ProgressTokens, tokens?: ProgressTokens): void {
        if (typeof count === 'object') {
            tokens = count;
            count = 1;
        }
        if (tokens) this.tokens = tokens;
        this.curr += count === 0 ? 0 : count || 1;
        this.render();
        if (this.curr >= this.total) {
            this.render(undefined, true);
            this.complete = true;
            this.terminate();
        }
    }

    update(ratio: number, tokens?: ProgressTokens): void {
        this.tick(Math.floor(ratio * this.total) - this.curr, tokens);
    }

    render(tokens?: ProgressTokens, force = false): void {
        if (tokens) this.tokens = tokens;
        const { terminal } = this;
        if (!terminal) return;
        const now = Date.now();
        if (!force && now - this.lastRender < this.renderThrottle) return;
        this.lastRender = now;

        const ratio = Math.min(Math.max(this.curr / this.total, 0), 1);
        const percent = Math.floor(ratio * 100);
        // The rate needs a nonzero time, even for a render right after the start.
        const elapsed = Math.max(now - this.startedAt, 1);
        const eta = percent === 100 ? 0 : elapsed * (this.total / this.curr - 1);
        const values = {
            current: this.curr, total: this.total, elapsed: (elapsed / 1000).toFixed(1),
            eta: Number.isFinite(eta) ? (eta / 1000).toFixed(1) : '0.0', percent: `${percent}%`,
            rate: Math.round(this.curr / (elapsed / 1000)),
        };
        // Windows consoles wrap a line that reaches the last column.
        const columns = terminal.columns - Number(process.platform === 'win32');
        let line = '';
        let width = 0;
        for (const format of this.formats) {
            line = expand(format, values);
            const labels = expand(line.replace(':bar', ''), this.tokens);
            width = Math.max(0, Math.min(this.settings.width, columns - stringWidth(labels)));
            if (width >= Math.min(8, this.settings.width)) break;
        }
        const completed = Math.round(width * ratio);
        const { complete, incomplete, head } = this.settings;
        const headWidth = stringWidth(head);
        const done = completed > 0 && headWidth <= completed
            ? repeatCells(complete, completed - headWidth) + head : repeatCells(complete, completed);
        line = expand(fill(line, 'bar', done + repeatCells(incomplete, width - completed)), this.tokens);

        if (line === visibleFrames.get(terminal)) return;
        terminal.cursorTo(0);
        terminal.write(line);
        terminal.clearLine(1);
        visibleFrames.set(terminal, line);
    }

    interrupt(message: string): void {
        const { terminal } = this;
        if (!terminal) return;
        const frame = visibleFrames.get(terminal);
        clearProgressLine(terminal);
        terminal.write(message);
        terminal.write('\n');
        if (frame) {
            terminal.write(frame);
            visibleFrames.set(terminal, frame);
        }
    }

    terminate(): void {
        const { terminal } = this;
        if (!terminal) return;
        if (this.settings.clear) clearProgressLine(terminal);
        else if (visibleFrames.delete(terminal)) terminal.write('\n');
    }
}
