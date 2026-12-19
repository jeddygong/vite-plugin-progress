import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function pack(directory, cwd = process.cwd()) {
    const output = execSync('npm pack --ignore-scripts --json', {
        cwd,
        env: { ...process.env, npm_config_pack_destination: directory },
        encoding: 'utf8',
    });
    const [{ filename, files }] = JSON.parse(output);
    assert.deepEqual(files.map(file => file.path).sort(), [
        'CHANGELOG.md',
        'LICENSE',
        'README.md',
        'README.zh-CN.md',
        'dist/index.d.mts',
        'dist/index.d.ts',
        'dist/index.js',
        'dist/index.mjs',
        'package.json',
    ], 'Check the package contents before releasing');
    return path.resolve(directory, filename);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const destination = path.resolve(process.argv[2]);
    fs.renameSync(pack(path.dirname(destination)), destination);
}
