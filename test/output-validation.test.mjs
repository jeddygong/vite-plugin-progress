import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { build, createLogger, version } from 'vite';
import progress from 'vite-plugin-progress';

// Rollup in Vite 5–7 supports output.validate and emits CHUNK_INVALID after generateBundle.
const supportsOutputValidation = Number(version.split('.')[0]) < 8;

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-progress-validation-'));
    const cacheDir = path.join(root, 'cache');
    const countsDir = path.join(cacheDir, 'vite-plugin-progress');
    const entry = path.join(root, 'main.js');
    fs.writeFileSync(entry, 'export default 42;');
    const ci = process.env.CI;
    process.env.CI = 'false';
    t.after(() => {
        if (ci === undefined) delete process.env.CI;
        else process.env.CI = ci;
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 });
    });

    const messages = [];
    const warnings = [];
    let callbacks = 0;
    let notifyCompletion;
    const firstCompletion = new Promise(resolve => { notifyCompletion = resolve; });
    const options = {
        format: ':percent',
        renderThrottle: 0,
        stream: {
            isTTY: true,
            columns: 80,
            write(text) { messages.push(text); },
            cursorTo: () => undefined,
            clearLine: () => undefined,
        },
        callback() { callbacks++; notifyCompletion(); },
    };

    function run({
        banner = '', validationError, warningHook = 'onwarn', outputPlugins, withProgress = true, write = false, watch,
    } = {}) {
        messages.length = 0;
        warnings.length = 0;
        function receiveWarning(warning, forward) {
            if (warning.code !== 'CHUNK_INVALID') return forward(warning);
            warnings.push(warning);
            if (validationError) throw validationError;
            return forward(warning);
        }
        const plugins = withProgress ? [progress(options)] : [];
        let diagnostics = {};
        if (warningHook === 'onwarn') diagnostics = { onwarn: receiveWarning };
        if (warningHook === 'onLog') diagnostics = {
            onLog(level, warning, log) {
                return receiveWarning(warning, other => log(level, other));
            },
        };
        if (warningHook === 'plugin onLog') plugins.push({
            name: 'validate-generated-chunks',
            onLog(_level, warning) {
                return receiveWarning(warning, () => undefined);
            },
        });

        return build({
            configFile: false,
            root,
            cacheDir,
            logLevel: 'info',
            customLogger: createLogger('silent'),
            plugins,
            build: {
                write,
                watch,
                minify: false,
                target: 'esnext',
                lib: { entry, formats: ['es'], fileName: 'library' },
                rollupOptions: {
                    output: { banner, plugins: outputPlugins, ...(supportsOutputValidation && { validate: true }) },
                    ...diagnostics,
                },
            },
        });
    }

    return { root, entry, countsDir, messages, warnings, options, run, firstCompletion, callbacks: () => callbacks };
}

async function watchFirstBuild(project, withProgress, outputPlugins) {
    const watch = { chokidar: { usePolling: true, interval: 100 } };
    const watcher = await project.run({ withProgress, outputPlugins, watch, write: true });
    try {
        await new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error('Timed out waiting for the first watch build')), 15000);
            watcher.on('event', event => {
                if (event.code !== 'BUNDLE_END' && event.code !== 'ERROR') return;
                if (event.code === 'ERROR') {
                    clearTimeout(timeout);
                    reject(event.error);
                } else {
                    // Vite starts result.close() on BUNDLE_END without awaiting
                    // closeBundle or the completion callback in that hook.
                    Promise.resolve(withProgress && project.firstCompletion).then(() => {
                        clearTimeout(timeout);
                        resolve();
                    });
                }
            });
        });
    } finally {
        await watcher.close();
    }
}

test('a valid in-memory output completes without writing a bundle', async t => {
    const project = fixture(t);
    await project.run({ banner: '/* Valid banner */' });

    assert.deepEqual(project.warnings, []);
    assert.equal(project.callbacks(), 1);
    assert.equal(project.messages.filter(text => text.trim() === '100%').length, 1);
    assert.match(project.messages.join(''), /Build successful/);
    assert.equal(fs.existsSync(path.join(project.root, 'dist')), false);
});

