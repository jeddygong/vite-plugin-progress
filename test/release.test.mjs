import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { release } from '../scripts/release.mjs';

const registry = 'https://registry.npmjs.org/';

// Every command, including read-only Git and npm queries, is simulated.
function fixture(t, overrides = {}) {
    const state = {
        branch: 'main', head: 'base', remote: 'base', version: '0.1.0', current: '0.0.7',
        versions: ['0.0.7'], user: 'owner', access: 'read-write', ...overrides,
    };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'progress-release-test-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, 'dist'));
    for (const file of ['README.md', 'README.zh-CN.md', 'LICENSE']) fs.writeFileSync(path.join(root, file), '');
    const writeManifest = (dir, version) => fs.writeFileSync(path.join(dir, 'package.json'),
        JSON.stringify({ name: 'vite-plugin-progress', version }));
    writeManifest(root, state.current);

    const events = [];
    const tag = `v${state.version}`;
    const branchRef = `refs/heads/${state.branch}`;
    const tagRef = `refs/tags/${tag}`;
    let archive;
    function record(event) {
        events.push(event);
        if (state.fail === event) throw new Error(`Failed ${event}`);
        return '';
    }
    function run(cmd, args, options) {
        const [action, flag] = args;
        if (cmd === 'pnpm') {
            assert.equal(options.env?.npm_config_dry_run, undefined);
            assert.equal(options.env?.NPM_CONFIG_DRY_RUN, undefined);
            return record(flag);
        }
        if (cmd === process.execPath) {
            assert.deepEqual(args, ['test/compat.mjs', '--tarball', archive]);
            return record('compat');
        }
        if (cmd === 'npm') {
            assert.deepEqual(args.slice(-2), ['--registry', registry]);
            record(action);
            if (action === 'view') return JSON.stringify(state.versions);
            if (action === 'whoami') return JSON.stringify(state.user);
            if (action === 'access') {
                assert.deepEqual(args.slice(1, 4), ['list', 'collaborators', 'vite-plugin-progress']);
                return JSON.stringify({ owner: state.access });
            }
            assert.deepEqual(args, ['publish', archive, '--ignore-scripts', '--tag',
                state.version.includes('-') ? 'next' : 'latest', '--registry', registry]);
            return;
        }
        assert.equal(cmd, 'git');
        switch (action) {
            case 'status': return state.dirty ? ' M README.md' : '';
            case 'rev-parse': return state.head;
            case 'symbolic-ref': return state.branch;
            case 'remote': return args.includes('--push') && state.otherPush ? 'different' : 'project:repo';
            case 'ls-remote':
                assert.deepEqual(args.slice(1), ['--refs', 'origin', branchRef, tagRef]);
                return [state.remote && `${state.remote}\t${branchRef}`, state.remoteTag && `hash\t${tagRef}`].filter(Boolean).join('\n');
            case 'show':
                if (flag === 'base:package.json') {
                    return JSON.stringify({ name: 'vite-plugin-progress', version: '0.0.7', ...state.original });
                }
                return state.subject ?? `base release ${tag}`;
            case 'diff': return state.files ?? 'package.json';
            case 'commit':
                assert.deepEqual(args.slice(1), ['-m', `release ${tag}`, '--', 'package.json']);
                state.head = 'candidate';
                return record('commit');
            case 'tag':
                if (flag === '--list') return state.localTag ? tag : '';
                assert.deepEqual(args.slice(1), ['-a', tag, state.head, '-m', `release ${tag}`]);
                return record('tag');
            case 'push': {
                const dry = args.includes('--dry-run');
                assert.equal(args.includes('--no-verify'), dry);
                assert.deepEqual(args.slice(-5), ['--atomic', '--no-follow-tags', 'origin',
                    `${state.head}:${branchRef}`, dry ? `${state.head}:${tagRef}` : tagRef]);
                return record(dry ? 'probe' : 'push');
            }
            default: assert.fail(`Unexpected Git command ${action}`);
        }
    }
    const tools = {
        root, run,
        bump({ cwd }) {
            assert.notEqual(cwd, root);
            writeManifest(cwd, state.version);
            return { oldVersion: state.current, newVersion: state.version };
        },
        packArchive(dir) {
            archive = path.join(dir, 'candidate.tgz');
            return archive;
        },
    };
    return { events, start: (args = [], env = {}) => release(args, tools, env) };
}

test('dry run only invokes local checks', async t => {
    const { start, events } = fixture(t);
    await start(['--dry-run']);
    await start([], { npm_config_dry_run: 'true' });
    await start([], { NPM_CONFIG_DRY_RUN: 'true' });
    await assert.rejects(start(['--unknown']), /Usage/);
    assert.deepEqual(events, ['release:check', 'release:check', 'release:check']);
});

test('publish the tested package to the checked registry, then tag and push atomically', async t => {
    for (const options of [{}, { branch: 'develop', version: '0.1.0-rc.1' }]) {
        const { start, events } = fixture(t, options);
        await start();
        assert.deepEqual(events, ['check', 'compat', 'view', 'whoami', 'access', 'commit', 'probe', 'publish', 'tag', 'push']);
    }
});

test('reject unverified releases before committing or publishing', async t => {
    for (const [options, message] of [
        [{ dirty: true }, /Commit your changes/],
        [{ branch: 'develop' }, /from main/],
        [{ fail: 'compat' }, /Failed compat/],
        [{ fail: 'view' }, /Failed view/],
        [{ versions: {} }, /Cannot verify/],
        [{ versions: ['0.1.0'] }, /already published/],
        [{ fail: 'whoami' }, /Failed whoami/],
        [{ user: 'other' }, /read-write/],
        [{ access: 'read-only' }, /read-write/],
        [{ otherPush: true }, /origin URL/],
        [{ localTag: true }, /already exists/],
        [{ remoteTag: true }, /already exists/],
        [{ remote: '' }, /Synchronize/],
        [{ remote: 'ahead' }, /Synchronize/],
        [{ head: 'unpublished' }, /Synchronize/],
        [{ current: '0.1.0', head: 'candidate', subject: 'base other' }, /Synchronize/],
        [{ current: '0.1.0', head: 'candidate', files: 'package.json\nsrc/index.ts' }, /Synchronize/],
        [{ current: '0.1.0', head: 'candidate', original: { dependencies: { vite: '*' } } }, /Synchronize/],
    ]) {
        const { start, events } = fixture(t, options);
        await assert.rejects(start(), message);
        assert.ok(!events.some(e => ['commit', 'probe', 'publish', 'tag', 'push'].includes(e)));
    }
});

test('a failed probe or npm upload leaves only the version commit for an as-is retry', async t => {
    for (const [fail, message] of [['probe', /Failed probe/], ['publish', /reached npm/]]) {
        const { start, events } = fixture(t, { fail });
        await assert.rejects(start(), message);
        assert.equal(events.at(-1), fail);
        assert.equal(events.includes('publish'), fail === 'publish');
        assert.ok(!events.includes('tag'));
    }
    for (const head of ['candidate', 'base']) {
        const retry = fixture(t, { current: '0.1.0', head });
        await retry.start();
        assert.ok(!retry.events.includes('commit'));
        assert.deepEqual(retry.events.slice(-4), ['probe', 'publish', 'tag', 'push']);
    }
});

test('Git failure after upload points to recovery without republishing', async t => {
    for (const fail of ['tag', 'push']) {
        const { start, events } = fixture(t, { fail });
        await assert.rejects(start(), /npm already published.*candidate.*without republishing/);
        assert.equal(events.filter(e => e === 'publish').length, 1);
        assert.equal(events.at(-1), fail);
    }
});
