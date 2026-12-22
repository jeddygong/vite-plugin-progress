import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { build, createLogger, version } from 'vite';
import progress from 'vite-plugin-progress';

const { default: cjsProgress } = createRequire(import.meta.url)('vite-plugin-progress');
const bundlerOptions = Number(version.split('.')[0]) >= 8 ? 'rolldownOptions' : 'rollupOptions';

function reporter(createProgress = progress, format = ':percent') {
    const messages = [];
    let callbacks = 0;
    return {
        messages,
        callbacks: () => callbacks,
        plugin: () => createProgress({
            format,
            renderThrottle: 0,
            stream: {
                isTTY: true,
                columns: 80,
                cursorTo: () => undefined,
                clearLine: () => undefined,
                write(text) { messages.push(text); },
            },
            callback() { callbacks++; },
        }),
    };
}

function cacheSnapshot(directory) {
    return fs.readdirSync(directory).sort().map(name => {
        const file = path.join(directory, name);
        return [name, fs.readFileSync(file, 'utf8'), fs.statSync(file).mtimeMs];
    });
}

test('successful sibling workers preserve the last successful parent cache when the parent fails', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'progress-worker-counts-'));
    const previousCI = process.env.CI;
    process.env.CI = 'false';
    t.after(() => {
        if (previousCI === undefined) delete process.env.CI;
        else process.env.CI = previousCI;
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 });
    });
    const cacheDir = path.join(root, 'cache');
    const countsDir = path.join(cacheDir, 'vite-plugin-progress');
    for (const key of ['a', 'b']) {
        fs.writeFileSync(path.join(root, `launch-${key}.js`),
            `export const ${key} = new Worker(new URL('./${key}.js', import.meta.url));`);
    }
    fs.writeFileSync(path.join(root, 'a.js'), "self.postMessage('ready');");
    fs.writeFileSync(path.join(root, 'b.js'), "import { data } from './data.js'; self.postMessage(data);");
    fs.writeFileSync(path.join(root, 'data.js'), "export const data = 'ready';");
    fs.writeFileSync(path.join(root, 'main.js'), "export * from './launch-a.js'; export * from './launch-b.js';");
    const legacy = path.join(root, 'node_modules', '.progress');
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, 'index.json'), '{"cacheTransformCount":99,"cacheChunkCount":1}');
    const parent = reporter(progress, 'previous=:transformTotal :percent');
    const child = reporter(progress, 'previous=:transformTotal :percent');
    const config = {
        root, cacheDir, configFile: false, customLogger: createLogger('silent'),
        build: { lib: { entry: 'main.js', formats: ['es'], fileName: 'main' } },
    };
    await build({ ...config, plugins: [parent.plugin()] });
    assert.ok(parent.messages.includes('previous=99 5%'));
    const [parentName] = fs.readdirSync(countsDir);
    const parentFile = path.join(countsDir, parentName);
    fs.utimesSync(parentFile, 1, 1);
    const [previous] = cacheSnapshot(countsDir);

    const worker = { plugins: () => [child.plugin()] };
    await assert.rejects(build({ ...config, worker, plugins: [parent.plugin(), {
        name: 'reject-parent-output',
        writeBundle() { throw new Error('parent output rejected'); },
    }] }), /parent output rejected/);
    assert.equal(parent.callbacks(), 1);
    assert.equal(child.callbacks(), 2);
    assert.equal(child.messages.filter(frame => frame === 'previous=0 5%').length, 2);
    const caches = cacheSnapshot(countsDir);
    assert.deepEqual(caches.find(([name]) => name === parentName), previous);
    assert.equal(caches.length, 3);
    const workerCounts = caches.filter(([name]) => name !== parentName)
        .map(([, content]) => JSON.parse(content).cacheTransformCount).sort((a, b) => a - b);
    assert.ok(workerCounts[0] > 0 && workerCounts[0] < workerCounts[1]);

    child.messages.length = 0;
    await build({ ...config, worker, plugins: [parent.plugin()] });
    assert.equal(parent.callbacks(), 2);
    assert.equal(child.callbacks(), 4);
    const estimates = child.messages.map(frame => /^previous=(\d+) 5%$/.exec(frame)).filter(Boolean);
    assert.deepEqual(estimates.map(match => Number(match[1])).sort((a, b) => a - b), workerCounts);
    assert.deepEqual(fs.readdirSync(countsDir).sort(), caches.map(([name]) => name));
});

