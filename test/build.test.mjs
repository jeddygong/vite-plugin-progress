import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import * as vite from 'vite';
import compression from 'vite-plugin-compression';
import progress from 'vite-plugin-progress';

const { build, createBuilder, createLogger } = vite;

function fixture(t) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-progress-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10 }));
    const cacheDir = path.join(directory, 'cache');
    const countsDir = path.join(cacheDir, 'vite-plugin-progress');
    const root = path.join(directory, 'project');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'main.js'), 'export const answer = 42');
    const messages = [];
    let callbacks = 0;
    const stream = { write(text) { messages.push(text); } };

    async function run({ write = true, beforeProgress = [], plugins = [], output, formats = ['es'], logLevel = 'info', options = {},
        sharedConfig = false, entry = 'main.js', outDir = 'dist', cwd, worker } = {}) {
        const config = {
            configFile: false,
            logLevel,
            customLogger: createLogger('silent'),
            root,
            cacheDir,
            worker,
            plugins: [...beforeProgress, progress({
                stream,
                ...options,
                callback(bar) {
                    assert.equal(bar.complete, true);
                    assert.equal(bar.curr, bar.total);
                    callbacks++;
                    return options.callback?.(bar);
                },
            }), ...plugins],
            build: {
                write,
                outDir,
                lib: { entry, formats: Array.isArray(output) ? undefined : formats, fileName: 'library' },
                rollupOptions: output ? { output, ...(cwd && { cwd }) } : undefined,
            },
        };
        if (!sharedConfig) return build(config);
        const builder = await createBuilder({
            ...config,
            build: { ...config.build, write: true },
            builder: { sharedConfigBuild: true },
            environments: { client: { build: { write } } },
        });
        return builder.build(builder.environments.client);
    }

    return { root, countsDir, messages, stream, run, callbacks: () => callbacks };
}

function terminalFixture(t, ci) {
    const previous = process.env.CI;
    process.env.CI = ci;
    t.after(() => {
        if (previous === undefined) delete process.env.CI;
        else process.env.CI = previous;
    });
    const project = fixture(t);
    Object.assign(project.stream, {
        isTTY: true,
        columns: 120,
        cursorTo() { assert.notEqual(ci, 'true'); },
        clearLine() { assert.notEqual(ci, 'true'); },
    });
    return project;
}

test('a terminal advances through phases without completing early or going backwards', async t => {
    const project = terminalFixture(t, 'false');
    const options = { format: ':percent', total: 200, renderThrottle: 0 };
    for (const formats of [['es'], ['es', 'cjs']]) {
        project.messages.length = 0;
        await project.run({ formats, options });
        const values = project.messages.filter(line => line.endsWith('%')).map(line => parseInt(line, 10));
        assert.deepEqual(values, [...values].sort((a, b) => a - b));
        for (const threshold of [5, 70, 90, 95, 99, 100]) assert.ok(values.includes(threshold));
        assert.equal(values.filter(value => value === 100).length, 1);
    }
    assert.equal(project.callbacks(), 2);
});

for (const [curr, total] of [[20, 100], [0, 1]]) {
    test(`elapsed time and rate stay valid with ${curr} initial ticks out of ${total}`, async t => {
        const project = terminalFixture(t, 'false');
        await project.run({
            plugins: [{ name: 'time-the-build', async generateBundle() {
                await new Promise(resolve => setTimeout(resolve, 120));
            } }],
            options: { curr, total, format: ':current/:total :elapsed :rate', renderThrottle: 0 },
        });
        const frames = project.messages.filter(line => line.includes('/'));
        assert.ok(frames[0].startsWith(`${curr}/${total} `));
        for (const frame of frames) assert.match(frame, /^\d+\/\d+ \d+\.\d \d+$/);
        const [count, elapsed, rate] = frames.at(-1).split(' ');
        assert.equal(count, `${total}/${total}`);
        assert.ok(Number(elapsed) >= 0.1);
        assert.ok(Number.isFinite(Number(rate)));
        assert.equal(project.callbacks(), 1);
    });
}

test('numeric bar options produce whole ticks and columns and complete exactly once', async t => {
    const project = terminalFixture(t, 'false');
    const cases = [
        { options: { width: 12.5, curr: 20.5 }, width: 12, initial: 20, total: 100 },
        { options: { width: 0.5, curr: 200 }, width: 1, initial: 99, total: 100 },
        { options: { width: 0, curr: -1, total: 10.5, renderThrottle: -1 }, width: 40, initial: 5, total: 100 },
        { options: { width: -2, curr: NaN, total: 0, renderThrottle: Infinity }, width: 40, initial: 5, total: 100 },
        { options: { width: Infinity, curr: Infinity, total: NaN, renderThrottle: NaN }, width: 40, initial: 5, total: 100 },
    ];
    for (const { options, width, initial, total } of cases) {
        project.messages.length = 0;
        await project.run({ options: {
            renderThrottle: 0,
            ...options,
            format: '[:bar] :current/:total',
            callback(bar) { assert.equal(bar.renderThrottle, options.renderThrottle === undefined ? 0 : 16); },
        } });
        const frames = project.messages.filter(line => line.startsWith('['));
        assert.ok(frames[0].endsWith(` ${initial}/${total}`));
        assert.equal(frames.at(-1), `[${'█'.repeat(width)}] ${total}/${total}`);
    }
    assert.equal(project.callbacks(), cases.length);
});

