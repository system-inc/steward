// What the record's unit tests share: the two forms a record is written in, a writer run over a list of objects,
// a reader that fails the test unless the record reads, and three whole records a steward could print.

import { expect } from 'vitest';

import type { RecordObject } from '../../source/record/Objects.ts';
import type { ReadOptions, ReadResult } from '../../source/record/Reader.ts';
import { readFile, readLog } from '../../source/record/Reader.ts';
import { Refusal } from '../../source/record/Reasons.ts';
import type { ByteSink } from '../../source/record/Writer.ts';
import { RecordWriter } from '../../source/record/Writer.ts';
import { MemorySink } from '../support/Harness.ts';

export const ExampleCommit = '0123456789abcdef0123456789abcdef01234567';

// One of a record's two destinations, so each test can hold both to the same rule.
export interface RecordForm {
    readonly name: 'Log' | 'File';
    readonly newWriter: (destination: ByteSink) => RecordWriter;
    readonly read: (bytes: Uint8Array, options: ReadOptions) => ReadResult;
}

export const LogForm: RecordForm = {
    name: 'Log',
    newWriter: function (destination) {
        return RecordWriter.toLog(destination);
    },
    read: readLog,
};

export const FileForm: RecordForm = {
    name: 'File',
    newWriter: function (destination) {
        return RecordWriter.toFile(destination);
    },
    read: readFile,
};

export const Forms: ReadonlyArray<RecordForm> = [LogForm, FileForm];

export type ReadRecord = Extract<ReadResult, { readonly answer: 'Read' }>;

// Writes objects through a writer of the form, with roots taken out, and closes it, so any refusal fails the test.
export function writeRecord(form: RecordForm, objects: ReadonlyArray<RecordObject>, roots: ReadonlyArray<string> = []): Uint8Array {
    const sink = new MemorySink();
    const writer = form.newWriter(sink);
    writer.setRoots(roots);
    for(const object of objects) {
        writer.write(object);
    }
    writer.close();
    return sink.bytes();
}

// Reads a record of the form, failing the test unless it reads.
export function readRecord(form: RecordForm, bytes: Uint8Array, options: ReadOptions): ReadRecord {
    const result = form.read(bytes, options);
    if(result.answer !== 'Read') {
        throw new Error('the record written was refused: ' + result.refusal.message);
    }
    return result;
}

export function typedObjects(result: ReadResult): RecordObject[] {
    return result.objects.map((read) => read.object);
}

// The Refusal an action throws, failing the test when it throws anything else or nothing.
export function refusalOf(action: () => void): Refusal {
    try {
        action();
    }
    catch(error) {
        if(error instanceof Refusal) {
            return error;
        }
        throw error;
    }
    throw new Error('the action was not refused');
}

// Whatever an action throws, failing the test when it throws nothing.
export function thrownBy(action: () => void): unknown {
    try {
        action();
    }
    catch(error) {
        return error;
    }
    throw new Error('the action threw nothing');
}

// Text of length code points, ending with the marker the writer leaves on text it cut from a longer one.
export function expectCut(name: string, text: string | undefined, bound: number, from: number): void {
    expect(text, name + ' is absent').toBeDefined();
    const characters = [...(text ?? '')];
    expect(characters.length, name + ' is ' + String(characters.length) + ' characters').toBe(bound);
    expect((text ?? '').endsWith(' [cut from ' + String(from) + ' characters]'), name + ' ends ' + characters.slice(-40).join('')).toBe(true);
}

