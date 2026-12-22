import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { build, createLogger, version } from 'vite';
import esmProgress from 'vite-plugin-progress';

const { default: cjsProgress } = createRequire(import.meta.url)('vite-plugin-progress');
const release = version.split('.').map(part => Number.parseInt(part, 10));
// Compare release numbers only, as test/compat.mjs does.
function atLeast(...minimum) {
    const index = minimum.findIndex((part, i) => part !== release[i]);
    return index < 0 || release[index] > minimum[index];
}
const rolldown = atLeast(8);
// Vite 8.4.5 waits for each watch result to close before it ends the cycle.
const closesBeforeRebuild = atLeast(8, 4, 5);

async function waitFor(predicate, message) {
    const deadline = Date.now() + 15000;
    while (!predicate() && Date.now() < deadline) await delay(25);
    assert.ok(predicate(), message);
}

// On Windows a polling watcher or a virus scanner can hold a file open briefly,
// which makes a rename or unlink fail. Retry these transient errors.
function retryLocked(operation) {
    for (let attempt = 1; ; attempt++) {
        try {
            return operation();
        } catch (error) {
            if (attempt === 10 || !['EACCES', 'EBUSY', 'EPERM'].includes(error.code)) throw error;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, attempt * 50);
        }
    }
}

function createFixture(t, logLevel = 'info', onComplete, root = fs.mkdtempSync(path.join(os.tmpdir(), 'progress-watch-'))) {
    const cache = path.join(root, 'cache', 'vite-plugin-progress');
    const messages = [];
    const logger = createLogger('silent');
    const errors = [];
    let watcher;
    let modified = Math.floor(Date.now() / 1000);
    let callbacks = 0;
    let completed = 0;
    let rounds = 0;
    let closed = false;
    async function close() {
        if (closed) return;
        closed = true;
        try {
            await watcher?.close();
        } finally {
            // On Windows, files can stay busy briefly after the watcher closes.
            fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 });
        }
    }
    t.after(close);

    function edit(code, fileName = 'main.js') {
        // Early Rolldown polling watchers compare mtimes in whole seconds.
        const next = path.join(root, 'next.tmp');
        fs.writeFileSync(next, code);
        modified++;
        fs.utimesSync(next, modified, modified);
        retryLocked(() => fs.renameSync(next, path.join(root, fileName)));
    }

    async function start({ plugins = [], formats = ['es'], outputPlugins, skipWrite, bundlerWatch, tty = false, progress = cjsProgress } = {}) {
        const stream = { write(text) { messages.push(stripVTControlCharacters(text)); } };
        if (tty) Object.assign(stream, { isTTY: true, columns: 120, cursorTo: () => true, clearLine: () => true });
        watcher = await build({
            root,
            configFile: false,
            cacheDir: 'cache',
            customLogger: logger,
            logLevel,
            plugins: [progress({
                stream,
                callback(bar) { callbacks++; return onComplete?.(bar); },
            }), ...plugins],
            build: {
                // Preserve the output directory across watch cycles and formats.
                emptyOutDir: false,
                lib: {
                    entry: 'main.js', name: 'WatchLibrary', formats,
                    fileName: format => ({ es: 'library.mjs', cjs: 'library.cjs', umd: 'library.umd.js' })[format],
                },
                [rolldown ? 'rolldownOptions' : 'rollupOptions']: {
                    ...(outputPlugins && { output: { plugins: outputPlugins } }),
                    ...(bundlerWatch && { watch: bundlerWatch }),
                },
                watch: { ...(skipWrite !== undefined && { skipWrite }), chokidar: { usePolling: true, interval: 100 } },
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
        // Before 8.4.5, Vite starts closing each successful bundle without awaiting it.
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
        root, logger, messages, errors, edit, start, close, waitForEnd, expectOutcome, cacheDir: cache,
        waitForBundles: count => waitFor(() => completed >= count, `expected ${count} completed bundles`),
        cacheFile: () => path.join(cache, fs.readdirSync(cache)[0]),
    };
}

test('watch logs a rejected completion callback once and recovers on the next edit', async t => {
    const error = new Error('watch completion callback failed');
    let rejectCallback = false;
    const project = createFixture(t, 'info', async () => {
        await new Promise(resolve => setImmediate(resolve));
        if (rejectCallback) throw error;
    });
    const diagnostics = [];
    project.logger.error = (_message, options) => { diagnostics.push(options?.error); };
    project.edit('export const value = 1');
    await project.start();
    await project.waitForEnd(1);
    await waitFor(() => project.messages.length > 0, 'the initial callback should settle');
    await project.expectOutcome(1, 0);

    const cache = project.cacheFile();
    const previous = fs.readFileSync(cache, 'utf8');
    fs.utimesSync(cache, 1, 1);
    const previousTime = fs.statSync(cache).mtimeMs;
    rejectCallback = true;
    project.edit('export const value = 2');
    await project.waitForEnd(2);
    await waitFor(() => diagnostics.length > 0, 'Vite should receive the callback error');
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0], error);
    assert.equal(fs.readFileSync(cache, 'utf8'), previous);
    assert.equal(fs.statSync(cache).mtimeMs, previousTime);

    rejectCallback = false;
    project.edit('export const value = 3');
    await project.waitForEnd(3);
    await waitFor(() => project.messages.length >= 3, 'the recovered build should report success');
    assert.deepEqual(project.messages.map(message => message.trim()), [
        'Build successful. Please see dist directory', 'Build failed. Please check the error message',
        'Build successful. Please see dist directory',
    ]);
    assert.ok(fs.statSync(cache).mtimeMs > previousTime);
});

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
    // Rolldown watches each format separately. Only the rejected format fails.
    const separate = rolldown && formats.length > 1;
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
        await project.expectOutcome(separate ? 2 : 1, 0);
        assert.match(fs.readFileSync(output, 'utf8'), /initial/);
        if (failure === 'disk write') assert.equal(logged[0], handled);
        // Separately built formats leave the environment's cache unchanged.
        assert.equal(fs.existsSync(project.cacheDir), !separate);
        const cacheFile = !separate && project.cacheFile();
        const previous = cacheFile && fs.readFileSync(cacheFile, 'utf8');
        // Detect even a failed round that rewrites identical counts.
        if (cacheFile) fs.utimesSync(cacheFile, 1, 1);
        const beforeFailure = cacheFile && fs.statSync(cacheFile).mtimeMs;

        if (failure === 'disk write') {
            retryLocked(() => fs.renameSync(directory, backup));
            fs.writeFileSync(directory, 'a file cannot contain any output chunks');
        }
        rejectOutput = true;
        project.edit(failure === 'syntax' ? 'export const broken = ;' : 'export const value = "invalid output"');
        await project.waitForEnd(2);
        await project.expectOutcome(separate ? 3 : 1, 1);
        if (failure === 'disk write') {
            assert.match(project.errors[0].message, /EEXIST|ENOTDIR|could not create directory for output chunks/i);
            assert.equal(logged.length, 3);
            assert.equal(logged[1], handled);
            assert.equal(logged[2], project.errors[0]);
        } else if (failure !== 'syntax') {
            assert.match(project.errors[0].message, /deliberate watch output failure/);
        }
        if (separate) assert.ok(project.messages.includes(`Build failed (${rejectFormat}). Please check the error message\n`));
        if (cacheFile) {
            assert.equal(fs.readFileSync(cacheFile, 'utf8'), previous);
            assert.equal(fs.statSync(cacheFile).mtimeMs, beforeFailure);
        }

        if (failure === 'disk write') {
            retryLocked(() => fs.unlinkSync(directory));
            retryLocked(() => fs.renameSync(backup, directory));
        }
        rejectOutput = false;
        project.edit('export const value = "recovered"');
        await project.waitForEnd(3);
        await project.expectOutcome(separate ? 5 : 2, 1);
        assert.match(fs.readFileSync(output, 'utf8'), /recovered/);
        if (rejectFormat) assert.match(fs.readFileSync(path.join(project.root, 'dist/library.cjs'), 'utf8'), /recovered/);
        if (cacheFile) assert.ok(fs.statSync(cacheFile).mtimeMs > beforeFailure);
        if (cacheFile && (failure === 'outputOptions' || failure === 'disk write')) {
            assert.deepEqual(JSON.parse(fs.readFileSync(cacheFile, 'utf8')), JSON.parse(previous),
                'the recovered build should only count its own transforms and chunks');
        }

        if (!rolldown) nextDir = path.join(project.root, 'next-build');
        project.edit('export const value = "next"');
        await project.waitForEnd(4);
        await project.expectOutcome(separate ? 7 : 3, 1);
        const nextOutput = nextDir ? path.join(nextDir, 'library.mjs') : output;
        assert.match(fs.readFileSync(nextOutput, 'utf8'), /next/);
        if (logLevel === 'info') {
            const labels = separate ? [' (cjs)', ' (es)'] : [''];
            assert.deepEqual(project.messages.slice(-labels.length).sort(),
                labels.map(label => `Build successful${label}. Please see ${nextDir ?? 'dist'} directory\n`));
        }
    });
}