for (const columns of [24, 40, 80, 100, 120, 180]) {
    test(`the default bar fits ${columns} columns before and after caching`, async t => {
        const project = terminalFixture(t, 'false');
        project.stream.columns = columns;
        for (const warm of [false, true]) {
            project.messages.length = 0;
            await project.run({ options: { renderThrottle: 0 } });
            const frames = project.messages.map(stripVTControlCharacters).filter(line => line.includes('%'));
            assert.ok(frames.length > 1);
            for (const frame of frames) {
                assert.match(frame, /\[[█░]+\] \d+%/, `${columns} columns, warm=${warm}: ${frame}`);
                assert.ok(frame.length <= columns, frame);
            }
            const last = frames.at(-1);
            assert.match(last, /100%/);
            if (warm && columns >= 120) assert.match(last, /Transforms: \d+\/\d+ .*Chunks: \d+\/\d+/);
        }
    });
}

test('a narrow terminal keeps the user format and cached count tokens', async t => {
    const project = terminalFixture(t, 'false');
    project.stream.columns = 32;
    await project.run();
    project.messages.length = 0;
    await project.run({ options: { format: 'My build :percent :chunkCur/:chunkTotal' } });
    assert.ok(project.messages.includes('My build 100% 1/1'));
});

test('a narrow colored bar uses the visible width of expanded counters', async t => {
    const project = terminalFixture(t, 'false');
    project.stream.columns = 73;
    await project.run();
    project.messages.length = 0;
    const format = '\x1b[32m构建\x1b[39m \x1b[36m[:bar]\x1b[39m :percent | Transforms: :transformCur/:transformTotal | Chunks: :chunkCur/:chunkTotal';
    await project.run({ options: { format, renderThrottle: 0 } });
    const frames = project.messages.filter(line => line.includes('\x1b[32m构建'));
    assert.ok(frames.length > 1);
    for (const frame of frames.map(stripVTControlCharacters)) {
        const match = /^构建 \[([█░]*)\] \d+% \| Transforms: \d+\/\d+ \| Chunks: \d+\/\d+$/.exec(frame);
        assert.ok(match, frame);
        const labelColumns = frame.length - match[1].length + 2;
        assert.equal(match[1].length, Math.min(40, 73 - labelColumns - Number(process.platform === 'win32')), frame);
    }
});

test('wide fill and head characters stay whole within the requested bar width', async t => {
    const project = terminalFixture(t, 'false');
    await project.run({ options: { format: '[:bar] :percent', width: 6, complete: '🚀', head: '界' } });
    assert.ok(project.messages.includes('[🚀🚀界] 100%'));
});

test('the default format reserves bar cells when cached counters have many digits', async t => {
    const project = terminalFixture(t, 'false');
    project.stream.columns = 100;
    await project.run();
    const [cache] = fs.readdirSync(project.countsDir);
    fs.writeFileSync(path.join(project.countsDir, cache), JSON.stringify({ cacheTransformCount: 123456789012345, cacheChunkCount: 123456789012345 }));
    project.messages.length = 0;
    await project.run({ options: { renderThrottle: 0 } });
    const frames = project.messages.map(stripVTControlCharacters).filter(line => line.includes('%'));
    assert.ok(frames.length > 1);
    for (const frame of frames) {
        assert.match(frame, /\[[█░]{8,}\] \d+%/);
        assert.ok(frame.length <= project.stream.columns, frame);
    }
});

