#!/usr/bin/env node
/**
 * Local verification for WORLD_CLASS.md G15 (release discipline without CI
 * publishing) and G16 (baseline loss risk). Records compiler SHA, source
 * hashes, platform/versions, test outcomes, and failure status into a new
 * non-overwriting report. Optional immutable baseline snapshots refuse clobber.
 *
 * Does not delete or overwrite existing .tools snapshots, tools, or user data.
 * Does not touch ./bolt unless --snapshot copies it into a new exclusive path.
 */

import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    readFileSync,
    renameSync,
    rmSync,
    statSync,
    writeFileSync,
    closeSync,
    chmodSync,
} from 'node:fs';
import {homedir, tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
// Reports are committed, so record paths relative to the repo or home directory.
const portableJson = value => `${JSON.stringify(value, null, 2)}\n`.split(ROOT).join('.').split(homedir()).join('~');
const DEFAULT_TIMEOUT_MS = 120_000;
const REQUIRED_SOURCES = [
    'bolt.c',
    'build.sh',
    'example.ts',
    'native.h',
    'project.h',
    'test.mjs',
    'native-test.mjs',
    'project-test.mjs',
    'stress.mjs',
    'incremental.mjs',
];

function parseArgs(argv) {
    const opts = {
        bolt: join(ROOT, 'bolt'),
        reportDir: join(ROOT, 'verify-reports'),
        suite: 'light',
        rebuild: false,
        zig: null,
        snapshot: false,
        snapshotDir: join(ROOT, 'verify-baselines'),
        snapshotName: null,
        verifySnapshot: null,
        timeoutMs: DEFAULT_TIMEOUT_MS,
        selfTest: false,
        help: false,
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        const next = () => {
            const value = argv[++i];
            if (value === undefined) throw new Error(`missing value for ${arg}`);
            return value;
        };
        switch (arg) {
            case '--help':
            case '-h':
                opts.help = true;
                break;
            case '--bolt':
                opts.bolt = resolve(next());
                break;
            case '--report-dir':
                opts.reportDir = resolve(next());
                break;
            case '--suite':
                opts.suite = next();
                if (!['light', 'full'].includes(opts.suite)) {
                    throw new Error(`--suite must be light|full, got ${opts.suite}`);
                }
                break;
            case '--rebuild':
                opts.rebuild = true;
                break;
            case '--zig':
                opts.zig = resolve(next());
                break;
            case '--snapshot':
                opts.snapshot = true;
                break;
            case '--snapshot-dir':
                opts.snapshotDir = resolve(next());
                break;
            case '--snapshot-name':
                opts.snapshotName = next();
                break;
            case '--verify-snapshot':
                opts.verifySnapshot = resolve(next());
                break;
            case '--timeout-ms':
                opts.timeoutMs = Number(next());
                if (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0) {
                    throw new Error('--timeout-ms must be a positive number');
                }
                break;
            case '--self-test':
                opts.selfTest = true;
                break;
            default:
                throw new Error(`unknown argument: ${arg}`);
        }
    }
    return opts;
}

function usage() {
    return `Usage: node verify-local.mjs [options]

  --bolt <path>              Compiler binary (default: ./bolt)
  --report-dir <path>        Non-overwriting report directory (default: ./verify-reports)
  --suite light|full         light=test.mjs+smoke (default); full=+native/project/stress/incremental/diff-oracle
  --rebuild                  Two independent same-basename rebuilds into temps (never replaces ./bolt)
  --zig <path>               Explicit zig binary for --rebuild (also accepts ZIG= env)
  --snapshot                 Write immutable baseline under --snapshot-dir (no clobber)
  --snapshot-dir <path>      Baseline root (default: ./verify-baselines)
  --snapshot-name <name>     Baseline folder name (default: utc timestamp)
  --verify-snapshot <path>   Verify an existing baseline directory
  --timeout-ms <n>           Per-spawn timeout (default: ${DEFAULT_TIMEOUT_MS})
  --self-test                Validate fail-closed / no-overwrite with temporary inputs
  -h, --help                 Show this help

Zig resolution for --rebuild (first usable wins unless --zig / ZIG= is set):
  --zig PATH, ZIG=PATH, then .tools/ziglang/zig only
Empty/missing/non-executable zig fails closed. Refuses xcrun/python stubs.
No implicit /tmp (or other) trusted executable fallback — pass --zig or ZIG= explicitly.
Reports and snapshots are created exclusively (O_EXCL / exist-checks). Existing
.tools/pre-speed* snapshots are never modified. Heavy benches are not run.
`;
}

function sha256File(path) {
    return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function sha256Buffer(buf) {
    return createHash('sha256').update(buf).digest('hex');
}

function utcStamp(date = new Date()) {
    return date.toISOString().replace(/[:.]/g, '-');
}

function shortId() {
    return createHash('sha256').update(`${Date.now()}-${Math.random()}`).digest('hex').slice(0, 8);
}

function isExecutableFile(path) {
    try {
        const st = statSync(path);
        return st.isFile() && (st.mode & 0o111) !== 0 && st.size > 0;
    } catch {
        return false;
    }
}

function looksLikeStubZig(path, st) {
    // Empty placeholders and tiny script wrappers (python/xcrun shims) are not usable toolchains.
    if (st.size === 0) return 'zig binary is empty (unusable; refuse python/xcrun stubs)';
    if (st.size < 64 * 1024) {
        try {
            const head = readFileSync(path, {encoding: 'utf8', flag: 'r'}).slice(0, 256);
            if (/^#!/.test(head) || /xcrun|python|uv run/i.test(head)) {
                return 'zig path looks like a script/stub (refuse python/xcrun stubs)';
            }
        } catch {
            /* binary read as utf8 may throw on some platforms; size gate still applies */
            return 'zig binary too small to be a real toolchain';
        }
        return 'zig binary too small to be a real toolchain';
    }
    return null;
}

function probeZigVersion(path, timeoutMs = 8_000) {
    return new Promise((resolvePromise) => {
        const child = spawn(path, ['version'], {stdio: ['ignore', 'pipe', 'pipe']});
        let stdout = '';
        let stderr = '';
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            child.kill('SIGKILL');
            resolvePromise({ok: false, reason: 'zig version timed out'});
        }, timeoutMs);
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('error', (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolvePromise({ok: false, reason: `zig version spawn failed: ${err.message}`});
        });
        child.on('close', (status, signal) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            const version = stdout.trim();
            if (status === 0 && version && !/xcrun|python/i.test(version)) {
                resolvePromise({ok: true, version});
            } else {
                resolvePromise({
                    ok: false,
                    reason: `zig version failed status=${status}${signal ? ` signal=${signal}` : ''}: ${(stderr || stdout).trim() || 'no output'}`,
                });
            }
        });
    });
}

