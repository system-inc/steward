// What a step is handed: its signal, the runner's inputs, its verb's flags, the project's root and the output
// streams, and a method for each record object a step may add, each written under the step's own name.

import { Buffer } from 'node:buffer';
import * as NodeFileSystem from 'node:fs';
import * as NodePath from 'node:path';

import type { Artifact, DeclaredEvent, Event, Failure, Finding, Landing, Metric, RecordObject, UnitEnded, Verb as RecordVerb } from '../record/Objects.ts';
import { isLowercaseHex, isRelativePath } from '../record/Shape.ts';
import type { ByteSink, RecordWriter } from '../record/Writer.ts';
import type { Invocation } from './Arguments.ts';
import type { Inputs } from './Inputs.ts';
import { VariableReplay } from './Inputs.ts';
import { messageOf, StepEnded, StepFailed } from './Outcomes.ts';
import type { Environment, Project, Step } from './Project.ts';
import type { Tool } from './Tools.ts';
import { awaitOutput, DefaultHeldOutputBoundMilliseconds, RootLines, TailBuffer, ToolOutputKept, ToolResult, toolDirectory, toolVariables } from './Tools.ts';
import { Refuse } from './Outcomes.ts';
import { writeText } from './Output.ts';

// What a step's Context reads and changes of the run it belongs to.
export interface RunState {
    readonly project: Project;
    readonly environment: Environment;
    readonly invocation: Invocation;
    readonly verb: RecordVerb;
    readonly inputs: Inputs;
    // The project's root as the machine spells it, taken out of every text the run writes or says.
    readonly roots: ReadonlyArray<string>;
    readonly writer: RecordWriter;
    // The tree a step asked to land, held until every step has passed.
    landing: Landing | undefined;
    // Every generated file a step changed or removed.
    readonly generatedChanged: string[];
    // Says a Failure on standard error too, since a person's terminal keeps the record back.
    readonly tellFailure: (failure: Failure) => void;
    readonly secondsSince: (moment: number) => number;
}

export class Context {
    // Aborted when the verb's deadline passes. A step hands it to whatever it waits on.
    readonly signal: AbortSignal;
    // The STEWARD_ variables, already read by their grammar.
    readonly inputs: Inputs;
    // The project's root, an absolute path. Text a step puts in the record names paths relative to it, never this
    // path.
    readonly workingDirectory: string;
    // For a person reading the log, and for what the step's tools say.
    readonly standardOutput: ByteSink;
    readonly standardError: ByteSink;
    readonly step: Step;
    readonly run: RunState;
    ended = false;
    failed = false;

    constructor(signal: AbortSignal, step: Step, run: RunState, standardOutput: ByteSink) {
        this.signal = signal;
        this.inputs = run.inputs;
        this.workingDirectory = run.environment.workingDirectory;
        this.standardOutput = standardOutput;
        this.standardError = run.environment.standardError;
        this.step = step;
        this.run = run;
    }

    // The value of one of the verb's flags: its value when it takes one, empty for a switch, and undefined when it
    // wasn't given.
    flag(name: string): string | undefined {
        return this.run.invocation.flags.get(name);
    }

    // Reads one of the variables the project declares in its inputs. Reading a variable the project doesn't declare
    // throws, which fails the step: a declaration that leaves out what the steward reads would mislead whoever trusts
    // it. The STEWARD_ variables are read already, in inputs.
    variable(name: string): string | undefined {
        if(!(this.run.project.inputs ?? []).includes(name)) {
            throw new Error("the step reads the variable " + name + ", which the project doesn't declare in its inputs");
        }
        return this.run.environment.variables.get(name);
    }

    // Writes one object while the step is open.
    private write(object: RecordObject): void {
        if(this.ended) {
            throw new StepEnded();
        }
        this.run.writer.write(object);
    }

    // Closes the Context to writing once its step is over, answering whether the step recorded a Failure.
    end(): boolean {
        this.ended = true;
        return this.failed;
    }

    // Records one unit of the step's work finished: a test file, a target's build. A Replayed unit is refused when
    // STEWARD_REPLAY is None, since that run reads nothing kept and every unit runs.
    unit(unit: Omit<UnitEnded, 'type' | 'step'>): void {
        if(unit.outcome === 'Replayed' && this.inputs.replay === 'None') {
            throw new Error('steward: the unit ' + JSON.stringify(unit.name) + ' says it was replayed, and ' + VariableReplay + ' is None, so every unit runs');
        }
        this.write({ ...unit, type: 'UnitEnded', step: this.step.name });
    }

    // Records a number the step counted, such as the tests it ran.
    count(name: string, value: number): void {
        this.write({ type: 'Count', name: name, value: value, step: this.step.name });
    }

    // Records something a check reported about the project's own files.
    finding(finding: Omit<Finding, 'type' | 'step'>): void {
        this.write({ ...finding, type: 'Finding', step: this.step.name });
    }

