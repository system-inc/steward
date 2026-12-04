// What the steward's own tests share: a run through an Environment built by hand, its record read back and said in a
// word or two an object, scripted steps and projects, a ToolRunner that starts nothing, and temporary directories
// that a test file removes when it ends.

import * as NodeFileSystem from 'node:fs';
import * as NodeOperatingSystem from 'node:os';
import * as NodePath from 'node:path';

import type { Phase } from '../../source/record/Objects.ts';
import type { ReadObject, ReadResult } from '../../source/record/Reader.ts';
import { readFile, readLog } from '../../source/record/Reader.ts';
import type { Context } from '../../source/steward/Context.ts';
import type { MachineReader } from '../../source/steward/Machine.ts';
import type { Project, Step, StepVerdict } from '../../source/steward/Project.ts';
import { run } from '../../source/steward/Run.ts';
import type { ToolCommand, ToolExit, ToolRunner } from '../../source/steward/Tools.ts';
import { fakeClock, MemorySink } from '../support/Harness.ts';

// How long a test waits on something the skeleton should end on its own, so a skeleton that never ends it fails the
// test rather than hanging the suite.
export const GuardMilliseconds = 5000;

// A commit a runner might hand as its candidate.
export const ExampleCommit = '0123456789abcdef0123456789abcdef01234567';

// One directory under the system's temporary directory, holding every directory a test file makes, removed whole
// when the file ends.
export class Scratch {
    readonly root: string;

    constructor(prefix: string) {
        this.root = NodeFileSystem.mkdtempSync(NodePath.join(NodeOperatingSystem.tmpdir(), prefix));
    }

    // A fresh, empty directory of its own.
    directory(): string {
        return NodeFileSystem.mkdtempSync(NodePath.join(this.root, 'case-'));
    }

    remove(): void {
        NodeFileSystem.rmSync(this.root, { recursive: true, force: true });
    }
}

// Writes each file, by its path relative to directory with forward slashes, making the directories it needs.
export function layFiles(directory: string, files: Readonly<Record<string, string>>): void {
    for(const [path, content] of Object.entries(files)) {
        const full = NodePath.join(directory, ...path.split('/'));
        NodeFileSystem.mkdirSync(NodePath.dirname(full), { recursive: true });
        NodeFileSystem.writeFileSync(full, content);
    }
}

// How one test runs a verb: its arguments, the project's root, the variables a runner hands it, whether standard
// output is a terminal, and the fakes that run its outside tools and read its machine, none when absent.
export interface Setup {
    readonly arguments: ReadonlyArray<string>;
    readonly directory: string;
    readonly variables?: ReadonlyMap<string, string>;
    readonly terminal?: boolean;
    readonly tools?: ToolRunner;
    readonly machine?: MachineReader;
}

// What one run left: its exit code, both streams as text, and its root.
export interface Ran {
    readonly exit: number;
    readonly standardOutput: string;
    readonly standardError: string;
    readonly directory: string;
}

// Runs a project through run with an Environment built by hand, never the real process's.
export async function runVerb(project: Project, given: Setup): Promise<Ran> {
    const standardOutput = new MemorySink();
    const standardError = new MemorySink();
    const exit = await run(project, given.arguments, {
        standardOutput: standardOutput,
        standardError: standardError,
        variables: given.variables ?? new Map(),
        workingDirectory: given.directory,
        standardOutputIsTerminal: given.terminal ?? false,
        now: fakeClock(),
        ...(given.tools !== undefined ? { tools: given.tools } : {}),
        ...(given.machine !== undefined ? { machine: given.machine } : {}),
    });
    return { exit: exit, standardOutput: standardOutput.text(), standardError: standardError.text(), directory: given.directory };
}

export type RecordRead = Extract<ReadResult, { readonly answer: 'Read' }>;

// Reads the record framed on a run's standard output, throwing unless it reads whole.
export function readRunLog(ran: Ran): RecordRead {
    const result = readLog(new TextEncoder().encode(ran.standardOutput), { exit: ran.exit });
    if(result.answer !== 'Read') {
        throw new Error('the record on standard output refused for ' + result.refusal.reason + '\nstandard output:\n' + ran.standardOutput);
    }
    return result;
}

// Reads the record a run wrote to a file, throwing unless it reads whole.
export function readRunFile(path: string, exit: number): RecordRead {
    const result = readFile(NodeFileSystem.readFileSync(path), { exit: exit });
    if(result.answer !== 'Read') {
        throw new Error('the record in ' + path + ' refused for ' + result.refusal.reason);
    }
    return result;
}

