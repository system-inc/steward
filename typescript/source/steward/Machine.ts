// Reads the machine a run is on, for the record's Machine object: every fact read, never told, and a fact that
// can't be read left out rather than guessed.

import type { Machine } from '../record/Objects.ts';
import { compareCodePoints } from '../record/Encode.ts';
import type { Project } from './Project.ts';

// How a run reads the machine it runs on: the commands it runs and the files it reads. fromProcess wires the real
// ones; a test hands fakes, so no test runs sysctl or reads /proc. A reader that reads nothing writes no Machine at
// all, since an object with no fields would say only that nothing was read.
export interface MachineReader {
    // The operating system as Node names it (process.platform), which says what is read: sysctl and sw_vers on
    // darwin, files under /proc and /etc on linux, and on any other only the processors Node knows of.
    readonly system: string;
    // Runs one program, name handed arguments, with variables set beside the process's own, and answers what it
    // printed on standard output. It stops the program when signal is aborted.
    readonly command?: (signal: AbortSignal, name: string, variables: ReadonlyMap<string, string>, argumentsGiven: ReadonlyArray<string>) => Promise<string>;
    // Reads one file whole.
    readonly readFile?: (path: string) => Promise<string>;
    // How many processors Node knows of, read only on a system that has no read of its own.
    readonly cores?: () => number;
    // How long one read may take before its field is left out. Absent is machineReadBoundMilliseconds.
    readonly boundMilliseconds?: number;
}

// How to ask a toolchain which version it is: a program and its arguments, whose output's first line holds the
// version, as `node --version` or `pnpm --version` print it.
export interface VersionCommand {
    // The program, found on the path the steward runs with, or named by its whole path.
    readonly name: string;
    readonly arguments: ReadonlyArray<string>;
    // Set for the program beside the process's own.
    readonly variables?: ReadonlyMap<string, string>;
}

// Asks node its own version when the project declares node and names no other way, as every TypeScript project
// that runs on Node can.
const nodeVersionCommand: VersionCommand = { name: 'node', arguments: ['--version'] };

// How long one read of the machine may run before it is stopped and its field left out, so a command that hangs costs
// the run seconds and never its record. The reads run side by side, so the whole read takes as long as its slowest
// read, and at most this.
const machineReadBoundMilliseconds = 5000;

// The programs a Mac's reads run, by their whole paths, since a runner may hand a path without the sbin directories.
const machineSysctl = '/usr/sbin/sysctl';
const machineSystemVersions = '/usr/bin/sw_vers';

// The files a Linux machine's reads take.
const machineProcessorInfo = '/proc/cpuinfo';
const machineMemoryInfo = '/proc/meminfo';
const machineLoadAverage = '/proc/loadavg';
const machineSystemRelease = '/etc/os-release';

// The largest count a record holds, 2^53 - 1, so a number read past it is left out rather than written as a count a
// reader refuses.
const largestCount = 9007199254740991;

// The patterns each text read from the machine is held to before the record says it. None holds a `/` that could
// start a path, a `:` or an `@` that could make an address, or anything that isn't printable, so a machine that
// answers with something unexpected has that field left out.
// A model's name as the hardware gives it: `Mac16,9`, `Raspberry Pi 4 Model B Rev 1.4`.
const machineModelPattern = /^[A-Za-z0-9][A-Za-z0-9 ,._()+-]{0,63}$/u;
// A processor's brand: `Apple M4 Max`, `AMD EPYC 7763 64-Core Processor`, and Intel's
// `Intel(R) Core(TM) i9-9980HK CPU @ 2.40GHz`, whose `@` is taken only before a clock speed.
const machineChipPattern = /^[A-Za-z0-9][A-Za-z0-9 ,._()+-]{0,63}( @ [0-9]{1,2}\.[0-9]{1,3}GHz)?$/u;
// A system's name as /etc/os-release's NAME gives it: `Ubuntu`, `Fedora Linux`, and `Debian GNU/Linux`, whose one `/`
// can't start a path since the name starts with a letter or digit.
const machineSystemPattern = /^[A-Za-z0-9][A-Za-z0-9 ._()+-]{0,47}(\/[A-Za-z0-9][A-Za-z0-9 ._()+-]{0,15})?$/u;
// A system's version: sw_vers's `27.2`, os-release's VERSION_ID `24.04`.
const machineSystemVersionPattern = /^[0-9A-Za-z][0-9A-Za-z._-]{0,31}$/u;
// A whole number as sysctl and /proc print one.
const machineCountPattern = /^[0-9]{1,16}$/u;
// A load average as sysctl and /proc/loadavg print one.
const machineLoadPattern = /^[0-9]{1,6}(\.[0-9]{1,6})?$/u;
// A toolchain's version once a leading word such as node's `v` is taken off: `24.14.1`, `6.1`, and a prerelease such
// as `1.28rc1` or `22.3.0-nightly`.
const machineVersionPattern = /^[0-9]{1,8}(\.[0-9]{1,8}){1,3}([-+]?[A-Za-z][0-9A-Za-z]{0,15}(\.[0-9A-Za-z]{1,15}){0,3})?$/u;

