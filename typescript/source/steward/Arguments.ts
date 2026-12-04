// A steward's command line: a verb, then its flags (contract/Verbs.md, Arguments), and the help that says them.

import type { Verb as RecordVerb } from '../record/Objects.ts';
import { PhaseOrder } from '../record/Objects.ts';
import { declarationOf, describeSteps } from './Explain.ts';
import { FirstParentStepName } from './FirstParent.ts';
import { checkToolchainVersions } from './Machine.ts';
import { writeText } from './Output.ts';
import type { Flag, Project, Verb } from './Project.ts';
import type { ByteSink } from '../record/Writer.ts';

// The flags Run itself reads. A project's flag may not take one of their names.
export const FlagRecord = 'record';
export const FlagHelp = 'help';
export const FlagVersion = 'version';
export const FlagDryRun = 'dry-run';

// The --record destination that prints the record framed on standard output.
export const RecordToLog = 'Log';

// The verbs as a person types them, in the order the contract lists them.
export const VerbWords: ReadonlyArray<{ readonly word: string; readonly verb: RecordVerb; readonly description: string }> = [
    { word: 'verify', verb: 'Verify', description: 'is this change good?' },
    { word: 'measure', verb: 'Measure', description: "how fast is it, on the project's named reference?" },
    { word: 'release', verb: 'Release', description: 'build, sign, package, publish' },
    { word: 'generate', verb: 'Generate', description: 'rebuild everything derived, then fail on drift' },
    { word: 'explain', verb: 'Explain', description: 'what this project checks and needs; a record in plain words' },
];

// A flag's name: small letters and digits, words joined by single dashes.
const flagNamePattern = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/u;

// What the arguments asked for. Parsing reads as far as it can past a problem, so a refused run still knows its
// verb and where its record goes, and can write a record that says Refused.
export interface Invocation {
    // Absent when the arguments name no verb this library knows.
    verb: RecordVerb | undefined;
    word: string;
    // The project's verb, absent for explain and for a verb the project doesn't hold.
    held: Verb | undefined;
    help: boolean;
    // Absent when no --record was given.
    recordDestination: string | undefined;
    // The flags given, each name to its value, empty for a switch.
    readonly flags: Map<string, string>;
    // Explain's argument, the record to read; empty when none was given.
    path: string;
    // Why the verb can't run at all, and the first argument refused.
    verbProblem: string | undefined;
    argumentProblem: string | undefined;
}

// Every flag a verb takes: its project's own and the ones release reads. --record and --help are taken by every verb
// and handled apart.
export function verbFlags(verb: RecordVerb | undefined, held: Verb | undefined): ReadonlyArray<Flag> {
    const flags: Flag[] = [];
    if(verb === 'Release') {
        flags.push(
            { name: FlagVersion, takesValue: true, help: 'the version this release publishes, which it needs' },
            { name: FlagDryRun, takesValue: false, help: 'do every step but Publish, recording Publish Skipped' },
        );
    }
    if(held?.flags !== undefined) {
        flags.push(...held.flags);
    }
    return flags;
}

// The project's own verb for a record verb, absent when it doesn't hold it.
export function heldVerb(project: Project, verb: RecordVerb): Verb | undefined {
    switch(verb) {
        case 'Verify':
            return project.verify;
        case 'Measure':
            return project.measure;
        case 'Release':
            return project.release;
        case 'Generate':
            return project.generate;
        case 'Explain':
            return undefined;
    }
}

