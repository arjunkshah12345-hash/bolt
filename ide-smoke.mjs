// IDE smoke test: runs editors/nvim-smoke.lua in headless Neovim against `bolt --lsp`.
import {spawnSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';

const bolt = resolve(process.env.BOLT ?? './bolt');
const dir = mkdtempSync(join(tmpdir(), 'bolt-ide-smoke-'));
try {
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'bolt.project'), 'src/util.ts\nsrc/main.ts\n');
    writeFileSync(join(dir, 'src/util.ts'), 'function helper(v: i32): i32 {\n    return v * 2;\n}\n');
    // Line 3 calls helper with two arguments: a link error only visible through bolt.project.
    const main = 'export function run(x: i32): i32 {\n    let y = x;\n    return helper(x, 1);\n}\n';
    writeFileSync(join(dir, 'src/main.ts'), main);
    const fixed = main.replace('    return helper(x, 1);', '    return helper(x)+1;');
    const expected = spawnSync(bolt, ['--fmt', '-'], {input: fixed, encoding: 'utf8'});
    if (expected.status !== 0) throw new Error('bolt --fmt failed');
    writeFileSync(join(dir, 'expected.ts'), expected.stdout);
    const run = spawnSync('nvim', ['--headless', '--clean', '-l', resolve('editors/nvim-smoke.lua'), bolt, dir],
        {encoding: 'utf8', timeout: 60000});
    if (run.error) throw run.error;
    process.stdout.write(run.stdout + run.stderr);
    const version = spawnSync('nvim', ['--version'], {encoding: 'utf8'}).stdout.split('\n')[0];
    if (run.status !== 0 || !/^PASS$/m.test(run.stdout)) {
        console.error(`FAIL: IDE smoke test (${version})`);
        process.exit(1);
    }
    console.log(`PASS: IDE smoke test in ${version}`);
} finally {
    rmSync(dir, {recursive: true, force: true});
}
