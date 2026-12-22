import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Repository-relative links follow the checkout on GitHub. In an installed
// package the examples, release guide and demo live outside the tarball.
function packageReadme(markdown, ref) {
    const repo = 'jeddygong/vite-plugin-progress';
    return markdown
        .replaceAll('](./examples/', `](https://github.com/${repo}/tree/${ref}/examples/`)
        .replaceAll('](./RELEASE.md)', `](https://github.com/${repo}/blob/${ref}/RELEASE.md)`)
        .replaceAll('](./demo.gif)', `](https://raw.githubusercontent.com/${repo}/${ref}/demo.gif)`);
}

export function pack(directory, cwd = process.cwd(), ref = 'develop') {
    const packlist = execSync('npm pack --dry-run --ignore-scripts --json', { cwd, encoding: 'utf8' });
    const files = JSON.parse(packlist)[0].files.map(file => file.path).sort();
    assert.deepEqual(files, [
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
    const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'progress-pack-'));
    try {
        for (const file of files) {
            const source = path.join(cwd, file);
            const destination = path.join(stage, file);
            if (file === 'README.md' || file === 'README.zh-CN.md') {
                fs.writeFileSync(destination, packageReadme(fs.readFileSync(source, 'utf8'), ref));
            } else {
                fs.cpSync(source, destination);
            }
        }
        const output = execSync('npm pack --ignore-scripts --json', {
            cwd: stage,
            env: { ...process.env, npm_config_pack_destination: path.resolve(directory) },
            encoding: 'utf8',
        });
        const [archive] = JSON.parse(output);
        assert.deepEqual(archive.files.map(file => file.path).sort(), files);
        return path.resolve(directory, archive.filename);
    } finally {
        fs.rmSync(stage, { recursive: true, force: true, maxRetries: 10 });
    }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const destination = path.resolve(process.argv[2]);
    fs.renameSync(pack(path.dirname(destination)), destination);
}
