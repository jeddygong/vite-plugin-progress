import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'vite';

// The regular build suite uses the ESM entry. Exercise the installed CommonJS entry here.
const { default: progress } = createRequire(import.meta.url)('vite-plugin-progress');

test('watch rebuilds after edits and recovers from a syntax error', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'progress-watch-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const source = path.join(root, 'main.js');
    const output = path.join(root, 'dist', 'library.mjs');
    const cache = path.join(root, 'cache', 'vite-plugin-progress');
    let callbacks = 0;
    let failures = 0;
    let modified = Math.floor(Date.now() / 1000);

    function edit(code) {
        fs.writeFileSync(source, code);
        // Early Rolldown polling watchers compare modification times in whole seconds.
        modified++;
        fs.utimesSync(source, modified, modified);
    }

    fs.writeFileSync(source, 'export const value = "initial"');
    const watcher = await build({
        root,
        configFile: false,
        cacheDir: 'cache',
        logLevel: 'silent',
        plugins: [progress({ callback() { callbacks++; } })],
        build: {
            lib: { entry: 'main.js', formats: ['es'], fileName: () => 'library.mjs' },
            watch: { chokidar: { usePolling: true, interval: 100 } },
        },
    });
    watcher.on('event', event => {
        if (event.code === 'ERROR') failures++;
    });

    async function waitForBuild(successes, errors) {
        const deadline = Date.now() + 15000;
        while ((callbacks < successes || failures < errors) && Date.now() < deadline) await delay(50);
        assert.deepEqual({ callbacks, failures }, { callbacks: successes, failures: errors });
    }

    try {
        await waitForBuild(1, 0);
        assert.match(fs.readFileSync(output, 'utf8'), /initial/);
        edit('export const value = "changed"');
        await waitForBuild(2, 0);
        assert.match(fs.readFileSync(output, 'utf8'), /changed/);
        const counts = path.join(cache, fs.readdirSync(cache)[0]);
        const previous = fs.readFileSync(counts, 'utf8');

        edit('export const broken = ;');
        await waitForBuild(2, 1);
        assert.equal(fs.readFileSync(counts, 'utf8'), previous);

        edit('export const value = "recovered"');
        await waitForBuild(3, 1);
        assert.match(fs.readFileSync(output, 'utf8'), /recovered/);
    } finally {
        await watcher.close();
    }
});