test('Vite diagnostics and compression results get their own lines beside an interactive bar', async t => {
    const project = terminalFixture(t, 'false');
    const lines = [];
    let current = '';
    let column = 0;
    Object.assign(project.stream, {
        cursorTo(position) { column = position; },
        clearLine(direction) { current = direction === 1 ? current.slice(0, column) : ''; },
        write(text) {
            for (const part of stripVTControlCharacters(text).split(/(\n)/)) {
                if (part === '\n') {
                    lines.push(current);
                    current = '';
                    column = 0;
                } else {
                    current = current.slice(0, column) + part + current.slice(column + part.length);
                    column += part.length;
                }
            }
        },
    });
    const log = message => project.stream.write(message + '\n');
    const notice = 'A build plugin warning';
    let logger;
    fs.writeFileSync(path.join(project.root, 'index.html'), '<script type="module" src="/main.js"></script>');
    fs.writeFileSync(path.join(project.root, 'main.js'), `document.title = '${'bundle'.repeat(512)}'`);
    await build({
        configFile: false, root: fs.realpathSync(project.root), cacheDir: path.dirname(project.countsDir),
        customLogger: { ...createLogger('silent'), info: log, warn: log },
        plugins: [progress({ stream: project.stream, format: 'Progress :percent', renderThrottle: 0 }), {
            name: 'log-during-build',
            configResolved(config) {
                assert.equal(config.logLevel ?? 'info', 'info');
                logger = config.logger;
            },
            buildStart() { logger.warn(notice); },
        }, compression({ threshold: 0 })],
        build: { chunkSizeWarningLimit: 1 },
    });
    assert.ok(lines.includes(notice), lines.join('\n'));
    assert.ok(lines.some(line => /^✓ built in /.test(line)), lines.join('\n'));
    assert.ok(lines.some(line => line.includes('chunks are larger than')), lines.join('\n'));
    assert.ok(lines.some(line => line.includes('compressed file successfully')), lines.join('\n'));
    const gzip = fs.readdirSync(path.join(project.root, 'dist/assets')).find(name => name.endsWith('.js.gz'));
    assert.ok(gzip);
    assert.ok(lines.some(line => line.includes(gzip) && line.includes('gzip:')), lines.join('\n'));
    for (const line of lines.filter(text => text.startsWith('Progress '))) assert.match(line, /^Progress \d+%$/);
    assert.equal(lines.filter(line => line === 'Progress 100%').length, 1);
});

function buildLibrary(project, outDir, plugins) {
    return build({
        configFile: false, root: project.root, cacheDir: path.dirname(project.countsDir),
        customLogger: createLogger('silent'), plugins,
        build: { outDir, lib: { entry: 'main.js', formats: ['es'], fileName: () => 'index.mjs' } },
    });
}

test('one progress instance isolates concurrent programmatic builds', async t => {
    const first = fixture(t);
    const second = fixture(t);
    fs.writeFileSync(path.join(second.root, 'extra.js'), 'export const value = 1');
    fs.writeFileSync(path.join(second.root, 'main.js'), "export { value } from './extra.js'");
    const bars = [];
    const plugin = progress({ stream: first.stream, callback(bar) { bars.push(bar); } });
    let started;
    let resume;
    const inFirst = new Promise(resolve => { started = resolve; });
    const otherFinished = new Promise(resolve => { resume = resolve; });
    const firstBuild = buildLibrary(first, 'first-out', [plugin, {
        name: 'hold-first-build',
        async transform(_code, id) {
            if (path.basename(id) === 'main.js') {
                started();
                await otherFinished;
            }
        },
    }]);
    try {
        await Promise.race([inFirst, firstBuild.then(() => assert.fail('first build must overlap the second'))]);
        await buildLibrary(second, 'second-out', [plugin]);
    } finally {
        resume();
        await firstBuild;
    }
    assert.equal(bars.length, 2);
    assert.notEqual(bars[0], bars[1]);
    assert.deepEqual(first.messages.map(line => line.trim()), [
        'Build successful. Please see second-out directory', 'Build successful. Please see first-out directory',
    ]);
    function cachedModules(project, outDir) {
        assert.ok(fs.existsSync(path.join(project.root, outDir, 'index.mjs')));
        const files = fs.readdirSync(project.countsDir);
        assert.equal(files.length, 1);
        return JSON.parse(fs.readFileSync(path.join(project.countsDir, files[0]), 'utf8')).cacheTransformCount;
    }
    assert.ok(cachedModules(second, 'second-out') > cachedModules(first, 'first-out'));
});

if (!createBuilder) {
    for (const kind of ['inherited', 'delegated']) {
        test(`Vite 5 preserves ${kind} progress hooks`, async t => {
            const project = fixture(t);
            let callbacks = 0;
            const base = progress({ stream: project.stream, callback() { callbacks++; } });
            const decorated = kind === 'inherited' ? Object.create(base) : {
                ...base, buildStart(...args) { return base.buildStart.apply(this, args); },
            };
            await buildLibrary(project, 'dist', [decorated]);
            assert.equal(callbacks, 1);
            assert.deepEqual(project.messages, ['Build successful. Please see dist directory\n']);
            assert.equal(fs.readdirSync(project.countsDir).length, 1);
        });
    }
}

