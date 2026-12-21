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
