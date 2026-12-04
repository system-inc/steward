// How a step runs an outside program: found on the path, run under the step's signal with exactly the variables it
// is handed, what it says passed on line by line with the project's root taken out, and its end kept for a Failure.

import * as NodeChildProcess from 'node:child_process';
import * as NodeFileSystem from 'node:fs';
import * as NodePath from 'node:path';

import { compareCodePoints, failureLines } from '../record/Encode.ts';
import { encodeUtf8 } from '../record/Json.ts';
import { relativeToRoots } from '../record/Roots.ts';
import { isRelativePath } from '../record/Shape.ts';
import type { ByteSink } from '../record/Writer.ts';

// How much of what a tool said runTool keeps: its last 4 MiB, many times what a Failure's lines hold, and bounded so a
// tool that talks without end can't take the machine's memory with it.
export const ToolOutputKept = 4 * 1024 * 1024;

// How long a line runTool holds back while it waits for the line to end. A root split across two writes is taken out
// only once the line is whole, and a line longer than this is passed on as it stands.
const lineHeldMost = 64 * 1024;

// How long runTool waits, once a tool has exited, for its output to end when the Tool names no bound of its own. A
// tool's output ends when every program holding it has closed it, and a program the tool started and left running may
// hold it long after the tool is gone.
export const DefaultHeldOutputBoundMilliseconds = 10000;

// How a run starts outside programs for its steps. fromProcess wires the real ones; a test hands fakes, so no test
// starts a program.
export interface ToolRunner {
    // The path of the program a name names, looked up on the path the steward runs with, or undefined when it isn't
    // there.
    readonly find: (name: string) => string | undefined;
    // Runs one program until it exits and answers how it exited. It stops the program when signal is aborted, and
    // rejects only when the program couldn't be started or waited for. It may answer before the program's output has
    // ended, since something the program started can hold it open after the program is gone: the ToolExit says how
    // runTool waits for the rest, and how it stops waiting.
    readonly run: (signal: AbortSignal, command: ToolCommand) => Promise<ToolExit>;
}

// How a program a ToolRunner ran exited, and how to wait for the rest of its output.
export interface ToolExit {
    // The code it exited with: 0, another code, or -1 when a signal stopped it.
    readonly code: number;
    // Settles once nothing more of the program's output will be written to the command's sinks. Absent means it has
    // ended already, as it has for a runner that answers only once all of it is read.
    readonly outputEnded?: Promise<void>;
    // Gives up on output still held open: what is still being read stops, and outputEnded then settles promptly.
    // runTool calls it once the output has stayed open past the tool's bound, so a runner that sets outputEnded sets
    // this too, or a run whose output is never let go waits on it without end.
    readonly stopReading?: () => void;
}

// One program for a ToolRunner to run.
export interface ToolCommand {
    // The program, as find answered it.
    readonly path: string;
    readonly arguments: ReadonlyArray<string>;
    // Where it runs, an absolute path under the project's root.
    readonly directory: string;
    // Every variable the program runs with, as name=value, sorted by name and each name once: the run's own variables
    // with the Tool's set over them and its unset taken out. A runner hands the program these, and nothing of its own
    // process's.
    readonly variables: ReadonlyArray<string>;
    // What the program reads on its standard input, empty when the Tool gives none, so a program never reads the
    // steward's own standard input.
    readonly standardInput: Uint8Array;
    // Take what the program writes on each stream. They may be the same sink.
    readonly standardOutput: ByteSink;
    readonly standardError: ByteSink;
}

