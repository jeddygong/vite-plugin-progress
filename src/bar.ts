import colors from 'picocolors';
import type { Settings } from './settings';
import type { ProgressBar, ProgressStream } from './types';

type ProgressTokens = Record<string, unknown>;
type Terminal = Required<Pick<ProgressStream, 'write' | 'columns' | 'cursorTo' | 'clearLine'>>;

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

export function defaultFormat(columns: number, cached: boolean): string {
    // The bar's width counts escape sequences and unexpanded custom tokens.
    // Reserve room for the bar before adding optional detail.
    const bar = `${colors.green('Building')} ${colors.cyan('[:bar]')} :percent`;
    const time = ' | Time: :elapseds';
    const counts = ' | Transforms: :transforms | Chunks: :chunks';
    const formats = [bar + time, 'Building [:bar] :percent', '[:bar] :percent'];
    if (cached) formats.unshift(bar + counts + time);
    return formats.find(line => line.replace(':bar', '').length + 8 <= columns) ?? ':bar :percent';
}

// Like node-progress, fill only the first occurrence of each token.
function fill(line: string, token: string, value: unknown): string {
    return line.replace(`:${token}`, () => String(value));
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
    private lastDraw = '';
    private tokens: ProgressTokens = {};

    constructor(private readonly template: string, private readonly settings: Settings['bar'], private readonly terminal?: Terminal) {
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
        let line = fill(this.template, 'current', this.curr);
        line = fill(line, 'total', this.total);
        line = fill(line, 'elapsed', (elapsed / 1000).toFixed(1));
        line = fill(line, 'eta', Number.isFinite(eta) ? (eta / 1000).toFixed(1) : '0.0');
        line = fill(line, 'percent', `${percent}%`);
        line = fill(line, 'rate', Math.round(this.curr / (elapsed / 1000)));

        let space = Math.max(0, terminal.columns - line.replace(':bar', '').length);
        // Windows consoles wrap a line that reaches the last column.
        if (space && process.platform === 'win32') space--;
        const width = Math.min(this.settings.width, space);
        const completed = Math.round(width * ratio);
        const { complete, incomplete, head } = this.settings;
        const done = completed > 0 ? complete.repeat(completed).slice(0, -1) + head : '';
        line = fill(line, 'bar', done + incomplete.repeat(width - completed));
        for (const [key, value] of Object.entries(this.tokens)) line = fill(line, key, value);

        if (line === this.lastDraw) return;
        terminal.cursorTo(0);
        terminal.write(line);
        terminal.clearLine(1);
        this.lastDraw = line;
    }

    interrupt(message: string): void {
        const { terminal } = this;
        if (!terminal) return;
        terminal.clearLine();
        terminal.cursorTo(0);
        terminal.write(message);
        terminal.write('\n');
        terminal.write(this.lastDraw);
    }

    terminate(): void {
        const { terminal } = this;
        if (!terminal) return;
        if (this.settings.clear) {
            terminal.clearLine();
            terminal.cursorTo(0);
        } else {
            terminal.write('\n');
        }
    }
}