async function validateZigBinary(path, {required = false, timeoutMs = 8_000} = {}) {
    if (!path) return {ok: false, reason: 'no zig path'};
    if (!existsSync(path)) {
        return {ok: false, reason: required ? `missing zig at ${path}` : `missing ${path}`};
    }
    let st;
    try {
        st = statSync(path);
    } catch (err) {
        return {ok: false, reason: `stat zig failed: ${err.message}`};
    }
    if (!st.isFile()) return {ok: false, reason: `zig path is not a file: ${path}`};
    const stubReason = looksLikeStubZig(path, st);
    if (stubReason) return {ok: false, reason: `${stubReason}: ${path}`};
    if ((st.mode & 0o111) === 0) return {ok: false, reason: `zig binary is not executable: ${path}`};
    const versioned = await probeZigVersion(path, timeoutMs);
    if (!versioned.ok) return {ok: false, reason: `${versioned.reason} (${path})`};
    return {
        ok: true,
        path,
        size: st.size,
        version: versioned.version,
        sha256: sha256File(path),
    };
}

async function resolveZigCc(opts = {}) {
    const explicit = opts.zig || process.env.ZIG || null;
    if (explicit) {
        return validateZigBinary(resolve(explicit), {required: true, timeoutMs: opts.timeoutMs || 8_000});
    }
    // Implicit fallbacks are limited to the project-local toolchain path.
    // Do not trust /tmp (or other ambient) executables — use --zig / ZIG= explicitly.
    const candidates = [
        join(ROOT, '.tools', 'ziglang', 'zig'),
    ];
    const failures = [];
    for (const candidate of candidates) {
        const info = await validateZigBinary(candidate, {required: false, timeoutMs: opts.timeoutMs || 8_000});
        if (info.ok) return info;
        failures.push(`${candidate}: ${info.reason}`);
    }
    return {
        ok: false,
        reason: `no usable zig (set --zig or ZIG=). tried: ${failures.join('; ')}`,
    };
}

function nativeHostSupported() {
    return process.platform === 'darwin' && process.arch === 'arm64';
}