export function greenVerifyRecord(): RecordObject[] {
    return [
        { type: 'Begin', verb: 'Verify', project: 'example', commit: ExampleCommit },
        {
            type: 'Machine',
            model: 'Mac16,9',
            chip: 'Apple M4 Max',
            cores: 16,
            memoryBytes: 68719476736,
            operatingSystem: 'macOS',
            operatingSystemVersion: '27.2',
            load: 2.4,
            toolchains: new Map([
                ['go', '1.27.4'],
                ['node', '26.1.0'],
            ]),
        },
        { type: 'StepStarted', name: 'Build', phase: 'Build' },
        {
            type: 'UnitEnded',
            step: 'Build',
            name: 'reader',
            outcome: 'Passed',
            seconds: 1.5,
            why: 'its sources changed',
            shard: { index: 2, of: 3 },
            slowest: { name: 'parse', seconds: 0.25 },
        },
        { type: 'StepEnded', name: 'Build', phase: 'Build', outcome: 'Passed', seconds: 41.2 },
        { type: 'StepEnded', name: 'Lint', phase: 'Check', outcome: 'Replayed', seconds: 0.01 },
        { type: 'StepStarted', name: 'Tests', phase: 'Test' },
        { type: 'Count', name: 'tests', value: 1204, step: 'Tests' },
        { type: 'Finding', step: 'Tests', file: 'source/reader.go', line: 12, column: 3, rule: 'Unused', message: 'a value is never read' },
        {
            type: 'Event',
            name: 'BlockBuilt',
            fields: [
                { name: 'block', value: 'stage3' },
                { name: 'units', value: 120 },
                { name: 'vouched', value: true },
            ],
        },
        {
            type: 'StepEnded',
            name: 'Tests',
            phase: 'Test',
            outcome: 'Passed',
            seconds: 778.3,
            parts: [
                { name: 'plain', seconds: 512 },
                { name: 'race', seconds: 266.3, beside: true },
            ],
        },
        { type: 'StepStarted', name: 'Speed', phase: 'Measure' },
        { type: 'Metric', name: 'build', value: 41.2, unit: 's', better: 'Lower', measured: 'Measured' },
        { type: 'Metric', name: 'tests', unit: 's', better: 'Lower', measured: 'Unchanged' },
        { type: 'StepEnded', name: 'Speed', phase: 'Measure', outcome: 'Passed', seconds: 60 },
        { type: 'Baseline', value: '{"build":41.2,"names":["a","b"]}' },
        { type: 'Landing', tree: 'ab'.repeat(20), message: 'Stamp the version' },
        { type: 'End', outcome: 'Passed', seconds: 830.1 },
    ];
}

export function redReleaseRecord(): RecordObject[] {
    return [
        { type: 'Begin', verb: 'Release', project: 'example' },
        { type: 'StepStarted', name: 'Build', phase: 'Build' },
        { type: 'StepEnded', name: 'Build', phase: 'Build', outcome: 'Passed', seconds: 12 },
        { type: 'StepStarted', name: 'Package', phase: 'Package' },
        { type: 'Artifact', step: 'Package', name: 'example.tar.gz', bytes: 1048576, sha256: '0f'.repeat(32) },
        {
            type: 'Failure',
            step: 'Package',
            where: 'archive',
            test: 'TestArchive',
            file: 'package/archive.go',
            line: 40,
            message: 'the archive is missing its manifest',
            lines: ['archive: writing', 'archive: no manifest'],
            rerun: 'go test ./package -run TestArchive',
        },
        { type: 'StepEnded', name: 'Package', phase: 'Package', outcome: 'Failed', seconds: 3 },
        { type: 'StepEnded', name: 'Publish', phase: 'Publish', outcome: 'Skipped', seconds: 0 },
        { type: 'End', outcome: 'Failed', seconds: 15.5 },
    ];
}

export function explainRecord(): RecordObject[] {
    return [
        { type: 'Begin', verb: 'Explain', project: 'example', commit: ExampleCommit },
        {
            type: 'Declaration',
            verbs: [
                {
                    verb: 'Verify',
                    steps: [
                        { name: 'Build', phase: 'Build', description: 'compile every package' },
                        { name: 'Tests', phase: 'Test' },
                    ],
                },
                { verb: 'Measure', steps: [{ name: 'Speed', phase: 'Measure' }] },
            ],
            toolchains: new Map([['go', '1.27.4']]),
            inputs: ['STEWARD_EVENT', 'STEWARD_CACHE', 'EXAMPLE_ROOT'],
            metrics: [{ name: 'build', unit: 's', better: 'Lower' }],
            events: [
                {
                    name: 'BlockBuilt',
                    fields: [
                        { name: 'block', type: 'String' },
                        { name: 'units', type: 'Number' },
                        { name: 'vouched', type: 'Boolean' },
                    ],
                },
            ],
        },
        { type: 'End', outcome: 'Passed', seconds: 0.2 },
    ];
}