    // Records why the step failed, and answers StepFailed for the step to throw. It is the way to fail a step: a helper
    // that fails through it hands its caller an error, so the caller stops there instead of going on to publish or land
    // what the failed check was guarding. Once the step has ended it throws StepEnded.
    fail(failure: Omit<Failure, 'type' | 'step'>): StepFailed {
        this.failure(failure);
        return new StepFailed();
    }

    // Records why the step failed and returns, so a step that names each of several failures, such as every failing
    // test, records them all before it ends. A step that records a Failure ends Failed even when it returns, since a
    // record that says why a step failed is never read as a pass. A step that fails once, or a helper that fails for
    // its caller, uses fail instead, whose answer stops the caller.
    failure(failure: Omit<Failure, 'type' | 'step'>): void {
        const written: Failure = { ...failure, type: 'Failure', step: this.step.name };
        // The step fails even when the writer refuses the Failure, so a step that catches the refusal still can't pass.
        if(!this.ended) {
            this.failed = true;
        }
        this.write(written);
        this.run.tellFailure(written);
    }

    // Records one measurement. It must be a metric the project declares, with the same unit and the same direction,
    // so a number compared by name across runs always means the same thing.
    metric(metric: Omit<Metric, 'type'>): void {
        const declared = (this.run.project.metrics ?? []).find((candidate) => candidate.name === metric.name);
        if(declared === undefined) {
            throw new Error('steward: the metric ' + JSON.stringify(metric.name) + " isn't one the project declares");
        }
        if(declared.unit !== metric.unit || declared.better !== metric.better) {
            throw new Error(
                'steward: the metric ' +
                    JSON.stringify(metric.name) +
                    ' is declared in ' +
                    declared.unit +
                    ', ' +
                    declared.better +
                    ' is better, and was given in ' +
                    metric.unit +
                    ', ' +
                    metric.better +
                    ' is better',
            );
        }
        this.write({ ...metric, type: 'Metric' });
    }

    // Records an event of the project's own. It must match an event the project declares: its name, every field listed
    // with the type declared, and no declared field missing, as a runner holding the declaration would require.
    event(event: Omit<Event, 'type'>): void {
        checkEventDeclared(this.run.project.events ?? [], event);
        this.write({ ...event, type: 'Event' });
    }

    // Records something the verb produced to keep or publish, with its sha256.
    artifact(artifact: Omit<Artifact, 'type' | 'step'>): void {
        this.write({ ...artifact, type: 'Artifact', step: this.step.name });
    }

    // Records what the next run compares against, handed back to it in STEWARD_BASELINE, as JSON text. A record holds
    // one Baseline.
    baseline(json: string): void {
        this.write({ type: 'Baseline', value: json });
    }

    // Asks the runner to land tree in place of the candidate, with message, when the project changes what lands. Only
    // a verify run of a Land event lands, and only once every step passed, so the landing is held and written after
    // the last step; any other run throws.
    landing(tree: string, message: string): void {
        if(this.ended) {
            throw new StepEnded();
        }
        if(this.run.verb !== 'Verify') {
            throw new Error('steward: only verify lands a change');
        }
        if(this.run.inputs.event !== 'Land') {
            throw new Error("steward: only a Land event lands a change, and this run's event is " + this.run.inputs.event);
        }
        if(!isLowercaseHex(tree, 40)) {
            throw new Error("steward: a landing's tree is 40 lowercase hex digits, and was given " + JSON.stringify(tree));
        }
        if(this.run.landing !== undefined) {
            throw new Error('steward: a run lands one tree, and a landing was given already');
        }
        this.run.landing = { type: 'Landing', tree: tree, message: message };
    }

    // Writes one generated file, path relative to the project's root with forward slashes, when its bytes differ from
    // what is there, and records a Finding with rule Generated for it. Any file that changed fails generate once every
    // step has run, so a runner on a clean checkout fails on drift while a person running it by hand gets the whole
    // tree fixed in one run.
    generated(path: string, content: string | Uint8Array): void {
        if(this.ended) {
            throw new StepEnded();
        }
        if(this.run.verb !== 'Generate') {
            throw new Error('steward: only generate writes generated files');
        }
        this.checkGeneratedPath(path);
        const full = NodePath.join(this.workingDirectory, ...path.split('/'));
        const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
        let mode = 0o644;
        try {
            const existing = NodeFileSystem.readFileSync(full);
            if(Buffer.compare(existing, bytes) === 0) {
                return;
            }
            mode = NodeFileSystem.statSync(full).mode & 0o777;
        }
        catch(error) {
            if(!isMissing(error)) {
                throw new Error('steward: reading ' + path + ': ' + causeOf(error), { cause: error });
            }
        }
        try {
            NodeFileSystem.mkdirSync(NodePath.dirname(full), { recursive: true });
        }
        catch(error) {
            throw new Error('steward: making the directory for ' + path + ': ' + causeOf(error), { cause: error });
        }
        try {
            NodeFileSystem.writeFileSync(full, bytes, { mode: mode });
            NodeFileSystem.chmodSync(full, mode);
        }
        catch(error) {
            throw new Error('steward: writing ' + path + ': ' + causeOf(error), { cause: error });
        }
        this.run.generatedChanged.push(path);
        this.write({ type: 'Finding', step: this.step.name, file: path, rule: 'Generated', message: 'generated again, and its bytes changed: commit it' });
    }

