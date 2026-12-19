import { defineConfig } from 'vite';
import progress, { type ProgressBar } from 'vite-plugin-progress';

export default defineConfig({
    plugins: [
        progress(),
        progress({
            width: 20,
            stream: process.stderr,
            async callback(bar) {
                bar satisfies ProgressBar;
                const current: number = bar.curr;
                const total: number = bar.total;
                const complete: boolean = bar.complete;
                if (!complete) {
                    bar.tick(1);
                    bar.update(current / total);
                    // @ts-expect-error A progress ratio must be numeric.
                    bar.update('done');
                }
            },
        }),
    ],
});
