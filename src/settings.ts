import type { PluginOptions } from './types';

export type Settings = ReturnType<typeof resolveSettings>;

// Every build of a plugin instance renders with the same normalized options.
export function resolveSettings(options: PluginOptions) {
    const { format, srcDir, callback, stream, total = 100, curr = 0, width = 40, renderThrottle = 16 } = options;
    const ticks = Number.isSafeInteger(total) && total > 0 ? total : 100;
    const complete = options.complete || '\u2588';
    return {
        format,
        srcDir: srcDir || 'src',
        callback,
        stream: stream || process.stderr,
        bar: {
            complete,
            incomplete: options.incomplete || '\u2591',
            head: options.head || complete,
            clear: !!options.clear,
            total: ticks,
            curr: Number.isFinite(curr) ? Math.min(Math.max(0, Math.trunc(curr)), ticks - 1) : 0,
            width: Number.isFinite(width) && width > 0 ? Math.max(1, Math.trunc(width)) : 40,
            renderThrottle: Number.isFinite(renderThrottle) && renderThrottle >= 0 ? renderThrottle : 16,
        },
    };
}