test('write: false preserves private getters on a reusable third-party output plugin', async t => {
    const project = fixture(t);
    let calls = 0;
    class EmitAsset {
        #name = 'third-party-output-plugin';
        get name() { return this.#name; }
        generateBundle() {
            calls++;
            this.emitFile({ type: 'asset', fileName: 'notes.txt', source: 'from the output plugin' });
        }
    }
    const outputPlugins = [Object.freeze(new EmitAsset())];
    const baseline = await project.run({ outputPlugins, withProgress: false });
    const result = await project.run({ outputPlugins });
    function files(buildResult) {
        const { output } = Array.isArray(buildResult) ? buildResult[0] : buildResult;
        return output.map(file => [file.fileName, file.type === 'chunk' ? file.code : file.source]);
    }
    assert.deepEqual(files(result), files(baseline));
    assert.equal(calls, 2);
    assert.equal(project.callbacks(), 1);
    assert.match(project.messages.join(''), /Build successful/);
    assert.equal(fs.existsSync(path.join(project.root, 'dist')), false);
});

test('watch preserves private getters across multiple output hook wrappers', async t => {
    const project = fixture(t);
    const calls = [];
    class OutputPlugin {
        #name = 'class-output-plugin';
        get name() { return this.#name; }
        outputOptions(output) {
            calls.push('options');
            return output;
        }
        generateBundle() {
            calls.push('generate');
            this.emitFile({ type: 'asset', fileName: 'notes.txt', source: 'from the output plugin' });
        }
    }
    const outputPlugins = [new OutputPlugin()];
    const asset = path.join(project.root, 'dist', 'notes.txt');
    for (const withProgress of [false, true]) {
        calls.length = 0;
        await watchFirstBuild(project, withProgress, outputPlugins);
        assert.deepEqual(calls, ['options', 'generate']);
        assert.equal(fs.readFileSync(asset, 'utf8'), 'from the output plugin');
    }
});

// Some plugin factories expose hook metadata through a proxy (for example,
// Vue reactive refs). Its public value can differ from the own data descriptor.
function hookWithProxyMetadata(handler, property, stored, exposed) {
    return new Proxy({ handler, [property]: stored }, {
        get(target, key, receiver) {
            return key === property ? exposed : Reflect.get(target, key, receiver);
        },
    });
}

for (const proxied of [false, true]) {
    const metadata = proxied ? 'proxied' : 'inherited';
    test(`watch respects ${metadata} order on an object-form output hook`, async t => {
        const project = fixture(t);
        const calls = [];
        class PrepareAsset {
            #order = 'pre';
            get order() { return this.#order; }
            handler() {
                calls.push('prepare');
                this.emitFile({ type: 'asset', fileName: 'notes.txt', source: 'prepared' });
            }
        }
        const hook = proxied
            ? hookWithProxyMetadata(PrepareAsset.prototype.handler, 'order', 'post', 'pre')
            : Object.freeze(new PrepareAsset());
        const outputPlugins = [
            { name: 'consume-notes', generateBundle(_options, bundle) {
                calls.push('consume');
                assert.equal(bundle['notes.txt']?.source, 'prepared');
            } },
            { name: 'prepare-notes', generateBundle: hook },
        ];
        for (const withProgress of [false, true]) {
            calls.length = 0;
            await watchFirstBuild(project, withProgress, outputPlugins);
            assert.deepEqual(calls, ['prepare', 'consume']);
            assert.equal(fs.readFileSync(path.join(project.root, 'dist/notes.txt'), 'utf8'), 'prepared');
            assert.equal(project.callbacks(), Number(withProgress));
        }
    });

    // Vite 7 uses Rollup with native hook filter support. Supplying the
    // transform through options makes Rollup read its metadata directly.
    if (!version.startsWith('7.')) continue;
    test(`a bundled transform retains its ${metadata} module filter and output`, async t => {
        const project = fixture(t);
        const content = path.join(project.root, 'content.js');
        fs.writeFileSync(project.entry, "export { default } from './content.js';");
        fs.writeFileSync(content, "export default 'unprocessed-content';");
        const calls = [];
        const filter = { id: /content\.js$/ };
        class TransformContent {
            #filter = filter;
            get filter() { return this.#filter; }
            handler(code, id) {
                calls.push(id);
                return code.replace('unprocessed-content', 'compiled-content');
            }
        }
        const hook = proxied
            ? hookWithProxyMetadata(TransformContent.prototype.handler, 'filter', { id: /unrelated\.js$/ }, filter)
            : Object.freeze(new TransformContent());
        const transform = { name: 'content-only', transform: hook };
        const supplyTransform = { name: 'supply-transform', options(input) {
            return { ...input, plugins: [...input.plugins, transform] };
        } };
        const artifacts = [];
        for (const withProgress of [false, true]) {
            calls.length = 0;
            const result = await build({
                root: project.root, configFile: false, logLevel: 'silent',
                plugins: withProgress ? [progress(project.options), supplyTransform] : [supplyTransform],
                build: { write: false, lib: { entry: project.entry, formats: ['es'], fileName: 'library' } },
            });
            const { output } = Array.isArray(result) ? result[0] : result;
            artifacts.push(output.map(chunk => [chunk.fileName, chunk.code]));
            assert.match(output[0].code, /compiled-content/);
            assert.deepEqual(calls.map(id => path.basename(id)), ['content.js']);
            assert.equal(project.callbacks(), Number(withProgress));
        }
        assert.deepEqual(artifacts[1], artifacts[0]);
    });
}

if (supportsOutputValidation) {
    test('a strict warning while loading the second output plugin cannot complete a disk build', async t => {
        const project = fixture(t);
        const error = new Error('input hook in an output plugin');
        const written = [];
        await assert.rejects(build({
            root: project.root,
            configFile: false,
            cacheDir: path.dirname(project.countsDir),
            customLogger: createLogger('silent'),
            plugins: [progress(project.options), {
                name: 'record-outputs',
                writeBundle({ format }) { written.push(format); },
            }],
            build: {
                lib: { entry: project.entry, fileName: 'library' },
                rollupOptions: {
                    output: [
                        { format: 'es' },
                        { format: 'cjs', plugins: [{ name: 'input-only-hook', buildStart: () => undefined }] },
                    ],
                    onwarn(warning, forward) {
                        if (warning.code === 'INPUT_HOOK_IN_OUTPUT_PLUGIN') throw error;
                        forward(warning);
                    },
                },
            },
        }), reason => reason === error);
        assert.deepEqual(written, ['es']);
        assert.equal(project.callbacks(), 0);
        assert.doesNotMatch(project.messages.join(''), /100%|Build successful/);
        assert.equal(project.messages.filter(line => line.includes('Build failed')).length, 1);
        assert.equal(fs.existsSync(project.countsDir), false);
    });

    for (const warningHook of ['onwarn', 'onLog', 'plugin onLog']) {
        test(`an in-memory output validation error thrown by ${warningHook} preserves the previous successful build`, async t => {
            const project = fixture(t);
            await project.run();
            assert.equal(project.callbacks(), 1);
            const [cacheFile] = fs.readdirSync(project.countsDir);
            const cache = path.join(project.countsDir, cacheFile);
            const previousCache = fs.readFileSync(cache, 'utf-8');
            fs.utimesSync(cache, new Date(0), new Date(0));
            const previousMtime = fs.statSync(cache).mtimeMs;

            fs.writeFileSync(path.join(project.root, 'other.js'), 'export const answer = 43;');
            fs.writeFileSync(project.entry, "export { answer as default } from './other.js';");
            const validationError = new Error('output validation rejected the generated chunk');
            await assert.rejects(project.run({ banner: 'const invalid = ;', validationError, warningHook }), error => {
                assert.equal(error, validationError);
                return true;
            });

            assert.equal(project.warnings.length, 1);
            const output = project.messages.join('');
            assert.doesNotMatch(output, /100%|Build successful/);
            assert.equal(project.messages.filter(text => text.includes('Build failed')).length, 1);
            assert.equal(project.callbacks(), 1);
            assert.equal(fs.readFileSync(cache, 'utf-8'), previousCache);
            assert.equal(fs.statSync(cache).mtimeMs, previousMtime);
        });

        test(`an in-memory output validation warning forwarded by ${warningHook} still allows success`, async t => {
            const project = fixture(t);
            await project.run({ banner: 'const invalid = ;', warningHook });

            assert.equal(project.warnings.length, 1);
            assert.equal(project.warnings[0].code, 'CHUNK_INVALID');
            assert.equal(project.callbacks(), 1);
            assert.equal(project.messages.filter(text => text.trim() === '100%').length, 1);
            assert.match(project.messages.join(''), /Build successful/);
            assert.equal(fs.readdirSync(project.countsDir).length, 1);
        });
    }
}
