// Holds the library's own FirstParent step to its contract: on a Land with a base it passes a candidate whose first
// parent is the base, fails one laid on anything else with a Failure naming both commits, and refuses one it can't
// read; on any other run it isn't there at all.

import * as NodePath from 'node:path';

import { afterAll, describe, expect, test } from 'vitest';

import type { ReadObject } from '../../source/record/Reader.ts';
import { commitText, ExampleBaseA, ExampleBaseB, layCheckout, objectName, writeLoose } from './GitFixtures.ts';
import type { Ran } from './Support.ts';
import { readRunLog, runVerb, Scratch, stepOf, verifyProject } from './Support.ts';

const scratch = new Scratch('steward-first-parent-');

afterAll(function () {
    scratch.remove();
});

// What one run of verify left: its exit, its record in a word or two an object, its Failures' messages, and its
// standard error.
interface FirstParentRun {
    readonly exit: number;
    readonly objects: string[];
    readonly failures: string[];
    readonly standardError: string;
}

// Says the steps' objects and the End in a word or two, keeping each Failure's message apart, so a test compares
// the run's course at a glance.
function describeRun(ran: Ran, objects: ReadonlyArray<ReadObject>): FirstParentRun {
    const described: FirstParentRun = { exit: ran.exit, objects: [], failures: [], standardError: ran.standardError };
    for(const read of objects) {
        const object = read.object;
        switch(object.type) {
            case 'StepStarted':
                described.objects.push('Started ' + object.name);
                break;
            case 'StepEnded':
                described.objects.push('Ended ' + object.name + ' ' + object.outcome);
                break;
            case 'Failure':
                described.objects.push('Failure ' + object.step);
                described.failures.push(object.message);
                break;
            case 'End':
                described.objects.push('End ' + object.outcome);
                break;
            default:
                break;
        }
    }
    return described;
}

// Runs verify of a project holding a Prepare step, a Preflight step and a Test step, written out of phase order, in
// the checkout at root with the variables given, and reads its record.
async function runWithFirstParent(root: string, variables: Readonly<Record<string, string>>): Promise<FirstParentRun> {
    const project = verifyProject(stepOf('Tests', 'Test'), stepOf('Format', 'Preflight'), stepOf('Toolchain', 'Prepare'));
    const ran = await runVerb(project, { arguments: ['verify'], directory: root, variables: new Map(Object.entries(variables)) });
    return describeRun(ran, readRunLog(ran).objects);
}

// The records a run with FirstParent leaves, with the project's Prepare step before it, since steps run in phase
// order whoever wrote them, and the project's own Preflight after it.
const firstParentPassed = [
    'Started Toolchain',
    'Ended Toolchain Passed',
    'Started FirstParent',
    'Ended FirstParent Passed',
    'Started Format',
    'Ended Format Passed',
    'Started Tests',
    'Ended Tests Passed',
    'End Passed',
];
const firstParentFailed = [
    'Started Toolchain',
    'Ended Toolchain Passed',
    'Started FirstParent',
    'Failure FirstParent',
    'Ended FirstParent Failed',
    'Ended Format Skipped',
    'Ended Tests Skipped',
    'End Failed',
];
const firstParentRefused = [
    'Started Toolchain',
    'Ended Toolchain Passed',
    'Started FirstParent',
    'Ended FirstParent Skipped',
    'Ended Format Skipped',
    'Ended Tests Skipped',
    'End Refused',
];
const withoutFirstParent = ['Started Toolchain', 'Ended Toolchain Passed', 'Started Format', 'Ended Format Passed', 'Started Tests', 'Ended Tests Passed', 'End Passed'];