for (const [placement, hook, emitAsset] of [
    ['output.plugins', 'generateBundle'],
    ['post options', 'generateBundle'],
    ['post options', 'closeBundle'],
    ['worker.plugins', 'buildStart', true],
    ['output.plugins', 'generateBundle', true],
]) {
    const failure = emitAsset ? 'a missing worker asset source' : 'a worker hook error';
    test(`${failure} in ${hook} via ${placement} preserves both build results`, async t => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'progress-worker-'));
        const previousCI = process.env.CI;
        process.env.CI = 'false';
        t.after(() => {
            if (previousCI === undefined) delete process.env.CI;
            else process.env.CI = previousCI;
            fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 });
        });
        fs.writeFileSync(path.join(root, 'main.js'), "export const worker = new Worker(new URL('./worker.js', import.meta.url));");
        fs.writeFileSync(path.join(root, 'worker.js'), 'self.postMessage(42);');
        const cacheDir = path.join(root, 'cache');
        const countsDir = path.join(cacheDir, 'vite-plugin-progress');
        const parent = reporter(cjsProgress);
        const child = reporter();
        let calls = 0;

        function run(fail) {
            // Rollup permits the source to arrive in a later output plugin.
            // Rolldown requires it when the asset is emitted.
            const deferSource = emitAsset && hook === 'buildStart' && bundlerOptions === 'rollupOptions';
            let reference;
            const guard = {
                name: 'worker-output-guard',
                [hook]: {
                    order: 'post',
                    ...(hook === 'closeBundle' && { sequential: true }),
                    handler() {
                        calls++;
                        if (emitAsset) {
                            const asset = { type: 'asset', name: 'worker.txt' };
                            if (!fail && !deferSource) asset.source = 'valid';
                            reference = this.emitFile(asset);
                        } else if (fail) {
                            throw new Error(`worker ${hook} failed`);
                        }
                    },
                },
            };
            const worker = { plugins: () => [child.plugin()] };
            if (placement === 'output.plugins') {
                class OutputGuard {
                    #name = 'worker-output-guard';
                    get name() { return this.#name; }
                    generateBundle = guard.generateBundle;
                }
                worker[bundlerOptions] = { output: { plugins: [Object.freeze(new OutputGuard())] } };
            } else if (placement === 'post options') {
                worker.plugins = () => [{ ...child.plugin() }, {
                    name: 'append-worker-guard',
                    enforce: 'post',
                    options: {
                        order: 'post',
                        handler(input) { return { ...input, plugins: [...input.plugins, guard] }; },
                    },
                }];
            } else {
                worker.plugins = () => [child.plugin(), guard];
                if (deferSource && !fail) {
                    worker[bundlerOptions] = { output: { plugins: [{
                        name: 'supply-worker-asset-source',
                        generateBundle: {
                            order: 'post',
                            handler() { this.setAssetSource(reference, 'valid'); },
                        },
                    }] } };
                }
            }
            return build({
                root, cacheDir, configFile: false, customLogger: createLogger('silent'),
                plugins: [parent.plugin()], worker,
                build: { lib: { entry: 'main.js', formats: ['es'], fileName: 'main' } },
            });
        }

        await run(false);
        assert.equal(calls, 1);
        for (const result of [parent, child]) {
            assert.equal(result.callbacks(), 1);
            assert.match(result.messages.join(''), /100%.*Build successful/s);
            result.messages.length = 0;
        }
        // A failed worker must not rewrite an existing cache, even with identical counts.
        for (const file of fs.readdirSync(countsDir)) fs.utimesSync(path.join(countsDir, file), 1, 1);
        const previous = cacheSnapshot(countsDir);
        assert.ok(previous.length > 0);

        const error = emitAsset ? /no asset source set|BindingEmittedAsset\.source/ : new RegExp(`worker ${hook} failed`);
        await assert.rejects(run(true), error);
        assert.equal(calls, 2);
        for (const result of [parent, child]) {
            assert.equal(result.callbacks(), 1);
            assert.doesNotMatch(result.messages.join(''), /100%|Build successful/);
            assert.equal(result.messages.filter(text => text.includes('Build failed')).length, 1);
        }
        assert.deepEqual(cacheSnapshot(countsDir), previous);
    });
}

