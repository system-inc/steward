// Holds the vitest kit to how it reads vitest's JSON report, through a fake ToolRunner that writes a recorded report
// where the kit asked for it, so no test starts vitest. The recorded reports name files under {root}, which each test
// swaps for its own working directory, as vitest names them under the project's.

import * as NodeFileSystem from 'node:fs';
import * as NodeOperatingSystem from 'node:os';
import * as NodePath from 'node:path';

import { afterAll, describe, expect, test } from 'vitest';

import type { Failure, RecordObject, UnitEnded } from '../../source/record/Objects.ts';
import { readLog } from '../../source/record/Reader.ts';
import type { Project } from '../../source/steward/Project.ts';
import { run } from '../../source/steward/Run.ts';
import type { ToolCommand, ToolRunner } from '../../source/steward/Tools.ts';
import type { VitestPlan, VitestRan } from '../../source/vitest/RunVitest.ts';
import { runVitest } from '../../source/vitest/RunVitest.ts';
import { fakeClock, MemorySink } from '../support/Harness.ts';

const scratch = NodeFileSystem.mkdtempSync(NodePath.join(NodeOperatingSystem.tmpdir(), 'steward-vitest-kit-'));

afterAll(function () {
    NodeFileSystem.rmSync(scratch, { recursive: true, force: true });
});

// What a fake vitest does: the report it writes, if any, and the code it exits with.
interface FakeVitest {
    readonly report: string | undefined;
    readonly exitCode: number;
    readonly said?: string;
}

// What one run of the kit left: the exit, the record's objects, what the kit answered, and every command it ran.
interface KitRan {
    readonly exit: number;
    readonly objects: ReadonlyArray<RecordObject>;
    readonly ran: VitestRan | undefined;
    readonly commands: ReadonlyArray<ToolCommand>;
    readonly standardError: string;
}

async function runKit(fake: FakeVitest, plan: VitestPlan, onPath: boolean): Promise<KitRan> {
    const workingDirectory = NodeFileSystem.mkdtempSync(NodePath.join(scratch, 'project-'));
    const commands: ToolCommand[] = [];
    const tools: ToolRunner = {
        find: (name) => (onPath ? name : undefined),
        run: async function (signal, command) {
            commands.push(command);
            const outputArgument = command.arguments.find((argument) => argument.startsWith('--outputFile.json='));
            if(fake.report !== undefined && outputArgument !== undefined) {
                const report = NodeFileSystem.readFileSync(NodePath.join(import.meta.dirname, 'reports', fake.report), 'utf8');
                NodeFileSystem.writeFileSync(outputArgument.slice('--outputFile.json='.length), report.replaceAll('{root}', workingDirectory));
            }
            command.standardError.write(new TextEncoder().encode(fake.said ?? ''));
            return { code: fake.exitCode };
        },
    };
    let ran: VitestRan | undefined;
    const project: Project = {
        name: 'example',
        verify: {
            steps: [
                {
                    name: 'Tests',
                    phase: 'Test',
                    run: async function (context) {
                        ran = await runVitest(context, plan);
                        return undefined;
                    },
                },
            ],
        },
    };
    const standardOutput = new MemorySink();
    const standardError = new MemorySink();
    const exit = await run(project, ['verify'], {
        standardOutput: standardOutput,
        standardError: standardError,
        variables: new Map(),
        workingDirectory: workingDirectory,
        standardOutputIsTerminal: false,
        now: fakeClock(),
        tools: tools,
    });
    const result = readLog(standardOutput.bytes(), { exit: exit });
    if(result.answer !== 'Read') {
        throw new Error("the run's record doesn't read: " + result.refusal.message);
    }
    return { exit: exit, objects: result.objects.map((read) => read.object), ran: ran, commands: commands, standardError: standardError.text() };
}

function unitsOf(objects: ReadonlyArray<RecordObject>): UnitEnded[] {
    const units: UnitEnded[] = [];
    for(const object of objects) {
        if(object.type === 'UnitEnded') {
            units.push(object);
        }
    }
    return units;
}

function failuresOf(objects: ReadonlyArray<RecordObject>): Failure[] {
    const failures: Failure[] = [];
    for(const object of objects) {
        if(object.type === 'Failure') {
            failures.push(object);
        }
    }
    return failures;
}

function countOf(objects: ReadonlyArray<RecordObject>, name: string): number | undefined {
    for(const object of objects) {
        if(object.type === 'Count' && object.name === name) {
            return object.value;
        }
    }
    return undefined;
}

