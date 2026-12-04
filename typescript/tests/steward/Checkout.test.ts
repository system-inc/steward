// Holds readHead to the commit a checkout has checked out, read from git's own files laid here by hand: a detached
// HEAD, a branch through a loose reference or packed-refs, and a linked worktree's .git file; and to undefined, never
// a guess, for anything it can't read whole.

import * as NodePath from 'node:path';

import { afterAll, describe, expect, test } from 'vitest';

import { readHead } from '../../source/steward/Checkout.ts';
import { VariableCandidate } from '../../source/steward/Inputs.ts';
import { ExampleCommit, layFiles, readRunLog, runVerb, Scratch, stepOf, verifyProject } from './Support.ts';

const scratch = new Scratch('steward-checkout-');

afterAll(function () {
    scratch.remove();
});

const headCommit = 'ab'.repeat(20);
const otherCommit = 'cd'.repeat(20);

// A checkout laid from files, answering its root.
function checkout(files: Readonly<Record<string, string>>): string {
    const root = scratch.directory();
    layFiles(root, files);
    return root;
}

describe('readHead names the commit', function () {
    // HEAD holding a commit itself is a detached checkout.
    test('of a detached HEAD', function () {
        expect(readHead(checkout({ '.git/HEAD': headCommit + '\n' }))).toBe(headCommit);
    });

    // A branch is read from its loose reference.
    test('of a branch through a loose reference', function () {
        expect(readHead(checkout({ '.git/HEAD': 'ref: refs/heads/main\n', '.git/refs/heads/main': headCommit + '\n' }))).toBe(headCommit);
    });

    // A branch with no loose reference is read from its line of packed-refs, past the header and other branches.
    test('of a branch through packed-refs', function () {
        const root = checkout({
            '.git/HEAD': 'ref: refs/heads/main\n',
            '.git/packed-refs': '# pack-refs with: peeled fully-peeled sorted\n' + otherCommit + ' refs/heads/other\n' + headCommit + ' refs/heads/main\n^' + otherCommit + '\n',
        });
        expect(readHead(root)).toBe(headCommit);
    });

    // A loose reference is newer than packed-refs, so it wins.
    test('of a loose reference over a stale packed one', function () {
        const root = checkout({
            '.git/HEAD': 'ref: refs/heads/main\n',
            '.git/refs/heads/main': headCommit + '\n',
            '.git/packed-refs': otherCommit + ' refs/heads/main\n',
        });
        expect(readHead(root)).toBe(headCommit);
    });

    // A symbolic reference that names another is followed to its commit.
    test('through a symbolic reference', function () {
        const root = checkout({
            '.git/HEAD': 'ref: refs/heads/alias\n',
            '.git/refs/heads/alias': 'ref: refs/heads/main\n',
            '.git/refs/heads/main': headCommit + '\n',
        });
        expect(readHead(root)).toBe(headCommit);
    });

    // A linked worktree's .git file names its own git directory, relative to the root, which keeps its HEAD; its
    // commondir names the shared directory the references live in.
    test('of a linked worktree named relatively', function () {
        const root = checkout({
            '.git': 'gitdir: repository/worktrees/side\n',
            'repository/worktrees/side/HEAD': 'ref: refs/heads/side\n',
            'repository/worktrees/side/commondir': '../..\n',
            'repository/refs/heads/side': headCommit + '\n',
        });
        expect(readHead(root)).toBe(headCommit);
    });

    // The same, with the git directory and the common directory named by their whole paths, and the reference packed.
    test('of a linked worktree named by whole paths', function () {
        const repository = checkout({});
        const worktreeGit = NodePath.join(repository, 'worktrees', 'side');
        layFiles(repository, {
            'worktrees/side/HEAD': 'ref: refs/heads/side\n',
            'worktrees/side/commondir': repository + '\n',
            'packed-refs': headCommit + ' refs/heads/side\n',
        });
        expect(readHead(checkout({ '.git': 'gitdir: ' + worktreeGit + '\n' }))).toBe(headCommit);
    });
});

describe('readHead answers undefined', function () {
    // Each checkout here can't be read whole, so naming any commit would be a guess.
    test.each([
        ['for a directory that is no checkout', {}],
        ['for a .git with no HEAD', { '.git/config': '' }],
        ['for a branch with no commit yet', { '.git/HEAD': 'ref: refs/heads/main\n' }],
        ['for a branch packed-refs does not list', { '.git/HEAD': 'ref: refs/heads/main\n', '.git/packed-refs': headCommit + ' refs/heads/other\n' }],
        ['for a commit in capitals', { '.git/HEAD': headCommit.toUpperCase() + '\n' }],
        ['for a SHA-256 commit', { '.git/HEAD': 'ab'.repeat(32) + '\n' }],
        ['for a commit cut short', { '.git/HEAD': 'ab'.repeat(19) + '\n' }],
        ['for a reference holding no commit', { '.git/HEAD': 'ref: refs/heads/main\n', '.git/refs/heads/main': 'not a commit\n' }],
        ['for a reference outside refs/', { '.git/HEAD': 'ref: HEAD_ELSEWHERE\n', '.git/HEAD_ELSEWHERE': headCommit + '\n' }],
        ['for a reference that climbs out of refs/', { '.git/HEAD': 'ref: refs/../outside\n', '.git/outside': headCommit + '\n' }],
        ['for a .git file naming no gitdir', { '.git': 'worktree somewhere\n' }],
        ['for a .git file naming an empty gitdir', { '.git': 'gitdir: \n' }],
        ['for a .git file naming a directory that is not there', { '.git': 'gitdir: missing/worktree\n' }],
        [
            'for symbolic references that name each other',
            { '.git/HEAD': 'ref: refs/heads/a\n', '.git/refs/heads/a': 'ref: refs/heads/b\n', '.git/refs/heads/b': 'ref: refs/heads/a\n' },
        ],
    ])('%s', function (_saying: string, files: Readonly<Record<string, string>>) {
        expect(readHead(checkout(files))).toBeUndefined();
    });
});

describe('Begin names the commit judged', function () {
    async function beginCommit(files: Readonly<Record<string, string>>, variables: ReadonlyMap<string, string>): Promise<string | undefined> {
        const ran = await runVerb(verifyProject(stepOf('Tests', 'Test')), { arguments: ['verify'], directory: checkout(files), variables: variables });
        expect(ran.exit).toBe(0);
        const begin = readRunLog(ran).objects[0]?.object;
        if(begin?.type !== 'Begin') {
            throw new Error('the record starts with ' + String(begin?.type));
        }
        return begin.commit;
    }

    // With no candidate, Begin names the checkout's own HEAD.
    test("the checkout's HEAD", async function () {
        expect(await beginCommit({ '.git/HEAD': 'ref: refs/heads/main\n', '.git/refs/heads/main': headCommit + '\n' }, new Map())).toBe(headCommit);
    });

    // A runner's candidate is what it asked to judge, so it is named over the checkout's HEAD.
    test('the candidate over HEAD', async function () {
        expect(await beginCommit({ '.git/HEAD': headCommit + '\n' }, new Map([[VariableCandidate, ExampleCommit]]))).toBe(ExampleCommit);
    });

    // Neither a candidate nor a readable HEAD names no commit.
    test('nothing when neither reads', async function () {
        expect(await beginCommit({ '.git/HEAD': 'ref: refs/heads/main\n' }, new Map())).toBeUndefined();
    });
});
