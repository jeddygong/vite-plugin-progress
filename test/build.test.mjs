import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { build, createLogger } from 'vite';
import progress from 'vite-plugin-progress';

function fixture(t) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-progress-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const cacheDir = path.join(directory, 'cache');
    const countsDir = path.join(cacheDir, 'vite-plugin-progress');
    const root = path.join(directory, 'project');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'main.js'), 'export const answer = 42');
    const messages = [];
    let callbacks = 0;
    const stream = { write(text) { messages.push(text); } };

    function run({ write = true, plugins = [], formats = ['es'], logLevel = 'info', options = {},
        entry = 'main.js', outDir = 'dist' } = {}) {
        return build({
            configFile: false,
            logLevel,
            customLogger: createLogger('silent'),
            root,
            cacheDir,
            plugins: [progress({
                stream,
                ...options,
                callback(bar) {
                    assert.equal(bar.complete, true);
                    assert.equal(bar.curr, bar.total);
                    callbacks++;
                },
            }), ...plugins],
            build: {
                write,
                outDir,
                lib: { entry, formats, fileName: 'library' },
            },
        });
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

for (const write of [true, false]) {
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
