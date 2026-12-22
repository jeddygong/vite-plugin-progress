import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { build, createLogger } from 'vite';
import progress from 'vite-plugin-progress';

for (const [phase, hook, write] of [
    ['options', 'generateBundle', false],
    ['options', 'writeBundle', true],
    ['options', 'closeBundle', true],
    ['configResolved', 'writeBundle', true],
]) {
    test(`a failing ${hook} added by post ${phase} cannot complete the build`, async t => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-progress-late-'));
        const previousCI = process.env.CI;
        process.env.CI = 'false';
        t.after(() => {
            if (previousCI === undefined) delete process.env.CI;
            else process.env.CI = previousCI;
            fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 });
        });
        fs.writeFileSync(path.join(root, 'main.js'), 'export const answer = 42');
        const cacheDir = path.join(root, 'cache');
        const countsDir = path.join(cacheDir, 'vite-plugin-progress');
        const messages = [];
        let callbacks = 0;
        let checks = 0;

        function run(fail) {
            const guard = {
                name: 'late-output-guard',
                [hook]: {
                    order: 'post',
                    handler() {
                        checks++;
                        if (fail) throw new Error(`late ${hook} failed`);
                    },
                },
            };
            const injection = phase === 'options' ? {
                enforce: 'post',
                options: {
                    order: 'post',
                    async handler(input) {
                        await Promise.resolve();
                        return { ...input, plugins: [...input.plugins, guard] };
                    },
                },
            } : {
                configResolved: {
                    order: 'post',
                    async handler(config) {
                        await new Promise(resolve => setImmediate(resolve));
                        config.build.rollupOptions.output = { plugins: [guard] };
                    },
                },
            };
            return build({
                root,
                cacheDir,
                configFile: false,
                customLogger: createLogger('silent'),
                plugins: [progress({
                    stream: {
                        isTTY: true,
                        columns: 80,
                        cursorTo() { return true; },
                        clearLine() { return true; },
                        write(text) { messages.push(text); },
                    },
                    format: ':percent',
                    renderThrottle: 0,
                    callback() { callbacks++; },
                }), { name: 'append-output-guard', ...injection }],
                build: { write, lib: { entry: 'main.js', formats: ['es'], fileName: 'library' } },
            });
        }

        await run(false);
        assert.equal(checks, 1);
        assert.equal(callbacks, 1);
        assert.match(messages.join(''), /100%.*Build successful/s);
        const [file] = fs.readdirSync(countsDir);
        const cacheFile = path.join(countsDir, file);
        const counts = fs.readFileSync(cacheFile, 'utf8');
        // Compare the modification time as well, in case a failed build writes identical counts.
        fs.utimesSync(cacheFile, 1, 1);
        const beforeFailure = fs.statSync(cacheFile).mtimeMs;
        messages.length = 0;

        await assert.rejects(run(true), new RegExp(`late ${hook} failed`));
        assert.equal(checks, 2);
        assert.doesNotMatch(messages.join(''), /100%|Build successful/);
        assert.equal(messages.filter(text => text.includes('Build failed')).length, 1);
        assert.equal(callbacks, 1);
        assert.equal(fs.readFileSync(cacheFile, 'utf8'), counts);
        assert.equal(fs.statSync(cacheFile).mtimeMs, beforeFailure);
    });
}