// Reads a verb and then its flags. Every flag takes --name value or --name=value, a switch takes --name alone, and an
// argument no flag names is refused, naming it, never ignored.
export function parseArguments(project: Project, argumentsGiven: ReadonlyArray<string>): Invocation {
    const parsed: Invocation = {
        verb: undefined,
        word: '',
        held: undefined,
        help: false,
        recordDestination: undefined,
        flags: new Map(),
        path: '',
        verbProblem: undefined,
        argumentProblem: undefined,
    };
    const first = argumentsGiven[0];
    if(first === undefined) {
        parsed.verbProblem = 'no verb was given; name one of ' + verbList();
        return parsed;
    }
    if(first === '--' + FlagHelp) {
        parsed.help = true;
        // With no verb there is nothing for another argument to belong to, and help that passed over it would tell a
        // person it was taken.
        const beside = argumentsGiven[1];
        if(beside !== undefined) {
            parsed.verbProblem =
                '--help with no verb takes nothing beside it, and was given ' + JSON.stringify(beside) + '; name the verb first, as steward <verb> --help';
        }
        return parsed;
    }
    parsed.word = first;
    parsed.verb = VerbWords.find((known) => known.word === first)?.verb;
    if(parsed.verb === undefined) {
        parsed.verbProblem = JSON.stringify(first) + ' is no verb; name one of ' + verbList();
        return parsed;
    }
    if(parsed.verb !== 'Explain') {
        parsed.held = heldVerb(project, parsed.verb);
        if(parsed.held === undefined) {
            parsed.verbProblem = "this project doesn't hold " + parsed.word;
        }
    }

    const flags = verbFlags(parsed.verb, parsed.held);
    const refuse = function (problem: string): void {
        if(parsed.argumentProblem === undefined) {
            parsed.argumentProblem = problem;
        }
    };
    const remaining = argumentsGiven.slice(1);
    for(let index = 0; index < remaining.length; index++) {
        const argument = remaining[index] ?? '';
        if(!argument.startsWith('--')) {
            // Explain alone takes an argument that isn't a flag: the record to read.
            if(parsed.verb === 'Explain' && parsed.path === '' && argument !== '' && !argument.startsWith('-')) {
                parsed.path = argument;
                continue;
            }
            refuse(parsed.word + " doesn't take the argument " + JSON.stringify(argument));
            continue;
        }
        const spelled = argument.slice(2);
        const equals = spelled.indexOf('=');
        const name = equals < 0 ? spelled : spelled.slice(0, equals);
        const hasValue = equals >= 0;
        let value = equals < 0 ? '' : spelled.slice(equals + 1);
        let known = false;
        let takesValue = false;
        if(name === FlagHelp) {
            known = true;
        }
        else if(name === FlagRecord) {
            known = true;
            takesValue = true;
        }
        else {
            const flag = flags.find((candidate) => candidate.name === name);
            if(flag !== undefined) {
                known = true;
                takesValue = flag.takesValue;
            }
        }
        if(!known) {
            refuse(parsed.word + " doesn't take the argument " + JSON.stringify(argument));
            continue;
        }
        if(!takesValue && hasValue) {
            refuse('--' + name + ' takes no value, and was given ' + JSON.stringify(value));
            continue;
        }
        if(takesValue && !hasValue) {
            const next = remaining[index + 1];
            if(next === undefined) {
                refuse('--' + name + ' needs a value');
                continue;
            }
            index++;
            value = next;
        }
        if(takesValue && value === '') {
            refuse('--' + name + ' was given an empty value');
            continue;
        }
        if(name === FlagHelp) {
            parsed.help = true;
            continue;
        }
        if(name === FlagRecord) {
            if(parsed.recordDestination !== undefined) {
                refuse('--' + name + ' was given twice');
                continue;
            }
            parsed.recordDestination = value;
            continue;
        }
        if(parsed.flags.has(name)) {
            refuse('--' + name + ' was given twice');
            continue;
        }
        parsed.flags.set(name, value);
    }
    // Publishing can't be taken back, so release names the version it publishes before any step runs. Asking for help
    // runs no step, and needs no version.
    if(parsed.verb === 'Release' && parsed.held !== undefined && !parsed.help && !parsed.flags.has(FlagVersion)) {
        refuse('release needs --version, naming the version it publishes');
    }
    return parsed;
}

function verbList(): string {
    return VerbWords.map((known) => known.word).join(', ');
}

