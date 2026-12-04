// Holds the package to what a project that installs it gets: `pnpm pack` makes the tarball a publish sends, it holds
// only the build and what npm always carries, and a scratch project that installs it from the tarball imports it under
// the pinned node and type checks against its declarations. Nothing reaches a network: the tarball is read and
// installed here, in this test's own directory, and the only programs started are pnpm's pack, node and tsc.

import * as NodeChildProcess from 'node:child_process';
import * as NodeFileSystem from 'node:fs';
import * as NodeOperatingSystem from 'node:os';
import * as NodePath from 'node:path';
import * as NodeZlib from 'node:zlib';

import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import { findOnPath } from '../../source/steward/Tools.ts';

// The package's own directory, which holds package.json.
const packageDirectory = NodePath.dirname(NodePath.dirname(import.meta.dirname));
const scratch = NodeFileSystem.mkdtempSync(NodePath.join(NodeOperatingSystem.tmpdir(), 'steward-pack-'));
// Packing builds the package first, which takes seconds rather than the default bound's milliseconds.
const packBoundMilliseconds = 120000;

// One entry of the tarball: its path inside the package, and its bytes.
interface TarEntry {
    readonly path: string;
    readonly content: Uint8Array;
}

let entries: TarEntry[] = [];

afterAll(function () {
    NodeFileSystem.rmSync(scratch, { recursive: true, force: true });
});

beforeAll(function () {
    const pnpm = findOnPath('pnpm', process.env['PATH']);
    if(pnpm === undefined) {
        throw new Error("pnpm isn't on the path, and packing the package needs it");
    }
    const packed = NodeChildProcess.spawnSync(pnpm, ['pack', '--pack-destination', scratch], {
        cwd: packageDirectory,
        // A home of the test's own keeps a person's pnpm and npm settings out of the pack, and the update check off keeps
        // the network out.
        env: { PATH: process.env['PATH'] ?? '', HOME: scratch, npm_config_update_notifier: 'false' },
        encoding: 'utf8',
        timeout: packBoundMilliseconds,
    });
    if(packed.status !== 0) {
        throw new Error('pnpm pack failed: ' + packed.stdout + packed.stderr);
    }
    const tarball = NodeFileSystem.readdirSync(scratch).find((name) => name.endsWith('.tgz'));
    if(tarball === undefined) {
        throw new Error('pnpm pack wrote no tarball');
    }
    entries = readTarball(NodeZlib.gunzipSync(NodeFileSystem.readFileSync(NodePath.join(scratch, tarball))));
}, packBoundMilliseconds);

// Reads a tar archive's regular files: each 512-byte header names a file and its size in octal, and its content follows
// in 512-byte blocks, until two blocks of zeros end the archive.
function readTarball(archive: Uint8Array): TarEntry[] {
    const read: TarEntry[] = [];
    const decoder = new TextDecoder();
    let offset = 0;
    while(offset + 512 <= archive.length) {
        const header = archive.subarray(offset, offset + 512);
        if(header.every((byte) => byte === 0)) {
            break;
        }
        const field = function (start: number, length: number): string {
            return decoder.decode(header.subarray(start, start + length)).replace(/\0.*$/su, '');
        };
        const size = Number.parseInt(field(124, 12).trim(), 8);
        const prefix = field(345, 155);
        const name = (prefix === '' ? '' : prefix + '/') + field(0, 100);
        const kind = field(156, 1);
        const start = offset + 512;
        if(kind === '0' || kind === '') {
            read.push({ path: name, content: archive.slice(start, start + size) });
        }
        offset = start + Math.ceil(size / 512) * 512;
    }
    return read;
}

// Every source file's path relative to source/, with forward slashes.
function sourceFiles(): string[] {
    const files: string[] = [];
    const root = NodePath.join(packageDirectory, 'source');
    const walk = function (directory: string): void {
        for(const entry of NodeFileSystem.readdirSync(directory, { withFileTypes: true })) {
            const full = NodePath.join(directory, entry.name);
            if(entry.isDirectory()) {
                walk(full);
            }
            else if(entry.name.endsWith('.ts')) {
                files.push(NodePath.relative(root, full).split(NodePath.sep).join('/'));
            }
        }
    };
    walk(root);
    return files.sort();
}

