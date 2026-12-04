// Holds Context.runTool to what a step may count on when it runs an outside program: the variables, input and
// directory it is handed, what it said passed on and kept with the project's root taken out, how a missing tool or
// runner refuses, and how a deadline, a stop or output held open ends it. Every tool here is a fake; none starts.

import { Buffer } from 'node:buffer';
import * as NodeFileSystem from 'node:fs';
import * as NodePath from 'node:path';

import { afterAll, describe, expect, test } from 'vitest';

import type { Context } from '../../source/steward/Context.ts';
import { ToolStopped } from '../../source/steward/Context.ts';
import type { Project } from '../../source/steward/Project.ts';
import type { Tool, ToolCommand } from '../../source/steward/Tools.ts';
import { ToolOutputKept, ToolResult } from '../../source/steward/Tools.ts';
import { bytesOf, Deferred, FakeTools, recordOf, runVerb, Scratch, stepOf, untilAborted, verifyProject, within } from './Support.ts';

const scratch = new Scratch('steward-tools-');

afterAll(function () {
    scratch.remove();
});

// A project holding verify with one step, Vet, that runs tool and hands seen what it answered, or what it had said
// when it was stopped.
function toolProject(tool: Tool, seen: Deferred<ToolResult>): Project {
    return verifyProject(
        stepOf('Vet', 'Check', async function (context: Context) {
            try {
                seen.resolve(await context.runTool(tool));
            }
            catch(error) {
                if(error instanceof ToolStopped) {
                    seen.resolve(error.result);
                }
                throw error;
            }
            return undefined;
        }),
    );
}

// A fake tool that exits 0 at once, saying nothing.
async function exitsAtOnce(): Promise<{ readonly code: number }> {
    return { code: 0 };
}

describe('a tool that cannot be run', function () {
    // A run whose Environment was handed no ToolRunner refuses a step that asks for one, so no test starts a real
    // program by accident, and nothing was judged.
    test('no runner refuses the run', async function () {
        const ran = await runVerb(toolProject({ name: 'go', arguments: ['vet', './...'] }, new Deferred()), { arguments: ['verify'], directory: scratch.directory() });
        expect(ran.exit).toBe(2);
        expect(recordOf(ran)).toEqual(['Begin Verify', 'Started Vet', 'Ended Vet Skipped', 'End Refused']);
        expect(ran.standardError).toContain("no way to run outside tools, so it can't run go");
    });

    // A tool not on the path refuses the run, naming the tool, and runs nothing.
    test('a tool not on the path refuses the run', async function () {
        const fake = new FakeTools(exitsAtOnce, ['gofmt']);
        const ran = await runVerb(toolProject({ name: 'gofmt', arguments: ['-l', '.'] }, new Deferred()), {
            arguments: ['verify'],
            directory: scratch.directory(),
            tools: fake.runner(),
        });
        expect(ran.exit).toBe(2);
        expect(recordOf(ran)).toEqual(['Begin Verify', 'Started Vet', 'Ended Vet Skipped', 'End Refused']);
        expect(ran.standardError).toContain("gofmt isn't on the path, and this steward needs it");
        expect(fake.ran).toEqual([]);
    });

    // A directory that would leave the project's root fails the step and runs nothing.
    test.each(['../elsewhere', '/elsewhere', 'go/../..'])('the directory %s stays under the root', async function (outside: string) {
        const fake = new FakeTools(exitsAtOnce);
        const ran = await runVerb(toolProject({ name: 'go', directory: outside }, new Deferred()), {
            arguments: ['verify'],
            directory: scratch.directory(),
            tools: fake.runner(),
        });
        expect(ran.exit).toBe(1);
        expect(fake.ran).toEqual([]);
    });

    // A program the runner couldn't start fails the step, saying why.
    test('a program that could not be started fails the step', async function () {
        const fake = new FakeTools(async function () {
            throw new Error('exec format error');
        });
        const seen = new Deferred<ToolResult>();
        const ran = await runVerb(toolProject({ name: 'go' }, seen), { arguments: ['verify'], directory: scratch.directory(), tools: fake.runner() });
        expect(ran.exit).toBe(1);
        expect(recordOf(ran)).toEqual(['Begin Verify', 'Started Vet', "Failure Vet: go couldn't be run: exec format error", 'Ended Vet Failed', 'End Failed']);
        expect(seen.settled).toBe(true);
    });
});

