// Holds readFirstParent to the first parent of a commit read from git's own object files laid here by hand: loose,
// packed whole, and packed as a chain of both kinds of delta, through an index with small offsets and one with large;
// and to an error that names no path on the machine, never a first parent, for anything it can't read whole.

import { Buffer } from 'node:buffer';
import * as NodeCrypto from 'node:crypto';
import * as NodeFileSystem from 'node:fs';
import * as NodePath from 'node:path';

import { afterAll, describe, expect, test } from 'vitest';

import { readFirstParent } from '../../source/steward/GitObjects.ts';
import type { PackEntry } from './GitFixtures.ts';
import {
    commitText,
    deltaOf,
    deltaSize,
    ExampleBaseA,
    ExampleBaseB,
    looseHeader,
    objectName,
    wholeEntry,
    writeLoose,
    writeLooseAs,
    writePack,
} from './GitFixtures.ts';
import { Scratch } from './Support.ts';

const scratch = new Scratch('steward-git-objects-');

afterAll(function () {
    scratch.remove();
});

// How many bytes a commit's tree line takes, which every commit here opens with, so a delta copies it and inserts the
// rest.
const treeLine = 'tree '.length + 40 + 1;

// Bytes deflate can't shrink, so an entry holding them keeps its size in a pack.
function incompressible(size: number): Buffer {
    const blocks: Buffer[] = [];
    let block = NodeCrypto.createHash('sha1').update('incompressible').digest();
    for(let length = 0; length < size; length += block.length) {
        blocks.push(block);
        block = NodeCrypto.createHash('sha1').update(block).digest();
    }
    return Buffer.concat(blocks).subarray(0, size);
}

// Reading commit's first parent throws, saying each of words and naming no path on the machine.
function expectUnreadable(gitDirectory: string, commit: string, ...words: string[]): void {
    let message: string | undefined;
    try {
        const parent = readFirstParent(gitDirectory, commit);
        message = 'answered the first parent ' + String(parent);
    }
    catch(error) {
        message = error instanceof Error ? error.message : String(error);
    }
    for(const said of words) {
        expect(message).toContain(said);
    }
    expect(message).not.toContain(gitDirectory);
    expect(message).not.toContain(scratch.root);
}

describe('readFirstParent reads', function () {
    // A merge's first parent is the first of its two, and a commit with no parent answers none.
    test('a loose commit', function () {
        const gitDirectory = scratch.directory();
        const merge = writeLoose(gitDirectory, 'Commit', commitText('Merge', ExampleBaseA, ExampleBaseB));
        const root = writeLoose(gitDirectory, 'Commit', commitText('The first commit'));
        expect(readFirstParent(gitDirectory, merge)).toBe(ExampleBaseA);
        expect(readFirstParent(gitDirectory, root)).toBeUndefined();
    });

    // One commit whole, one an offset delta of it laid past a blob that puts its base more than one byte's distance
    // back, and one a reference delta of that delta, so a chain of both kinds is followed, through an index with small
    // offsets and one with large.
    test.each([
        ['small offsets', false],
        ['large offsets', true],
    ])('packed commits through an index with %s', function (_saying: string, largeOffsets: boolean) {
        const whole = commitText('Whole', ExampleBaseA);
        const blob = incompressible(600);
        const byOffset = commitText('Whole, as an offset delta', ExampleBaseB);
        const byReference = commitText('Whole, as a reference delta', ExampleBaseA, ExampleBaseB);
        const entries: PackEntry[] = [
            wholeEntry('Commit', whole),
            wholeEntry('Blob', blob),
            { type: 'OffsetDelta', name: objectName('Commit', byOffset), delta: deltaOf(whole, byOffset, treeLine), offsetBase: 0 },
            { type: 'ReferenceDelta', name: objectName('Commit', byReference), delta: deltaOf(byOffset, byReference, treeLine), referenceBase: objectName('Commit', byOffset) },
        ];
        const gitDirectory = scratch.directory();
        writePack(gitDirectory, entries, largeOffsets);
        expect(readFirstParent(gitDirectory, objectName('Commit', whole))).toBe(ExampleBaseA);
        expect(readFirstParent(gitDirectory, objectName('Commit', byOffset))).toBe(ExampleBaseB);
        expect(readFirstParent(gitDirectory, objectName('Commit', byReference))).toBe(ExampleBaseA);
        expectUnreadable(gitDirectory, objectName('Blob', blob), 'is a blob');
    });

    // A linked worktree's git directory holds no objects of its own: they are its repository's, which commondir names.
    test("a linked worktree's objects", function () {
        const repository = scratch.directory();
        const merge = writeLoose(repository, 'Commit', commitText('Merge', ExampleBaseA));
        const worktree = NodePath.join(repository, 'worktrees', 'side');
        NodeFileSystem.mkdirSync(worktree, { recursive: true });
        NodeFileSystem.writeFileSync(NodePath.join(worktree, 'commondir'), '../..\n');
        expect(readFirstParent(worktree, merge)).toBe(ExampleBaseA);
    });
});