    // Removes a generated file the generators no longer make, path relative to the project's root with forward
    // slashes, when it is there, and records a Finding with rule Generated for it, as generated does for a file whose
    // bytes changed. A directory the removal leaves empty is removed too, up to the project's root, so a generated
    // directory that no longer holds anything doesn't stay behind as one. A path that names nothing changes nothing,
    // and one that names a directory is refused: generate removes files one at a time, by name.
    removeGenerated(path: string): void {
        if(this.ended) {
            throw new StepEnded();
        }
        if(this.run.verb !== 'Generate') {
            throw new Error('steward: only generate removes generated files');
        }
        this.checkGeneratedPath(path);
        const full = NodePath.join(this.workingDirectory, ...path.split('/'));
        let information: NodeFileSystem.Stats;
        try {
            information = NodeFileSystem.lstatSync(full);
        }
        catch(error) {
            if(isMissing(error)) {
                return;
            }
            throw new Error('steward: reading ' + path + ': ' + causeOf(error), { cause: error });
        }
        if(information.isDirectory()) {
            throw new Error('steward: ' + path + ' is a directory, and generate removes files one at a time, by name');
        }
        try {
            NodeFileSystem.unlinkSync(full);
        }
        catch(error) {
            throw new Error('steward: removing ' + path + ': ' + causeOf(error), { cause: error });
        }
        // A directory is removed only when it is empty, so the walk up stops at the first that still holds something,
        // and never reaches past the project's root.
        for(
            let directory = NodePath.dirname(full);
            directory !== this.workingDirectory && directory.startsWith(this.workingDirectory + NodePath.sep);
            directory = NodePath.dirname(directory)
        ) {
            try {
                NodeFileSystem.rmdirSync(directory);
            }
            catch {
                break;
            }
        }
        this.run.generatedChanged.push(path);
        this.write({
            type: 'Finding',
            step: this.step.name,
            file: path,
            rule: 'Generated',
            message: 'no generator makes it any more, so it was removed: commit its removal',
        });
    }

    private checkGeneratedPath(path: string): void {
        if(!isRelativePath(path)) {
            throw new Error(
                "steward: a generated file's path is relative to the project's root, with no empty, . or .. segment, and was given " + JSON.stringify(path),
            );
        }
    }