describe('what a tool is handed', function () {
    // The tool found on the path runs in its directory under the root with its arguments; a step that takes standard
    // output gets the tool's words as written; standard error is kept with the root taken out, its unended last line
    // too, and passed on to the step's standard error; a failing exit is a result, not an error.
    test('runs the tool found on the path in its directory', async function () {
        const directory = scratch.directory();
        const fake = new FakeTools(async function (_signal: AbortSignal, command: ToolCommand) {
            command.standardOutput.write(bytesOf('listed ' + command.directory + '/a.go\n'));
            command.standardError.write(bytesOf(command.directory + '/a.go:3: a value is never read\nand the end, unended'));
            return { code: 1 };
        });
        const taken: Uint8Array[] = [];
        const seen = new Deferred<ToolResult>();
        const tool: Tool = {
            name: 'go',
            arguments: ['vet', './...'],
            directory: 'go/steward',
            standardOutput: {
                write: function (bytes: Uint8Array): void {
                    taken.push(bytes.slice());
                },
            },
        };
        const ran = await runVerb(toolProject(tool, seen), { arguments: ['verify'], directory: directory, tools: fake.runner() });
        expect(ran.exit).toBe(0);
        const result = await seen.promise;

        const toolDirectory = NodePath.join(directory, 'go', 'steward');
        expect(fake.ran.map((command) => [command.path, command.arguments, command.directory])).toEqual([['/fake/bin/go', ['vet', './...'], toolDirectory]]);
        expect(Buffer.concat(taken).toString('utf8')).toBe('listed ' + toolDirectory + '/a.go\n');
        expect(result.outputText()).toBe('go/steward/a.go:3: a value is never read\nand the end, unended');
        expect(result.failed()).toBe(true);
        expect(result.exitCode).toBe(1);
        expect(result.outputCut).toBe(0);
        expect(result.lines()).toEqual(['go/steward/a.go:3: a value is never read', 'and the end, unended']);
        expect(ran.standardError).toContain('go/steward/a.go:3: a value is never read\n');
        expect(ran.standardError).not.toContain(directory);
    });

    // A step that doesn't take standard output keeps it beside standard error, in the order the tool wrote them, and
    // a tool given no directory runs at the root.
    test('keeps both streams in order, at the root', async function () {
        const directory = scratch.directory();
        const fake = new FakeTools(async function (_signal: AbortSignal, command: ToolCommand) {
            command.standardOutput.write(bytesOf('first\n'));
            command.standardError.write(bytesOf('second\n'));
            command.standardOutput.write(bytesOf('third\n'));
            return { code: 0 };
        });
        const seen = new Deferred<ToolResult>();
        const ran = await runVerb(toolProject({ name: 'go', arguments: ['run', '.'] }, seen), { arguments: ['verify'], directory: directory, tools: fake.runner() });
        expect(ran.exit).toBe(0);
        const result = await seen.promise;
        expect(result.outputText()).toBe('first\nsecond\nthird\n');
        expect(result.failed()).toBe(false);
        expect(fake.ran.map((command) => command.directory)).toEqual([directory]);
    });

    // The root is taken out of a line only once the line is whole, so a root split across two writes still comes out,
    // and so does the root spelled as the path its links resolve to.
    test('takes the root out of a line split across writes, and out of its resolved spelling', async function () {
        const directory = scratch.directory();
        const resolved = NodeFileSystem.realpathSync(directory);
        const fake = new FakeTools(async function (_signal: AbortSignal, command: ToolCommand) {
            command.standardError.write(bytesOf(command.directory.slice(0, 6)));
            command.standardError.write(bytesOf(command.directory.slice(6) + '/a.go:1: split\n'));
            command.standardError.write(bytesOf(resolved + '/b.go:2: resolved\n'));
            return { code: 0 };
        });
        const seen = new Deferred<ToolResult>();
        const ran = await runVerb(toolProject({ name: 'go' }, seen), { arguments: ['verify'], directory: directory, tools: fake.runner() });
        expect(ran.exit).toBe(0);
        expect((await seen.promise).outputText()).toBe('a.go:1: split\nb.go:2: resolved\n');
        expect(ran.standardError).not.toContain(directory);
        expect(ran.standardError).not.toContain(resolved);
    });

    // A tool runs with the run's own variables, the tool's set over them and its unset taken out, sorted by name and
    // each once; the run's own are left as they were for the next tool.
    test('the variables a tool runs with', async function () {
        const fake = new FakeTools(exitsAtOnce);
        const runVariables = new Map([
            ['PATH', '/usr/bin'],
            ['HOME', '/home/example'],
            ['TOKEN', 'kept from the tool'],
        ]);
        const project = verifyProject(
            stepOf('Vet', 'Check', async function (context: Context) {
                await context.runTool({
                    name: 'go',
                    variables: new Map([
                        ['HOME', '/elsewhere'],
                        ['GOFLAGS', '-mod=readonly'],
                    ]),
                    unset: ['TOKEN', 'NEVER_SET'],
                });
                await context.runTool({ name: 'gofmt' });
                return undefined;
            }),
        );
        const ran = await runVerb(project, { arguments: ['verify'], directory: scratch.directory(), variables: runVariables, tools: fake.runner() });
        expect(ran.exit).toBe(0);
        expect(fake.ran.map((command) => command.variables)).toEqual([
            ['GOFLAGS=-mod=readonly', 'HOME=/elsewhere', 'PATH=/usr/bin'],
            ['HOME=/home/example', 'PATH=/usr/bin', 'TOKEN=kept from the tool'],
        ]);
        expect([...runVariables]).toEqual([
            ['PATH', '/usr/bin'],
            ['HOME', '/home/example'],
            ['TOKEN', 'kept from the tool'],
        ]);
    });

    // A name both set and unset fails the step and runs nothing, since the step asked for two things at once.
    test('a variable both set and unset fails the step', async function () {
        const fake = new FakeTools(exitsAtOnce);
        const tool: Tool = { name: 'go', variables: new Map([['GOFLAGS', '']]), unset: ['GOFLAGS'] };
        const ran = await runVerb(toolProject(tool, new Deferred()), { arguments: ['verify'], directory: scratch.directory(), tools: fake.runner() });
        expect(ran.exit).toBe(1);
        expect(recordOf(ran)).toEqual([
            'Begin Verify',
            'Started Vet',
            "Failure Vet: steward: go is given the variable GOFLAGS both to set and to unset, and a tool's variable is one or the other",
            'Ended Vet Failed',
            'End Failed',
        ]);
        expect(fake.ran).toEqual([]);
    });

    // A variable's name no program could be handed fails the step and runs nothing.
    test('a variable named with an equals sign fails the step', async function () {
        const fake = new FakeTools(exitsAtOnce);
        const tool: Tool = { name: 'go', variables: new Map([['A=B', 'value']]) };
        const ran = await runVerb(toolProject(tool, new Deferred()), { arguments: ['verify'], directory: scratch.directory(), tools: fake.runner() });
        expect(ran.exit).toBe(1);
        expect(ran.standardError).toContain('go is given a variable named "A=B"');
        expect(fake.ran).toEqual([]);
    });

    // A tool reads the input its step gives, and an empty one when the step gives none, never the steward's own.
    test.each([
        { given: 'package main\n', saying: 'the input given' },
        { given: undefined, saying: 'an empty input' },
    ])('standard input is $saying', async function (input: { readonly given: string | undefined }) {
        const fake = new FakeTools(exitsAtOnce);
        const tool: Tool = { name: 'gofmt', ...(input.given !== undefined ? { standardInput: bytesOf(input.given) } : {}) };
        const ran = await runVerb(toolProject(tool, new Deferred()), { arguments: ['verify'], directory: scratch.directory(), tools: fake.runner() });
        expect(ran.exit).toBe(0);
        expect(fake.ran.map((command) => new TextDecoder().decode(command.standardInput))).toEqual([input.given ?? '']);
    });
});

