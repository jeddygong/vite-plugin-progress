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
const rolldown = version.startsWith('8.');

async function waitFor(predicate, message) {
    const deadline = Date.now() + 15000;
    while (!predicate() && Date.now() < deadline) await delay(25);
    assert.ok(predicate(), message);
}

function createFixture(t, logLevel = 'info') {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'progress-watch-'));
    const cache = path.join(root, 'cache', 'vite-plugin-progress');
    const messages = [];
    const logger = createLogger('silent');
    const errors = [];
    let watcher;
    let modified = Math.floor(Date.now() / 1000);
    let callbacks = 0;
    let completed = 0;
    let rounds = 0;
    t.after(async () => {
        try {
            await watcher?.close();
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    function edit(code) {
        // Early Rolldown polling watchers compare mtimes in whole seconds.
        const next = path.join(root, 'next.tmp');
        fs.writeFileSync(next, code);
        modified++;
        fs.utimesSync(next, modified, modified);
        fs.renameSync(next, path.join(root, 'main.js'));
    }

    async function start({ plugins = [], formats = ['es'], outputPlugins, skipWrite = false } = {}) {
        watcher = await build({
            root,
            configFile: false,
            cacheDir: 'cache',
            customLogger: logger,
            logLevel,
            plugins: [progress({
                stream: { write(text) { messages.push(text); } },
                callback() { callbacks++; },
            }), ...plugins],
            build: {
                // Preserve the output directory across watch cycles and formats.
                emptyOutDir: false,
                lib: { entry: 'main.js', formats, fileName: format => format === 'es' ? 'library.mjs' : 'library.cjs' },
                rollupOptions: outputPlugins ? { output: { plugins: outputPlugins } } : undefined,
                watch: { skipWrite, chokidar: { usePolling: true, interval: 100 } },
            },
        });
        // Rolldown watches each output separately and can send END between formats.
        const bundlesPerEdit = rolldown ? formats.length : 1;
        watcher.on('event', event => {
            if (event.code === 'ERROR') errors.push(event.error);
            if (event.code === 'ERROR' || event.code === 'BUNDLE_END') completed++;
            if (event.code === 'END') rounds = Math.floor(completed / bundlesPerEdit);
        });
    }

    async function waitForEnd(round) {
        await waitFor(() => rounds >= round, 'Vite should finish the requested watch cycle');
        assert.equal(rounds, round, 'Vite should complete one watch cycle per edit');
    }

    async function expectOutcome(successes, failures) {
        // Vite starts closing each successful bundle without awaiting it.
        await waitFor(() => callbacks >= successes, `expected ${successes} successful callbacks`);
        assert.equal(callbacks, successes);
        assert.equal(errors.length, failures);
        if (logLevel === 'silent') {
            assert.deepEqual(messages, []);
        } else {
            assert.equal(messages.filter(line => line.startsWith('Build successful')).length, successes);
            assert.equal(messages.filter(line => line.startsWith('Build failed')).length, failures);
        }
    }

    return {
        root, logger, messages, errors, edit, start, waitForEnd, expectOutcome,
        cacheFile: () => path.join(cache, fs.readdirSync(cache)[0]),
    };
}

const failures = [
    ['syntax', false, 'silent'],
    ['generateBundle', false, 'info'],
    ['writeBundle', true, 'info'],
    ['generateBundle', true, 'silent'],
    ['generateBundle', false, 'info', 'es'],
    ['writeBundle', true, 'info', 'cjs'],
    ['disk write', false, 'info'],
];
// Rollup resolves output options on every edit. Rolldown fixes them at watch startup.
if (!rolldown) failures.push(['outputOptions', false, 'info']);

for (const [failure, outputOnly, logLevel, rejectFormat] of failures) {
    const location = outputOnly ? 'output plugin' : 'input plugin';
    const formats = rejectFormat ? ['es', 'cjs'] : ['es'];
    test(`watch recovers from ${failure} (${location}, ${logLevel}, ${formats.join('+')})`, async t => {
        const project = createFixture(t, logLevel);
        const output = path.join(project.root, 'dist', 'library.mjs');
        const directory = path.dirname(output);
        const backup = path.join(project.root, 'saved-output');
        let rejectOutput = false;
        let nextDir;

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
        const plugins = [{
            name: 'change-watch-directory',
            outputOptions(options) {
                if (nextDir) return { ...options, dir: nextDir };
            },
        }];
        const handled = new Error('handled output diagnostic');
        const logged = [];
        if (failure === 'disk write') {
            let config;
            project.logger.error = (_message, options) => { logged.push(options?.error); };
            plugins.push({
                name: 'log-handled-output-diagnostic',
                configResolved(resolved) { config = resolved; },
                generateBundle: {
                    order: 'post',
                    handler() {
                        (this.environment?.logger ?? config.logger).error(handled.message, { error: handled });
                    },
                },
            });
        } else if (failure !== 'syntax' && !outputOnly) {
            plugins.push(reject);
        }
        project.edit('export const value = "initial"');
        await project.start({ plugins, formats, outputPlugins: outputOnly ? [reject] : undefined });

        await project.waitForEnd(1);
        await project.expectOutcome(1, 0);
        assert.match(fs.readFileSync(output, 'utf8'), /initial/);
        if (failure === 'disk write') assert.equal(logged[0], handled);
        const cacheFile = project.cacheFile();
        const previous = fs.readFileSync(cacheFile, 'utf8');
        // Detect even a failed round that rewrites identical counts.
        fs.utimesSync(cacheFile, 1, 1);
        const beforeFailure = fs.statSync(cacheFile).mtimeMs;

        if (failure === 'disk write') {
            fs.renameSync(directory, backup);
            fs.writeFileSync(directory, 'a file cannot contain any output chunks');
        }
        rejectOutput = true;
        project.edit(failure === 'syntax' ? 'export const broken = ;' : 'export const value = "invalid output"');
        await project.waitForEnd(2);
        await project.expectOutcome(1, 1);
        if (failure === 'disk write') {
            assert.match(project.errors[0].message, /EEXIST|ENOTDIR|could not create directory for output chunks/i);
            assert.equal(logged.length, 3);
            assert.equal(logged[1], handled);
            assert.equal(logged[2], project.errors[0]);
        } else if (failure !== 'syntax') {
            assert.match(project.errors[0].message, /deliberate watch output failure/);
        }
        assert.equal(fs.readFileSync(cacheFile, 'utf8'), previous);
        assert.equal(fs.statSync(cacheFile).mtimeMs, beforeFailure);

        if (failure === 'disk write') {
            fs.unlinkSync(directory);
            fs.renameSync(backup, directory);
        }
        rejectOutput = false;
        project.edit('export const value = "recovered"');
        await project.waitForEnd(3);
        await project.expectOutcome(2, 1);
        assert.match(fs.readFileSync(output, 'utf8'), /recovered/);
        if (rejectFormat) assert.match(fs.readFileSync(path.join(project.root, 'dist/library.cjs'), 'utf8'), /recovered/);
        assert.ok(fs.statSync(cacheFile).mtimeMs > beforeFailure);
        if (failure === 'outputOptions' || failure === 'disk write') {
            assert.deepEqual(JSON.parse(fs.readFileSync(cacheFile, 'utf8')), JSON.parse(previous),
                'the recovered build should only count its own transforms and chunks');
        }

        if (!rolldown) nextDir = path.join(project.root, 'next-build');
        project.edit('export const value = "next"');
        await project.waitForEnd(4);
        await project.expectOutcome(3, 1);
        const nextOutput = nextDir ? path.join(nextDir, 'library.mjs') : output;
        assert.match(fs.readFileSync(nextOutput, 'utf8'), /next/);
        if (logLevel === 'info') assert.equal(project.messages.at(-1), `Build successful. Please see ${nextDir ?? 'dist'} directory\n`);
    });
}

test('recoverable filesystem diagnostics from output plugins leave a watch build successful', async t => {
    const project = createFixture(t);
    const logged = [];
    let logger;
    project.logger.warnOnce = function () { assert.equal(this, project.logger); };
    project.logger.error = (_message, options) => { logged.push(options.error); };
    function readOptionalReport() {
        try {
            fs.readFileSync(path.join(project.root, 'dist', 'optional-report.txt'));
        } catch (error) {
            assert.equal(error.code, 'ENOENT');
            logger.error(error.message, { error });
        }
    }
    project.edit('export const value = 1');
    await project.start({
        plugins: [{
            name: 'capture-build-logger',
            configResolved(config) { logger = config.logger; },
            buildStart() {
                logger = this.environment?.logger ?? logger;
                logger.warnOnce('reading an optional report');
            },
        }],
        outputPlugins: [{
            name: 'read-optional-report',
            generateBundle: { order: 'post', handler: readOptionalReport },
            writeBundle: readOptionalReport,
        }],
    });
    await project.waitForEnd(1);
    assert.equal(logged.length, 2);
    assert.ok(fs.existsSync(path.join(project.root, 'dist', 'library.mjs')));
    await project.expectOutcome(1, 0);
});

test('watch with skipWrite reports in-memory successes and keeps its cache across a failed edit', async t => {
    const project = createFixture(t);
    project.edit('export const value = 1');
    await project.start({ skipWrite: true });
    await project.waitForEnd(1);
    await project.expectOutcome(1, 0);
    const cache = project.cacheFile();
    assert.ok(JSON.parse(fs.readFileSync(cache, 'utf8')).cacheTransformCount > 0);
    fs.utimesSync(cache, 1, 1);
    const beforeFailure = fs.statSync(cache).mtimeMs;

    project.edit('export const broken = ;');
    await project.waitForEnd(2);
    await project.expectOutcome(1, 1);
    assert.equal(fs.statSync(cache).mtimeMs, beforeFailure);

    project.edit('export const value = 3');
    await project.waitForEnd(3);
    await project.expectOutcome(2, 1);
    assert.ok(fs.statSync(cache).mtimeMs > beforeFailure);
    assert.ok(!fs.existsSync(path.join(project.root, 'dist', 'library.mjs')));
    assert.equal(project.messages.at(-1), 'Build successful.\n');
});

function gate() {
    let release;
    const promise = new Promise(resolve => { release = resolve; });
    return { promise, release };
}

for (const [secondFails, formats] of [[false, ['es']], [true, ['es']], [false, ['es', 'cjs']]]) {
    const outcome = secondFails ? 'fails while an older close finishes' : 'finishes before an older close';
    test(`watch keeps each result when a rebuild ${outcome} (${formats.join('+')})`, async t => {
        const project = createFixture(t);
        const firstClose = gate();
        const secondTransform = gate();
        let editing = false;
        let closeCalls = 0;
        let inSecondTransform = false;
        const holdClose = {
            name: 'hold-watch-close',
            async closeBundle() {
                closeCalls++;
                if (!editing) await firstClose.promise;
            },
            async transform(code) {
                if (secondFails && code.includes('failed_revision')) {
                    inSecondTransform = true;
                    await secondTransform.promise;
                    throw new Error('second revision failed');
                }
            },
        };
        fs.writeFileSync(path.join(project.root, 'extra.js'), 'export const extra = 10');
        project.edit('export { extra } from "./extra.js"');
        try {
            await project.start({ plugins: [holdClose], formats });
            await project.waitForEnd(1);
            await waitFor(() => closeCalls > 0, 'the first close hook must still be pending');

            editing = true;
            project.edit(secondFails ? 'export const failed_revision = 2' : 'export const value = 2');
            if (secondFails) {
                await waitFor(() => inSecondTransform, 'the second transform must overlap the first close');
                firstClose.release();
                await project.expectOutcome(1, 0);
                const cache = project.cacheFile();
                fs.utimesSync(cache, 1, 1);
                const beforeFailure = fs.statSync(cache).mtimeMs;
                secondTransform.release();
                await project.waitForEnd(2);
                await project.expectOutcome(1, 1);
                assert.match(project.errors[0].message, /second revision failed/);
                assert.equal(fs.statSync(cache).mtimeMs, beforeFailure);
                project.edit('export const value = 3');
                await project.waitForEnd(3);
                await project.expectOutcome(2, 1);
                assert.ok(fs.statSync(cache).mtimeMs > beforeFailure);
            } else {
                await project.waitForEnd(2);
                await project.expectOutcome(1, 0);
                const cache = project.cacheFile();
                const latestCounts = fs.readFileSync(cache, 'utf8');
                fs.utimesSync(cache, 1, 1);
                const latestWrite = fs.statSync(cache).mtimeMs;
                firstClose.release();
                await project.expectOutcome(2, 0);
                assert.equal(fs.readFileSync(cache, 'utf8'), latestCounts);
                assert.equal(fs.statSync(cache).mtimeMs, latestWrite, 'an older close must not overwrite the latest counts');
                project.edit('export const value = 3');
                await project.waitForEnd(3);
                await project.expectOutcome(3, 0);
                assert.ok(fs.statSync(cache).mtimeMs > latestWrite);
            }
        } finally {
            firstClose.release();
            secondTransform.release();
        }
    });
}