// Reads each field of the machine by its own command or file, all side by side, each bounded in time and held to its
// pattern. A field whose read failed, ran out its bound, or doesn't fit is left out, and nothing is defaulted.
// Undefined when nothing was read. Aborting signal stops every read still running.
export async function readMachine(signal: AbortSignal, reader: MachineReader, project: Project): Promise<Machine | undefined> {
    const reading = new MachineReading(signal, reader);
    // The toolchains are asked beside the machine's own reads, every read side by side.
    const [facts, toolchains] = await Promise.all([readFacts(reading, reader), readToolchains(reading, project)]);
    if(
        facts.model === undefined &&
        facts.chip === undefined &&
        facts.cores === undefined &&
        facts.memoryBytes === undefined &&
        facts.operatingSystem === undefined &&
        facts.operatingSystemVersion === undefined &&
        facts.load === undefined &&
        toolchains.size === 0
    ) {
        return undefined;
    }
    return {
        type: 'Machine',
        ...(facts.model === undefined ? {} : { model: facts.model }),
        ...(facts.chip === undefined ? {} : { chip: facts.chip }),
        ...(facts.cores === undefined ? {} : { cores: facts.cores }),
        ...(facts.memoryBytes === undefined ? {} : { memoryBytes: facts.memoryBytes }),
        ...(facts.operatingSystem === undefined ? {} : { operatingSystem: facts.operatingSystem }),
        ...(facts.operatingSystemVersion === undefined ? {} : { operatingSystemVersion: facts.operatingSystemVersion }),
        ...(facts.load === undefined ? {} : { load: facts.load }),
        ...(toolchains.size === 0 ? {} : { toolchains: toolchains }),
    };
}

// What the machine says of itself, each fact undefined when it couldn't be read or didn't fit its pattern.
interface MachineFacts {
    readonly model: string | undefined;
    readonly chip: string | undefined;
    readonly cores: number | undefined;
    readonly memoryBytes: number | undefined;
    readonly operatingSystem: string | undefined;
    readonly operatingSystemVersion: string | undefined;
    readonly load: number | undefined;
}