if (!rolldown) {
    test('watch reports native Rollup output validation errors and recovers', async t => {
        const project = createFixture(t);
        let inlineDynamicImports = false;
        let resolved;
        function logPreviousError() {
            const [previous] = project.errors;
            if (previous) (this.environment?.logger ?? resolved.logger).error(previous.message, { error: previous });
        }
        project.edit('export const value = 1');
        project.edit('export const second = 2', 'second.js');
        await project.start({ plugins: [{
            name: 'set-watch-output-options',
            configResolved(config) { resolved = config; },
            options(input) {
                return { ...input, input: ['main.js', 'second.js'].map(file => path.join(project.root, file)) };
            },
            outputOptions(options) {
                // A plugin can repeat the previous diagnostic during a valid rebuild.
                logPreviousError.call(this);
                return { ...options, entryFileNames: '[name].mjs', inlineDynamicImports };
            },
            renderStart: { order: 'pre', handler: logPreviousError },
        }] });
        await project.waitForEnd(1);
        await project.expectOutcome(1, 0);
        const cache = project.cacheFile();
        const previous = fs.readFileSync(cache, 'utf8');
        fs.utimesSync(cache, 1, 1);
        const previousTime = fs.statSync(cache).mtimeMs;

        inlineDynamicImports = true;
        project.edit('export const value = 2');
        await project.waitForEnd(2);
        await project.expectOutcome(1, 1);
        assert.equal(project.errors[0].code, 'INVALID_OPTION');
        assert.match(project.errors[0].message, /inlineDynamicImports/);
        assert.equal(fs.readFileSync(cache, 'utf8'), previous);
        assert.equal(fs.statSync(cache).mtimeMs, previousTime);

        inlineDynamicImports = false;
        project.edit('export const value = 3');
        await project.waitForEnd(3);
        await project.expectOutcome(2, 1);
        assert.ok(fs.statSync(cache).mtimeMs > previousTime);
    });
}

