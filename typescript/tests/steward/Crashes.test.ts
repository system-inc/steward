// Holds the run to failing closed on what no step's own promise holds: a crash while a step runs fails that step, a
// crash between steps fails the run, which still ends with its End; a sink a step hands a tool that throws is said,
// never thrown where no one hears it; and a deadline past the longest timer doesn't pass at once.

import { afterAll, describe as describeSuite, expect, test } from 'vitest';

import type { RecordObject } from '../../source/record/Objects.ts';
import { readLog } from '../../source/record/Reader.ts';
import { ToolStopped } from '../../source/steward/Context.ts';
import type { MachineReader } from '../../source/steward/Machine.ts';
import { messageOf } from '../../source/steward/Outcomes.ts';
import type { CrashWatch, Project, Step, StepVerdict } from '../../source/steward/Project.ts';
import { run } from '../../source/steward/Run.ts';
import { fakeClock, MemorySink } from '../support/Harness.ts';
import { bytesOf, FakeTools, recordOf, runVerb, Scratch, stepOf, verifyProject } from './Support.ts';

const scratch = new Scratch('steward-crashes-');

afterAll(function () {
    scratch.remove();
});

// A crash watch a test drives by hand, standing in for the process's uncaughtException and unhandledRejection.
class FakeCrashes {
    onCrash: ((error: unknown) => void) | undefined = undefined;
    readonly watch: CrashWatch = {
        listen: (onCrash: (error: unknown) => void): (() => void) => {
            this.onCrash = onCrash;
            return (): void => {
                this.onCrash = undefined;
            };
        },
    };

    crash(error: unknown): void {
        this.onCrash?.(error);
    }
}

// Runs verify over the steps given, with the crash watch given, and reads its record back.
async function runWithCrashes(crashes: FakeCrashes, machine: MachineReader | undefined, ...steps: Step[]): Promise<{ readonly exit: number; readonly record: string[] }> {
    const standardOutput = new MemorySink();
    const exit = await run(verifyProject(...steps), ['verify'], {
        standardOutput: standardOutput,
        standardError: new MemorySink(),
        variables: new Map(),
        workingDirectory: scratch.directory(),
        standardOutputIsTerminal: false,
        now: fakeClock(),
        crashes: crashes.watch,
        ...(machine === undefined ? {} : { machine: machine }),
    });
    const result = readLog(standardOutput.bytes(), { exit: exit });
    if(result.answer !== 'Read') {
        throw new Error("the record doesn't read: " + result.refusal.message);
    }
    return { exit: exit, record: result.objects.map((read) => describe(read.object)) };
}

// An object in a few words: a Failure with its step and message, a step's end or the run's with its outcome, any other
// by its type.
function describe(object: RecordObject): string {
    switch(object.type) {
        case 'Failure':
            return 'Failure ' + object.step + ': ' + object.message;
        case 'StepEnded':
            return 'Ended ' + object.name + ' ' + object.outcome;
        case 'End':
            return 'End ' + object.outcome;
        default:
            return object.type;
    }
}

describeSuite('a crash', function () {
    // A crash while a step runs, from a timer or a promise the step left behind, fails that step with a Failure saying
    // what crashed, even though the step itself never answers; the run goes on failing fast and ends with its End.
    test('while a step runs fails that step', async function () {
        const crashes = new FakeCrashes();
        const ran = await runWithCrashes(
            crashes,
            undefined,
            stepOf('Tests', 'Test', function (): Promise<StepVerdict | undefined> {
                setTimeout(() => crashes.crash(new Error('a timer threw')), 1);
                return new Promise(function () {});
            }),
            stepOf('Speed', 'Measure'),
        );
        expect(ran.exit).toBe(1);
        expect(ran.record).toEqual(['Begin', 'StepStarted', 'Failure Tests: the step crashed outside its own work: a timer threw', 'Ended Tests Failed', 'Ended Speed Skipped', 'End Failed']);
    });

    // A crash while no step runs, here while the machine is read before the first, fails the run: every step is
    // Skipped, and the record still ends with an End that says Failed.
    test('outside any step fails the run, which still ends', async function () {
        const crashes = new FakeCrashes();
        const journal: string[] = [];
        const ran = await runWithCrashes(
            crashes,
            {
                system: 'linux',
                readFile: async function (): Promise<string> {
                    crashes.crash(new Error('a floating rejection'));
                    return '';
                },
            },
            stepOf('Build', 'Build', undefined, journal),
            stepOf('Tests', 'Test', undefined, journal),
        );
        expect(ran.exit).toBe(1);
        expect(journal).toEqual([]);
        expect(ran.record).toEqual(['Begin', 'Ended Build Skipped', 'Ended Tests Skipped', 'End Failed']);
    });
});

describeSuite('a sink a step hands a tool', function () {
    // A sink that throws as the tool's output arrives would throw where no one hears it; runTool keeps the throw and,
    // once the tool has ended, throws ToolStopped saying it, so the step fails with the sink's own words.
    test('that throws is said once the tool ends', async function () {
        const tools = new FakeTools(async function (_signal, command) {
            command.standardOutput.write(bytesOf('a report\n'));
            return { code: 0 };
        });
        let thrown: unknown;
        const project = verifyProject(
            stepOf('Tests', 'Test', async function (context) {
                try {
                    await context.runTool({
                        name: 'reporter',
                        standardOutput: {
                            write: function (): void {
                                throw new Error('the report has no header');
                            },
                        },
                    });
                }
                catch(error) {
                    thrown = error;
                    throw error;
                }
                return undefined;
            }),
        );
        const ran = await runVerb(project, { arguments: ['verify'], directory: scratch.directory(), tools: tools.runner() });
        expect(ran.exit).toBe(1);
        expect(thrown).toBeInstanceOf(ToolStopped);
        expect(messageOf(thrown)).toBe("reporter's output couldn't be handed on: the report has no header");
        expect(recordOf(ran)).toEqual([
            'Begin Verify',
            'Started Tests',
            "Failure Tests: reporter's output couldn't be handed on: the report has no header",
            'Ended Tests Failed',
            'End Failed',
        ]);
    });
});

describeSuite('a deadline', function () {
    // Node runs a timer longer than about 24.8 days at once; a 30-day deadline must instead leave a short step to pass.
    test('past the longest timer does not pass at once', async function () {
        const project: Project = {
            name: 'example',
            verify: {
                deadlineMilliseconds: 30 * 24 * 60 * 60 * 1000,
                steps: [
                    stepOf('Tests', 'Test', async function () {
                        await new Promise((resolve) => setTimeout(resolve, 20));
                        return undefined;
                    }),
                ],
            },
        };
        const ran = await runVerb(project, { arguments: ['verify'], directory: scratch.directory() });
        expect(ran.exit).toBe(0);
    });
});
