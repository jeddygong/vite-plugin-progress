import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { build, createLogger, version } from 'vite';

// Exercise the installed CommonJS entry alongside the regular build suite's ESM entry.
const { default: progress } = createRequire(import.meta.url)('vite-plugin-progress');

for (const [failure, outputOnly, logLevel, rejectFormat] of [
    ['syntax', false, 'silent'],
    ['generateBundle', false, 'info'],
    ['writeBundle', true, 'info'],
    ['generateBundle', true, 'silent'],
    ['generateBundle', false, 'info', 'es'],
    ['writeBundle', true, 'info', 'cjs'],
]) {
    const location = outputOnly ? 'output plugin' : 'input plugin';
    const formats = rejectFormat ? ['es', 'cjs'] : ['es'];
    test(`watch recovers from ${failure} (${location}, ${logLevel}, ${formats.join('+')})`, async t => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'progress-watch-'));
        t.after(() => fs.rmSync(root, { recursive: true, force: true }));
        const source = path.join(root, 'main.js');
        const output = path.join(root, 'dist', 'library.mjs');
        const cache = path.join(root, 'cache', 'vite-plugin-progress');
        const messages = [];
        const errors = [];
        let callbacks = 0;
        let completed = 0;
        let rounds = 0;
        let rejectOutput = false;
        let nextDir;
        let modified = Math.floor(Date.now() / 1000);

        function edit(code) {
            // Write and date the next revision before the watcher can see it.
            // Early Rolldown polling watchers compare mtimes in whole seconds.
            const next = path.join(root, 'next.tmp');
            fs.writeFileSync(next, code);
            modified++;
            fs.utimesSync(next, modified, modified);
            fs.renameSync(next, source);
        }

        const reject = {
            name: 'check-watch-output',
            [failure]: {
                order: 'post',
                handler({ format }) {
                    if (!rejectOutput || (rejectFormat && format !== rejectFormat)) return;
                    const error = new Error('deliberate watch output failure');
                    if (failure === 'writeBundle') return Promise.reject(error);
                    throw error;
                },
            },
        };
        edit('export const value = "initial"');
        const plugins = [progress({
            stream: { write(text) { messages.push(text); } },
            callback() { callbacks++; },
        }), {
            name: 'change-watch-directory',
            outputOptions(options) {
                if (nextDir) return { ...options, dir: nextDir };
            },
        }];
        if (failure !== 'syntax' && !outputOnly) plugins.push(reject);
        const watcher = await build({
            root,
            configFile: false,
            cacheDir: 'cache',
            customLogger: createLogger('silent'),
            logLevel,
            plugins,
            build: {
                // Independent format watchers share the fixture's output directory.
                emptyOutDir: rejectFormat ? false : undefined,
                lib: { entry: 'main.js', formats, fileName: format => format === 'es' ? 'library.mjs' : 'library.cjs' },
                rollupOptions: outputOnly ? { output: { plugins: [reject] } } : undefined,
                watch: { chokidar: { usePolling: true, interval: 100 } },
            },
        });
        // Rolldown watches each output separately and can send END between formats.
        const rolldown = version.startsWith('8.');
        const bundlesPerEdit = rolldown ? formats.length : 1;
        watcher.on('event', event => {
            if (event.code === 'ERROR') errors.push(event.error);
            if (event.code === 'ERROR' || event.code === 'BUNDLE_END') completed++;
            if (event.code === 'END') rounds = Math.floor(completed / bundlesPerEdit);
        });

        async function waitForRound(number, successes, failures) {
            const deadline = Date.now() + 15000;
            while (rounds < number && Date.now() < deadline) await delay(25);
            assert.equal(rounds, number, 'Vite should complete one watch cycle per edit');
            // Vite starts closing each successful bundle without awaiting it.
            while (callbacks < successes && Date.now() < deadline) await delay(25);
            assert.equal(errors.length, failures);
            assert.equal(callbacks, successes);
            if (logLevel === 'silent') {
                assert.deepEqual(messages, []);
            } else {
                assert.equal(messages.filter(line => line.startsWith('Build successful')).length, successes);
                assert.equal(messages.filter(line => line.startsWith('Build failed')).length, failures);
            }
        }

        try {
            await waitForRound(1, 1, 0);
            assert.match(fs.readFileSync(output, 'utf8'), /initial/);
            const cacheFile = path.join(cache, fs.readdirSync(cache)[0]);
            const previous = fs.readFileSync(cacheFile, 'utf8');
            // Detect even a failed round that rewrites identical counts.
            fs.utimesSync(cacheFile, 1, 1);
            const beforeFailure = fs.statSync(cacheFile).mtimeMs;

            rejectOutput = true;
            edit(failure === 'syntax' ? 'export const broken = ;' : 'export const value = "invalid output"');
            await waitForRound(2, 1, 1);
            if (failure !== 'syntax') assert.match(errors[0].message, /deliberate watch output failure/);
            assert.equal(fs.readFileSync(cacheFile, 'utf8'), previous);
            assert.equal(fs.statSync(cacheFile).mtimeMs, beforeFailure);

            rejectOutput = false;
            edit('export const value = "recovered"');
            await waitForRound(3, 2, 1);
            assert.match(fs.readFileSync(output, 'utf8'), /recovered/);
            if (rejectFormat) assert.match(fs.readFileSync(path.join(root, 'dist/library.cjs'), 'utf8'), /recovered/);
            assert.ok(fs.statSync(cacheFile).mtimeMs > beforeFailure);

            // Rollup re-runs outputOptions on every edit. Rolldown fixes the directory at startup.
            if (!rolldown) nextDir = path.join(root, 'next-build');
            edit('export const value = "next"');
            await waitForRound(4, 3, 1);
            const nextOutput = nextDir ? path.join(nextDir, 'library.mjs') : output;
            assert.match(fs.readFileSync(nextOutput, 'utf8'), /next/);
            if (logLevel === 'info') assert.equal(messages.at(-1), `Build successful. Please see ${nextDir ?? 'dist'} directory\n`);
        } finally {
            await watcher.close();
        }
    });
}
