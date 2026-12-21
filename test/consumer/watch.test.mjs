import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { build, createLogger, version } from 'vite';
import esmProgress from 'vite-plugin-progress';

const { default: cjsProgress } = createRequire(import.meta.url)('vite-plugin-progress');
const rolldown = version.startsWith('8.');

async function waitFor(predicate, message) {
    const deadline = Date.now() + 15000;
    while (!predicate() && Date.now() < deadline) await delay(25);
    assert.ok(predicate(), message);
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
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
    t.after(close);

    function edit(code, fileName = 'main.js') {
        // Early Rolldown polling watchers compare mtimes in whole seconds.
        const next = path.join(root, 'next.tmp');
        fs.writeFileSync(next, code);
        modified++;
        fs.utimesSync(next, modified, modified);
        fs.renameSync(next, path.join(root, fileName));
    }

    async function start({ plugins = [], formats = ['es'], outputPlugins, skipWrite, bundlerWatch, external, withProgress = true, progress = cjsProgress } = {}) {
        watcher = await build({
            root,
            configFile: false,
            cacheDir: 'cache',
            customLogger: logger,
            logLevel,
            plugins: [withProgress && progress({
                stream: { write(text) { messages.push(text); } },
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
                    ...(external && { external }),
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
        root, logger, messages, errors, edit, start, close, waitForEnd, expectOutcome,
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
    test('overlapping directory and file subscriptions complete once for the formats that rebuild', async t => {
        const written = [];
        const completions = [];
        const project = createFixture(t, 'info', () => { completions.push([...written].sort()); });
        const dir = path.join(project.root, 'assets');
        const manifest = path.join('assets', 'sub', 'manifest.txt');
        fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
        project.edit('initial', manifest);
        project.edit('export const value = 1');
        let recursive;
        await project.start({
            formats: ['es', 'cjs'],
            outputPlugins: [{
                name: 'watch-overlapping-paths',
                generateBundle({ format }) {
                    // Before Rolldown 1.2.10 a grandchild edit reaches only the file subscriber.
                    recursive = this.meta.rolldownVersion.localeCompare('1.2.10', 'en', { numeric: true }) >= 0;
                    this.addWatchFile(format === 'es' ? dir : path.join(project.root, manifest));
                    if (format === 'es' && fs.readFileSync(path.join(project.root, manifest), 'utf8') === 'invalid') {
                        throw new Error('invalid ES manifest');
                    }
                },
                writeBundle({ format }) { written.push(format); },
            }],
        });
        await project.waitForBundles(2);
        await project.expectOutcome(1, 0);
        written.length = 0;
        const expected = recursive ? ['cjs', 'es'] : ['cjs'];
        project.edit('invalid', manifest);
        await project.waitForBundles(2 + expected.length);
        await project.expectOutcome(recursive ? 1 : 2, recursive ? 1 : 0);
        assert.deepEqual(written, ['cjs']);
        written.length = 0;
        project.edit('repaired', manifest);
        await project.waitForBundles(2 + 2 * expected.length);
        await project.expectOutcome(recursive ? 2 : 3, recursive ? 1 : 0);
        assert.deepEqual(completions.at(-1), expected);
    });

    const directoryCases = [
        { name: 'multi-format watch groups changes under a shared directory and distinguishes its sibling' },
        { name: 'an atomic replacement notifies the directory and direct file subscribers once', exactFile: true },
    ];
    if (version === '8.0.0') directoryCases.push({
        name: 'legacy polling groups an included file with its directory when the file is registered first',
        exactFile: true, formats: ['cjs', 'es'], bundlerWatch: { include: ['**/assets', '**/assets/**', '**/assets-extra'] },
    });
    for (const { name, exactFile, formats = ['es', 'cjs'], bundlerWatch } of directoryCases) {
        test(name, async t => {
            const written = [];
            const completions = [];
            const project = createFixture(t, 'info', () => { completions.push([...written].sort()); });
            const manifest = path.join('assets', 'manifest.txt');
            project.edit('export const value = 1');
            for (const dir of ['assets', 'assets-extra']) {
                fs.mkdirSync(path.join(project.root, dir));
                project.edit('valid', path.join(dir, 'manifest.txt'));
            }
            async function replaceFile(file, contents) {
                const dir = path.dirname(path.join(project.root, file));
                // Early Rolldown polls the directory's mtime in whole seconds. Let
                // the rename advance it naturally so newer versions report the child.
                const lastSecond = Math.floor(fs.statSync(dir).mtimeMs / 1000);
                await waitFor(() => Math.floor(Date.now() / 1000) > lastSecond, 'directory mtime should advance');
                project.edit(contents, file);
            }
            let recursive;
            await project.start({
                formats, bundlerWatch,
                outputPlugins: [{
                    name: 'watch-asset-directories',
                    generateBundle({ format }) {
                        recursive = this.meta.rolldownVersion.localeCompare('1.2.10', 'en', { numeric: true }) >= 0;
                        this.addWatchFile(path.join(project.root, exactFile && format === 'cjs' ? manifest : 'assets'));
                        if (format === 'es') this.addWatchFile(path.join(project.root, 'assets-extra'));
                        if (format === 'cjs' && fs.readFileSync(path.join(project.root, manifest), 'utf8') === 'invalid') {
                            throw new Error('invalid CJS manifest');
                        }
                    },
                    writeBundle({ format }) { written.push(format); },
                }],
            });
            await project.waitForBundles(2);
            await project.expectOutcome(1, 0);
            const cache = project.cacheFile();
            const previous = fs.readFileSync(cache, 'utf8');
            fs.utimesSync(cache, 1, 1);
            const previousTime = fs.statSync(cache).mtimeMs;

            written.length = 0;
            await replaceFile(manifest, 'invalid');
            await project.waitForBundles(4);
            await project.expectOutcome(1, 1);
            assert.match(project.errors[0].message, /invalid CJS manifest/);
            assert.deepEqual(written, ['es']);
            assert.equal(fs.readFileSync(cache, 'utf8'), previous);
            assert.equal(fs.statSync(cache).mtimeMs, previousTime);

            written.length = 0;
            await replaceFile(manifest, 'repaired');
            await project.waitForBundles(6);
            await project.expectOutcome(2, 1);
            assert.ok(fs.statSync(cache).mtimeMs > previousTime);

            written.length = 0;
            // A different child of assets only affects ES when CJS watches the exact file.
            const sibling = exactFile ? path.join('assets', 'other.txt') : path.join('assets-extra', 'manifest.txt');
            await replaceFile(sibling, 'new asset');
            await project.waitForBundles(7);
            await project.expectOutcome(3, 1);
            assert.deepEqual(completions, [['cjs', 'es'], ['cjs', 'es'], ['es']]);

            if (exactFile) {
                // In-place writes leave the parent directory mtime alone, so a legacy
                // polling watcher only rebuilds the format watching the file itself.
                written.length = 0;
                const file = path.join(project.root, manifest);
                const nextSecond = Math.floor(fs.statSync(file).mtimeMs / 1000) + 1;
                fs.writeFileSync(file, 'in-place');
                fs.utimesSync(file, nextSecond, nextSecond);
                const expected = recursive ? ['cjs', 'es'] : ['cjs'];
                await project.waitForBundles(7 + expected.length);
                await project.expectOutcome(4, 1);
                assert.deepEqual(completions.at(-1), expected);

                if (!recursive) {
                    // Legacy polling compares each subscribed path's own mtime in whole seconds.
                    // Give the directory a distinct second on the first rename and preserve it on the next.
                    const dir = path.dirname(file);
                    const directorySecond = Math.floor(fs.statSync(dir).mtimeMs / 1000) + 60;
                    const staged = path.join(project.root, 'staged-manifest.txt');
                    let bundles = 8;
                    let successes = 4;
                    for (const [fileSecond, format] of [[nextSecond, 'es'], [nextSecond + 1, 'cjs']]) {
                        written.length = 0;
                        fs.writeFileSync(staged, format);
                        fs.utimesSync(staged, fileSecond, fileSecond);
                        fs.renameSync(staged, file);
                        fs.utimesSync(dir, directorySecond, directorySecond);
                        await project.waitForBundles(++bundles);
                        await project.expectOutcome(++successes, 1);
                        assert.deepEqual(completions.at(-1), [format]);
                    }
                }
            }
        });
    }

    if (version === '8.0.0') {
        test('legacy polling uses the silently rewound mtime of each path on the next atomic replacement', async t => {
            const written = [];
            const completions = [];
            const project = createFixture(t, 'info', () => { completions.push([...written].sort()); });
            const directory = path.join(project.root, 'assets');
            const file = path.join(directory, 'manifest.txt');
            const staged = path.join(project.root, 'staged.txt');
            const now = Math.floor(Date.now() / 1000);
            const setTime = (id, second) => fs.utimesSync(id, second, second);
            function replace(contents, second) {
                fs.writeFileSync(staged, contents);
                setTime(staged, second);
                fs.renameSync(staged, file);
            }
            fs.mkdirSync(directory);
            replace('initial', now + 86400);
            setTime(directory, now + 86400);
            project.edit('export const value = 1');
            await project.start({
                formats: ['es', 'cjs'],
                outputPlugins: [{
                    name: 'watch-rewound-paths',
                    generateBundle({ format }) { this.addWatchFile(format === 'es' ? directory : file); },
                    writeBundle({ format }) { written.push(format); },
                }],
            });
            await project.waitForBundles(2);
            await project.expectOutcome(1, 0);

            // Moving backwards produces no build event to await. Allow several
            // 100 ms polls to observe each rewind before the next rename.
            written.length = 0;
            setTime(file, now - 200);
            setTime(directory, now - 200);
            await delay(700);
            await project.expectOutcome(1, 0);
            replace('both move forward', now - 100);
            await project.waitForBundles(4);
            await project.expectOutcome(2, 0);

            written.length = 0;
            setTime(directory, now - 300);
            await delay(700);
            await project.expectOutcome(2, 0);
            // This rename advances the directory's mtime but moves the file's backwards.
            replace('only the directory moves forward', now - 200);
            await project.waitForBundles(5);
            await project.expectOutcome(3, 0);
            assert.deepEqual(completions, [['cjs', 'es'], ['cjs', 'es'], ['es']]);
        });
    }

    const requireFromVite = createRequire(createRequire(import.meta.url).resolve('vite/package.json'));
    const rolldownVersion = requireFromVite('rolldown/package.json').version;
    const since = version => rolldownVersion.localeCompare(version, 'en', { numeric: true }) >= 0;
    const sticky = /assets$/y;
    sticky.lastIndex = 9;
    const watchCases = [
        { name: 'an excluded directory', exclude: directory => directory },
        { name: 'an excluded directory with a trailing slash', directorySuffix: '/', exclude: directory => directory },
        { name: 'an excluded directory with literal parentheses', folder: '(assets)', exclude: () => '**/(assets)' },
        {
            name: 'a parenthesized directory after a globstar alternative', folder: '(assets)',
            exclude: directory => path.dirname(directory) + '/{**,b}/(assets)',
            rebuilt: since('1.2.12') ? ['cjs'] : ['cjs', 'es'],
        },
        { name: 'a parenthesized glob that leaves the plain directory watched', exclude: () => '**/(assets)', rebuilt: ['cjs', 'es'] },
        { name: 'a frozen regular expression', exclude: () => Object.freeze(/assets$/) },
        {
            name: 'a frozen sticky regular expression', exclude: () => Object.freeze(sticky),
            rebuilt: since('1.3.1') ? ['cjs', 'es'] : ['cjs'],
        },
        {
            name: 'an excluded path with a segment wildcard followed by a globstar',
            folder: 'src/package1/nested/(assets)', exclude: () => '**/src/package**/**/(assets)',
            external: [new RegExp('^' + String.fromCharCode(0)), 'external-runtime'],
        },
        {
            name: 'an include glob with an empty directory alternative', folder: 'src/(assets)',
            include: ['**/main.js', '**/manifest.txt', '**/src/{generated/,}**/(assets)'],
        },
        { name: 'a frozen word-class regexp on a Unicode directory (ESM entry)', folder: '资源', exclude: () => Object.freeze(/\/\w+$/), progress: esmProgress },
        { name: 'a symlinked directory and its real child file', alias: 'direct', rebuilt: ['cjs', 'es'], exclude: () => '**/unused/**' },
        {
            name: 'a nested directory symlink pointing outside the watched tree', alias: 'nested',
            formats: ['cjs', 'es'], rebuilt: since('1.2.10') ? ['cjs', 'es'] : ['cjs'], exclude: () => '**/unused/**',
        },
        { name: 'an input created after its registration build', generated: 'after build' },
        { name: 'an input created in writeBundle after generateBundle registration', generated: 'writeBundle', rebuilt: ['cjs', 'es'] },
    ];
    // The legacy poller watches the directory's own timestamp even when its child is excluded.
    if (version === '8.0.0') watchCases.push({
        name: 'an excluded file', exclude: () => '**/assets/manifest.txt', rebuilt: ['es'],
    });
    for (const { name, folder = 'assets', directorySuffix = '', include, exclude, external, formats = ['es', 'cjs'], rebuilt = ['cjs'], generated, alias, progress } of watchCases) {
        test(`watch reports the same outputs as Vite for ${name}`, async t => {
            const nativeRounds = [];
            // An alias in the system temp path would introduce an extra symlink into the fixture.
            const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'progress-watch-'));
            for (const withProgress of [false, true]) {
                const written = [];
                const callbacks = [];
                const requests = [];
                // Rolldown can emit paths in region comments. Reuse the native
                // project location with a fresh filesystem for a byte-for-byte comparison.
                if (withProgress) fs.mkdirSync(root);
                const project = createFixture(t, 'info', () => { callbacks.push([...written].sort()); }, root);
                const directory = path.join(project.root, folder) + directorySuffix;
                const watchedDirectory = alias ? path.join(root, 'alias') : directory;
                const manifest = path.join(folder, 'manifest.txt');
                const file = path.join(project.root, manifest);
                const marker = path.join(project.root, 'marker.txt');
                const filter = exclude?.(directory);
                const lastIndex = filter instanceof RegExp ? filter.lastIndex : undefined;
                let rejectCjs = false;
                let registerCjs = !generated;
                fs.mkdirSync(directory, { recursive: true });
                if (alias) {
                    if (alias === 'nested') fs.mkdirSync(watchedDirectory);
                    const link = alias === 'nested' ? path.join(watchedDirectory, 'nested') : watchedDirectory;
                    fs.symlinkSync(directory, link, process.platform === 'win32' ? 'junction' : 'dir');
                }
                if (generated) project.edit('initial', 'marker.txt');
                else project.edit('initial', manifest);
                fs.utimesSync(directory, 1, 1);
                project.edit("export { value } from 'external-runtime'");
                project.edit('export const value = 2', 'extra.js');
                await project.start({
                    withProgress, progress, formats, bundlerWatch: { include, exclude: filter },
                    external: external ?? ((id, importer) => {
                        requests.push(JSON.stringify(['external', id, importer]));
                        return id === 'external-runtime';
                    }),
                    plugins: [{
                        name: 'application-resolver', enforce: 'pre',
                        resolveId: { order: 'pre', handler(id, importer) {
                            requests.push(JSON.stringify(['resolveId', id, importer]));
                        } },
                    }],
                    outputPlugins: [{
                        name: 'watch-format-inputs',
                        generateBundle({ format }) {
                            if (format === 'es') this.addWatchFile(generated ? file : watchedDirectory);
                            else {
                                if (generated) this.addWatchFile(marker);
                                if (registerCjs) this.addWatchFile(file);
                            }
                            if (rejectCjs && format === 'cjs') throw new Error('invalid CJS output');
                            this.emitFile({
                                type: 'asset', fileName: format + '-manifest.txt',
                                source: (format === 'es' || registerCjs) && fs.existsSync(file) ? fs.readFileSync(file) : 'pending',
                            });
                        },
                        writeBundle({ format }) {
                            if (generated === 'writeBundle' && format === 'es' && !fs.existsSync(file)) {
                                project.edit('initial', manifest);
                            }
                            written.push(format);
                        },
                    }],
                });
                let bundles = 0;
                let successes = 0;
                let failures = 0;
                const finish = async (formats, failed = false) => {
                    bundles += formats.length + Number(failed);
                    if (failed) failures++;
                    else successes++;
                    await project.waitForBundles(bundles);
                    assert.deepEqual([...written].sort(), formats);
                    assert.equal(project.errors.length, failures);
                    const dist = path.join(project.root, 'dist');
                    const artifacts = Object.fromEntries(fs.readdirSync(dist).map(id => [id, fs.readFileSync(path.join(dist, id))]));
                    // Resolver and external callbacks may interleave across formats.
                    // The user should see exactly the requests from the native build.
                    const snapshot = { written: [...written].sort(), artifacts, requests: requests.splice(0).sort() };
                    if (withProgress) {
                        const reference = nativeRounds[successes + failures - 1];
                        assert.deepEqual(snapshot, reference);
                        await project.expectOutcome(successes, failures);
                        if (!failed) assert.deepEqual(callbacks.at(-1), reference.written);
                    } else nativeRounds.push(snapshot);
                    if (filter instanceof RegExp) assert.equal(filter.lastIndex, lastIndex);
                    written.length = 0;
                };

                await finish(['cjs', 'es']);
                const cache = withProgress && project.cacheFile();
                if (generated) {
                    // Only CJS rebuilds when the marker changes and can now subscribe to the new file.
                    if (generated === 'after build') project.edit('initial', manifest);
                    registerCjs = true;
                    project.edit('register', 'marker.txt');
                    await finish(['cjs']);
                }
                if (cache) fs.utimesSync(cache, 1, 1);
                if (alias === 'nested') {
                    // A write through the real path leaves the watched tree's own mtime unchanged.
                    const nextSecond = Math.floor(fs.statSync(file).mtimeMs / 1000) + 1;
                    fs.writeFileSync(file, 'in place');
                    fs.utimesSync(file, nextSecond, nextSecond);
                } else project.edit('replacement', manifest);
                await finish(rebuilt);
                if (cache) assert.ok(fs.statSync(cache).mtimeMs > 1000);

                // Exercise both spellings of the same dependency through the real
                // path on failure and recovery too. Legacy pollers compare seconds.
                const editSharedInput = value => {
                    if (!alias) return project.edit(value);
                    const nextSecond = Math.floor(fs.statSync(directory).mtimeMs / 1000) + 1;
                    project.edit(value, manifest);
                    if (!since('1.2.10')) fs.utimesSync(directory, nextSecond, nextSecond);
                };
                // A failed round must preserve even the cache timestamp.
                const counts = cache && fs.readFileSync(cache);
                if (cache) fs.utimesSync(cache, 1, 1);
                const recoveryFormats = alias ? rebuilt : ['cjs', 'es'];
                rejectCjs = true;
                editSharedInput("export { value } from './extra.js'");
                await finish(recoveryFormats.filter(format => format !== 'cjs'), true);
                assert.match(project.errors[0].message, /invalid CJS output/);
                if (cache) {
                    assert.deepEqual(fs.readFileSync(cache), counts);
                    assert.equal(fs.statSync(cache).mtimeMs, 1000);
                }

                rejectCjs = false;
                editSharedInput('export const value = 3');
                await finish(recoveryFormats);
                if (cache) assert.ok(fs.statSync(cache).mtimeMs > 1000);
                await project.close();
            }
        });
    }

    test('watch distinguishes in-place edits from atomic replacement of hard links', async t => {
        for (const withProgress of [false, true]) {
            const written = [];
            const completions = [];
            const project = createFixture(t, 'info', () => { completions.push([...written].sort()); });
            const es = path.join(project.root, 'es.txt');
            const cjs = path.join(project.root, 'cjs.txt');
            fs.writeFileSync(es, 'initial');
            fs.linkSync(es, cjs);
            fs.utimesSync(es, 1, 1);
            project.edit('export const value = 1');
            await project.start({
                withProgress, formats: ['es', 'cjs'],
                outputPlugins: [{
                    name: 'watch-hard-links',
                    generateBundle({ format }) {
                        const input = format === 'es' ? es : cjs;
                        this.addWatchFile(input);
                        this.emitFile({ type: 'asset', fileName: format + '.txt', source: fs.readFileSync(input) });
                    },
                    writeBundle({ format }) { written.push(format); },
                }],
            });
            const asset = format => fs.readFileSync(path.join(project.root, 'dist', format + '.txt'), 'utf8');
            let bundles = 0;
            let successes = 0;
            const finish = async (formats, esText, cjsText) => {
                bundles += formats.length;
                successes++;
                await project.waitForBundles(bundles);
                assert.deepEqual([...written].sort(), formats);
                assert.deepEqual([asset('es'), asset('cjs')], [esText, cjsText]);
                if (withProgress) {
                    await project.expectOutcome(successes, 0);
                    assert.deepEqual(completions.at(-1), formats);
                }
                written.length = 0;
            };
            await finish(['cjs', 'es'], 'initial', 'initial');
            fs.writeFileSync(cjs, 'in place');
            fs.utimesSync(cjs, 2, 2);
            await finish(['cjs', 'es'], 'in place', 'in place');
            project.edit('replacement', 'cjs.txt');
            await finish(['cjs'], 'in place', 'replacement');
            await project.close();
        }
    });

    for (const failure of ['disk write', 'writeBundle']) {
        test(`watch keeps a new dependency from an output that failed during ${failure}`, async t => {
            const writes = [];
            const completions = [];
            const project = createFixture(t, 'info', () => { completions.push([...writes].sort()); });
            const dependency = path.join(project.root, 'manifest.txt');
            const output = path.join(project.root, 'dist', 'library.cjs');
            let register = false;
            let rejectCjs = false;
            project.edit('initial', 'manifest.txt');
            project.edit('export const value = 1');
            await project.start({
                formats: ['es', 'cjs'], bundlerWatch: { exclude: /\.bak$/ },
                outputPlugins: [{
                    name: 'register-during-failed-output',
                    generateBundle() {
                        if (register && failure === 'disk write') this.addWatchFile(dependency);
                    },
                    writeBundle({ format }) {
                        writes.push(format);
                        if (register && failure === 'writeBundle') {
                            this.addWatchFile(dependency);
                            if (rejectCjs && format === 'cjs') throw new Error('CJS writeBundle failed');
                        }
                    },
                }],
            });
            await project.waitForBundles(2);
            await project.expectOutcome(1, 0);
            const cache = project.cacheFile();
            const counts = fs.readFileSync(cache);
            fs.utimesSync(cache, 1, 1);

            writes.length = 0;
            register = rejectCjs = true;
            if (failure === 'disk write') {
                fs.unlinkSync(output);
                fs.mkdirSync(output);
            }
            project.edit('export const value = 2');
            await project.waitForBundles(4);
            await project.expectOutcome(1, 1);
            assert.deepEqual(writes.sort(), failure === 'disk write' ? ['es'] : ['cjs', 'es']);
            assert.match(project.errors[0].message, failure === 'disk write' ? /library\.cjs/ : /CJS writeBundle failed/);
            assert.deepEqual(fs.readFileSync(cache), counts);
            assert.equal(fs.statSync(cache).mtimeMs, 1000);

            // Both formats first subscribed during the failed round. A dependency
            // edit must now wait for both writes, even when CJS skipped writeBundle.
            if (failure === 'disk write') fs.rmdirSync(output);
            writes.length = 0;
            rejectCjs = false;
            project.edit('recovered', 'manifest.txt');
            await project.waitForBundles(6);
            await project.expectOutcome(2, 1);
            assert.deepEqual(completions, [['cjs', 'es'], ['cjs', 'es']]);
            assert.ok(fs.statSync(output).isFile());
            assert.ok(fs.statSync(cache).mtimeMs > 1000);
        });
    }

    for (const formats of [['es', 'cjs', 'umd'], ['es', 'umd', 'cjs']]) {
        test(`a batch of edits to partially shared dependencies completes once (${formats.join('+')})`, async t => {
            const written = [];
            const completions = [];
            const project = createFixture(t, 'info', () => { completions.push([...written].sort()); });
            project.edit('export const value = 1');
            project.edit('initial', 'x.txt');
            project.edit('initial', 'y.txt');
            await project.start({
                formats,
                // Batch the two edits even if the native poller notices them on consecutive polls.
                bundlerWatch: { buildDelay: 350 },
                outputPlugins: [{
                    name: 'watch-partially-shared-inputs',
                    generateBundle({ format }) {
                        if (format !== 'umd') this.addWatchFile(path.join(project.root, 'x.txt'));
                        if (format !== 'es') this.addWatchFile(path.join(project.root, 'y.txt'));
                    },
                    writeBundle({ format }) { written.push(format); },
                }],
            });
            await project.waitForBundles(3);
            await project.expectOutcome(1, 0);
            const cache = project.cacheFile();
            fs.utimesSync(cache, 1, 1);

            written.length = 0;
            project.edit('changed together', 'x.txt');
            project.edit('changed together', 'y.txt');
            await project.waitForBundles(6);
            await project.expectOutcome(2, 0);
            assert.deepEqual(completions[1], ['cjs', 'es', 'umd']);
            assert.ok(fs.statSync(cache).mtimeMs > 1000);

            for (const [i, file] of ['x.txt', 'y.txt'].entries()) {
                written.length = 0;
                project.edit('changed alone', file);
                await project.waitForBundles(8 + 2 * i);
                await project.expectOutcome(3 + i, 0);
                assert.deepEqual(completions.at(-1), file === 'x.txt' ? ['cjs', 'es'] : ['cjs', 'umd']);
            }
        });
    }

    test('repairing an initially broken shared module waits for every format', async t => {
        const written = [];
        const completions = [];
        const project = createFixture(t, 'info', () => { completions.push([...written].sort()); });
        project.edit('export const value = ;');
        await project.start({
            formats: ['es', 'cjs'],
            plugins: [{ name: 'record-writes', writeBundle({ format }) { written.push(format); } }],
        });
        await project.waitForBundles(2);
        assert.deepEqual(completions, []);
        assert.equal(project.messages.filter(line => line.startsWith('Build failed')).length, 1);
        project.edit('export const value = 1');
        await project.waitForBundles(4);
        await waitFor(() => completions.length > 0, 'the repaired shared module should complete');
        assert.deepEqual(completions, [['cjs', 'es']]);
        assert.equal(project.messages.filter(line => line.startsWith('Build successful')).length, 1);
    });

    test('multi-format watch completes edits to format-specific dependencies', async t => {
        const project = createFixture(t);
        const generated = [];
        project.edit('export const value = 1');
        for (const format of ['es', 'cjs']) project.edit('first', format + '.txt');
        project.edit('first', 'shared.txt');
        await project.start({
            formats: ['es', 'cjs'],
            outputPlugins: [{
                name: 'watch-format-dependency',
                generateBundle({ format }) {
                    this.addWatchFile(path.join(project.root, format + '.txt'));
                    this.addWatchFile(path.join(project.root, 'shared.txt'));
                    generated.push(format);
                    if (fs.readFileSync(path.join(project.root, format + '.txt'), 'utf8') === 'invalid') throw new Error('invalid format input');
                },
            }],
        });
        await project.waitForBundles(2);
        await project.expectOutcome(1, 0);
        const cache = project.cacheFile();
        for (const [index, format] of ['es', 'cjs', 'es'].entries()) {
            generated.length = 0;
            fs.utimesSync(cache, 1, 1);
            project.edit(String(index), format + '.txt');
            await project.waitForBundles(3 + index);
            await project.expectOutcome(2 + index, 0);
            assert.deepEqual(generated, [format]);
            assert.ok(fs.statSync(cache).mtimeMs > 1000);
        }
        generated.length = 0;
        project.edit('export const value = 2');
        await project.waitForBundles(7);
        await project.expectOutcome(5, 0);
        assert.deepEqual(generated.sort(), ['cjs', 'es']);
        generated.length = 0;
        project.edit('second', 'shared.txt');
        await project.waitForBundles(9);
        await project.expectOutcome(6, 0);
        assert.deepEqual(generated.sort(), ['cjs', 'es']);
        fs.utimesSync(cache, 1, 1);
        const mtime = fs.statSync(cache).mtimeMs;
        project.edit('invalid', 'es.txt');
        await project.waitForBundles(10);
        await project.expectOutcome(6, 1);
        assert.equal(fs.statSync(cache).mtimeMs, mtime);
        project.edit('repaired', 'es.txt');
        await project.waitForBundles(11);
        await project.expectOutcome(7, 1);
        assert.ok(fs.statSync(cache).mtimeMs > mtime);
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

// Only Vite 7 and 8 carry a nested watch option through when build.watch omits it.
for (const [skipWrite, expectedWrite] of [[undefined, /^[56]\./.test(version)], [false, true]]) {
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