    // Runs an outside program in a directory under the project's root, and answers how it ended and what it said. What
    // it says is passed on to the step's standard error as it comes, line by line with the project's root taken out,
    // so a person reading the log sees why, and its end is kept in the result for a Failure's lines. The program is
    // stopped when the verb's deadline passes.
    //
    // A program that isn't on the path throws Refuse, naming it, since nothing was judged; so does a run whose
    // Environment was handed no ToolRunner. A program that ran and exited with another code than 0 is no error: the
    // result says it failed, and the step words why. Only a program that couldn't be started, a stop or a deadline
    // throws.
    //
    // Once the program exits, runTool waits for its output to end for at most the tool's held output bound, since a
    // program it left running may hold that output open without end. Past the bound it stops reading, keeps what was
    // said, and the result's heldOutput says so. It never signals what the program left running.
    async runTool(tool: Tool): Promise<ToolResult> {
        const tools = this.run.environment.tools;
        if(tools === undefined) {
            throw new Refuse('this steward was handed no way to run outside tools, so it can\'t run ' + tool.name);
        }
        const directory = toolDirectory(this.workingDirectory, tool);
        const variables = toolVariables(this.run.environment.variables, tool);
        const program = tools.find(tool.name);
        if(program === undefined) {
            throw new Refuse(tool.name + " isn't on the path, and this steward needs it");
        }

        const kept = new TailBuffer(ToolOutputKept);
        const said = new RootLines(this.run.roots, kept, this.standardError);
        // A sink the step hands in may throw, and a runner writes to it as the tool's output arrives, where a throw would
        // reach no one; the first throw is kept and said once the tool has ended.
        const output = new GuardedSink(tool.standardOutput ?? said);
        const errors = new GuardedSink(said);
        // The tool runs under the step's signal, stopped early too when the step's own stop is aborted.
        const stopTool = new AbortController();
        const stopWithStep = (): void => {
            stopTool.abort(this.signal.reason);
        };
        const stopWithTool = (): void => {
            stopTool.abort(tool.stop?.reason);
        };
        this.signal.addEventListener('abort', stopWithStep, { once: true });
        tool.stop?.addEventListener('abort', stopWithTool, { once: true });
        if(this.signal.aborted) {
            stopWithStep();
        }
        else if(tool.stop?.aborted === true) {
            stopWithTool();
        }
        const began = this.run.environment.now();
        let failure: unknown = undefined;
        let code = -1;
        let heldOutput = false;
        try {
            const exit = await tools.run(stopTool.signal, {
                path: program,
                arguments: [...(tool.arguments ?? [])],
                directory: directory,
                variables: variables,
                standardInput: tool.standardInput ?? new Uint8Array(0),
                standardOutput: output,
                standardError: errors,
            });
            code = exit.code;
            heldOutput = await awaitOutput(exit, tool.heldOutputBoundMilliseconds ?? DefaultHeldOutputBoundMilliseconds);
        }
        catch(error) {
            failure = error;
        }
        finally {
            this.signal.removeEventListener('abort', stopWithStep);
            tool.stop?.removeEventListener('abort', stopWithTool);
        }
        said.flush();
        const contents = kept.contents();
        const result = new ToolResult(tool.name, code, contents.bytes, contents.dropped, this.run.secondsSince(began), heldOutput);
        if(heldOutput) {
            // Every reader has stopped by now, so this line follows the tool's last words rather than crossing them.
            writeText(this.standardError, result.heldOutputMessage() + '\n');
        }
        if(this.signal.aborted) {
            throw new ToolStopped(this.signal.reason, result);
        }
        if(stopTool.signal.aborted) {
            throw new ToolStopped(stopTool.signal.reason, result);
        }
        const sinkFailure = output.failure ?? errors.failure;
        if(sinkFailure !== undefined) {
            throw new ToolStopped(new Error(tool.name + "'s output couldn't be handed on: " + messageOf(sinkFailure.thrown), { cause: sinkFailure.thrown }), result);
        }
        if(failure !== undefined) {
            throw new ToolStopped(new Error(tool.name + " couldn't be run: " + causeOf(failure)), result);
        }
        return result;
    }
}

// A sink that keeps the first throw of the one it wraps rather than letting it out, and takes nothing more after it.
class GuardedSink implements ByteSink {
    readonly inner: ByteSink;
    failure: { readonly thrown: unknown } | undefined = undefined;

    constructor(inner: ByteSink) {
        this.inner = inner;
    }

    readonly write = (bytes: Uint8Array): void => {
        if(this.failure !== undefined) {
            return;
        }
        try {
            this.inner.write(bytes);
        }
        catch(thrown) {
            this.failure = { thrown: thrown };
        }
    };
}

// Thrown by runTool when the tool was stopped, by the verb's deadline or the tool's own stop, or couldn't be run at
// all, holding what it said until then.
export class ToolStopped extends Error {
    readonly result: ToolResult;
    readonly stopReason: unknown;

    constructor(reason: unknown, result: ToolResult) {
        super(reason instanceof Error ? reason.message : 'the tool was stopped: ' + String(reason));
        this.name = 'ToolStopped';
        this.stopReason = reason;
        this.result = result;
    }
}

// Holds an event to the project's declaration, in the order a reader handed it checks, throwing at the first that
// fails.
export function checkEventDeclared(declared: ReadonlyArray<DeclaredEvent>, event: Omit<Event, 'type'>): void {
    const match = declared.find((candidate) => candidate.name === event.name);
    if(match === undefined) {
        throw new Error('steward: the event ' + JSON.stringify(event.name) + " isn't one the project declares");
    }
    for(const field of event.fields) {
        const listed = match.fields.find((candidate) => candidate.name === field.name);
        if(listed === undefined) {
            throw new Error('steward: the event ' + event.name + ' has a field ' + JSON.stringify(field.name) + " its declaration doesn't list");
        }
        const given = typeof field.value === 'string' ? 'String' : typeof field.value === 'number' ? 'Number' : 'Boolean';
        if(given !== listed.type) {
            throw new Error('steward: the event ' + event.name + "'s field " + field.name + ' is declared ' + listed.type);
        }
    }
    for(const declaredField of match.fields) {
        if(!event.fields.some((field) => field.name === declaredField.name)) {
            throw new Error('steward: the event ' + event.name + ' lacks its declared field ' + declaredField.name);
        }
    }
}

// Whether a file system error says the file isn't there.
export function isMissing(error: unknown): boolean {
    return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

// A file system error's cause without its path, which is the machine's own: Node writes `CODE: what, call 'path'`, and
// the what is kept.
export function causeOf(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    return message.replace(/^[A-Z]+: /u, '').replace(/, [a-z]+ '.*'$/u, '');
}