if (createBuilder) {
    for (const mode of ['serial', 'parallel', 'parallel with SSR failure']) {
        test(`one progress instance isolates client and SSR builds in ${mode} mode`, async t => {
            const { root, countsDir, stream, messages } = fixture(t);
            fs.writeFileSync(path.join(root, 'server.js'), 'export const server = true');
            const callbacks = [];
            const plugin = progress({ stream, callback(bar) { callbacks.push(bar); } });
            const fail = mode === 'parallel with SSR failure';
            const builder = await createBuilder({
                configFile: false,
                root,
                cacheDir: path.dirname(countsDir),
                customLogger: createLogger('silent'),
                plugins: [plugin, {
                    name: 'delay-server-write',
                    async writeBundle() {
                        if (this.environment.name !== 'ssr') return;
                        await new Promise(resolve => setTimeout(resolve, 50));
                        if (fail) throw new Error('server failed');
                    },
                }],
                builder: { sharedPlugins: true, sharedConfigBuild: fail },
                environments: {
                    client: { build: { outDir: 'web', lib: { entry: 'main.js', formats: ['es'], fileName: 'app' } } },
                    ssr: { build: { outDir: 'server', ssr: 'server.js' } },
                },
            });
            const { client, ssr } = builder.environments;
            if (mode === 'serial') {
                await builder.build(client);
                await builder.build(ssr);
            } else {
                const server = builder.build(ssr);
                await Promise.all([builder.build(client), fail ? assert.rejects(server, /server failed/) : server]);
            }
            const successes = fail ? 1 : 2;
            assert.equal(callbacks.length, successes);
            assert.equal(new Set(callbacks).size, successes);
            assert.equal(fs.readdirSync(countsDir).length, successes);
            assert.deepEqual(messages.map(line => line.trim()).sort(), [
                'Build successful. Please see web directory',
                fail ? 'Build failed. Please check the error message' : 'Build successful. Please see server directory',
            ].sort());
        });
    }
}

for (const failure of ['throw', 'reject']) {
    test(`a completion callback that can ${failure} settles before reporting or caching success`, async t => {
        const project = terminalFixture(t, 'false');
        await project.run();
        const [name] = fs.readdirSync(project.countsDir);
        const cache = path.join(project.countsDir, name);
        const previous = fs.readFileSync(cache, 'utf8');
        fs.utimesSync(cache, 1, 1);
        const previousTime = fs.statSync(cache).mtimeMs;
        fs.writeFileSync(path.join(project.root, 'extra.js'), 'export const extra = 1');
        fs.writeFileSync(path.join(project.root, 'main.js'), "export { extra } from './extra.js'");
        project.messages.length = 0;
        const error = new Error('completion callback failed');
        const options = { format: ':percent', renderThrottle: 0, callback() {
            if (failure === 'throw') throw error;
            return new Promise((_resolve, reject) => setImmediate(() => reject(error)));
        } };
        await assert.rejects(project.run({ options }), reason => reason === error);
        assert.equal(project.callbacks(), 2);
        assert.doesNotMatch(project.messages.join(''), /100%|Build successful/);
        assert.equal(project.messages.filter(text => text.includes('Build failed')).length, 1);
        assert.equal(fs.readFileSync(cache, 'utf8'), previous);
        assert.equal(fs.statSync(cache).mtimeMs, previousTime);

        await project.run({ options: { ...options, async callback() {
            await new Promise(resolve => setImmediate(resolve));
            assert.equal(fs.statSync(cache).mtimeMs, previousTime);
            assert.doesNotMatch(project.messages.join(''), /100%|Build successful/);
        } } });
        assert.equal(project.callbacks(), 3);
        assert.match(project.messages.join(''), /100%.*Build successful/s);
        assert.ok(fs.statSync(cache).mtimeMs > previousTime);
    });
}

test('failed output never reaches 100% in a terminal', async t => {
    const project = terminalFixture(t, 'false');
    await assert.rejects(project.run({
        options: { renderThrottle: 0 },
        plugins: [{ name: 'fail-write', writeBundle() { throw new Error('write failed'); } }],
    }), /write failed/);
    assert.doesNotMatch(project.messages.join(''), /100%|Build successful/);
    assert.equal(project.callbacks(), 0);
});

test('CI and redirected streams receive one plain summary', async t => {
    const project = terminalFixture(t, 'true');
    await project.run();
    assert.deepEqual(project.messages, ['Build successful. Please see dist directory\n']);
    const redirected = fixture(t);
    await redirected.run({ write: false });
    assert.deepEqual(redirected.messages, ['Build successful.\n']);
});

