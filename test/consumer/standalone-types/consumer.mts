import progress, { type PluginOptions, type ProgressBar, type ProgressPlugin, type ProgressStream } from 'vite-plugin-progress';

const lines: string[] = [];
const stream: ProgressStream = { write(text) { lines.push(text); } };
const options: PluginOptions = {
    stream,
    callback(bar) {
        bar satisfies ProgressBar;
        bar.interrupt('complete');
    },
};
const plugin: ProgressPlugin = progress(options);
const { name, enforce, apply }: { name: string; enforce: 'pre'; apply: 'build' } = plugin;
lines.push(name, enforce, apply);
// @ts-expect-error Progress hooks are internal.
plugin.buildStart;

// @ts-expect-error The output stream must accept text.
progress({ stream: { write(value: number) { return value; } } });

// @ts-expect-error Standalone imports must not load ambient Node.js types.
type NodeStream = NodeJS.WritableStream;
