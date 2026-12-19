import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pack } from '../scripts/pack.mjs';

function fixture(t) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'progress-package-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const cwd = path.join(directory, 'project');
    fs.mkdirSync(cwd);
    for (const file of ['package.json', 'tsconfig.json', 'src', 'LICENSE', 'README.md', 'README.zh-CN.md']) {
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

test('build removes stale output and packing rejects unexpected files', t => {
    const { cwd, directory } = fixture(t);
    const dist = path.join(cwd, 'dist');
    fs.mkdirSync(dist);
    fs.writeFileSync(path.join(dist, 'index.js.map'), '{}');
    fs.writeFileSync(path.join(dist, 'obsolete.js'), 'old build');

    execSync('npm run build', { cwd });
    assert.deepEqual(fs.readdirSync(dist).sort(), ['index.d.mts', 'index.d.ts', 'index.js', 'index.mjs']);
    assert.ok(fs.statSync(pack(directory, cwd)).size > 0);

    fs.writeFileSync(path.join(dist, 'unexpected.js'), 'unexpected');
    assert.throws(() => pack(directory, cwd), { code: 'ERR_ASSERTION', message: /Check the package contents/ });
});