// An outside program a step asks runTool to run.
export interface Tool {
    // The program, found on the path the steward runs with.
    readonly name: string;
    readonly arguments?: ReadonlyArray<string>;
    // Where it runs, relative to the project's root with forward slashes. Absent is the root.
    readonly directory?: string;
    // When set, takes what the tool writes on standard output, whole and as written, for a step that reads it, such as
    // one that parses a tool's report. The result's output then keeps standard error alone. Unset, both streams go to
    // the output.
    readonly standardOutput?: ByteSink;
    // What the tool reads on its standard input. Absent is none: the tool reads an empty input, never the steward's
    // own.
    readonly standardInput?: Uint8Array;
    // Set for the tool over the run's own variables, replacing any of the same name, and unset names variables of the
    // run's that the tool runs without. Neither ever reads the process's own variables. A name in both is an error to
    // the step, since the step asked for two things at once.
    readonly variables?: ReadonlyMap<string, string>;
    readonly unset?: ReadonlyArray<string>;
    // How long runTool waits, once the tool has exited, for its output to end. Past it runTool stops waiting, keeps
    // what was said, and the result's heldOutput says so. Absent is DefaultHeldOutputBoundMilliseconds.
    readonly heldOutputBoundMilliseconds?: number;
    // When set, stops the tool when it is aborted, as the step's own signal does at the verb's deadline. A step that
    // runs tools side by side and fails fast hands each the same stop and aborts it when one goes red, so every stop is
    // still the runner's signal to the process its own start returned, and nothing else. A tool this stopped rejects
    // with the stop's reason.
    readonly stop?: AbortSignal;
}

// How a tool's run ended, and what it said.
export class ToolResult {
    // The program's name, as the step gave it.
    readonly tool: string;
    // The code the tool exited with, -1 when a signal stopped it.
    readonly exitCode: number;
    // The end of what the tool said, at most ToolOutputKept bytes, with the project's root taken out of each line.
    readonly output: Uint8Array;
    // How many bytes the tool said before output that weren't kept, 0 when output is all of it.
    readonly outputCut: number;
    // How long it ran, until its output ended or runTool stopped waiting for it.
    readonly seconds: number;
    // True when the tool exited and something it started still held its output open past the tool's bound, so runTool
    // stopped waiting and output holds what was said until then. It fails nothing by itself: the step decides, and
    // heldOutputMessage words it.
    readonly heldOutput: boolean;

    constructor(tool: string, exitCode: number, output: Uint8Array, outputCut: number, seconds: number, heldOutput: boolean) {
        this.tool = tool;
        this.exitCode = exitCode;
        this.output = output;
        this.outputCut = outputCut;
        this.seconds = seconds;
        this.heldOutput = heldOutput;
    }

    // Whether the tool exited with any code but 0.
    failed(): boolean {
        return this.exitCode !== 0;
    }

    // What the tool said, as text.
    outputText(): string {
        return new TextDecoder().decode(this.output);
    }

    // In a sentence a step can give a Failure, that the tool exited and something it started still held its output,
    // and empty when nothing did.
    heldOutputMessage(): string {
        if(!this.heldOutput) {
            return '';
        }
        return this.tool + ' exited, and something it started still held its output open, so the steward stopped waiting and kept what was said until then';
    }

    // The output's last lines held to a Failure's bounds, ready for its lines: at most 30, the first saying how many
    // came before when there were more, each at most 400 characters. When the output was cut, its first line is left
    // out, since it may be the end of a line whose start wasn't kept. When the output was held open past its bound,
    // the last line is heldOutputMessage, so a Failure built from them says why the output may stop short.
    lines(): string[] | undefined {
        let text = this.outputText();
        if(this.outputCut > 0) {
            const newline = text.indexOf('\n');
            text = newline < 0 ? '' : text.slice(newline + 1);
        }
        text = text.replace(/[\r\n]+$/u, '');
        const lines = text === '' ? [] : text.split('\n').map((line) => line.replace(/\r$/u, ''));
        if(this.heldOutput) {
            lines.push(this.heldOutputMessage());
        }
        if(lines.length === 0) {
            return undefined;
        }
        return failureLines(lines);
    }
}

