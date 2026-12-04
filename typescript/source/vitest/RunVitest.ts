// The test kit for vitest: runs vitest as one step's tool, reads its JSON report into a unit for each test file, fails
// fast, and writes each unit once, with a Failure for every failed test that says where it failed and how to rerun it
// alone.

import * as NodeFileSystem from 'node:fs';
import * as NodeOperatingSystem from 'node:os';
import * as NodePath from 'node:path';

import type { JsonNode, JsonObject } from '../record/Json.ts';
import { memberOf, numberValue, parseJson } from '../record/Json.ts';
import type { StepOutcome } from '../record/Objects.ts';
import { relativeToRoots } from '../record/Roots.ts';
import { isRelativePath } from '../record/Shape.ts';
import type { Context } from '../steward/Context.ts';
import { StepFailed } from '../steward/Outcomes.ts';
import type { ToolResult } from '../steward/Tools.ts';

// How many failed tests get a Failure of their own; the rest are named in one more, so a run whose every test failed
// can't fill the record's bound on Failures.
const failedTestsShown = 20;

// How to run vitest for one step.
export interface VitestPlan {
    // The program that starts vitest: a name found on the path, or a path holding a slash, relative to the project's
    // root when it isn't absolute. Absent is node_modules/.bin/vitest under where vitest runs.
    readonly program?: string;
    // Where vitest runs, relative to the project's root with forward slashes. Absent is the root.
    readonly directory?: string;
    // Arguments of the project's own after `run`, such as a config or the test files to run.
    readonly arguments?: ReadonlyArray<string>;
    // Whether the first failed test stops the run, as vitest's --bail=1 does. Absent is true: a change that can't pass
    // learns it as soon as one test says so.
    readonly failFast?: boolean;
    // The command a person runs from the project's root to run vitest by hand, the start of every Failure's rerun.
    // Absent is `pnpm vitest run`.
    readonly rerun?: ReadonlyArray<string>;
    // Set for vitest over the run's own variables.
    readonly variables?: ReadonlyMap<string, string>;
}

// One test file as the run read it.
export interface VitestUnit {
    // The file's path relative to the project's root, with forward slashes.
    readonly name: string;
    readonly outcome: StepOutcome;
    readonly seconds: number;
    // How many of its tests passed, failed, and were skipped or never ran.
    readonly passed: number;
    readonly failed: number;
    readonly notRun: number;
}

// What runVitest ran.
export interface VitestRan {
    // Every test file the report names, in its order, each written once to the record as a unit.
    readonly units: ReadonlyArray<VitestUnit>;
    // Why the run is red, in words, and undefined when it went green.
    readonly red: string | undefined;
    // How vitest's run ended.
    readonly tool: ToolResult;
}

// What runVitest throws once a red run's Failures are recorded: a StepFailed, so the step ends Failed with those
// Failures alone and a caller that would go on to publish or land stops here, holding what the run read.
export class VitestRed extends StepFailed {
    readonly ran: VitestRan;

    constructor(ran: VitestRan) {
        super();
        this.name = 'VitestRed';
        this.ran = ran;
    }
}

