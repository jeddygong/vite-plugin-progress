import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { versionBump } from 'bumpp';
import prompts from 'prompts';
import { release } from '../scripts/release.mjs';

const registry = 'https://registry.npmjs.org/';

// Every command, including read-only Git and npm queries, is simulated.
function fixture(t, overrides = {}, toolOverrides = {}) {
    const state = {
        branch: 'main', head: 'base', remote: 'base', version: '0.1.0', current: '0.0.7',
        versions: ['0.0.7'], tags: { latest: '0.0.7' }, user: 'owner', access: 'read-write', ...overrides,
    };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'progress-release-test-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 }));
    fs.mkdirSync(path.join(root, 'dist'));
    for (const file of ['README.md', 'README.zh-CN.md', 'CHANGELOG.md', 'LICENSE']) fs.writeFileSync(path.join(root, file), '');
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
            if (action === 'view') {
                assert.deepEqual(args.slice(1, 4), ['vite-plugin-progress', 'versions', 'dist-tags']);
                return JSON.stringify({ versions: state.versions, 'dist-tags': state.tags });
            }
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
        prompt: () => ({ confirmed: true }),
        bump({ cwd }) {
            assert.notEqual(cwd, root);
            writeManifest(cwd, state.version);
            return { oldVersion: state.current, newVersion: state.version };
        },
        packArchive(dir, cwd, ref) {
            assert.equal(cwd, dir);
            assert.equal(ref, tag);
            const changelog = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8');
            assert.equal(fs.readFileSync(path.join(dir, 'CHANGELOG.md'), 'utf8'), changelog);
            archive = path.join(dir, 'candidate.tgz');
            return archive;
        },
        ...toolOverrides,
    };
    return { root, events, start: (args = [], env = {}) => release(args, tools, env) };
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

test('reject downgrades, invalid versions and ambiguous npm version identities', async t => {
    for (const [options, message] of [
        [{ version: '0.0.8', versions: ['0.0.7', '0.1.0'], tags: { latest: '0.1.0' } }, /latest.*0\.1\.0/],
        [{ version: '0.1.0-rc.2', versions: ['0.0.7', '0.1.0-rc.10'],
            tags: { latest: '0.0.7', next: '0.1.0-rc.10' } }, /next.*0\.1\.0-rc\.10/],
        [{ current: '0.2.0', version: '0.1.0' }, /current version.*0\.2\.0/],
        [{ version: '0.1.0+build-ci' }, /canonical npm version/],
        [{ version: '0.1.0-rc.01' }, /canonical npm version/],
        [{ version: 'v0.1.0' }, /canonical npm version/],
        [{ tags: null }, /Cannot verify/],
        [{ tags: { latest: 'unavailable' } }, /Cannot verify/],
    ]) {
        const { root, start, events } = fixture(t, options);
        const manifest = path.join(root, 'package.json');
        const before = fs.readFileSync(manifest, 'utf8');
        await assert.rejects(start(), message);
        assert.equal(fs.readFileSync(manifest, 'utf8'), before);
        assert.ok(!events.some(e => ['commit', 'probe', 'publish', 'tag', 'push'].includes(e)));
    }
});

test('the real version selector requires confirmation of the exact normalized npm version', async t => {
    t.after(() => prompts.override({}));
    for (const [input, version, answer] of [
        ['v0.1.0', '0.1.0', undefined], // Submit the default choice.
        ['0.1.0+demo', '0.1.0', new Error('cancel prompt')],
        ['0.1.0+demo', '0.1.0', true],
        ['0.1.0-rc.1', '0.1.0-rc.1', true],
    ]) {
        const questions = [];
        const { root, start, events } = fixture(t, { version }, {
            bump: versionBump,
            prompt(question) {
                questions.push(question);
                return prompts(question);
            },
        });
        // Exercise bumpp's custom-version validation and normalization in the real menu.
        prompts.override({ release: 'custom', custom: input });
        prompts.inject([answer]);
        if (answer === true) {
            await start();
            assert.ok(events.includes('publish'));
        } else {
            await assert.rejects(start(), /Release cancelled/);
            assert.deepEqual(events, ['check']);
            assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version, '0.0.7');
        }
        const channel = version.includes('-') ? 'next' : 'latest';
        assert.equal(questions.length, 1);
        assert.equal(questions[0].message, `Publish vite-plugin-progress@${version} to npm with tag ${channel}?`);
        assert.equal(questions[0].initial, false);
    }
});

test('advance each dist-tag independently with numeric SemVer precedence', async t => {
    for (const options of [
        { version: '0.10.0', versions: ['0.9.0', '1.0.0-beta.1'], tags: { latest: '0.9.0', next: '1.0.0-beta.1' } },
        { branch: 'develop', version: '0.1.0-rc.10', versions: ['0.0.7', '0.1.0-rc.2'],
            tags: { latest: '0.0.7', next: '0.1.0-rc.2' } },
        { current: '0.1.0-rc.10', version: '0.1.0', versions: ['0.0.7', '0.1.0-rc.10'],
            tags: { latest: '0.0.7', next: '0.1.0-rc.10' } },
    ]) {
        const { start, events } = fixture(t, options);
        await start();
        assert.equal(events.filter(e => e === 'publish').length, 1);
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