async function readFacts(reading: MachineReading, reader: MachineReader): Promise<MachineFacts> {
    if(reader.system === 'darwin') {
        const [model, chip, cores, memoryBytes, operatingSystemVersion, load] = await Promise.all([
            reading.sysctl('hw.model'),
            reading.sysctl('machdep.cpu.brand_string'),
            reading.sysctl('hw.ncpu'),
            reading.sysctl('hw.memsize'),
            reading.command(machineSystemVersions, new Map(), ['-productVersion']),
            reading.sysctl('vm.loadavg'),
        ]);
        return {
            model: matched(model, machineModelPattern),
            chip: matched(chip, machineChipPattern),
            cores: countOf(cores),
            memoryBytes: countOf(memoryBytes),
            // The platform's own name: a steward running on darwin runs on nothing else.
            operatingSystem: 'macOS',
            operatingSystemVersion: matched(operatingSystemVersion, machineSystemVersionPattern),
            // "{ 3.12 2.90 2.71 }": the first of the three is the one-minute load.
            load: loadOf(firstField(load.replace(/^[{} ]+|[{} ]+$/gu, ''))),
        };
    }
    if(reader.system === 'linux') {
        const [cpuInfo, memoryInfo, osRelease, loadAverage] = await Promise.all([
            reading.file(machineProcessorInfo),
            reading.file(machineMemoryInfo),
            reading.file(machineSystemRelease),
            reading.file(machineLoadAverage),
        ]);
        // "MemTotal:       16303428 kB", in kibibytes whatever the unit says.
        const total = firstValue(memoryInfo, ':', 'MemTotal').split(/\s+/u).filter((part) => part !== '');
        const kibibytes = total.length === 2 && total[1] === 'kB' ? countOf(total[0] ?? '') : undefined;
        return {
            // A board such as a Raspberry Pi names itself in "Model", and x86 names its processor in "model name".
            model: matched(firstValue(cpuInfo, ':', 'Model'), machineModelPattern),
            chip: matched(firstValue(cpuInfo, ':', 'model name'), machineChipPattern),
            cores: processorsIn(cpuInfo),
            memoryBytes: kibibytes !== undefined && kibibytes <= Math.floor(largestCount / 1024) ? kibibytes * 1024 : undefined,
            operatingSystem: matched(unquoted(firstValue(osRelease, '=', 'NAME')), machineSystemPattern),
            operatingSystemVersion: matched(unquoted(firstValue(osRelease, '=', 'VERSION_ID')), machineSystemVersionPattern),
            // "0.52 0.58 0.59 1/389 12345": the first is the one-minute load.
            load: loadOf(firstField(loadAverage)),
        };
    }
    // A system with no read of its own says only what Node knows, and guesses nothing else.
    const cores = reader.cores?.();
    return {
        model: undefined,
        chip: undefined,
        cores: cores !== undefined && Number.isSafeInteger(cores) && cores > 0 ? cores : undefined,
        memoryBytes: undefined,
        operatingSystem: undefined,
        operatingSystemVersion: undefined,
        load: undefined,
    };
}

// Each declared toolchain's version, by name in code point order, for the toolchains the project names a way to ask.
async function readToolchains(reading: MachineReading, project: Project): Promise<ReadonlyMap<string, string>> {
    const names = [...(project.toolchains?.keys() ?? [])].sort(compareCodePoints);
    const versions = await Promise.all(
        names.map(function (name) {
            const asked = project.toolchainVersions?.get(name) ?? (name === 'node' ? nodeVersionCommand : undefined);
            if(asked === undefined) {
                // The project names no way to ask this toolchain its version, so the record leaves it out.
                return Promise.resolve('');
            }
            return reading.command(asked.name, asked.variables ?? new Map(), asked.arguments).then(versionIn);
        }),
    );
    const toolchains = new Map<string, string>();
    for(const [index, name] of names.entries()) {
        const version = versions[index] ?? '';
        if(version !== '') {
            toolchains.set(name, version);
        }
    }
    return toolchains;
}

// One read of the machine: the reader it reads through, each read bounded by its bound, and signal, whose abort stops
// every read.
class MachineReading {
    readonly signal: AbortSignal;
    readonly reader: MachineReader;
    readonly boundMilliseconds: number;

    constructor(signal: AbortSignal, reader: MachineReader) {
        this.signal = signal;
        this.reader = reader;
        this.boundMilliseconds = reader.boundMilliseconds !== undefined && reader.boundMilliseconds > 0 ? reader.boundMilliseconds : machineReadBoundMilliseconds;
    }

    // What a program printed, trimmed, or empty when the reader runs no commands, the program failed, or it ran out
    // its bound. The bound is kept here as well as handed to the program, so a reader that doesn't listen to its
    // signal still costs the run no more than the bound.
    command(name: string, variables: ReadonlyMap<string, string>, argumentsGiven: ReadonlyArray<string>): Promise<string> {
        const command = this.reader.command;
        if(command === undefined || name === '') {
            return Promise.resolve('');
        }
        return this.within((bounded) => command(bounded, name, variables, argumentsGiven));
    }

    // The value of one sysctl key, as `sysctl -n` prints it.
    sysctl(key: string): Promise<string> {
        return this.command(machineSysctl, new Map(), ['-n', key]);
    }

    // A file's text, trimmed, or empty when the reader reads no files, the read failed, or it ran out its bound.
    file(path: string): Promise<string> {
        const readFile = this.reader.readFile;
        if(readFile === undefined) {
            return Promise.resolve('');
        }
        return this.within(() => readFile(path));
    }