for (const mode of ['CI', 'redirected', 'warn', 'error', 'silent', 'interactive']) {
    test(`a completion callback can interrupt the bar in ${mode} mode`, async t => {
        const project = terminalFixture(t, mode === 'CI' ? 'true' : 'false');
        if (mode === 'redirected') Object.assign(project.stream, { isTTY: false, cursorTo: undefined, clearLine: undefined });
        const logLevel = ['warn', 'error', 'silent'].includes(mode) ? mode : 'info';
        await project.run({ logLevel, options: {
            clear: true,
            callback(bar) { bar.interrupt('callback finished'); },
        } });
        assert.equal(project.callbacks(), 1);
        if (mode === 'interactive') {
            assert.ok(project.messages.includes('callback finished'));
        } else {
            assert.deepEqual(project.messages, logLevel === 'info' ? ['Build successful. Please see dist directory\n'] : []);
        }
    });
}

test('a worker and its parent build each complete once', async t => {
    const project = fixture(t);
    const workerMessages = [];
    let workerCallbacks = 0;
    fs.writeFileSync(path.join(project.root, 'worker.js'), 'self.postMessage(42);');
    fs.writeFileSync(path.join(project.root, 'main.js'), "export const worker = new Worker(new URL('./worker.js', import.meta.url));");
    await project.run({ worker: {
        plugins: () => [progress({
            stream: { write(text) { workerMessages.push(text); } },
            callback() { workerCallbacks++; },
        })],
    } });
    assert.equal(project.callbacks(), 1);
    assert.equal(workerCallbacks, 1);
    assert.deepEqual(project.messages, ['Build successful. Please see dist directory\n']);
    assert.deepEqual(workerMessages, ['Build successful.\n']);
});

test('the summary uses the actual output directory only when writing to disk', async t => {
    const project = fixture(t);
    const dir = path.join(project.root, 'artifacts');
    const output = { dir, entryFileNames: 'main.js' };
    await project.run({ output, write: false });
    assert.deepEqual(project.messages, ['Build successful.\n']);
    assert.ok(!fs.existsSync(path.join(dir, 'main.js')));

    project.messages.length = 0;
    await project.run({ output });
    assert.ok(fs.existsSync(path.join(dir, 'main.js')));
    assert.deepEqual(project.messages, [`Build successful. Please see ${dir} directory\n`]);
});

test('the summary lists each destination once across multiple formats', async t => {
    const project = fixture(t);
    const first = path.join(project.root, 'alpha');
    const second = path.join(project.root, 'beta');
    await project.run({ output: [
        { format: 'es', dir: second, entryFileNames: 'main.js' },
        { format: 'es', dir: first, entryFileNames: 'main.js' },
        { format: 'cjs', dir: second, entryFileNames: 'main.cjs' },
    ] });
    assert.ok(fs.existsSync(path.join(first, 'main.js')));
    assert.ok(fs.existsSync(path.join(second, 'main.cjs')));
    assert.deepEqual(project.messages, [`Build successful. Output written to ${first}, ${second}\n`]);
    assert.equal(project.callbacks(), 1);
});

test('the summary follows a relative file set by another outputOptions hook', async t => {
    const project = fixture(t);
    const dir = path.join(project.root, 'single');
    const file = path.join(dir, 'bundle.js');
    await project.run({ plugins: [{
        name: 'set-output-file',
        outputOptions(options) {
            return { ...options, dir: undefined, file: path.relative(process.cwd(), file) };
        },
    }] });
    assert.ok(fs.existsSync(file));
    assert.deepEqual(project.messages, [`Build successful. Please see ${dir} directory\n`]);
});

if (Number.parseInt(vite.version, 10) >= 8) {
    test('the summary resolves a relative output directory against the Rolldown cwd', async t => {
        const project = fixture(t);
        const cwd = path.join(project.root, 'custom-cwd');
        const dir = path.join(cwd, 'artifacts');
        fs.mkdirSync(cwd);
        await project.run({ cwd, output: { dir: 'artifacts', entryFileNames: 'main.js' } });
        assert.ok(fs.existsSync(path.join(dir, 'main.js')));
        assert.deepEqual(project.messages, [`Build successful. Please see ${dir} directory\n`]);
    });
}

for (const logLevel of ['warn', 'error', 'silent']) {
    test(`${logLevel} controls output without disabling callbacks or caching`, async t => {
        const project = terminalFixture(t, 'false');
        await project.run({ logLevel });
        assert.deepEqual(project.messages, []);
        assert.equal(project.callbacks(), 1);
        assert.equal(fs.readdirSync(project.countsDir).length, 1);
        fs.writeFileSync(path.join(project.root, 'main.js'), 'export const broken = ;');
        await assert.rejects(project.run({ logLevel }));
        assert.equal(project.callbacks(), 1);
        if (logLevel === 'silent') assert.deepEqual(project.messages, []);
        else assert.match(project.messages.join(''), /^Build failed/);
    });
}