// Installs the tarball's files into a project of its own, as a package manager would from the tarball, and answers the
// project's directory.
function installedProject(): string {
    const project = NodeFileSystem.mkdtempSync(NodePath.join(scratch, 'project-'));
    const installed = NodePath.join(project, 'node_modules', '@system-inc', 'steward');
    for(const entry of entries) {
        const full = NodePath.join(installed, ...entry.path.replace(/^package\//u, '').split('/'));
        NodeFileSystem.mkdirSync(NodePath.dirname(full), { recursive: true });
        NodeFileSystem.writeFileSync(full, entry.content);
    }
    NodeFileSystem.writeFileSync(NodePath.join(project, 'package.json'), JSON.stringify({ name: 'consumer', private: true, type: 'module' }));
    return project;
}

// The README's example of a project's steward: the TypeScript block under its heading for a project that tests with
// vitest.
function readmeExample(): string {
    const readme = NodeFileSystem.readFileSync(NodePath.join(packageDirectory, 'README.md'), 'utf8');
    const section = readme.split('\n## ').find((part) => part.startsWith('A steward for a project that tests with vitest'));
    const block = section === undefined ? undefined : /```ts\n([\s\S]*?)```/u.exec(section)?.[1];
    if(block === undefined) {
        throw new Error("the README holds no TypeScript example under 'A steward for a project that tests with vitest'");
    }
    return block;
}

describe('the package', function () {
    // The tarball holds the build and what npm carries with every package, and nothing of the sources, the tests or the
    // tools, so what a project installs is exactly what it imports.
    test('packs only the build and what npm always carries', function () {
        const paths = entries.map((entry) => entry.path).sort();
        const stray = paths.filter((path) => path !== 'package/package.json' && path !== 'package/README.md' && path !== 'package/LICENSE-MIT' && path !== 'package/LICENSE-APACHE' && !/^package\/build\/.+\.(js|d\.ts)$/u.test(path));
        expect(stray).toEqual([]);
        // Both licenses ship, so what a project installs carries the terms it is used under.
        expect(paths.filter((path) => path.startsWith('package/LICENSE-'))).toEqual(['package/LICENSE-APACHE', 'package/LICENSE-MIT']);
        const built = sourceFiles().flatMap((file) => ['package/build/' + file.replace(/\.ts$/u, '.js'), 'package/build/' + file.replace(/\.ts$/u, '.d.ts')]);
        expect(paths.filter((path) => path.startsWith('package/build/'))).toEqual(built.sort());
    });

    // A project that installs the package imports each part of it from its exports, under the node this package is
    // judged with, which would refuse a file that still needed its types stripped.
    test('imports from its exports under the pinned node', function () {
        const project = installedProject();
        NodeFileSystem.writeFileSync(
            NodePath.join(project, 'consumer.js'),
            [
                "import { run } from '@system-inc/steward/steward/Run';",
                "import { main, fromProcess } from '@system-inc/steward/steward/Process';",
                "import { Refuse, NotNow } from '@system-inc/steward/steward/Outcomes';",
                "import { readLog, LogRecordReader } from '@system-inc/steward/record/Reader';",
                "import { RecordWriter } from '@system-inc/steward/record/Writer';",
                "import { runVitest } from '@system-inc/steward/vitest/RunVitest';",
                'const parts = { run, main, fromProcess, Refuse, NotNow, readLog, LogRecordReader, RecordWriter, runVitest };',
                "const missing = Object.entries(parts).filter(([, part]) => typeof part !== 'function').map(([name]) => name);",
                "console.log(missing.length === 0 ? 'imported' : 'missing ' + missing.join(', '));",
            ].join('\n') + '\n',
        );
        const ran = NodeChildProcess.spawnSync(process.execPath, ['consumer.js'], { cwd: project, env: {}, encoding: 'utf8', timeout: packBoundMilliseconds });
        expect(ran.stderr).toBe('');
        expect(ran.stdout.trim()).toBe('imported');
        expect(ran.status).toBe(0);
    });

    // A project that installs the package type checks against the declarations beside each file, strictly, as one of
    // ours would: the README's own example of a project's steward, read from the README, so the example a person copies
    // is the one that compiles.
    test('type checks the README example against its declarations', function () {
        const project = installedProject();
        NodeFileSystem.writeFileSync(NodePath.join(project, 'steward.ts'), readmeExample());
        NodeFileSystem.writeFileSync(
            NodePath.join(project, 'tsconfig.json'),
            JSON.stringify({
                compilerOptions: {
                    target: 'es2024',
                    lib: ['es2024'],
                    module: 'nodenext',
                    moduleResolution: 'nodenext',
                    strict: true,
                    exactOptionalPropertyTypes: true,
                    noUncheckedIndexedAccess: true,
                    noEmit: true,
                    // The node types come from this package's own dependencies, so the scratch project installs nothing more.
                    typeRoots: [NodePath.join(packageDirectory, 'node_modules', '@types')],
                    types: ['node'],
                },
                include: ['steward.ts'],
            }),
        );
        const tsc = NodePath.join(packageDirectory, 'node_modules', 'typescript', 'bin', 'tsc');
        const checked = NodeChildProcess.spawnSync(process.execPath, [tsc, '-p', '.'], { cwd: project, env: {}, encoding: 'utf8', timeout: packBoundMilliseconds });
        expect(checked.stdout + checked.stderr).toBe('');
        expect(checked.status).toBe(0);
    });
});
