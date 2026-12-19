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
        fs.rmSync(root, { recursive: true, force: true });
    });

    const messages = [];
    const warnings = [];
    let callbacks = 0;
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
        callback() { callbacks++; },
    };

    function run({ banner = '', validationError, warningHook = 'onwarn', outputPlugins, withProgress = true } = {}) {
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
                write: false,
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

    return { root, entry, countsDir, messages, warnings, run, callbacks: () => callbacks };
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

if (supportsOutputValidation) {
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