describe('what a tool said', function () {
    // A tool that talks past ToolOutputKept keeps its last bytes, counts the rest as cut, and its lines hold to a
    // Failure's bounds: the last 30, the first saying how many came before, each at most 400 characters.
    test('keeps the end of a long output', async function () {
        const lineCount = 200000;
        const lineOf = (index: number): string => 'line ' + String(index).padStart(6, '0') + " of the tool's long account of itself\n";
        const fake = new FakeTools(async function (_signal: AbortSignal, command: ToolCommand) {
            let chunk = '';
            for(let index = 1; index <= lineCount; index++) {
                chunk += lineOf(index);
                if(chunk.length > 64 * 1024) {
                    command.standardError.write(bytesOf(chunk));
                    chunk = '';
                }
            }
            chunk += 'ü'.repeat(500) + '\n';
            command.standardError.write(bytesOf(chunk));
            return { code: 2 };
        });
        const seen = new Deferred<ToolResult>();
        const ran = await runVerb(toolProject({ name: 'go', arguments: ['test', './...'] }, seen), {
            arguments: ['verify'],
            directory: scratch.directory(),
            tools: fake.runner(),
        });
        expect(ran.exit).toBe(0);
        const result = await seen.promise;
        expect(result.output.length).toBe(ToolOutputKept);
        expect(result.outputCut).toBeGreaterThan(0);
        expect(result.output.length + result.outputCut).toBe(lineCount * bytesOf(lineOf(1)).length + bytesOf('ü'.repeat(500)).length + 1);
        const lines = result.lines() ?? [];
        expect(lines.length).toBe(30);
        expect(lines[0]).toMatch(/^\[the first /u);
        expect(lines[28]).toBe("line 200000 of the tool's long account of itself");
        expect(lines[29]).toMatch(/ \[cut from 500 characters\]$/u);
    });

    // The lines of an output that was cut leave out its first line, which may be the end of one whose start wasn't
    // kept, and drop a carriage return before each newline.
    test('lines of a cut output', function () {
        const result = new ToolResult('go', 1, bytesOf('of a line\r\nwhole one\r\nwhole two\n\n'), 12, 0, false);
        expect(result.lines()).toEqual(['whole one', 'whole two']);
    });

    // A tool that said nothing has no lines, unless its output was held open, which is said.
    test('lines of an empty output', function () {
        expect(new ToolResult('go', 0, new Uint8Array(0), 0, 0, false).lines()).toBeUndefined();
        const held = new ToolResult('go', 0, new Uint8Array(0), 0, 0, true);
        expect(held.lines()).toEqual([held.heldOutputMessage()]);
        expect(new ToolResult('go', 0, new Uint8Array(0), 0, 0, false).heldOutputMessage()).toBe('');
    });

    // Once something the tool started holds its output open past the bound, runTool stops reading, keeps what was
    // said, and says so in the result, its lines and the step's standard error, whatever code the tool exited with.
    test('names output held open past its bound', async function () {
        let stoppedReading = 0;
        const fake = new FakeTools(async function (_signal: AbortSignal, command: ToolCommand) {
            command.standardError.write(bytesOf('vet: one finding\n'));
            let endOutput: () => void = function () {};
            const outputEnded = new Promise<void>(function (resolve) {
                endOutput = resolve;
            });
            // The output ends only once the runner stops reading it, as a pipe a program left running holds does.
            return {
                code: 1,
                outputEnded: outputEnded,
                stopReading: function () {
                    stoppedReading++;
                    endOutput();
                },
            };
        });
        const seen = new Deferred<ToolResult>();
        const tool: Tool = { name: 'go', arguments: ['vet', './...'], heldOutputBoundMilliseconds: 5 };
        const ran = await within(runVerb(toolProject(tool, seen), { arguments: ['verify'], directory: scratch.directory(), tools: fake.runner() }), 'the run ended');
        expect(ran.exit).toBe(0);
        const result = await seen.promise;
        const message = 'go exited, and something it started still held its output open, so the steward stopped waiting and kept what was said until then';
        expect(result.heldOutput).toBe(true);
        expect(result.exitCode).toBe(1);
        expect(result.outputText()).toBe('vet: one finding\n');
        expect(result.heldOutputMessage()).toBe(message);
        expect(result.lines()).toEqual(['vet: one finding', message]);
        expect(ran.standardError).toContain('vet: one finding\n' + message + '\n');
        expect(stoppedReading).toBe(1);
    });

    // Output that ends within the bound after the tool exits is kept whole, nothing is said to be held, and reading
    // is never stopped.
    test('waits for output that ends within its bound', async function () {
        let stoppedReading = 0;
        const fake = new FakeTools(async function (_signal: AbortSignal, command: ToolCommand) {
            const outputEnded = new Promise<void>(function (resolve) {
                setTimeout(function () {
                    command.standardError.write(bytesOf('said after it exited\n'));
                    resolve();
                }, 1);
            });
            return {
                code: 0,
                outputEnded: outputEnded,
                stopReading: function () {
                    stoppedReading++;
                },
            };
        });
        const seen = new Deferred<ToolResult>();
        const ran = await runVerb(toolProject({ name: 'go' }, seen), { arguments: ['verify'], directory: scratch.directory(), tools: fake.runner() });
        expect(ran.exit).toBe(0);
        const result = await seen.promise;
        expect(result.heldOutput).toBe(false);
        expect(result.outputText()).toBe('said after it exited\n');
        expect(result.heldOutputMessage()).toBe('');
        expect(result.lines()).toEqual(['said after it exited']);
        expect(stoppedReading).toBe(0);
    });
});

describe('a tool that is stopped', function () {
    // The verb's deadline aborts a tool still running, the tool answers as a stopped program, and the step that ran it
    // times out.
    test('at the verb deadline', async function () {
        const fake = new FakeTools(async function (signal: AbortSignal) {
            await untilAborted(signal);
            return { code: -1 };
        });
        const seen = new Deferred<ToolResult>();
        const project: Project = {
            name: 'example',
            verify: { steps: toolProject({ name: 'go', arguments: ['test', './...'] }, seen).verify?.steps ?? [], deadlineMilliseconds: 20 },
        };
        const ran = await within(runVerb(project, { arguments: ['verify'], directory: scratch.directory(), tools: fake.runner() }), 'the run ended');
        expect(ran.exit).toBe(124);
        expect(recordOf(ran)).toEqual(['Begin Verify', 'Started Vet', "Failure Vet: the verb's deadline of 20ms passed while this step ran", 'Ended Vet Failed', 'End TimedOut']);
        expect((await within(seen.promise, 'the stopped tool answered')).exitCode).toBe(-1);
    });

    // A tool's own stop aborts that tool alone, which rejects with the stop's reason, while a tool sharing the stop
    // that finished first keeps its result, as a step that fails fast stops its siblings.
    test('by its own stop', async function () {
        const sibling = new Error('a sibling went red');
        const fake = new FakeTools(async function (signal: AbortSignal, command: ToolCommand) {
            if(command.arguments[0] === 'finishes') {
                return { code: 0 };
            }
            await untilAborted(signal);
            return { code: -1 };
        });
        const finished = new Deferred<ToolResult>();
        const stopped = new Deferred<unknown>();
        const project = verifyProject(
            stepOf('Tests', 'Test', async function (context: Context) {
                const stop = new AbortController();
                const waiting = context.runTool({ name: 'go', arguments: ['waits'], stop: stop.signal });
                finished.resolve(await context.runTool({ name: 'go', arguments: ['finishes'], stop: stop.signal }));
                stop.abort(sibling);
                try {
                    await waiting;
                }
                catch(error) {
                    stopped.resolve(error);
                    throw error;
                }
                stopped.resolve(undefined);
                return undefined;
            }),
        );
        const ran = await within(runVerb(project, { arguments: ['verify'], directory: scratch.directory(), tools: fake.runner() }), 'the run ended');
        expect(ran.exit).toBe(1);
        expect((await finished.promise).exitCode).toBe(0);
        const thrown = await stopped.promise;
        if(!(thrown instanceof ToolStopped)) {
            throw new Error('the stopped tool answered ' + String(thrown) + ', not ToolStopped');
        }
        expect(thrown.stopReason).toBe(sibling);
        expect(thrown.message).toBe('a sibling went red');
        expect(thrown.result.exitCode).toBe(-1);
        expect(recordOf(ran)).toEqual(['Begin Verify', 'Started Tests', 'Failure Tests: a sibling went red', 'Ended Tests Failed', 'End Failed']);
    });
});