// Runs vitest once as the step's tool, with its JSON report written to a directory of its own, and reads the report:
// each test file a unit, Passed when every test it holds ran and none failed, Failed when a test failed or the file
// failed outside any test, and Skipped when it judged nothing or wasn't judged whole. Each unit is written to the
// record once, then a Failure for each failed test, up to 20, and one for each file that failed outside a test. A run
// whose exit says it failed when no file says so is red of its own, and so is a report that can't be read: each writes
// a Failure in vitest's own words.
//
// It answers only a green run. A red one throws VitestRed once its Failures are recorded, so the step stops there, as
// a caller that goes on to publish or land after its tests must. runTool's own refusals and stops propagate: vitest not
// found refuses the run, and the verb's deadline stops it.
export async function runVitest(context: Context, plan: VitestPlan): Promise<VitestRan> {
    const reportDirectory = NodeFileSystem.mkdtempSync(NodePath.join(NodeOperatingSystem.tmpdir(), 'steward-vitest-'));
    try {
        const reportPath = NodePath.join(reportDirectory, 'report.json');
        const directory = plan.directory ?? '';
        const runDirectory = directory === '' ? context.workingDirectory : NodePath.join(context.workingDirectory, ...directory.split('/'));
        const program = programOf(plan.program ?? 'node_modules/.bin/vitest', context.workingDirectory, runDirectory);
        const failFast = plan.failFast ?? true;
        // STEWARD_REPLAY needs nothing here: vitest keeps no results to replay a test file from, so every file runs on
        // Kept as it does on None, and the kit never names a unit Replayed.
        const failFastArguments = failFast ? ['--bail=1'] : [];
        const tool = await context.runTool({
            name: program,
            arguments: ['run', '--reporter=json', '--outputFile.json=' + reportPath, '--includeTaskLocation', ...failFastArguments, ...(plan.arguments ?? [])],
            ...(directory !== '' ? { directory: directory } : {}),
            ...(plan.variables !== undefined ? { variables: plan.variables } : {}),
        });
        const reading = new ReportReading(context, plan, runDirectory);
        let reportText: string | undefined;
        try {
            reportText = NodeFileSystem.readFileSync(reportPath, 'utf8');
        }
        catch {
            reportText = undefined;
        }
        const report = reportText === undefined ? undefined : parseJson(reportText);
        if(report?.kind !== 'Object') {
            const red = reportText === undefined ? 'vitest wrote no report' : "vitest's report isn't JSON";
            const lines = tool.lines();
            context.failure({
                message: red + ', so no test file was judged; vitest exited ' + String(tool.exitCode),
                ...(lines === undefined ? {} : { lines: lines }),
                rerun: shellCommand([...rerunPrefix(plan), ...(plan.arguments ?? [])]),
            });
            throw new VitestRed({ units: [], red: red, tool: tool });
        }
        return reading.read(report, tool);
    }
    finally {
        NodeFileSystem.rmSync(reportDirectory, { recursive: true, force: true });
    }
}

// A program named by a path holding a slash is found from where it is said to be: absolute as it stands, or relative
// to where vitest runs; a bare name is looked for on the path.
function programOf(program: string, workingDirectory: string, runDirectory: string): string {
    if(!program.includes('/') || NodePath.isAbsolute(program)) {
        return program;
    }
    const underRun = NodePath.join(runDirectory, ...program.split('/'));
    return NodeFileSystem.existsSync(underRun) ? underRun : NodePath.join(workingDirectory, ...program.split('/'));
}

function rerunPrefix(plan: VitestPlan): ReadonlyArray<string> {
    return plan.rerun ?? ['pnpm', 'vitest', 'run'];
}

// One test of a file, as the report says it.
interface ReportedTest {
    readonly fullName: string;
    readonly status: string;
    readonly seconds: number;
    readonly line: number | undefined;
    readonly failureMessages: ReadonlyArray<string>;
}

// One test file, as the report says it.
interface ReportedFile {
    readonly name: string;
    readonly path: string | undefined;
    readonly status: string;
    readonly message: string;
    readonly seconds: number;
    readonly tests: ReadonlyArray<ReportedTest>;
}

class ReportReading {
    readonly context: Context;
    readonly plan: VitestPlan;
    readonly runDirectory: string;

    constructor(context: Context, plan: VitestPlan, runDirectory: string) {
        this.context = context;
        this.plan = plan;
        this.runDirectory = runDirectory;
    }

