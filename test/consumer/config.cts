import progress from 'vite-plugin-progress';

// Vite 5 and 6 expose defineConfig types through their ESM entry.
export default async function config() {
    const { defineConfig } = await import('vite');
    return defineConfig({
        plugins: [progress(), progress({ width: 20, stream: process.stderr })],
    });
}