for (const hook of ['closeBundle', 'buildStart']) {
    test(`a standalone worker reports the outcome of a dynamically added ${hook} when observable`, async t => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'progress-worker-close-'));
        t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 }));
        fs.writeFileSync(path.join(root, 'main.js'), "export const worker = new Worker(new URL('./worker.js', import.meta.url));");
        fs.writeFileSync(path.join(root, 'worker.js'), 'self.postMessage(42);');
        const standaloneVite5 = version.startsWith('5.');
        const cacheDir = path.join(root, 'cache');
        for (const fail of [false, true]) {
            const messages = [];
            let callbacks = 0;
            let ran = false;
            const guard = Object.freeze({
                name: 'late-worker-plugin',
                [hook]: Object.freeze({ order: 'post', sequential: true, async handler() {
                    await new Promise(resolve => setImmediate(resolve));
                    ran = true;
                    if (hook === 'buildStart') this.emitFile({ type: 'asset', name: 'extra.txt', ...(!fail && { source: 'valid' }) });
                    else if (fail) throw new Error('final worker close rejected');
                } }),
            });
            const result = build({
                root, cacheDir, configFile: false, customLogger: createLogger('silent'),
                build: { lib: { entry: 'main.js', formats: ['es'], fileName: 'main' } },
                worker: { plugins: () => [progress({
                    stream: { write(text) { messages.push(text.trim()); } },
                    callback() { assert.ok(ran); callbacks++; },
                }), {
                    name: 'append-final-worker-close', enforce: 'post',
                    options: { order: 'post', handler(input) { return { ...input, plugins: [...input.plugins, guard] }; } },
                }] },
            });
            if (fail) await assert.rejects(result, hook === 'closeBundle' ? /final worker close rejected/ : /no asset source set|BindingEmittedAsset\.source/);
            else await result;
            assert.ok(ran);
            assert.equal(callbacks, !standaloneVite5 && !fail ? 1 : 0);
            if (standaloneVite5) {
                assert.equal(messages.length, 1);
                assert.match(messages[0], /Worker result unconfirmed/);
                assert.equal(fs.existsSync(path.join(cacheDir, 'vite-plugin-progress')), false);
            } else {
                assert.deepEqual(messages, [fail ? 'Build failed. Please check the error message' : 'Build successful.']);
            }
        }
    });
}

test('workers sharing output plugins report their own results without a parent progress instance', { timeout: 10000 }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'progress-sibling-workers-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 }));
    fs.writeFileSync(path.join(root, 'main.js'), "export * from './launch-a.js'; export * from './launch-b.js';");
    for (const key of ['a', 'b']) {
        fs.writeFileSync(path.join(root, `launch-${key}.js`),
            `export const ${key} = new Worker(new URL('./${key}.js', import.meta.url));`);
        fs.writeFileSync(path.join(root, `${key}.js`), `self.postMessage('${key}');`);
    }

    const results = new Map();
    let firstEntry;
    let finishFirst;
    const firstCompleted = new Promise(resolve => { finishFirst = resolve; });
    const guard = {
        name: 'reject-second-worker-output',
        generateBundle: {
            order: 'post',
            async handler(_options, bundle) {
                const entry = Object.values(bundle).find(file => file.type === 'chunk' && file.isEntry).facadeModuleId;
                if (!firstEntry) {
                    firstEntry = entry;
                    return;
                }
                // The first worker can finish before the rejection aborts the parent build.
                await firstCompleted;
                throw new Error('second worker output rejected');
            },
        },
    };
    await assert.rejects(build({
        root, configFile: false, customLogger: createLogger('silent'),
        build: { lib: { entry: 'main.js', formats: ['es'], fileName: 'main' } },
        worker: {
            [bundlerOptions]: { output: { plugins: [guard] } },
            plugins() {
                const result = { messages: [], callbacks: 0 };
                let entry;
                return [{
                    name: 'identify-worker',
                    buildStart({ input }) {
                        entry = Array.isArray(input) ? input[0] : input;
                        results.set(entry, result);
                    },
                }, progress({
                    stream: { write(text) { result.messages.push(text.trim()); } },
                    callback() {
                        result.callbacks++;
                        if (entry === firstEntry) finishFirst();
                    },
                })];
            },
        },
    }), /second worker output rejected/);

    assert.equal(results.size, 2);
    for (const [entry, result] of results) {
        if (entry === firstEntry) {
            assert.equal(result.callbacks, 1);
            assert.deepEqual(result.messages, ['Build successful.']);
        } else {
            assert.equal(result.callbacks, 0);
            assert.deepEqual(result.messages, ['Build failed. Please check the error message']);
        }
    }
});