    // Runs one read and answers its text, trimmed, or empty when it failed or its bound ended first.
    async within(read: (bounded: AbortSignal) => Promise<string>): Promise<string> {
        const bound = new AbortController();
        const stop = (): void => {
            bound.abort();
        };
        const timer = setTimeout(stop, this.boundMilliseconds);
        this.signal.addEventListener('abort', stop, { once: true });
        if(this.signal.aborted) {
            bound.abort();
        }
        const ended = new Promise<string>(function (resolve) {
            if(bound.signal.aborted) {
                resolve('');
                return;
            }
            bound.signal.addEventListener('abort', () => resolve(''), { once: true });
        });
        let text: string;
        try {
            text = await Promise.race([
                read(bound.signal).then(
                    (output) => output.trim(),
                    () => '',
                ),
                ended,
            ]);
        }
        finally {
            clearTimeout(timer);
            this.signal.removeEventListener('abort', stop);
        }
        // A read that answered just as its bound ended may still have been stopped, so its text is kept only when the
        // bound hadn't ended.
        if(bound.signal.aborted) {
            return '';
        }
        bound.abort();
        return text;
    }
}

// text when it fits pattern, and undefined otherwise.
function matched(text: string, pattern: RegExp): string | undefined {
    return pattern.test(text) ? text : undefined;
}

// A whole number above zero that a record holds as a count, or undefined for anything else.
function countOf(text: string): number | undefined {
    if(!machineCountPattern.test(text)) {
        return undefined;
    }
    const value = Number(text);
    if(value === 0 || value > largestCount) {
        return undefined;
    }
    return value;
}

// A load average, rounded to hundredths, or undefined when text isn't one.
function loadOf(text: string): number | undefined {
    if(!machineLoadPattern.test(text)) {
        return undefined;
    }
    return Math.round(Number(text) * 100) / 100;
}

// text's first whitespace-separated field, or empty when it has none.
function firstField(text: string): string {
    return text.split(/\s+/u).find((field) => field !== '') ?? '';
}

// The value of the first line of text whose key, before separator and trimmed, is key: the form of /proc/cpuinfo's
// "model name\t: Apple M4" and os-release's "NAME=Ubuntu". Empty when no line has it.
function firstValue(text: string, separator: string, key: string): string {
    for(const line of text.split(/\r?\n/u)) {
        const index = line.indexOf(separator);
        if(index >= 0 && line.slice(0, index).trim() === key) {
            return line.slice(index + separator.length).trim();
        }
    }
    return '';
}

// How many processors /proc/cpuinfo lists, one "processor" line each, or undefined for none.
function processorsIn(cpuInfo: string): number | undefined {
    let processors = 0;
    for(const line of cpuInfo.split(/\r?\n/u)) {
        const index = line.indexOf(':');
        if(index >= 0 && line.slice(0, index).trim() === 'processor') {
            processors++;
        }
    }
    return processors === 0 ? undefined : processors;
}

// An os-release value without the one pair of quotes around it, as the file may write it. A value with an escape in
// it keeps its backslash, which no pattern takes, so it is left out rather than misread.
function unquoted(value: string): string {
    const first = value.charAt(0);
    if(value.length >= 2 && (first === '"' || first === "'") && value.endsWith(first)) {
        return value.slice(1, -1);
    }
    return value;
}

// The version a toolchain printed on its output's first line: the first field that reads as a version once a leading
// word such as node's `v` is taken off, as in `v24.14.1` or `Apple Swift version 6.1 (swiftlang-6.1.0.110.21)`.
// Empty when no field does.
export function versionIn(output: string): string {
    const firstLine = output.split('\n')[0] ?? '';
    for(const field of firstLine.split(/\s+/u)) {
        const version = field.replace(/^[A-Za-z]+/u, '');
        if(version.length <= 64 && machineVersionPattern.test(version)) {
            return version;
        }
    }
    return '';
}

// Refuses a way to ask a toolchain's version that names no toolchain the project declares, or names no program, since
// a declaration that says one thing and a record that reads another would mislead whoever compares them. The reason,
// or undefined when every way reads.
export function checkToolchainVersions(project: Project): string | undefined {
    for(const name of [...(project.toolchainVersions?.keys() ?? [])].sort(compareCodePoints)) {
        if(project.toolchains?.has(name) !== true) {
            return 'the project names a way to ask the toolchain ' + JSON.stringify(name) + " its version, and doesn't declare that toolchain";
        }
        if(project.toolchainVersions?.get(name)?.name === '') {
            return "the project's way to ask the toolchain " + JSON.stringify(name) + ' its version names no program';
        }
    }
    return undefined;
}