if (rolldown) {
    test('multi-format watch reports each format that Rolldown rebuilds', async t => {
        const project = createFixture(t);
        let reported = 0;
        const results = () => project.messages.slice(reported, reported = project.messages.length).map(line => line.trim()).sort();
        const success = format => `Build successful (${format}). Please see dist directory`;
        const failure = format => `Build failed (${format}). Please check the error message`;
        project.edit('export const value = 1');
        for (const format of ['es', 'cjs']) project.edit('first', format + '.txt');
        await project.start({
            formats: ['es', 'cjs'], progress: esmProgress,
            outputPlugins: [{
                name: 'watch-format-dependency',
                generateBundle({ format }) {
                    const input = path.join(project.root, format + '.txt');
                    this.addWatchFile(input);
                    if (fs.readFileSync(input, 'utf8') === 'invalid') throw new Error(`invalid ${format} input`);
                },
            }],
        });
        await project.waitForBundles(2);
        await project.expectOutcome(2, 0);
        assert.deepEqual(results(), [success('cjs'), success('es')]);

        project.edit('second', 'cjs.txt');
        await project.waitForBundles(3);
        await project.expectOutcome(3, 0);
        assert.deepEqual(results(), [success('cjs')]);

        project.edit('invalid', 'es.txt');
        await project.waitForBundles(4);
        await project.expectOutcome(3, 1);
        assert.deepEqual(results(), [failure('es')]);

        project.edit('export const value = 2');
        await project.waitForBundles(6);
        await project.expectOutcome(4, 2);
        assert.deepEqual(results(), [failure('es'), success('cjs')]);

        project.edit('repaired', 'es.txt');
        await project.waitForBundles(7);
        await project.expectOutcome(5, 2);
        assert.deepEqual(results(), [success('es')]);
        assert.equal(fs.existsSync(project.cacheDir), false);
    });

    test('a broken shared module fails and recovers in each format', async t => {
        const project = createFixture(t);
        project.edit('export const value = ;');
        await project.start({ formats: ['es', 'cjs'] });
        await project.waitForBundles(2);
        await project.expectOutcome(0, 2);
        project.edit('export const value = 1');
        await project.waitForBundles(4);
        await project.expectOutcome(2, 2);
        assert.deepEqual(project.messages.map(line => line.trim()).sort(), [
            'Build failed (cjs). Please check the error message', 'Build failed (es). Please check the error message',
            'Build successful (cjs). Please see dist directory', 'Build successful (es). Please see dist directory',
        ]);
    });
}

