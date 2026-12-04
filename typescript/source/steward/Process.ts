// The one place this library reads the real process: its variables, streams, clock, machine and outside programs.
// A project's own steward runs on it:
//
//     await main(project);

import * as NodeChildProcess from 'node:child_process';
import * as NodeFileSystem from 'node:fs';
import * as NodeOperatingSystem from 'node:os';

import type { Environment, Project } from './Project.ts';
import { findOnPath, runToolCommand } from './Tools.ts';
import { run } from './Run.ts';

// The Environment of the running process.
export function fromProcess(): Environment {
    const variables = new Map<string, string>();
    for(const [name, value] of Object.entries(process.env)) {
        if(value !== undefined) {
            variables.set(name, value);
        }
    }
    let workingDirectory = '';
    try {
        workingDirectory = process.cwd();
    }
    catch {
        // A working directory that can't be read stays empty, and run refuses rather than guess one.
    }
    return {
        standardOutput: {
            write: function (bytes: Uint8Array): void {
                process.stdout.write(bytes);
            },
        },
        standardError: {
            write: function (bytes: Uint8Array): void {
                process.stderr.write(bytes);
            },
        },
        variables: variables,
        workingDirectory: workingDirectory,
        standardOutputIsTerminal: process.stdout.isTTY,
        now: Date.now,
        machine: {
            system: process.platform,
            command: runMachineCommand,
            readFile: (path) => NodeFileSystem.promises.readFile(path, 'utf8'),
            cores: () => NodeOperatingSystem.availableParallelism(),
        },
        tools: {
            find: (name) => findOnPath(name, process.env['PATH']),
            run: runToolCommand,
        },
        crashes: { listen: listenForCrashes },
    };
}

// Hands each exception nothing caught and each rejection nothing handled to onCrash, in place of the process dying
// with a record cut off, and answers how to stop.
function listenForCrashes(onCrash: (error: unknown) => void): () => void {
    const heard = function (error: unknown): void {
        onCrash(error);
    };
    process.on('uncaughtException', heard);
    process.on('unhandledRejection', heard);
    return function (): void {
        process.off('uncaughtException', heard);
        process.off('unhandledRejection', heard);
    };
}

// Runs the verb the process's command line names, then exits with its code once everything written has reached the
// streams, so a runner reads the steward's own exit code and the whole record. A step still running past the verb's
// deadline is left behind: the process exits rather than waiting on it.
export async function main(project: Project): Promise<void> {
    const code = await run(project, process.argv.slice(2), fromProcess());
    await new Promise<void>((resolve) => process.stdout.write('', () => resolve()));
    await new Promise<void>((resolve) => process.stderr.write('', () => resolve()));
    process.exit(code);
}

// Runs one of the machine's reads with its standard input empty, its standard error dropped and the process's own
// variables beside the read's, and stops it when signal is aborted.
function runMachineCommand(signal: AbortSignal, name: string, variables: ReadonlyMap<string, string>, argumentsGiven: ReadonlyArray<string>): Promise<string> {
    return new Promise<string>(function (resolve, reject) {
        const environment: Record<string, string> = {};
        for(const [variable, value] of Object.entries(process.env)) {
            if(value !== undefined) {
                environment[variable] = value;
            }
        }
        for(const [variable, value] of variables) {
            environment[variable] = value;
        }
        NodeChildProcess.execFile(
            name,
            [...argumentsGiven],
            { env: environment, signal: signal, encoding: 'utf8' },
            function (error, standardOutput) {
                if(error !== null) {
                    reject(error);
                    return;
                }
                resolve(standardOutput);
            },
        );
    });
}