// Refuses a project whose declaration a record couldn't hold or a person couldn't call: a step with no name, a name
// used twice, a phase outside the contract's set, or a flag whose name is malformed, repeated or already taken. The
// reason, or undefined when the project reads.
export function validateProject(project: Project): string | undefined {
    for(const known of VerbWords) {
        const held = heldVerb(project, known.verb);
        if(held === undefined) {
            continue;
        }
        const names = new Set<string>();
        for(const [index, step] of held.steps.entries()) {
            if(step.name === '') {
                return "the project's " + known.word + ' step ' + String(index + 1) + ' has no name';
            }
            if(step.name === FirstParentStepName) {
                return "the project's " + known.word + ' names a step ' + step.name + ", which is the library's own step's name";
            }
            if(names.has(step.name)) {
                return "the project's " + known.word + ' names two steps ' + JSON.stringify(step.name) + ', and a record holds each name once';
            }
            if(!PhaseOrder.includes(step.phase)) {
                return "the project's " + known.word + ' step ' + JSON.stringify(step.name) + ' has the phase ' + JSON.stringify(step.phase) + ", which isn't one of the contract's";
            }
            names.add(step.name);
        }
        const flagNames = new Set<string>([FlagRecord, FlagHelp]);
        if(known.verb === 'Release') {
            flagNames.add(FlagVersion);
            flagNames.add(FlagDryRun);
        }
        for(const flag of held.flags ?? []) {
            if(!flagNamePattern.test(flag.name)) {
                return (
                    "the project's " +
                    known.word +
                    ' flag ' +
                    JSON.stringify(flag.name) +
                    " isn't a flag's name: small letters and digits, joined by dashes, given without its leading dashes"
                );
            }
            if(flagNames.has(flag.name)) {
                return "the project's " + known.word + ' flag --' + flag.name + ' is taken already, by ' + known.word + " itself or by another of the project's flags";
            }
            flagNames.add(flag.name);
        }
    }
    return checkToolchainVersions(project);
}

// Says what each verb the project holds does, or what one verb does and every flag it takes.
export function writeHelp(destination: ByteSink, project: Project, parsed: Invocation): void {
    let text = '';
    if(parsed.verb === undefined) {
        text += 'steward <verb> [flags]\n\n';
        for(const known of VerbWords) {
            if(known.verb === 'Explain' || heldVerb(project, known.verb) !== undefined) {
                text += '  ' + known.word.padEnd(10) + ' ' + known.description + '\n';
            }
        }
        text += '\nsteward <verb> --help says what a verb takes.\n';
        writeText(destination, text);
        return;
    }
    for(const known of VerbWords) {
        if(known.verb !== parsed.verb) {
            continue;
        }
        const usage = known.verb === 'Explain' ? 'steward explain [<record>] [flags]' : 'steward ' + known.word + ' [flags]';
        text += usage + '\n\n' + capitalized(known.description) + '\n';
        if(known.verb === 'Explain') {
            text +=
                '\nWith no record, says what this project checks and needs. With a record, a file or a log holding\n' +
                'frames, says in plain words what ran, what failed and why, and what was measured.\n';
        }
    }
    // The steps are said as explain's declaration holds them, in the order they run, so help and explain never tell a
    // person two different things.
    for(const declared of declarationOf(project).verbs) {
        if(declared.verb !== parsed.verb) {
            continue;
        }
        text += '\nSteps, in order:\n' + describeSteps(declared.steps);
        if(declared.steps.length === 0) {
            text += '  none\n';
        }
    }
    text += '\nFlags:\n';
    const lines: Array<readonly [string, string]> = [
        [
            '--record <destination>',
            'where the record goes: Log prints it framed on standard output, a path writes\n' +
                ' '.repeat(30) +
                "it to that file; with none, framed when standard output isn't a terminal",
        ],
    ];
    for(const flag of verbFlags(parsed.verb, parsed.held)) {
        lines.push(['--' + flag.name + (flag.takesValue ? ' <value>' : ''), flag.help]);
    }
    lines.push(['--help', 'say this, and run nothing']);
    for(const [spelled, help] of lines) {
        text += '  ' + spelled.padEnd(26) + '  ' + help + '\n';
    }
    writeText(destination, text);
}

function capitalized(text: string): string {
    return text.charAt(0).toUpperCase() + text.slice(1);
}