test('a custom source and output directory use counts from the previous successful build', async t => {
    const project = terminalFixture(t, 'false');
    const client = path.join(project.root, 'client');
    fs.mkdirSync(client);
    fs.writeFileSync(path.join(client, 'index.js'), 'export { answer } from "../main.js"');
    const config = {
        entry: 'client/index.js',
        outDir: 'public-build',
        options: { srcDir: 'client', format: ':transformCur/:transformTotal :chunkCur/:chunkTotal :percent', renderThrottle: 0 },
    };
    await project.run(config);
    assert.match(project.messages.join(''), /\d+\/0 \d+\/0 100%/);
    assert.match(project.messages.join(''), /Please see public-build directory/);
    assert.ok(fs.readdirSync(path.join(project.root, 'public-build')).length);

    const [file] = fs.readdirSync(project.countsDir);
    const counts = JSON.parse(fs.readFileSync(path.join(project.countsDir, file), 'utf8'));
    assert.ok(counts.cacheTransformCount >= 2 && counts.cacheChunkCount > 0);
    project.messages.length = 0;
    await project.run({ ...config, options: { ...config.options, srcDir: client } });
    assert.ok(project.messages.includes(`0/${counts.cacheTransformCount} 0/${counts.cacheChunkCount} 5%`));
    assert.equal(project.callbacks(), 2);
});

test('custom root without src and a damaged cache still produce a bundle', async t => {
    const project = fixture(t);
    await project.run();
    const [name] = fs.readdirSync(project.countsDir);
    const cache = path.join(project.countsDir, name);
    const counts = fs.readFileSync(cache, 'utf8');
    assert.ok(JSON.parse(counts).cacheTransformCount > 0);
    fs.writeFileSync(cache, '{');
    await project.run();
    assert.equal(fs.readFileSync(cache, 'utf8'), counts);
    assert.ok(fs.readdirSync(path.join(project.root, 'dist')).length);
    assert.equal(project.callbacks(), 2);
});

test('an unavailable cache directory does not fail the build', async t => {
    const project = fixture(t);
    fs.mkdirSync(path.dirname(project.countsDir));
    fs.writeFileSync(project.countsDir, 'blocked');
    await project.run();
    assert.equal(project.callbacks(), 1);
    assert.equal(fs.readFileSync(project.countsDir, 'utf8'), 'blocked');
});

test('output plugins added in configResolved still complete once across formats', async t => {
    const project = fixture(t);
    const formats = [];
    const configure = {
        name: 'configure-outputs',
        configResolved({ build }) {
            const options = build.rolldownOptions ?? build.rollupOptions;
            options.output = {
                plugins: {
                    name: 'record-format',
                    generateBundle(output) { formats.push(output.format); },
                },
            };
        },
    };
    await project.run({ plugins: [configure], formats: ['es', 'cjs'] });
    assert.deepEqual(formats, ['es', 'cjs']);
    assert.equal(project.callbacks(), 1);
    assert.match(project.messages.join(''), /Build successful/);
});

test('a pre outputOptions error before the progress plugin invalidates an earlier written format', async t => {
    const project = terminalFixture(t, 'false');
    const formats = ['es', 'cjs'];
    const error = new Error('CJS output rejected');
    const written = [];
    await project.run({ formats });
    assert.equal(project.callbacks(), 1);
    const [file] = fs.readdirSync(project.countsDir);
    const cache = path.join(project.countsDir, file);
    const previous = fs.readFileSync(cache, 'utf8');
    fs.utimesSync(cache, 1, 1);
    const mtime = fs.statSync(cache).mtimeMs;
    project.messages.length = 0;

    await assert.rejects(project.run({
        formats,
        options: { format: ':percent', renderThrottle: 0 },
        beforeProgress: [{
            name: 'validate-before-progress',
            enforce: 'pre',
            outputOptions: {
                order: 'pre',
                handler(options) {
                    if (options.format === 'cjs') throw error;
                },
            },
            writeBundle(options) { written.push(options.format); },
        }],
    }), reason => reason === error);
    assert.deepEqual(written, ['es']);
    assert.doesNotMatch(project.messages.join(''), /100%|Build successful/);
    assert.equal(project.messages.filter(text => text.includes('Build failed')).length, 1);
    assert.equal(project.callbacks(), 1);
    assert.equal(fs.readFileSync(cache, 'utf8'), previous);
    assert.equal(fs.statSync(cache).mtimeMs, mtime);
});

test('outputOptions failure before the second render invalidates earlier success', async t => {
    const project = fixture(t);
    const validate = {
        name: 'validate-format',
        outputOptions(options) {
            if (options.format === 'cjs') throw new Error('invalid format');
        },
    };
    await assert.rejects(project.run({
        formats: ['es', 'cjs'],
        output: { plugins: [validate] },
    }), /invalid format/);
    assert.doesNotMatch(project.messages.join(''), /Build successful/);
    assert.equal(project.callbacks(), 0);
    assert.equal(fs.existsSync(project.countsDir), false);
});