    read(report: JsonObject, tool: ToolResult): VitestRan {
        const files: ReportedFile[] = [];
        const results = memberOf(report, 'testResults');
        if(results?.kind === 'Array') {
            for(const item of results.items) {
                if(item.kind === 'Object') {
                    files.push(this.reportedFile(item));
                }
            }
        }
        // Once the run is red, failing fast, vitest stops what it hadn't finished and reports each test it cut off as
        // skipped, the same as one skipped on purpose, so no file holding a skipped test can be told whole.
        const success = memberOf(report, 'success');
        const red = files.some(fileFailed) || tool.failed() || (success?.kind === 'Boolean' && !success.value);
        const units: VitestUnit[] = [];
        const written = new Set<string>();
        for(const file of files) {
            if(written.has(file.name)) {
                continue;
            }
            written.add(file.name);
            const unit = unitOf(file, red);
            units.push(unit);
            const slowest = slowestOf(file);
            this.context.unit({ name: unit.name, outcome: unit.outcome, seconds: unit.seconds, ...(slowest === undefined ? {} : { slowest: slowest }) });
        }
        this.context.count('tests passed', units.reduce((total, unit) => total + unit.passed, 0));
        this.context.count('tests failed', units.reduce((total, unit) => total + unit.failed, 0));

        let redReason: string | undefined;
        let shown = 0;
        let notShown = 0;
        for(const file of files) {
            const failedTests = file.tests.filter((test) => test.status === 'failed');
            for(const test of failedTests) {
                if(shown >= failedTestsShown) {
                    notShown++;
                    continue;
                }
                shown++;
                this.writeTestFailure(file, test);
            }
            if(fileFailed(file) && failedTests.length === 0) {
                this.writeFileFailure(file);
            }
            if(fileFailed(file) && redReason === undefined) {
                redReason = file.name + ' failed';
            }
        }
        if(notShown > 0) {
            this.context.failure({
                message: String(notShown) + ' more tests failed, past the ' + String(failedTestsShown) + ' with a Failure of their own',
                rerun: shellCommand([...rerunPrefix(this.plan), ...(this.plan.arguments ?? [])]),
            });
        }
        if(redReason === undefined && red) {
            redReason = 'vitest exited ' + String(tool.exitCode) + ' and no test file says why';
            const lines = tool.lines();
            this.context.failure({
                message: redReason,
                ...(lines === undefined ? {} : { lines: lines }),
                rerun: shellCommand([...rerunPrefix(this.plan), ...(this.plan.arguments ?? [])]),
            });
        }
        if(redReason !== undefined) {
            throw new VitestRed({ units: units, red: redReason, tool: tool });
        }
        return { units: units, red: undefined, tool: tool };
    }

    reportedFile(item: JsonObject): ReportedFile {
        const absolute = text(item, 'name');
        const fromRoot = NodePath.relative(this.context.workingDirectory, NodePath.isAbsolute(absolute) ? absolute : NodePath.join(this.runDirectory, absolute));
        const path = fromRoot.split(NodePath.sep).join('/');
        const tests: ReportedTest[] = [];
        const assertions = memberOf(item, 'assertionResults');
        if(assertions?.kind === 'Array') {
            for(const assertion of assertions.items) {
                if(assertion.kind !== 'Object') {
                    continue;
                }
                const location = memberOf(assertion, 'location');
                const line = location?.kind === 'Object' ? memberOf(location, 'line') : undefined;
                const messages = memberOf(assertion, 'failureMessages');
                tests.push({
                    fullName: text(assertion, 'fullName'),
                    status: text(assertion, 'status'),
                    seconds: Math.max(0, number(assertion, 'duration') / 1000),
                    line: line?.kind === 'Number' && Number.isSafeInteger(numberValue(line)) && numberValue(line) >= 1 ? numberValue(line) : undefined,
                    failureMessages: messages?.kind === 'Array' ? messages.items.map(textOf) : [],
                });
            }
        }
        return {
            name: isRelativePath(path) ? path : relativeToRoots(absolute, this.context.run.roots),
            path: isRelativePath(path) ? path : undefined,
            status: text(item, 'status'),
            message: text(item, 'message'),
            seconds: Math.max(0, (number(item, 'endTime') - number(item, 'startTime')) / 1000),
            tests: tests,
        };
    }