test('an interactive watch shows the bar unless Rolldown builds formats concurrently', async t => {
    const previous = process.env.CI;
    process.env.CI = 'false';
    t.after(() => {
        if (previous === undefined) delete process.env.CI;
        else process.env.CI = previous;
    });
    for (const formats of [['es'], ['es', 'cjs']]) {
        const project = createFixture(t);
        project.edit('export const value = 1');
        await project.start({ formats, tty: true });
        const results = rolldown ? formats.length : 1;
        await project.waitForBundles(results);
        await project.expectOutcome(results, 0);
        const frames = project.messages.filter(text => text.includes('%'));
        assert.equal(frames.length > 0, results === 1, formats.join('+'));
        await project.close();
    }
});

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

// Only Vite 7.1.4 and later carry a nested watch option through when build.watch omits it.
for (const [skipWrite, expectedWrite] of [[undefined, !atLeast(7, 1, 4)], [false, true]]) {
    test(`watch uses the effective bundler skipWrite when build.watch.skipWrite is ${skipWrite}`, async t => {
        const project = createFixture(t);
        project.edit('export const value = 1');
        await project.start({ bundlerWatch: { skipWrite: true }, skipWrite });
        await project.waitForEnd(1);
        const output = path.join(project.root, 'dist', 'library.mjs');
        assert.equal(fs.existsSync(output), expectedWrite);
        await project.expectOutcome(1, 0);
        assert.equal(project.messages[0], expectedWrite ? 'Build successful. Please see dist directory\n' : 'Build successful.\n');
        assert.ok(JSON.parse(fs.readFileSync(project.cacheFile(), 'utf8')).cacheTransformCount > 0);
    });
}

function gate() {
    let release;
    const promise = new Promise(resolve => { release = resolve; });
    return { promise, release };
}

for (const [secondFails, formats] of [[false, ['es']], [true, ['es']], [false, ['es', 'cjs']]]) {
    const outcome = secondFails ? 'fails while an older close finishes' : 'finishes before an older close';
    test(`watch keeps each result when a rebuild ${outcome} (${formats.join('+')})`, {
        skip: closesBeforeRebuild && 'Vite 8.4.5 closes each watch result before it rebuilds',
    }, async t => {
        const project = createFixture(t);
        // Rolldown closes and reports each format separately.
        const perEdit = rolldown ? formats.length : 1;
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
            await waitFor(() => closeCalls >= perEdit, 'the first close hooks must still be pending');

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
                await project.expectOutcome(perEdit, 0);
                const cache = perEdit === 1 && project.cacheFile();
                const latestCounts = cache && fs.readFileSync(cache, 'utf8');
                if (cache) fs.utimesSync(cache, 1, 1);
                const latestWrite = cache && fs.statSync(cache).mtimeMs;
                firstClose.release();
                await project.expectOutcome(2 * perEdit, 0);
                if (cache) {
                    assert.equal(fs.readFileSync(cache, 'utf8'), latestCounts);
                    assert.equal(fs.statSync(cache).mtimeMs, latestWrite, 'an older close must not overwrite the latest counts');
                }
                project.edit('export const value = 3');
                await project.waitForEnd(3);
                await project.expectOutcome(3 * perEdit, 0);
                if (cache) assert.ok(fs.statSync(cache).mtimeMs > latestWrite);
            }
        } finally {
            firstClose.release();
            secondTransform.release();
        }
    });
}