// Says each object in a word or two, so a test compares a whole record at a glance.
export function describeObjects(objects: ReadonlyArray<ReadObject>): string[] {
    return objects.map(function (read): string {
        const object = read.object;
        switch(object.type) {
            case 'Begin':
                return 'Begin ' + object.verb;
            case 'StepStarted':
                return 'Started ' + object.name;
            case 'StepEnded':
                return 'Ended ' + object.name + ' ' + object.outcome;
            case 'UnitEnded':
                return 'Unit ' + object.step + ' ' + object.name;
            case 'Count':
                return 'Count ' + object.name + ' ' + String(object.value);
            case 'Finding':
                return 'Finding ' + object.step + ' ' + object.file + ' ' + object.rule;
            case 'Failure':
                return 'Failure ' + object.step + ': ' + object.message;
            case 'Metric':
                return 'Metric ' + object.name;
            case 'Event':
                return 'Event ' + object.name;
            case 'Artifact':
                return 'Artifact ' + object.step + ' ' + object.name;
            case 'Baseline':
                return 'Baseline ' + object.value;
            case 'Landing':
                return 'Landing ' + object.tree;
            case 'End':
                return 'End ' + object.outcome;
            default:
                return object.type;
        }
    });
}

// The record a run framed on its standard output, an object a line.
export function recordOf(ran: Ran): string[] {
    return describeObjects(readRunLog(ran).objects);
}

// A scripted step: it notes its name in journal when given one, then does what it is given, passing when given
// nothing.
export function stepOf(name: string, phase: Phase, does?: (context: Context) => Promise<StepVerdict | undefined>, journal?: string[]): Step {
    return {
        name: name,
        phase: phase,
        run: async function (context: Context): Promise<StepVerdict | undefined> {
            journal?.push(name);
            if(does === undefined) {
                return undefined;
            }
            return does(context);
        },
    };
}

// A project named example that holds one verb, verify, with the steps given.
export function verifyProject(...steps: Step[]): Project {
    return { name: 'example', verify: { steps: steps } };
}

// A promise and the means to settle it from outside, for a value a step hands back to its test.
export class Deferred<Value> {
    readonly promise: Promise<Value>;
    resolve: (value: Value) => void = function () {};
    settled = false;

    constructor() {
        this.promise = new Promise<Value>((resolve) => {
            this.resolve = (value: Value): void => {
                this.settled = true;
                resolve(value);
            };
        });
    }
}

// Waits for promise, rejecting once GuardMilliseconds pass first, saying what never came.
export async function within<Value>(promise: Promise<Value>, saying: string): Promise<Value> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const guard = new Promise<never>(function (_resolve, reject) {
        timer = setTimeout(() => reject(new Error(saying + ' within ' + String(GuardMilliseconds) + 'ms')), GuardMilliseconds);
    });
    try {
        return await Promise.race([promise, guard]);
    }
    finally {
        clearTimeout(timer);
    }
}

// Settles once signal is aborted, or rejects once GuardMilliseconds pass, so a fake that waits on its signal fails
// its test rather than hanging the suite when nothing aborts it.
export function untilAborted(signal: AbortSignal): Promise<void> {
    return new Promise<void>(function (resolve, reject) {
        if(signal.aborted) {
            resolve();
            return;
        }
        const timer = setTimeout(() => reject(new Error('the signal was never aborted')), GuardMilliseconds);
        signal.addEventListener(
            'abort',
            function () {
                clearTimeout(timer);
                resolve();
            },
            { once: true },
        );
    });
}

export function bytesOf(text: string): Uint8Array {
    return new TextEncoder().encode(text);
}

// What a fake tool does when it is run: what it writes to the command's sinks, and how it exits.
export type ToolDoes = (signal: AbortSignal, command: ToolCommand) => Promise<ToolExit>;

// A ToolRunner that starts nothing: every program it is asked for is found under /fake/bin, except those named
// missing, and running one does what the test says, keeping each command it was handed.
export class FakeTools {
    readonly does: ToolDoes;
    readonly missing: ReadonlyArray<string>;
    readonly ran: ToolCommand[] = [];

    constructor(does: ToolDoes, missing: ReadonlyArray<string> = []) {
        this.does = does;
        this.missing = missing;
    }

    runner(): ToolRunner {
        return {
            find: (name: string): string | undefined => (this.missing.includes(name) ? undefined : '/fake/bin/' + name),
            run: (signal: AbortSignal, command: ToolCommand): Promise<ToolExit> => {
                this.ran.push(command);
                return this.does(signal, command);
            },
        };
    }
}