describe('runVitest', function () {
    // A green run: each file a unit named by its path from the root, its seconds and its slowest test, a file whose
    // every test was skipped judged nothing and is Skipped, and the step passes with no Failure.
    test('reads a green report into a unit for each file', async function () {
        const kit = await runKit({ report: 'green.json', exitCode: 0 }, {}, true);
        expect(kit.exit).toBe(0);
        expect(unitsOf(kit.objects).map((unit) => [unit.name, unit.outcome])).toEqual([
            ['tests/good.test.ts', 'Passed'],
            ['tests/slow.test.ts', 'Passed'],
            ['tests/skipped.test.ts', 'Skipped'],
        ]);
        const slow = unitsOf(kit.objects).find((unit) => unit.name === 'tests/slow.test.ts');
        expect(slow?.seconds).toBe(2);
        expect(slow?.slowest).toEqual({ name: 'reads slowly', seconds: 1.25 });
        expect(failuresOf(kit.objects)).toEqual([]);
        expect(countOf(kit.objects, 'tests passed')).toBe(2);
        expect(countOf(kit.objects, 'tests failed')).toBe(0);
        expect(kit.ran?.red).toBeUndefined();
    });

    // Failing fast, vitest stops at the first red and reports the files it never started as passed with no tests,
    // and the tests it never ran as pending; none of them reads as a pass, not even a file some of whose tests passed
    // before the red stopped the rest.
    test('reads what a red run stopped before as Skipped, never Passed', async function () {
        const kit = await runKit({ report: 'red-after-bail.json', exitCode: 1 }, {}, true);
        expect(kit.exit).toBe(1);
        expect(unitsOf(kit.objects).map((unit) => [unit.name, unit.outcome])).toEqual([
            ['tests/bad.test.ts', 'Failed'],
            ['tests/broken.test.ts', 'Skipped'],
            ['tests/good.test.ts', 'Skipped'],
            ['tests/interrupted.test.ts', 'Skipped'],
        ]);
        expect(kit.ran?.red).toBe('tests/bad.test.ts failed');
    });

    // The red test's Failure says the file, the test, its line, the assertion's first line, its own lines with the
    // project's root taken out, and the command that reruns that one test alone.
    test('writes a Failure for the failed test that reruns it alone', async function () {
        const kit = await runKit({ report: 'red-after-bail.json', exitCode: 1 }, {}, true);
        const failures = failuresOf(kit.objects);
        expect(failures).toHaveLength(1);
        const failure = failures[0];
        expect(failure?.where).toBe('tests/bad.test.ts');
        expect(failure?.test).toBe('fails here');
        expect(failure?.file).toBe('tests/bad.test.ts');
        expect(failure?.line).toBe(2);
        expect(failure?.message).toBe('AssertionError: expected 1 to be 2 // Object.is equality');
        expect(failure?.lines).toContain('    at tests/bad.test.ts:2:38');
        expect(failure?.rerun).toBe("pnpm vitest run tests/bad.test.ts --testNamePattern '^fails here$'");
    });

    // A file that fails before any test runs, as one that doesn't load does, says why in a Failure of its own.
    test('writes a Failure for a file that failed outside any test', async function () {
        const kit = await runKit({ report: 'broken-file.json', exitCode: 1 }, { failFast: false }, true);
        expect(kit.exit).toBe(1);
        expect(unitsOf(kit.objects).map((unit) => [unit.name, unit.outcome])).toEqual([['tests/broken.test.ts', 'Failed']]);
        const failure = failuresOf(kit.objects)[0];
        expect(failure?.where).toBe('tests/broken.test.ts');
        expect(failure?.test).toBeUndefined();
        expect(failure?.message).toBe("Cannot find module './missing-module.ts' imported from tests/broken.test.ts");
        expect(failure?.rerun).toBe('pnpm vitest run tests/broken.test.ts');
    });

    // An exit that says vitest failed, when no file in its report does, is red of its own, said in vitest's words.
    test('fails a run whose exit failed when no file says why', async function () {
        const kit = await runKit({ report: 'green.json', exitCode: 1, said: 'Error: the config is broken\n' }, {}, true);
        expect(kit.exit).toBe(1);
        const failure = failuresOf(kit.objects)[0];
        expect(failure?.message).toBe('vitest exited 1 and no test file says why');
        expect(failure?.lines).toEqual(['Error: the config is broken']);
        expect(kit.ran?.red).toBe('vitest exited 1 and no test file says why');
    });

    // A run that wrote no report judged no file, so the step fails saying so, and no unit is written.
    test('fails a run that wrote no report', async function () {
        const kit = await runKit({ report: undefined, exitCode: 0 }, {}, true);
        expect(kit.exit).toBe(1);
        expect(unitsOf(kit.objects)).toEqual([]);
        expect(failuresOf(kit.objects)[0]?.message).toBe('vitest wrote no report, so no test file was judged; vitest exited 0');
    });

    // A vitest that isn't there judged nothing, so the run is refused rather than failed.
    test('refuses the run when vitest is not found', async function () {
        const kit = await runKit({ report: 'green.json', exitCode: 0 }, {}, false);
        expect(kit.exit).toBe(2);
        expect(kit.commands).toEqual([]);
    });

    // Vitest is run once, with its JSON report written to a file of the kit's own, each test's line, the first red
    // stopping it by default, and the project's own arguments last.
    test('runs vitest with its report, failing fast, and the project arguments last', async function () {
        const kit = await runKit({ report: 'green.json', exitCode: 0 }, { arguments: ['--config', 'vitest.node.config.ts'] }, true);
        expect(kit.commands).toHaveLength(1);
        const command = kit.commands[0];
        expect(command?.arguments.slice(0, 2)).toEqual(['run', '--reporter=json']);
        expect(command?.arguments).toContain('--includeTaskLocation');
        expect(command?.arguments).toContain('--bail=1');
        expect(command?.arguments.slice(-2)).toEqual(['--config', 'vitest.node.config.ts']);
        const quiet = await runKit({ report: 'green.json', exitCode: 0 }, { failFast: false }, true);
        expect(quiet.commands[0]?.arguments).not.toContain('--bail=1');
    });

    // A file is written as a unit once, even when the report names it twice.
    test('writes each unit once', async function () {
        const kit = await runKit({ report: 'named-twice.json', exitCode: 0 }, {}, true);
        expect(unitsOf(kit.objects).map((unit) => unit.name)).toEqual(['tests/good.test.ts']);
    });
});