    writeTestFailure(file: ReportedFile, test: ReportedTest): void {
        const message = test.failureMessages.join('\n');
        this.context.failure({
            where: file.name,
            test: test.fullName,
            ...(file.path !== undefined ? { file: file.path } : {}),
            ...(file.path !== undefined && test.line !== undefined ? { line: test.line } : {}),
            message: firstLine(message, 'the test failed and vitest gave no reason'),
            ...(message !== '' ? { lines: message.split('\n') } : {}),
            rerun: shellCommand([...rerunPrefix(this.plan), file.name, '--testNamePattern', '^' + escapePattern(test.fullName) + '$']),
        });
    }

    writeFileFailure(file: ReportedFile): void {
        this.context.failure({
            where: file.name,
            ...(file.path !== undefined ? { file: file.path } : {}),
            message: firstLine(file.message, 'the test file failed outside any test, and vitest gave no reason'),
            ...(file.message !== '' ? { lines: file.message.split('\n') } : {}),
            rerun: shellCommand([...rerunPrefix(this.plan), file.name]),
        });
    }
}

// Whether a file failed: a test in it failed, or the file did outside any test, as a file that doesn't load does.
function fileFailed(file: ReportedFile): boolean {
    return file.status === 'failed' || file.tests.some((test) => test.status === 'failed');
}

// A file's unit. Failed when it failed; otherwise Passed only when a test of it passed and every test it holds ran or,
// on a green run, was skipped on purpose, and Skipped when it judged nothing or wasn't judged whole. Past the first red
// vitest stops what it hadn't finished, reporting a file it never started as passed with no tests and each test it cut
// off as skipped, so on a red run a file holding any test that didn't run reads Skipped.
function unitOf(file: ReportedFile, red: boolean): VitestUnit {
    const passed = file.tests.filter((test) => test.status === 'passed').length;
    const failed = file.tests.filter((test) => test.status === 'failed').length;
    const neverRan = file.tests.filter((test) => test.status !== 'passed' && test.status !== 'failed' && test.status !== 'skipped' && test.status !== 'todo').length;
    let outcome: StepOutcome = 'Passed';
    if(fileFailed(file)) {
        outcome = 'Failed';
    }
    else if(passed === 0 || neverRan > 0 || (red && passed + failed < file.tests.length)) {
        outcome = 'Skipped';
    }
    return { name: file.name, outcome: outcome, seconds: file.seconds, passed: passed, failed: failed, notRun: file.tests.length - passed - failed };
}

// A file's slowest test, when it ran one.
function slowestOf(file: ReportedFile): { readonly name: string; readonly seconds: number } | undefined {
    let slowest: ReportedTest | undefined;
    for(const test of file.tests) {
        if((test.status === 'passed' || test.status === 'failed') && (slowest === undefined || test.seconds > slowest.seconds)) {
            slowest = test;
        }
    }
    return slowest === undefined ? undefined : { name: slowest.fullName, seconds: slowest.seconds };
}

function firstLine(text: string, otherwise: string): string {
    const line = text.split('\n').find((candidate) => candidate.trim() !== '');
    return line === undefined ? otherwise : line.trim();
}

// A test's full name as a pattern that matches it alone, every character a pattern reads as more than itself escaped.
function escapePattern(name: string): string {
    return name.replace(/[\\^$.*+?()[\]{}|/]/gu, '\\$&');
}

// Text a shell reads as one word as it stands.
const shellSafePattern = /^[A-Za-z0-9_./=:,+-]+$/u;

// A command line a person can paste, each word quoted as it needs.
export function shellCommand(words: ReadonlyArray<string>): string {
    return words.map((word) => (shellSafePattern.test(word) ? word : "'" + word.replaceAll("'", "'\\''") + "'")).join(' ');
}

function text(object: JsonObject, key: string): string {
    const node = memberOf(object, key);
    return node?.kind === 'String' ? node.value : '';
}

function textOf(node: JsonNode): string {
    return node.kind === 'String' ? node.value : '';
}

function number(object: JsonObject, key: string): number {
    const node = memberOf(object, key);
    return node?.kind === 'Number' ? numberValue(node) : 0;
}