function runTimed(command, args, {cwd = ROOT, env = process.env, timeoutMs = DEFAULT_TIMEOUT_MS} = {}) {
    return new Promise((resolvePromise) => {
        const started = Date.now();
        const child = spawn(command, args, {
            cwd,
            env,
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        let settled = false;
        const finish = (result) => {
            if (settled) return;
            settled = true;
            resolvePromise(result);
        };
        const timer = setTimeout(() => {
            child.kill('SIGKILL');
            finish({
                ok: false,
                status: null,
                signal: 'SIGKILL',
                stdout,
                stderr: `${stderr}\ntimeout after ${timeoutMs}ms`.trim(),
                durationMs: Date.now() - started,
                timedOut: true,
            });
        }, timeoutMs);
        child.stdout.on('data', (chunk) => {
            stdout += chunk;
        });
        child.stderr.on('data', (chunk) => {
            stderr += chunk;
        });
        child.on('error', (err) => {
            clearTimeout(timer);
            finish({
                ok: false,
                status: null,
                signal: null,
                stdout,
                stderr: `${stderr}\n${err.message}`.trim(),
                durationMs: Date.now() - started,
                timedOut: false,
            });
        });
        child.on('close', (status, signal) => {
            clearTimeout(timer);
            finish({
                ok: status === 0,
                status,
                signal,
                stdout,
                stderr,
                durationMs: Date.now() - started,
                timedOut: false,
            });
        });
    });
}

function exclusiveWriteFile(path, contents) {
    const fd = openSync(path, 'wx', 0o644);
    try {
        writeFileSync(fd, contents);
    } finally {
        closeSync(fd);
    }
}

function collectSourceHashes() {
    const hashes = {};
    const missing = [];
    for (const rel of REQUIRED_SOURCES) {
        const path = join(ROOT, rel);
        if (!existsSync(path)) {
            missing.push(rel);
            continue;
        }
        hashes[rel] = sha256File(path);
    }
    return {hashes, missing};
}

function collectVersions(zigInfo) {
    return {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        osType: process.platform,
        zig: zigInfo.ok
            ? {
                path: zigInfo.path,
                size: zigInfo.size ?? statSync(zigInfo.path).size,
                version: zigInfo.version || null,
                sha256: zigInfo.sha256 || null,
            }
            : {available: false, reason: zigInfo.reason},
    };
}

async function smokeCompile(boltPath, timeoutMs) {
    const dir = mkdtempSync(join(tmpdir(), 'bolt-verify-smoke-'));
    const out = join(dir, 'example.wasm');
    try {
        const result = await runTimed(boltPath, [join(ROOT, 'example.ts'), out], {timeoutMs});
        if (!result.ok) {
            return {
                status: 'fail',
                reason: result.timedOut ? 'timeout' : `compile exit ${result.status}`,
                stderr: result.stderr.slice(0, 2000),
                durationMs: result.durationMs,
            };
        }
        const bytes = readFileSync(out);
        const {instance} = await WebAssembly.instantiate(bytes);
        const gcd = instance.exports.gcd(270, 192);
        if (gcd !== 6) {
            return {status: 'fail', reason: `gcd expected 6 got ${gcd}`, durationMs: result.durationMs};
        }
        return {
            status: 'pass',
            wasmSha256: sha256Buffer(bytes),
            durationMs: result.durationMs,
        };
    } catch (err) {
        return {status: 'fail', reason: err.message};
    } finally {
        rmSync(dir, {recursive: true, force: true});
    }
}

async function runNodeSuite(name, script, boltPath, timeoutMs, extraEnv = {}) {
    const scriptPath = join(ROOT, script);
    if (!existsSync(scriptPath)) {
        return {name, script, status: 'fail', reason: `missing suite script: ${script}`};
    }
    const result = await runTimed(process.execPath, [scriptPath], {
        timeoutMs,
        env: {...process.env, BOLT: boltPath, ...extraEnv},
    });
    if (result.timedOut) {
        return {name, script, status: 'fail', reason: 'timeout', durationMs: result.durationMs, stderr: result.stderr.slice(0, 2000)};
    }
    if (!result.ok) {
        return {
            name,
            script,
            status: 'fail',
            reason: `exit ${result.status}`,
            durationMs: result.durationMs,
            stdout: result.stdout.slice(0, 2000),
            stderr: result.stderr.slice(0, 2000),
        };
    }
    return {
        name,
        script,
        status: 'pass',
        durationMs: result.durationMs,
        stdoutTail: result.stdout.trim().split('\n').slice(-3).join('\n'),
    };
}

function byteDiffRanges(bufA, bufB, {maxRanges = 32} = {}) {
    const n = Math.max(bufA.length, bufB.length);
    const ranges = [];
    let i = 0;
    let totalDiffBytes = 0;
    while (i < n) {
        const ba = i < bufA.length ? bufA[i] : null;
        const bb = i < bufB.length ? bufB[i] : null;
        if (ba === bb) {
            i++;
            continue;
        }
        const start = i;
        while (i < n) {
            const xa = i < bufA.length ? bufA[i] : null;
            const xb = i < bufB.length ? bufB[i] : null;
            if (xa === xb) break;
            i++;
        }
        const len = i - start;
        totalDiffBytes += len;
        if (ranges.length < maxRanges) {
            const sliceA = bufA.subarray(start, Math.min(i, bufA.length));
            const sliceB = bufB.subarray(start, Math.min(i, bufB.length));
            const preview = Math.min(64, sliceA.length, sliceB.length);
            ranges.push({
                start,
                end: i,
                len,
                aHex: sliceA.subarray(0, preview).toString('hex'),
                bHex: sliceB.subarray(0, preview).toString('hex'),
            });
        }
    }
    return {ranges, totalDiffBytes, truncated: ranges.length >= maxRanges && totalDiffBytes > 0};
}

function parseMachOMetadata(buf) {
    if (buf.length < 32) return {error: 'too small'};
    const magic = buf.readUInt32LE(0);
    if (magic !== 0xfeedfacf) {
        return {error: `unsupported magic 0x${magic.toString(16)} (expected MH_MAGIC_64)`};
    }
    const ncmds = buf.readUInt32LE(16);
    const sizeofcmds = buf.readUInt32LE(20);
    let off = 32;
    let uuid = null;
    let codeSignature = null;
    for (let c = 0; c < ncmds; c++) {
        if (off + 8 > buf.length) break;
        const cmd = buf.readUInt32LE(off);
        const cmdsize = buf.readUInt32LE(off + 4);
        if (cmdsize < 8) break;
        if (cmd === 0x1b && cmdsize >= 24) {
            // LC_UUID
            uuid = buf.subarray(off + 8, off + 24).toString('hex');
        }
        if (cmd === 0x1d && cmdsize >= 16) {
            // LC_CODE_SIGNATURE
            const dataoff = buf.readUInt32LE(off + 8);
            const datasize = buf.readUInt32LE(off + 12);
            const end = Math.min(buf.length, dataoff + datasize);
            const blob = buf.subarray(dataoff, end);
            const info = {
                dataoff,
                datasize,
                blobSha256: sha256Buffer(blob),
                identifier: null,
            };
            if (blob.length >= 12 && blob.readUInt32BE(0) === 0xfade0cc0) {
                // CSMAGIC_EMBEDDED_SIGNATURE SuperBlob
                const count = blob.readUInt32BE(8);
                for (let i = 0; i < count; i++) {
                    const entry = 12 + i * 8;
                    if (entry + 8 > blob.length) break;
                    const type = blob.readUInt32BE(entry);
                    const offset = blob.readUInt32BE(entry + 4);
                    if (offset + 8 > blob.length) continue;
                    const bmagic = blob.readUInt32BE(offset);
                    if (bmagic === 0xfade0c02) {
                        // CodeDirectory — identifier is a C string at identOffset
                        const identOffset = blob.readUInt32BE(offset + 20);
                        let endIdent = offset + identOffset;
                        while (endIdent < blob.length && blob[endIdent] !== 0) endIdent++;
                        info.identifier = blob.subarray(offset + identOffset, endIdent).toString('utf8');
                        info.codeDirectoryType = type;
                        info.hashType = blob.readUInt8(offset + 36);
                        info.nCodeSlots = blob.readUInt32BE(offset + 28);
                        info.codeLimit = blob.readUInt32BE(offset + 32);
                    }
                }
            }
            codeSignature = info;
        }
        off += cmdsize;
    }
    return {
        magic: 'MH_MAGIC_64',
        ncmds,
        sizeofcmds,
        uuid,
        codeSignature,
    };
}

async function reproducibleRebuild(zigPath, timeoutMs, currentBoltSha = null) {
    // Two genuinely independent build dirs with the SAME output basename.
    // Darwin ad hoc code signatures embed the output basename; comparing
    // bolt-a vs bolt-b falsely fails reproducibility by one identifier byte.
    const root = mkdtempSync(join(tmpdir(), 'bolt-verify-rebuild-'));
    const dirA = join(root, 'build-a');
    const dirB = join(root, 'build-b');
    mkdirSync(dirA);
    mkdirSync(dirB);
    const outputBasename = 'bolt';
    const a = join(dirA, outputBasename);
    const b = join(dirB, outputBasename);
    const flags = ['cc', '-std=c11', '-O3', '-pthread', '-Wall', '-Wextra', '-Werror', join(ROOT, 'bolt.c')];
    try {
        const first = await runTimed(zigPath, [...flags, '-o', a], {timeoutMs});
        if (!first.ok) {
            return {
                status: 'fail',
                reason: first.timedOut ? 'rebuild timeout (1)' : `rebuild exit ${first.status}`,
                stderr: first.stderr.slice(0, 2000),
                durationMs: first.durationMs,
            };
        }
        const second = await runTimed(zigPath, [...flags, '-o', b], {timeoutMs});
        if (!second.ok) {
            return {
                status: 'fail',
                reason: second.timedOut ? 'rebuild timeout (2)' : `rebuild exit ${second.status}`,
                stderr: second.stderr.slice(0, 2000),
                durationMs: second.durationMs,
            };
        }
        if (!existsSync(a) || !existsSync(b)) {
            return {status: 'fail', reason: 'rebuild produced no binary'};
        }
        const bufA = readFileSync(a);
        const bufB = readFileSync(b);
        const shaA = sha256Buffer(bufA);
        const shaB = sha256Buffer(bufB);
        const historicalEquivalence = {
            separateFromReproducibility: true,
            currentBoltSha: currentBoltSha || null,
            matchesCurrentBolt: currentBoltSha ? shaA === currentBoltSha && shaB === currentBoltSha : null,
            note: 'A≡B is reproducibility. Matching an existing ./bolt (or --bolt) SHA is historical equivalence and is recorded separately; neither gate ignores bytes.',
        };
        const common = {
            outputBasename,
            independentDirs: true,
            sizeA: bufA.length,
            sizeB: bufB.length,
            historicalEquivalence,
            // Backward-compatible alias; null/false here does not fail the reproducibility gate.
            matchesCurrentBolt: historicalEquivalence.matchesCurrentBolt,
            durationMs: first.durationMs + second.durationMs,
            note: 'Temps only; ./bolt untouched. Complete-file compare; no normalization/signature stripping.',
        };
        if (shaA !== shaB) {
            const diffs = byteDiffRanges(bufA, bufB);
            return {
                status: 'fail',
                reason: 'independent same-basename rebuild SHAs differ (not bit-reproducible)',
                shaA,
                shaB,
                totalDiffBytes: diffs.totalDiffBytes,
                diffRanges: diffs.ranges,
                diffRangesTruncated: diffs.truncated,
                machoA: parseMachOMetadata(bufA),
                machoB: parseMachOMetadata(bufB),
                ...common,
            };
        }
        return {
            status: 'pass',
            sha256: shaA,
            shaA,
            shaB,
            ...common,
        };
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
}

function createImmutableSnapshot({boltPath, snapshotDir, snapshotName, sourceHashes, versions, compilerSha}) {
    mkdirSync(snapshotDir, {recursive: true});
    const name = snapshotName || `baseline-${utcStamp()}-${shortId()}`;
    if (name.includes('..') || name.includes('/') || name.includes('\\')) {
        throw new Error('snapshot name must be a single path segment');
    }
    const destDir = join(snapshotDir, name);
    if (existsSync(destDir)) {
        const err = new Error(`refusing to clobber existing snapshot: ${destDir}`);
        err.code = 'SNAPSHOT_EXISTS';
        throw err;
    }
    mkdirSync(destDir, {recursive: false});
    const destBolt = join(destDir, 'bolt');
    const destManifest = join(destDir, 'manifest.json');
    // Copy via temp then exclusive rename into place.
    const tmpBolt = join(destDir, `.bolt.${shortId()}.tmp`);
    copyFileSync(boltPath, tmpBolt);
    try {
        renameSync(tmpBolt, destBolt);
    } catch (err) {
        try {
            rmSync(tmpBolt, {force: true});
        } catch {
            /* ignore */
        }
        throw err;
    }
    if (existsSync(destManifest)) {
        const err = new Error(`refusing to clobber existing manifest: ${destManifest}`);
        err.code = 'SNAPSHOT_EXISTS';
        throw err;
    }
    const manifest = {
        createdAt: new Date().toISOString(),
        boltPathOriginal: boltPath,
        boltSha256: compilerSha,
        sourceHashes,
        versions,
        immutable: true,
        note: 'Do not overwrite. Create a new --snapshot-name for later baselines.',
    };
    exclusiveWriteFile(destManifest, portableJson(manifest));
    try {
        chmodSync(destBolt, 0o555);
        chmodSync(destManifest, 0o444);
    } catch {
        /* best-effort immutability on hosts without chmod semantics */
    }
    return {path: destDir, manifest};
}

function verifySnapshotDir(snapshotPath) {
    const boltPath = join(snapshotPath, 'bolt');
    const manifestPath = join(snapshotPath, 'manifest.json');
    if (!existsSync(snapshotPath)) {
        return {status: 'fail', reason: `snapshot missing: ${snapshotPath}`};
    }
    if (!existsSync(boltPath)) {
        return {status: 'fail', reason: 'snapshot bolt binary missing'};
    }
    if (!existsSync(manifestPath)) {
        return {status: 'fail', reason: 'snapshot manifest.json missing'};
    }
    let manifest;
    try {
        manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch (err) {
        return {status: 'fail', reason: `manifest parse error: ${err.message}`};
    }
    if (!manifest.boltSha256) {
        return {status: 'fail', reason: 'manifest missing boltSha256'};
    }
    const actual = sha256File(boltPath);
    if (actual !== manifest.boltSha256) {
        return {
            status: 'fail',
            reason: 'snapshot bolt SHA mismatch (possible corruption or clobber)',
            expected: manifest.boltSha256,
            actual,
        };
    }
    return {
        status: 'pass',
        boltSha256: actual,
        createdAt: manifest.createdAt || null,
        sourceHashes: manifest.sourceHashes || null,
    };
}

function summarizeFailure(checks) {
    const failed = checks.filter((c) => c.status === 'fail');
    const skipped = checks.filter((c) => c.status === 'skipped');
    const passed = checks.filter((c) => c.status === 'pass');
    return {
        failed: failed.length,
        skipped: skipped.length,
        passed: passed.length,
        failureStatus: failed.length > 0 ? 'fail' : 'pass',
        failedNames: failed.map((c) => c.name),
    };
}

async function runVerification(opts) {
    const checks = [];
    const zigInfo = await resolveZigCc({zig: opts.zig, timeoutMs: Math.min(opts.timeoutMs || 8_000, 15_000)});
    const versions = collectVersions(zigInfo);
    const {hashes: sourceHashes, missing: missingSources} = collectSourceHashes();

    if (missingSources.length) {
        checks.push({
            name: 'required_sources',
            status: 'fail',
            reason: `missing required sources (fail closed): ${missingSources.join(', ')}`,
        });
    } else {
        checks.push({name: 'required_sources', status: 'pass', count: Object.keys(sourceHashes).length});
    }

    let compilerSha = null;
    if (!isExecutableFile(opts.bolt)) {
        checks.push({
            name: 'compiler_binary',
            status: 'fail',
            reason: `missing/empty/non-executable bolt at ${opts.bolt}`,
        });
    } else {
        compilerSha = sha256File(opts.bolt);
        checks.push({
            name: 'compiler_binary',
            status: 'pass',
            path: opts.bolt,
            sha256: compilerSha,
            size: statSync(opts.bolt).size,
        });
    }

    if (opts.verifySnapshot) {
        const verified = verifySnapshotDir(opts.verifySnapshot);
        checks.push({name: 'verify_snapshot', path: opts.verifySnapshot, ...verified});
    }

    if (compilerSha) {
        const smoke = await smokeCompile(opts.bolt, opts.timeoutMs);
        checks.push({name: 'smoke_example', ...smoke});

        const unit = await runNodeSuite('unit_test', 'test.mjs', opts.bolt, opts.timeoutMs);
        checks.push(unit);

        if (opts.suite === 'full') {
            if (!nativeHostSupported()) {
                checks.push({
                    name: 'native_test',
                    status: 'skipped',
                    reason: `unsupported native host ${process.platform}/${process.arch}; requires darwin/arm64`,
                });
            } else {
                checks.push(await runNodeSuite('native_test', 'native-test.mjs', opts.bolt, opts.timeoutMs));
            }
            checks.push(await runNodeSuite('project_test', 'project-test.mjs', opts.bolt, opts.timeoutMs));
            checks.push(await runNodeSuite('stress_test', 'stress.mjs', opts.bolt, opts.timeoutMs));
            checks.push(await runNodeSuite('incremental_test', 'incremental.mjs', opts.bolt, opts.timeoutMs));
            checks.push(await runNodeSuite('diff_oracle', 'diff-oracle.mjs', opts.bolt, opts.timeoutMs, {
                DIFF_SEED: '3237998145',
                // Default cases/inputs inside diff-oracle; intentional trap probes always run.
            }));
        } else {
            checks.push({
                name: 'native_test',
                status: 'skipped',
                reason: nativeHostSupported()
                    ? 'deferred_to_full_suite (avoid benchmark contention; use --suite full)'
                    : `unsupported native host ${process.platform}/${process.arch}; requires darwin/arm64`,
            });
            for (const name of ['project_test', 'stress_test', 'incremental_test', 'diff_oracle']) {
                checks.push({
                    name,
                    status: 'skipped',
                    reason: 'deferred_to_full_suite (use --suite full)',
                });
            }
        }
    }

    if (opts.rebuild) {
        if (!zigInfo.ok) {
            checks.push({
                name: 'reproducible_rebuild',
                status: 'fail',
                reason: `rebuild requested but zig unusable: ${zigInfo.reason}`,
            });
        } else {
            const rebuilt = await reproducibleRebuild(zigInfo.path, opts.timeoutMs, compilerSha);
            checks.push({name: 'reproducible_rebuild', ...rebuilt});
        }
    }

    let snapshotInfo = null;
    if (opts.snapshot) {
        if (!compilerSha) {
            checks.push({
                name: 'baseline_snapshot',
                status: 'fail',
                reason: 'cannot snapshot without a valid compiler binary',
            });
        } else {
            try {
                snapshotInfo = createImmutableSnapshot({
                    boltPath: opts.bolt,
                    snapshotDir: opts.snapshotDir,
                    snapshotName: opts.snapshotName,
                    sourceHashes,
                    versions,
                    compilerSha,
                });
                const verified = verifySnapshotDir(snapshotInfo.path);
                checks.push({
                    name: 'baseline_snapshot',
                    status: verified.status,
                    path: snapshotInfo.path,
                    verify: verified,
                });
            } catch (err) {
                checks.push({
                    name: 'baseline_snapshot',
                    status: 'fail',
                    reason: err.message,
                    code: err.code || null,
                });
            }
        }
    }

    const summary = summarizeFailure(checks);
    mkdirSync(opts.reportDir, {recursive: true});
    const reportPath = join(opts.reportDir, `verify-${utcStamp()}-${shortId()}.json`);
    const report = {
        kind: 'bolt-verify-local',
        createdAt: new Date().toISOString(),
        reportPath,
        worldClassGates: ['G15', 'G16'],
        suite: opts.suite,
        bolt: opts.bolt,
        compilerSha256: compilerSha,
        sourceHashes,
        versions,
        checks,
        summary,
        snapshot: snapshotInfo ? {path: snapshotInfo.path} : null,
        notes: [
            'No CI publishing; local report only.',
            'Existing .tools/pre-speed* snapshots are never modified by this tool.',
            'Heavy pair-bench / rivals / frontend benches are intentionally omitted.',
        ],
    };
    exclusiveWriteFile(reportPath, portableJson(report));
    return {report, reportPath, ok: summary.failureStatus === 'pass'};
}

async function selfTest() {
    const base = mkdtempSync(join(tmpdir(), 'bolt-verify-self-'));
    const reportDir = join(base, 'reports');
    const snapshotDir = join(base, 'baselines');
    const fakeRootBolt = join(base, 'fake-bolt');
    const results = [];
    try {
        writeFileSync(fakeRootBolt, 'fake-bolt-binary-for-self-test\n');
        chmodSync(fakeRootBolt, 0o755);

        // 1) Exclusive report create, then refuse overwrite of same path.
        mkdirSync(reportDir, {recursive: true});
        const probePath = join(reportDir, 'probe.json');
        exclusiveWriteFile(probePath, '{}\n');
        let overwriteBlocked = false;
        try {
            exclusiveWriteFile(probePath, '{}\n');
        } catch (err) {
            overwriteBlocked = err && (err.code === 'EEXIST' || /exists/i.test(err.message));
        }
        results.push({
            name: 'report_no_overwrite',
            status: overwriteBlocked ? 'pass' : 'fail',
            reason: overwriteBlocked ? null : 'second exclusive write unexpectedly succeeded',
        });

        // 2) Snapshot no-clobber: create once, second create must fail.
        const snapName = 'self-test-snap';
        const first = createImmutableSnapshot({
            boltPath: fakeRootBolt,
            snapshotDir,
            snapshotName: snapName,
            sourceHashes: {probe: sha256Buffer(Buffer.from('x'))},
            versions: {node: process.version},
            compilerSha: sha256File(fakeRootBolt),
        });
        const verified = verifySnapshotDir(first.path);
        let clobberBlocked = false;
        try {
            createImmutableSnapshot({
                boltPath: fakeRootBolt,
                snapshotDir,
                snapshotName: snapName,
                sourceHashes: {},
                versions: {},
                compilerSha: sha256File(fakeRootBolt),
            });
        } catch (err) {
            clobberBlocked = err && err.code === 'SNAPSHOT_EXISTS';
        }
        results.push({
            name: 'snapshot_create_and_verify',
            status: verified.status === 'pass' ? 'pass' : 'fail',
            path: first.path,
            verify: verified,
        });
        results.push({
            name: 'snapshot_no_clobber',
            status: clobberBlocked ? 'pass' : 'fail',
            reason: clobberBlocked ? null : 'second snapshot create unexpectedly succeeded',
        });

        // 3) Fail closed on missing compiler.
        const missingBolt = join(base, 'does-not-exist-bolt');
        const missingRun = await runVerification({
            bolt: missingBolt,
            reportDir: join(base, 'reports-missing'),
            suite: 'light',
            rebuild: false,
            zig: null,
            snapshot: false,
            snapshotDir,
            snapshotName: null,
            verifySnapshot: null,
            timeoutMs: 5_000,
            selfTest: false,
            help: false,
        });
        results.push({
            name: 'fail_closed_missing_bolt',
            status: !missingRun.ok && missingRun.report.summary.failedNames.includes('compiler_binary')
                ? 'pass'
                : 'fail',
            reportPath: missingRun.reportPath,
        });

        // 4) Fail closed when --rebuild requested but zig unusable (empty/missing).
        // Force an empty stub path so this stays deterministic even if ZIG= points elsewhere.
        const emptyZig = join(base, 'empty-zig');
        writeFileSync(emptyZig, '');
        chmodSync(emptyZig, 0o755);
        const rebuildRun = await runVerification({
            bolt: fakeRootBolt,
            reportDir: join(base, 'reports-rebuild'),
            suite: 'light',
            rebuild: true,
            zig: emptyZig,
            snapshot: false,
            snapshotDir,
            snapshotName: null,
            verifySnapshot: null,
            timeoutMs: 5_000,
            selfTest: false,
            help: false,
        });
        // smoke/unit will fail against fake bolt; we only assert rebuild check failed closed.
        const rebuildCheck = rebuildRun.report.checks.find((c) => c.name === 'reproducible_rebuild');
        results.push({
            name: 'fail_closed_rebuild_without_zig',
            status: rebuildCheck && rebuildCheck.status === 'fail' ? 'pass' : 'fail',
            rebuildCheck,
            zigReason: rebuildCheck && rebuildCheck.reason,
        });

        // 5) Corrupt snapshot must fail verification.
        const corruptDir = join(snapshotDir, 'corrupt-snap');
        mkdirSync(corruptDir);
        writeFileSync(join(corruptDir, 'bolt'), 'not-the-bytes\n');
        exclusiveWriteFile(
            join(corruptDir, 'manifest.json'),
            `${JSON.stringify({boltSha256: '0'.repeat(64)}, null, 2)}\n`,
        );
        const corrupt = verifySnapshotDir(corruptDir);
        results.push({
            name: 'verify_detects_corruption',
            status: corrupt.status === 'fail' ? 'pass' : 'fail',
            detail: corrupt,
        });
    } finally {
        // Only remove our temporary self-test tree.
        rmSync(base, {recursive: true, force: true});
    }

    const summary = summarizeFailure(results);
    const outReportDir = join(ROOT, 'verify-reports');
    mkdirSync(outReportDir, {recursive: true});
    const reportPath = join(outReportDir, `verify-selftest-${utcStamp()}-${shortId()}.json`);
    const report = {
        kind: 'bolt-verify-local-self-test',
        createdAt: new Date().toISOString(),
        reportPath,
        checks: results,
        summary,
        notes: ['Self-test used temporary inputs only; no existing snapshots/tools were modified.'],
    };
    exclusiveWriteFile(reportPath, portableJson(report));
    return {report, reportPath, ok: summary.failureStatus === 'pass'};
}

async function main() {
    let opts;
    try {
        opts = parseArgs(process.argv.slice(2));
    } catch (err) {
        console.error(err.message);
        console.error(usage());
        process.exit(2);
    }
    if (opts.help) {
        process.stdout.write(usage());
        return;
    }

    const result = opts.selfTest ? await selfTest() : await runVerification(opts);
    process.stdout.write(`${JSON.stringify({
        ok: result.ok,
        reportPath: result.reportPath,
        compilerSha256: result.report.compilerSha256 || null,
        failureStatus: result.report.summary.failureStatus,
        failed: result.report.summary.failedNames,
        skipped: result.report.checks.filter((c) => c.status === 'skipped').map((c) => c.name),
        snapshot: result.report.snapshot || null,
    }, null, 2)}\n`);
    process.exit(result.ok ? 0 : 1);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