for (const write of [true, false]) {
    test(`a later async output plugin must load before reporting success (write: ${write})`, async t => {
        const project = terminalFixture(t, 'false');
        const error = new Error('CJS output plugin failed to load');
        const completed = [];
        async function buildFormats(fail) {
            let finishLoading;
            const plugin = new Promise((resolve, reject) => {
                finishLoading = () => fail ? reject(error) : resolve({ name: 'loaded-cjs-plugin' });
            });
            // Release the pending promise when the bundler starts resolving the
            // second output's plugins, independent of filesystem or CI timing.
            const startLoading = { then(resolve) { finishLoading(); resolve(false); } };
            return project.run({
                write, options: { format: ':percent', renderThrottle: 0 },
                plugins: [{ name: 'record-output', [write ? 'writeBundle' : 'generateBundle'](output) {
                    completed.push(output.format);
                } }],
                output: [{ format: 'es' }, { format: 'cjs', plugins: [startLoading, plugin] }],
            });
        }
        await buildFormats(false);
        assert.deepEqual(completed, ['es', 'cjs']);
        assert.equal(project.callbacks(), 1);
        const cache = path.join(project.countsDir, fs.readdirSync(project.countsDir)[0]);
        const previous = fs.readFileSync(cache, 'utf8');
        fs.utimesSync(cache, 1, 1);
        const mtime = fs.statSync(cache).mtimeMs;
        project.messages.length = 0;
        completed.length = 0;
        await assert.rejects(buildFormats(true), reason => reason === error);
        assert.deepEqual(completed, ['es']);
        assert.doesNotMatch(project.messages.join(''), /100%|Build successful/);
        assert.equal(project.messages.filter(text => text.includes('Build failed')).length, 1);
        assert.equal(project.callbacks(), 1);
        assert.equal(fs.readFileSync(cache, 'utf8'), previous);
        assert.equal(fs.statSync(cache).mtimeMs, mtime);
    });
}

// Rollup rejects these assets after generateBundle. Rolldown rejects them at emitFile.
function missingSource(error) {
    return error.code === 'ASSET_SOURCE_MISSING' || /BindingEmittedAsset\.source/.test(error.message);
}

const assetCases = [{ hook: 'buildStart' }, { hook: 'transform' }, { hook: 'generateBundle' }];
if (createBuilder) assetCases.push({ hook: 'renderChunk', sharedConfig: true });
for (const { hook, sharedConfig } of assetCases) {
    const mode = sharedConfig ? 'a memory-only client environment' : 'an in-memory build';
    test(`a missing asset source in ${hook} cannot complete ${mode}`, async t => {
        const project = terminalFixture(t, 'false');
        const emit = {
            name: 'missing-source',
            [hook]: {
                order: 'post',
                handler() {
                    this.emitFile({ type: 'asset', name: 'missing.txt' });
                },
            },
        };
        await assert.rejects(project.run({
            write: false,
            sharedConfig,
            plugins: [emit],
            options: { format: ':percent', renderThrottle: 0 },
        }), missingSource);
        const log = project.messages.join('');
        assert.match(log, /Build failed/);
        assert.doesNotMatch(log, /100%|Build successful/);
        assert.equal(project.callbacks(), 0);
        assert.equal(fs.existsSync(project.countsDir), false);
    });
}

test('an asset missing its source in the last output preserves the successful cache', async t => {
    const project = fixture(t);
    await project.run({ write: false });
    const [file] = fs.readdirSync(project.countsDir);
    const cache = path.join(project.countsDir, file);
    const previous = fs.readFileSync(cache, 'utf8');
    project.messages.length = 0;
    const emit = {
        name: 'missing-output-source',
        generateBundle: {
            order: 'post',
            handler() {
                this.emitFile({ type: 'asset', name: 'missing.txt' });
            },
        },
    };
    await assert.rejects(project.run({
        write: false,
        logLevel: 'silent',
        output: [{ format: 'es' }, { format: 'cjs', plugins: [[Promise.resolve(emit)]] }],
    }), missingSource);
    assert.deepEqual(project.messages, []);
    assert.equal(project.callbacks(), 1);
    assert.equal(fs.readFileSync(cache, 'utf8'), previous);
});

function deferredAsset(omitLastSource = false) {
    const asset = { type: 'asset', name: 'late.txt' };
    let reference;
    const reserve = {
        name: 'reserve-asset',
        buildStart() {
            // Rolldown requires the source immediately.
            if (this.setAssetSource) reference = this.emitFile(asset);
        },
    };
    const fill = {
        name: 'fill-asset',
        generateBundle: {
            order: 'post',
            handler({ format }) {
                if (omitLastSource && format === 'cjs') {
                    if (!reference) this.emitFile(asset);
                    return;
                }
                if (reference) this.setAssetSource(reference, '');
                else this.emitFile({ ...asset, source: '' });
            },
        },
    };
    return { write: false, formats: ['es', 'cjs'], plugins: [reserve], output: { plugins: [fill] } };
}