// The variables a tool runs with: the run's own, with the tool's set over them and its unset taken out, as name=value
// sorted by name, each name once, so the same run hands the same tool the same list. Throws for a name both set and
// unset, or one no program could be handed.
export function toolVariables(runVariables: ReadonlyMap<string, string>, tool: Tool): string[] {
    for(const name of tool.variables?.keys() ?? []) {
        if(name === '' || name.includes('=') || name.includes('\u0000')) {
            throw new Error('steward: ' + tool.name + ' is given a variable named ' + JSON.stringify(name) + ', and a variable\'s name is not empty and holds no = or NUL');
        }
    }
    for(const name of tool.unset ?? []) {
        if(tool.variables?.has(name) === true) {
            throw new Error('steward: ' + tool.name + ' is given the variable ' + name + " both to set and to unset, and a tool's variable is one or the other");
        }
    }
    const merged = new Map(runVariables);
    for(const [name, value] of tool.variables ?? []) {
        merged.set(name, value);
    }
    for(const name of tool.unset ?? []) {
        merged.delete(name);
    }
    return [...merged.keys()].sort(compareCodePoints).map((name) => name + '=' + (merged.get(name) ?? ''));
}

// Waits for a program's output to end once it has exited, for at most bound, and answers whether it was still held
// open then. Past the bound it stops the reading and waits only for the readers to return, which they do promptly,
// so what was kept is never read while a reader may still write to it.
export async function awaitOutput(exit: ToolExit, boundMilliseconds: number): Promise<boolean> {
    const outputEnded = exit.outputEnded;
    if(outputEnded === undefined) {
        return false;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const boundPassed = new Promise<'Bound'>(function (resolve) {
        timer = setTimeout(() => resolve('Bound'), boundMilliseconds);
    });
    const first = await Promise.race([outputEnded.then((): 'Ended' => 'Ended'), boundPassed]);
    clearTimeout(timer);
    if(first === 'Ended') {
        return false;
    }
    exit.stopReading?.();
    await outputEnded;
    return true;
}

// Keeps the last limit bytes written to it, and counts the bytes it let go.
export class TailBuffer {
    readonly limit: number;
    pieces: Uint8Array[] = [];
    kept = 0;
    dropped = 0;

    constructor(limit: number) {
        this.limit = limit;
    }

    write(bytes: Uint8Array): void {
        this.pieces.push(bytes.slice());
        this.kept += bytes.length;
        // Letting go only once twice the limit is held copies each byte at most a few times, however much is said.
        if(this.kept > 2 * this.limit) {
            this.trim();
        }
    }

    trim(): void {
        const excess = this.kept - this.limit;
        if(excess <= 0) {
            return;
        }
        const whole = joinBytes(this.pieces, this.kept);
        this.pieces = [whole.slice(excess)];
        this.kept -= excess;
        this.dropped += excess;
    }

    // The bytes kept, at most the limit, and how many came before them.
    contents(): { readonly bytes: Uint8Array; readonly dropped: number } {
        this.trim();
        return { bytes: joinBytes(this.pieces, this.kept), dropped: this.dropped };
    }
}

// Passes a tool's words on line by line, with the project's root taken out of each, to what runTool keeps and to the
// step's standard error.
export class RootLines implements ByteSink {
    readonly roots: ReadonlyArray<string>;
    readonly kept: TailBuffer;
    readonly person: ByteSink;
    pending: Uint8Array = new Uint8Array(0);

    constructor(roots: ReadonlyArray<string>, kept: TailBuffer, person: ByteSink) {
        this.roots = roots;
        this.kept = kept;
        this.person = person;
    }

    write(bytes: Uint8Array): void {
        let pending = joinBytes([this.pending, bytes], this.pending.length + bytes.length);
        for(;;) {
            const newline = pending.indexOf(0x0a);
            if(newline < 0) {
                break;
            }
            this.pass(pending.subarray(0, newline + 1));
            pending = pending.subarray(newline + 1);
        }
        this.pending = pending.slice();
        if(this.pending.length > lineHeldMost) {
            this.pass(this.pending);
            this.pending = new Uint8Array(0);
        }
    }

    // Passes on a last line the tool left unended.
    flush(): void {
        if(this.pending.length > 0) {
            this.pass(this.pending);
            this.pending = new Uint8Array(0);
        }
    }

    pass(line: Uint8Array): void {
        const relative = encodeUtf8(relativeToRoots(new TextDecoder().decode(line), this.roots));
        this.kept.write(relative);
        // A standard error that can't be written to loses only the copy a person would have read; the result still
        // holds the words.
        try {
            this.person.write(relative);
        }
        catch {
            // The words are kept above.
        }
    }
}

function joinBytes(pieces: ReadonlyArray<Uint8Array>, length: number): Uint8Array {
    const joined = new Uint8Array(length);
    let offset = 0;
    for(const piece of pieces) {
        joined.set(piece, offset);
        offset += piece.length;
    }
    return joined;
}

// Checks a tool's directory, relative to the project's root, and answers where it runs.
export function toolDirectory(workingDirectory: string, tool: Tool): string {
    if(tool.directory === undefined || tool.directory === '') {
        return workingDirectory;
    }
    if(!isRelativePath(tool.directory)) {
        throw new Error(
            "steward: a tool runs in a directory relative to the project's root, with no empty, . or .. segment, and was given " + JSON.stringify(tool.directory),
        );
    }
    return NodePath.join(workingDirectory, ...tool.directory.split('/'));
}

// Finds a program on a path, as a shell would: a name holding a slash is taken as it is, and any other is looked for in
// each directory of the path in turn, the first file that can be run winning.
export function findOnPath(name: string, path: string | undefined): string | undefined {
    if(name.includes('/')) {
        return isRunnable(name) ? name : undefined;
    }
    for(const directory of (path ?? '').split(NodePath.delimiter)) {
        if(directory === '') {
            continue;
        }
        const candidate = NodePath.join(directory, name);
        if(isRunnable(candidate)) {
            return candidate;
        }
    }
    return undefined;
}

function isRunnable(path: string): boolean {
    try {
        NodeFileSystem.accessSync(path, NodeFileSystem.constants.X_OK);
        return NodeFileSystem.statSync(path).isFile();
    }
    catch {
        return false;
    }
}

// Runs one program with node:child_process, with the command's variables and none of the process's own, and answers
// once it exits. When signal is aborted, the child process its own spawn returned is stopped, and nothing else: what
// the program started is never signalled. The two output streams are read apart and handed on as each arrives, so
// when both go to one sink, the words keep their order within a stream and arrive between streams as they come.
export function runToolCommand(signal: AbortSignal, command: ToolCommand): Promise<ToolExit> {
    return new Promise<ToolExit>(function (resolve, reject) {
        const environment: Record<string, string> = {};
        for(const entry of command.variables) {
            const equals = entry.indexOf('=');
            if(equals > 0) {
                environment[entry.slice(0, equals)] = entry.slice(equals + 1);
            }
        }
        const child = NodeChildProcess.spawn(command.path, [...command.arguments], {
            cwd: command.directory,
            env: environment,
            stdio: ['pipe', 'pipe', 'pipe'],
            signal: signal,
            // A stop is a kill the program can't trap, as Go's exec stops one, so a tool that handles a polite signal
            // still ends when its step does. It reaches only the child this spawn returned.
            killSignal: 'SIGKILL',
        });
        let outputs = 2;
        let endOutput: () => void = function () {};
        const outputEnded = new Promise<void>(function (resolveEnded) {
            endOutput = resolveEnded;
        });
        const streamEnded = function (): void {
            outputs--;
            if(outputs === 0) {
                endOutput();
            }
        };
        child.stdout.on('data', (chunk: Uint8Array) => command.standardOutput.write(chunk));
        child.stderr.on('data', (chunk: Uint8Array) => command.standardError.write(chunk));
        child.stdout.once('close', streamEnded);
        child.stderr.once('close', streamEnded);
        // A program that exits without reading all of its input ends this write with a broken pipe, which is no
        // failure of the program's.
        child.stdin.on('error', function () {});
        child.stdin.end(command.standardInput);
        let started = false;
        child.once('spawn', function () {
            started = true;
        });
        // Every error is heard, not only the first: an abort ends the child with one, and a later one with no listener
        // would crash the steward.
        child.on('error', function (error) {
            if(!started) {
                reject(error);
            }
        });
        child.once('exit', function (code) {
            // A program that exited never reads its input again, so its input is let go.
            child.stdin.destroy();
            resolve({
                code: code ?? -1,
                outputEnded: outputEnded,
                stopReading: function () {
                    child.stdout.destroy();
                    child.stderr.destroy();
                },
            });
        });
    });
}
