import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { pack } from '../scripts/pack.mjs';

// Extract in Node instead of with tar: on Windows, Git's GNU tar can come first
// on the PATH and treats the drive letter of an absolute archive path as a host.
function unpack(archive, directory) {
    const data = zlib.gunzipSync(fs.readFileSync(archive));
    for (let offset = 0; offset < data.length && data[offset] !== 0;) {
        const header = data.subarray(offset, offset + 512);
        const field = (start, length) => header.toString('utf8', start, start + length).split('\0')[0];
        const name = [field(345, 155), field(0, 100)].filter(Boolean).join('/');
        // npm packs regular files only, without directory entries.
        assert.equal(field(156, 1), '0', `Unexpected tar entry type for ${name}`);
        const size = Number.parseInt(field(124, 12), 8);
        const file = path.join(directory, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, data.subarray(offset + 512, offset + 512 + size));
        offset += 512 + Math.ceil(size / 512) * 512;
    }
}

function fixture(t) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'progress-package-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10 }));
    const cwd = path.join(directory, 'project');
    fs.mkdirSync(cwd);
    for (const file of ['package.json', 'tsconfig.json', 'src', 'LICENSE', 'CHANGELOG.md', 'README.md', 'README.zh-CN.md']) {
        fs.cpSync(file, path.join(cwd, file), { recursive: true });
    }
    // Share the installed tools, but never build into the checkout's dist directory.
    fs.symlinkSync(path.resolve('node_modules'), path.join(cwd, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    fs.writeFileSync(path.join(cwd, '.npmrc'), 'cache=../npm-cache\n');
    return { cwd, directory };
}

test('the project type check rejects implicit any parameters', t => {
    const { cwd } = fixture(t);
    fs.writeFileSync(path.join(cwd, 'src', 'implicit.ts'), 'export function echo(value) { return value; }');
    assert.throws(() => execSync('npm run typecheck', { cwd, encoding: 'utf8' }), error => {
        assert.match(error.stdout, /implicit\.ts.*TS7006/);
        return true;
    });
});

test('release tarballs link both READMEs to files at the candidate tag', t => {
    const { cwd, directory } = fixture(t);
    execSync('npm run build', { cwd });
    const manifest = path.join(cwd, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    const readmes = ['README.md', 'README.zh-CN.md'];
    const original = readmes.map(name => fs.readFileSync(path.join(cwd, name), 'utf8'));
    const repository = 'https://github.com/jeddygong/vite-plugin-progress';
    for (const version of ['0.1.0', '0.2.0-rc.1']) {
        fs.writeFileSync(manifest, JSON.stringify({ ...pkg, version }));
        const tag = 'v' + version;
        const archive = pack(directory, cwd, tag);
        unpack(archive, directory);
        for (const [i, name] of readmes.entries()) {
            const packed = fs.readFileSync(path.join(directory, 'package', name), 'utf8');
            for (const example of ['vanilla', 'react', 'vue2', 'vue3']) {
                assert.ok(packed.includes(`(${repository}/tree/${tag}/examples/vite-${example})`), name + ': ' + example);
            }
            assert.ok(packed.includes(`(${repository}/blob/${tag}/RELEASE.md)`), name);
            assert.ok(packed.includes(`(https://raw.githubusercontent.com/jeddygong/vite-plugin-progress/${tag}/demo.gif)`), name);
            assert.equal(fs.readFileSync(path.join(cwd, name), 'utf8'), original[i]);
        }
    }
});

test('build removes stale output and packing rejects unexpected files', async t => {
    const { cwd, directory } = fixture(t);
    const dist = path.join(cwd, 'dist');
    fs.mkdirSync(dist);
    fs.writeFileSync(path.join(dist, 'index.js.map'), '{}');
    fs.writeFileSync(path.join(dist, 'obsolete.js'), 'old build');

    execSync('npm run build', { cwd });
    assert.deepEqual(fs.readdirSync(dist).sort(), ['index.d.mts', 'index.d.ts', 'index.js', 'index.mjs']);
    const archive = pack(directory, cwd);
    await t.test('both packed READMEs have working package links and include the changelog', () => {
        unpack(archive, directory);
        const installed = path.join(directory, 'package');
        for (const filename of ['README.md', 'README.zh-CN.md']) {
            const markdown = fs.readFileSync(path.join(installed, filename), 'utf8');
            const links = Array.from(markdown.matchAll(/\]\(([^\s)]+)\)/g), match => match[1]);
            for (const link of links) {
                if (link.startsWith('#') || /^[a-z]+:/i.test(link)) continue;
                const [file] = link.split('#');
                assert.ok(fs.existsSync(path.resolve(installed, file)), `${filename} links to missing package file ${file}`);
            }
            assert.ok(links.includes('./CHANGELOG.md'), `Missing changelog link in ${filename}`);
        }
    });

    fs.writeFileSync(path.join(dist, 'unexpected.js'), 'unexpected');
    assert.throws(() => pack(directory, cwd), { code: 'ERR_ASSERTION', message: /Check the package contents/ });
});