test('supplying an input asset source for the first format alone cannot complete the build', async t => {
    const project = fixture(t);
    await assert.rejects(project.run(deferredAsset(true)), missingSource);
    assert.equal(project.callbacks(), 0);
    assert.doesNotMatch(project.messages.join(''), /Build successful/);
    assert.equal(fs.existsSync(project.countsDir), false);
});

test('the last output plugin can supply an empty asset source for each format', async t => {
    const project = fixture(t);
    const results = await project.run(deferredAsset());
    assert.equal(results.length, 2);
    for (const { output } of results) assert.ok(output.some(file => file.type === 'asset' && file.source === ''));
    assert.equal(project.callbacks(), 1);
    assert.deepEqual(project.messages, ['Build successful.\n']);
});

test('an asset emitted for one output does not need a source in another output', async t => {
    const project = fixture(t);
    const emit = Object.freeze({
        name: 'first-format-only',
        generateBundle() {
            const asset = { type: 'asset', name: 'first.txt' };
            if (this.setAssetSource) this.setAssetSource(this.emitFile(asset), 'first');
            else this.emitFile({ ...asset, source: 'first' });
        },
    });
    const results = await project.run({
        write: false,
        output: [{ format: 'es', plugins: [emit] }, { format: 'cjs' }],
    });
    assert.deepEqual(results.map(result => result.output.some(file => file.type === 'asset')), [true, false]);
    assert.equal(project.callbacks(), 1);
    assert.deepEqual(project.messages, ['Build successful.\n']);
});

for (const write of [true, false]) {
    const hook = write ? 'writeBundle' : 'generateBundle';
    const rejectOutput = {
        name: 'reject-output',
        [hook]: {
            order: 'post',
            async handler() {
                await Promise.resolve();
                throw new Error('output validation failed');
            },
        },
    };

    const assertOutputFailure = async (project, output) => {
        const callbacks = project.callbacks();
        project.messages.length = 0;
        await assert.rejects(project.run({
            write,
            output,
            options: { format: ':percent', renderThrottle: 0 },
        }), /output validation failed/);
        const log = project.messages.join('');
        assert.doesNotMatch(log, /100%|Build successful/);
        assert.match(log, /Build failed/);
        assert.equal(project.callbacks(), callbacks);
    };

    test(`output.plugins ${hook} failure never completes the progress bar`, async t => {
        const project = terminalFixture(t, 'false');
        await assertOutputFailure(project, { plugins: [rejectOutput] });
        assert.equal(fs.existsSync(project.countsDir), false);
    });

    test(`a later output.plugins ${hook} failure preserves the last successful cache`, async t => {
        const project = terminalFixture(t, 'false');
        const formats = [];
        const recordOutput = {
            name: 'record-output',
            [hook]: { order: 'post', handler(options) { formats.push(options.format); } },
        };
        const first = { format: 'es', plugins: [recordOutput] };
        await project.run({ write, output: first });
        assert.deepEqual(formats, ['es']);
        assert.equal(project.callbacks(), 1);
        const [file] = fs.readdirSync(project.countsDir);
        const cache = path.join(project.countsDir, file);
        const previous = fs.readFileSync(cache, 'utf8');
        await assertOutputFailure(project, [first, { format: 'cjs', plugins: [recordOutput, rejectOutput] }]);
        assert.deepEqual(formats, ['es', 'es', 'cjs']);
        assert.equal(fs.readFileSync(cache, 'utf8'), previous);
    });

    test(`multiple formats complete once with write=${write}`, async t => {
        const project = fixture(t);
        await project.run({ write, formats: ['es', 'cjs'] });
        assert.equal(project.callbacks(), 1);
        const output = project.messages.join('');
        assert.match(output, /Build successful/);
        assert.equal(output.includes('dist directory'), write);
    });
}

for (const hook of ['generateBundle', 'writeBundle', 'closeBundle']) {
    test(`${hook} failure cannot report success or populate the cache`, async t => {
        const project = fixture(t);
        const failingPlugin = {
            name: 'fail-after-progress',
            enforce: 'post',
            [hook]: {
                order: 'post',
                async handler() {
                    await Promise.resolve();
                    throw new Error('deliberate failure');
                },
            },
        };
        await assert.rejects(project.run({
            write: hook !== 'generateBundle',
            plugins: [failingPlugin],
        }), /deliberate failure/);
        assert.doesNotMatch(project.messages.join(''), /Build successful/);
        assert.equal(project.callbacks(), 0);
        assert.equal(fs.existsSync(project.countsDir), false);
    });
}