describe('FirstParent passes on the merge', function () {
    const merge = commitText('Merge', ExampleBaseA, ExampleBaseB);

    // The candidate STEWARD_CANDIDATE names is read from the checkout's own history.
    test('the candidate named', async function () {
        const root = scratch.directory();
        const candidate = writeLoose(layCheckout(root), 'Commit', merge);
        const ran = await runWithFirstParent(root, { STEWARD_EVENT: 'Land', STEWARD_BASE: ExampleBaseA, STEWARD_CANDIDATE: candidate });
        expect(ran.objects).toEqual(firstParentPassed);
    });

    // With no candidate named, the candidate is the checkout's HEAD.
    test("the checkout's HEAD", async function () {
        const root = scratch.directory();
        writeLoose(layCheckout(root, objectName('Commit', merge)), 'Commit', merge);
        const ran = await runWithFirstParent(root, { STEWARD_EVENT: 'Land', STEWARD_BASE: ExampleBaseA });
        expect(ran.objects).toEqual(firstParentPassed);
    });

    // STEWARD_HISTORY may name a bare repository, whose directory is its git directory.
    test('in a bare history', async function () {
        const root = scratch.directory();
        const candidate = writeLoose(NodePath.join(root, 'history'), 'Commit', merge);
        const ran = await runWithFirstParent(root, { STEWARD_EVENT: 'Land', STEWARD_BASE: ExampleBaseA, STEWARD_CANDIDATE: candidate, STEWARD_HISTORY: 'history' });
        expect(ran.objects).toEqual(firstParentPassed);
    });

    // STEWARD_HISTORY may name a checkout, whose .git is its git directory.
    test('in a checkout as the history', async function () {
        const root = scratch.directory();
        const candidate = writeLoose(NodePath.join(root, 'history', '.git'), 'Commit', merge);
        const ran = await runWithFirstParent(root, { STEWARD_EVENT: 'Land', STEWARD_BASE: ExampleBaseA, STEWARD_CANDIDATE: candidate, STEWARD_HISTORY: 'history' });
        expect(ran.objects).toEqual(firstParentPassed);
    });
});

describe('FirstParent fails a mislaid tree', function () {
    // A candidate whose first parent isn't the base, even with the base as its second parent, and one with no parent
    // at all, fail with one Failure naming the candidate and the base.
    test.each([
        ['the base is the second parent', commitText('Merge', ExampleBaseB, ExampleBaseA), 'has the first parent ' + ExampleBaseB],
        ['the candidate has no parent', commitText('The first commit'), 'has no parent'],
    ])('when %s', async function (_saying: string, commit: Uint8Array, words: string) {
        const root = scratch.directory();
        const candidate = writeLoose(layCheckout(root), 'Commit', commit);
        const ran = await runWithFirstParent(root, { STEWARD_EVENT: 'Land', STEWARD_BASE: ExampleBaseA, STEWARD_CANDIDATE: candidate });
        expect(ran.objects).toEqual(firstParentFailed);
        expect(ran.exit).toBe(1);
        expect(ran.failures).toHaveLength(1);
        expect(ran.failures[0]).toContain(words);
        expect(ran.failures[0]).toContain(candidate);
        expect(ran.failures[0]).toContain(ExampleBaseA);
    });
});

describe('FirstParent refuses what it can not read', function () {
    // A candidate it can't read is never passed: one the history doesn't hold, one in a checkout with no git
    // directory, and none named with no HEAD to read.
    test.each<[string, boolean, string | undefined, string]>([
        ['a candidate not in the history', true, ExampleBaseB, 'no loose object and no pack holds it'],
        ['a checkout with no git directory', false, ExampleBaseB, 'holds no git directory'],
        ['no candidate and no HEAD', true, undefined, "HEAD can't be read"],
    ])('%s', async function (_saying: string, withGit: boolean, candidate: string | undefined, words: string) {
        const root = scratch.directory();
        if(withGit) {
            layCheckout(root);
        }
        const ran = await runWithFirstParent(root, {
            STEWARD_EVENT: 'Land',
            STEWARD_BASE: ExampleBaseA,
            ...(candidate !== undefined ? { STEWARD_CANDIDATE: candidate } : {}),
        });
        expect(ran.objects).toEqual(firstParentRefused);
        expect(ran.exit).toBe(2);
        expect(ran.standardError).toContain(words);
    });
});

describe('FirstParent runs only on Land with a base', function () {
    // With no base, or on any other event, there is no merge to hold the candidate to, so the step isn't there even
    // though the candidate couldn't be read.
    test.each<[string, Readonly<Record<string, string>>]>([
        ['a Land with no base', { STEWARD_EVENT: 'Land', STEWARD_CANDIDATE: ExampleBaseB }],
        ['a Push', { STEWARD_EVENT: 'Push', STEWARD_BASE: ExampleBaseA, STEWARD_CANDIDATE: ExampleBaseB }],
        ['a Fill', { STEWARD_EVENT: 'Fill', STEWARD_BASE: ExampleBaseA, STEWARD_CANDIDATE: ExampleBaseB }],
        ['an Ask', { STEWARD_BASE: ExampleBaseA, STEWARD_CANDIDATE: ExampleBaseB }],
    ])('not on %s', async function (_saying: string, variables: Readonly<Record<string, string>>) {
        const ran = await runWithFirstParent(scratch.directory(), variables);
        expect(ran.exit).toBe(0);
        expect(ran.objects).toEqual(withoutFirstParent);
    });
});
