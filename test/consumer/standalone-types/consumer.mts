import progress, { type ProgressBar } from 'vite-plugin-progress';

const lines: string[] = [];
progress({
    stream: { write(text) { lines.push(text); } },
    callback(bar) {
        bar satisfies ProgressBar;
        bar.interrupt('complete');
    },
});

// @ts-expect-error The output stream must accept text.
progress({ stream: { write(value: number) { return value; } } });

// @ts-expect-error Standalone imports must not load ambient Node.js types.
type NodeStream = NodeJS.WritableStream;