describe('readFirstParent refuses', function () {
    const merge = commitText('Merge', ExampleBaseA);
    const mergeName = objectName('Commit', merge);

    // Each history here can't be read whole, so any first parent would be a guess: a commit that isn't there, an
    // object that isn't a commit, content that isn't what its name says, a loose file or a pack that doesn't read,
    // and a chain of deltas that loops or ends in a base that isn't there.
    test.each<[string, string, (gitDirectory: string) => string]>([
        [
            'a commit that is not there',
            'no loose object and no pack holds it',
            function (gitDirectory: string): string {
                writeLoose(gitDirectory, 'Commit', commitText('Another'));
                return mergeName;
            },
        ],
        ['an object that is not a commit', 'is a blob', (gitDirectory: string): string => writeLoose(gitDirectory, 'Blob', Buffer.from('hello\n'))],
        [
            "content that is another object's",
            'holds content whose name is',
            function (gitDirectory: string): string {
                const other = commitText('Another', ExampleBaseB);
                writeLooseAs(gitDirectory, mergeName, looseHeader('Commit', other.length), other);
                return mergeName;
            },
        ],
        [
            'a loose file whose size disagrees',
            'says 1 bytes',
            function (gitDirectory: string): string {
                writeLooseAs(gitDirectory, mergeName, Buffer.from('commit 1\0'), merge);
                return mergeName;
            },
        ],
        [
            'a loose file that is not deflated',
            "isn't deflated",
            function (gitDirectory: string): string {
                const path = NodePath.join(gitDirectory, 'objects', mergeName.slice(0, 2), mergeName.slice(2));
                NodeFileSystem.mkdirSync(NodePath.dirname(path), { recursive: true });
                NodeFileSystem.writeFileSync(path, 'plain text');
                return mergeName;
            },
        ],
        [
            "content that is not a commit's",
            "doesn't start with its tree",
            (gitDirectory: string): string => writeLoose(gitDirectory, 'Commit', Buffer.from('parent ' + ExampleBaseA + '\n\nNo tree\n')),
        ],
        [
            'a pack index of another version',
            "isn't a pack index of version 2",
            function (gitDirectory: string): string {
                const indexPath = writePack(gitDirectory, [wholeEntry('Commit', merge)], false);
                const index = NodeFileSystem.readFileSync(indexPath);
                index.writeUInt32BE(3, 4);
                NodeFileSystem.writeFileSync(indexPath, index);
                return mergeName;
            },
        ],
        [
            'a reference delta of itself',
            'deeper than',
            function (gitDirectory: string): string {
                writePack(gitDirectory, [{ type: 'ReferenceDelta', name: mergeName, delta: deltaOf(merge, merge, treeLine), referenceBase: mergeName }], false);
                return mergeName;
            },
        ],
        [
            'an offset delta of itself',
            'which is no earlier entry',
            function (gitDirectory: string): string {
                writePack(gitDirectory, [{ type: 'OffsetDelta', name: mergeName, delta: deltaOf(merge, merge, treeLine), offsetBase: 0, distance: 0 }], false);
                return mergeName;
            },
        ],
        [
            'a delta of a base that is not there',
            'the base ',
            function (gitDirectory: string): string {
                writePack(gitDirectory, [{ type: 'ReferenceDelta', name: mergeName, delta: deltaOf(merge, merge, treeLine), referenceBase: ExampleBaseB }], false);
                return mergeName;
            },
        ],
    ])('%s', function (_saying: string, words: string, lay: (gitDirectory: string) => string) {
        const gitDirectory = scratch.directory();
        expectUnreadable(gitDirectory, lay(gitDirectory), words);
    });
});

describe('a delta', function () {
    const base = Buffer.from('0123456789');
    const baseName = objectName('Blob', base);

    // Lays base as a loose blob and a pack whose one entry is delta of it, standing for target's name, answering the
    // git directory.
    function layDelta(delta: Uint8Array, target: Uint8Array): string {
        const gitDirectory = scratch.directory();
        writeLoose(gitDirectory, 'Blob', base);
        writePack(gitDirectory, [{ type: 'ReferenceDelta', name: objectName('Blob', target), delta: delta, referenceBase: baseName }], false);
        return gitDirectory;
    }

    // A delta that copies and inserts builds its target, a blob, which reads whole and is refused only for not
    // being a commit.
    test('that copies and inserts builds its target', function () {
        const target = Buffer.from('01234abc');
        expectUnreadable(layDelta(deltaOf(base, target, 5), target), objectName('Blob', target), 'is a blob');
    });

    // A delta that reaches past its base, builds other than the size it says, or holds the reserved instruction is
    // refused while it is applied, before anything it built is named.
    test.each([
        ['whose base size disagrees', Buffer.concat([deltaSize(9), deltaSize(1), Buffer.from([1, 0x61])]), 'base of 9 bytes'],
        ['that copies past its base', Buffer.concat([deltaSize(10), deltaSize(20), Buffer.from([0x80 | 0x01 | 0x10, 5, 10])]), 'reaches past its base'],
        ['that builds short', Buffer.concat([deltaSize(10), deltaSize(3), Buffer.from([1, 0x61])]), 'says 3 bytes and builds 1'],
        ['that inserts past its size', Buffer.concat([deltaSize(10), deltaSize(1), Buffer.from([2, 0x61, 0x62])]), 'builds past the size'],
        ['that holds the reserved instruction', Buffer.concat([deltaSize(10), deltaSize(1), Buffer.from([0])]), 'reserves'],
        ['that is cut off', deltaSize(10), 'cut off'],
    ])('%s is refused', function (_saying: string, delta: Buffer, words: string) {
        const target = Buffer.from('anything');
        expectUnreadable(layDelta(delta, target), objectName('Blob', target), 'a delta of its chain: ', words);
    });
});
