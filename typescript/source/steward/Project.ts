// What a project declares about its steward, and what Run reads from the process it runs in. A project's own
// steward holds only its own steps and calls Run:
//
//     process.exitCode = await run(project, process.argv.slice(2), fromProcess());

import type { DeclaredEvent, DeclaredMetric, Phase } from '../record/Objects.ts';
import type { ByteSink } from '../record/Writer.ts';
import type { Context } from './Context.ts';
import type { MachineReader, VersionCommand } from './Machine.ts';
import type { ToolRunner } from './Tools.ts';

// Everything a project declares about its steward: who it is, what it needs, what it reads, what it measures and
// prints, and the steps of each verb it holds. Explain is always held and built in.
export interface Project {
    // The project's own name for itself, as Begin carries it.
    readonly name: string;
    // Each toolchain the project needs to its version, for explain's declaration.
    readonly toolchains?: ReadonlyMap<string, string>;
    // How to ask a declared toolchain which version it is, for the record's Machine. Node, declared and not named
    // here, is asked by `node --version`; any other toolchain not named here isn't asked, and the Machine leaves it out.
    readonly toolchainVersions?: ReadonlyMap<string, VersionCommand>;
    // The variables the project reads beyond the STEWARD_ ones, such as a toolchain's root. A step reads one through
    // Context.variable, which reads no variable this list doesn't name.
    readonly inputs?: ReadonlyArray<string>;
    // Every metric the project measures. A step's Metric must be one of them, with the same unit and direction, so a
    // number compared across runs always means the same thing.
    readonly metrics?: ReadonlyArray<DeclaredMetric>;
    // The project's own events. A step's Event must match one, as a runner holding this declaration would require.
    readonly events?: ReadonlyArray<DeclaredEvent>;

    // Each verb the project holds. A verb absent isn't held, and running it is refused, naming it.
    readonly verify?: Verb;
    readonly measure?: Verb;
    readonly release?: Verb;
    readonly generate?: Verb;
}

// One verb a project holds: its steps, its own flags and its deadline.
export interface Verb {
    // Run in the contract's phase order; within a phase, in the order given here.
    readonly steps: ReadonlyArray<Step>;
    // The project's own flags for this verb. None of them may be needed to do the whole job, and an argument no flag
    // names is refused.
    readonly flags?: ReadonlyArray<Flag>;
    // The verb's whole time. Past it, every step's signal is aborted and the verb ends TimedOut, exit 124. Absent
    // means no deadline.
    readonly deadlineMilliseconds?: number;
}

// How a step says it ended when it returns: Passed, or Replayed when its verdict was read from a kept one whose every
// input matches rather than run again, which counts as passed. Returning nothing is Passed. A step that throws Refuse
// or NotNow ends the verb that way, and any other throw is Failed. A step fails with a reason of its own by throwing
// what Context.fail answers.
export type StepVerdict = 'Passed' | 'Replayed';

// One step of a verb, with the project's own name for it and the phase it belongs to.
export interface Step {
    // Unique within the verb, since a record holds each step name once.
    readonly name: string;
    readonly phase: Phase;
    // What the step checks or does, in a line, for --help and explain's declaration. Absent says nothing.
    readonly description?: string;
    readonly run: (context: Context) => Promise<StepVerdict | undefined>;
}

// One flag a project adds to a verb.
export interface Flag {
    // Spelled without its dashes: "quick" is given as --quick.
    readonly name: string;
    // True for a flag given as --name <value> or --name=<value>, false for a switch.
    readonly takesValue: boolean;
    // What the flag does, in a line, for --help.
    readonly help: string;
}

// Everything Run reads from the process it runs in. fromProcess reads it from the real process; a test builds one by
// hand, so nothing in this library touches the real process's variables, streams or clock.
export interface Environment {
    readonly standardOutput: ByteSink;
    readonly standardError: ByteSink;
    // The process's environment variables, each name to its value.
    readonly variables: ReadonlyMap<string, string>;
    // The project's root, an absolute path: a record's path and every generated file are read from it.
    readonly workingDirectory: string;
    // Decides where a record goes when no --record is given: kept back from a person's terminal, framed onto
    // anything else.
    readonly standardOutputIsTerminal: boolean;
    // Reads the clock in milliseconds, for each step's seconds and the verb's.
    readonly now: () => number;
    // Reads the machine the run is on, for the record's Machine object. Absent reads nothing, and the record then
    // holds no Machine.
    readonly machine?: MachineReader;
    // Runs the outside programs a step runs through Context.runTool. Absent runs nothing, and a step that asks is
    // refused, so a test's Environment never starts a real program unless it hands a fake.
    readonly tools?: ToolRunner;
    // Hears what crashes outside any promise a step returns: an exception nothing caught, a rejection nothing handled,
    // a timer that throws. fromProcess listens to the process for them; absent hears nothing.
    readonly crashes?: CrashWatch;
}

// Hears the crashes no step's own promise holds. listen starts handing each crash to onCrash and answers how to stop.
export interface CrashWatch {
    readonly listen: (onCrash: (error: unknown) => void) => () => void;
}
