import progress, { type PluginOptions, type ProgressBar, type ProgressPlugin } from 'vite-plugin-progress';

const options: PluginOptions = { width: 20 };
const plugin: ProgressPlugin = progress(options);

// Vite 5 and 6 expose defineConfig types through their ESM entry.
export default async function config() {
    const { defineConfig } = await import('vite');
    return defineConfig({
        plugins: [
            progress(),
            plugin,
            progress({
                width: 20,
                stream: process.stderr,
                callback(bar) {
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
}
