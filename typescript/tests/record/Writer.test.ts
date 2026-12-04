// Holds the writer to its promise: whatever it writes reads back as Read, and whatever a reader would refuse it
// refuses first, naming the reader's own reason and field, with the record left as it was.

import { describe, expect, test } from 'vitest';

import type { Failure, RecordObject } from '../../source/record/Objects.ts';
import { BaselineBound, MaximumCount } from '../../source/record/Shape.ts';
import type { Reason } from '../../source/record/Reasons.ts';
import type { ByteSink } from '../../source/record/Writer.ts';
import { EndLinePrefix, FrameLineBound, WriterBroken, WriterClosed } from '../../source/record/Writer.ts';
import { MemorySink } from '../support/Harness.ts';
import {
    ExampleCommit,
    expectCut,
    explainRecord,
    FileForm,
    Forms,
    greenVerifyRecord,
    LogForm,
    readRecord,
    redReleaseRecord,
    refusalOf,
    thrownBy,
    typedObjects,
    writeRecord,
} from './Examples.ts';

// A destination that keeps what it is written until its failingWrite'th write, which throws, as a closed pipe or
// a full disk does.
class FailingSink implements ByteSink {
    readonly kept = new MemorySink();
    readonly failingWrite: number;
    writes = 0;

    constructor(failingWrite: number) {
        this.failingWrite = failingWrite;
    }

    write(bytes: Uint8Array): void {
        this.writes++;
        if(this.writes === this.failingWrite) {
            throw new Error('the disk is full');
        }
        this.kept.write(bytes);
    }
}

// The record written reads back as Read with the same typed objects, on a log and in a file, and the outcome and
// notes the exit and the record agree on.
describe('a written record reads back', function () {
    const records = [
        { name: 'GreenVerify', objects: greenVerifyRecord(), exit: 0, outcome: 'Passed' },
        { name: 'RedRelease', objects: redReleaseRecord(), exit: 1, outcome: 'Failed' },
        { name: 'Explain', objects: explainRecord(), exit: 0, outcome: 'Passed' },
    ];
    for(const record of records) {
        for(const form of Forms) {
            test(record.name + form.name, function () {
                const result = readRecord(form, writeRecord(form, record.objects), { exit: record.exit });
                expect(typedObjects(result)).toEqual(record.objects);
                expect(result.outcome).toBe(record.outcome);
                expect(result.notes).toEqual([]);
            });
        }
    }
});

// An object is on the log before the next is given, so a runner can tell people about it while the steward still
// runs, and the end line waits for close.
test('the writer writes each object as it is given', function () {
    const sink = new MemorySink();
    const writer = LogForm.newWriter(sink);
    writer.write({ type: 'Begin', verb: 'Verify', project: 'example' });
    expect(sink.text().startsWith('steward-record: 1 1/1 ')).toBe(true);
    expect(sink.text()).not.toContain(EndLinePrefix);
    writer.write({ type: 'StepStarted', name: 'Tests', phase: 'Test' });
    expect(sink.text().split('\n').length - 1).toBe(2);
    writer.close();
    expect(sink.text().split('\n').at(-2)?.startsWith(EndLinePrefix + ' 2 ')).toBe(true);
});

// Every text bound: a text at its bound is kept whole, and a longer one is cut to it, counted in code points, ending
// with how long it was. A Failure keeps its last 30 lines, the first saying how many were cut.
describe('the writer shortens text at its bounds', function () {
    const manyLines: string[] = [];
    for(let index = 0; index < 44; index++) {
        manyLines.push('l'.repeat(10) + String.fromCharCode(0x61 + (index % 26)));
    }
    manyLines.push('ü'.repeat(500));
    const objects: RecordObject[] = [
        { type: 'Begin', verb: 'Verify', project: 'p'.repeat(401) },
        { type: 'StepStarted', name: 'Tests', phase: 'Test' },
        { type: 'UnitEnded', step: 'Tests', name: 'unit', outcome: 'Passed', seconds: 1, why: 'w'.repeat(201) },
        { type: 'Finding', step: 'Tests', file: 'a.go', rule: 'Rule', message: 'é'.repeat(4000) },
        { type: 'Failure', step: 'Tests', message: 'é'.repeat(5000), lines: manyLines },
        { type: 'Event', name: 'Said', fields: [{ name: 'text', value: '😀'.repeat(401) }] },
        { type: 'StepEnded', name: 'Tests', phase: 'Test', outcome: 'Failed', seconds: 1 },
        { type: 'End', outcome: 'Failed', seconds: 2 },
    ];
    for(const form of Forms) {
        test(form.name, function () {
            const read = typedObjects(readRecord(form, writeRecord(form, objects), { exit: 1 }));
            const begin = read[0];
            const unit = read[2];
            const finding = read[3];
            const failure = read[4];
            const event = read[5];
            if(begin?.type !== 'Begin' || unit?.type !== 'UnitEnded' || finding?.type !== 'Finding' || failure?.type !== 'Failure' || event?.type !== 'Event') {
                throw new Error('the record read back holds other objects');
            }
            expectCut('project', begin.project, 400, 401);
            expectCut('why', unit.why, 200, 201);
            expect(finding.message).toBe('é'.repeat(4000));
            expectCut('message', failure.message, 4000, 5000);
            expect(failure.lines?.length).toBe(30);
            expect(failure.lines?.[0]).toBe('[the first 16 lines cut, from 45]');
            expect(failure.lines?.[1]).toBe(manyLines[16]);
            expectCut('last line', failure.lines?.[29], 400, 500);
            const said = event.fields[0]?.value;
            expectCut('event text', typeof said === 'string' ? said : undefined, 400, 401);
        });
    }
});

// An object too long for one frame line travels as several, each line within the bound, and reads back whole.
test('the writer cuts a large object into frames', function () {
    const failure: Failure = { type: 'Failure', step: 'Tests', message: '😀'.repeat(4000), lines: Array.from({ length: 30 }, () => '😀'.repeat(400)) };
    const objects: RecordObject[] = [
        { type: 'Begin', verb: 'Verify', project: 'example' },
        { type: 'StepStarted', name: 'Tests', phase: 'Test' },
        failure,
        { type: 'StepEnded', name: 'Tests', phase: 'Test', outcome: 'Failed', seconds: 1 },
        { type: 'End', outcome: 'Failed', seconds: 2 },
    ];
    const output = writeRecord(LogForm, objects);
    // A log's frames are ASCII, so a line's characters are its bytes.
    const lines = new TextDecoder().decode(output).split('\n');
    for(const line of lines) {
        expect(line.length).toBeLessThanOrEqual(FrameLineBound);
    }
    expect(lines.filter((line) => line.startsWith('steward-record: 3 ')).length).toBeGreaterThanOrEqual(5);
    expect(typedObjects(readRecord(LogForm, output, { exit: 1 }))[2]).toEqual(failure);
});

// An object needing more than 64 pieces is refused on a log, where a reader couldn't hold it, with nothing of it
// written, and written in a file, where nothing bounds a line.
test('the writer refuses an object past its pieces on a log only', function () {
    const explain: RecordObject = { type: 'Begin', verb: 'Explain', project: 'example' };
    const declaration: RecordObject = {
        type: 'Declaration',
        verbs: [],
        toolchains: new Map(),
        inputs: Array.from({ length: 2400 }, () => 'i'.repeat(400)),
        metrics: [],
        events: [],
    };
    const sink = new MemorySink();
    const writer = LogForm.newWriter(sink);
    writer.write(explain);
    const refusal = refusalOf(function () {
        writer.write(declaration);
    });
    expect(refusal.reason).toBe('ObjectTooLarge');
    expect(refusal.object).toBe(2);
    expect(refusal.field).toBeUndefined();
    expect(sink.pieces.length).toBe(1);

    const read = typedObjects(readRecord(FileForm, writeRecord(FileForm, [explain, declaration]), { exit: 0 }))[1];
    expect(read?.type === 'Declaration' ? read.inputs.length : 0).toBe(2400);
});

const begin: RecordObject = { type: 'Begin', verb: 'Verify', project: 'example' };
const started: RecordObject = { type: 'StepStarted', name: 'Tests', phase: 'Test' };

interface RefusedCase {
    readonly name: string;
    readonly before: ReadonlyArray<RecordObject>;
    readonly object: RecordObject;
    readonly reason: Reason;
    readonly field?: string;
}

const refusedCases: ReadonlyArray<RefusedCase> = [
    { name: 'FirstNotBegin', before: [], object: started, reason: 'FirstNotBegin' },
    { name: 'SecondBegin', before: [begin], object: begin, reason: 'FirstNotBegin' },
    { name: 'CommitNotWhole', before: [], object: { type: 'Begin', verb: 'Verify', project: 'example', commit: '0123ABC' }, reason: 'ValueNotInSet', field: 'commit' },
    {
        name: 'PathOutsideTheProject',
        before: [begin, started],
        object: { type: 'Finding', step: 'Tests', file: '../secret', rule: 'R', message: 'm' },
        reason: 'ValueNotInSet',
        field: 'file',
    },
    {
        name: 'PathOnTheMachine',
        before: [begin, started],
        object: { type: 'Finding', step: 'Tests', file: '/home/a.go', rule: 'R', message: 'm' },
        reason: 'ValueNotInSet',
        field: 'file',
    },
    {
        name: 'ArtifactNamedByAPath',
        before: [begin, started],
        object: { type: 'Artifact', step: 'Tests', name: 'a/b', bytes: 0, sha256: '0'.repeat(64) },
        reason: 'ValueNotInSet',
        field: 'name',
    },
    {
        name: 'NegativeSeconds',
        before: [begin, started],
        object: { type: 'StepEnded', name: 'Tests', phase: 'Test', outcome: 'Passed', seconds: -1 },
        reason: 'ValueNotInSet',
        field: 'seconds',
    },
    {
        name: 'SecondsNotFinite',
        before: [begin, started],
        object: { type: 'StepEnded', name: 'Tests', phase: 'Test', outcome: 'Passed', seconds: Number.POSITIVE_INFINITY },
        reason: 'ValueNotInSet',
        field: 'seconds',
    },
    {
        name: 'PartNotANumber',
        before: [begin, started],
        object: { type: 'StepEnded', name: 'Tests', phase: 'Test', outcome: 'Passed', seconds: 1, parts: [{ name: 'a', seconds: Number.NaN }] },
        reason: 'ValueNotInSet',
        field: 'parts.0.seconds',
    },
    {
        name: 'MeasuredWithoutAValue',
        before: [begin],
        object: { type: 'Metric', name: 'm', unit: 's', better: 'Lower', measured: 'Measured' },
        reason: 'FieldMissing',
        field: 'value',
    },
    {
        name: 'UnchangedWithAValue',
        before: [begin],
        object: { type: 'Metric', name: 'm', value: 1, unit: 's', better: 'Lower', measured: 'Unchanged' },
        reason: 'FieldUnknown',
        field: 'value',
    },
    { name: 'CountPastWhatAFloatHolds', before: [begin], object: { type: 'Count', name: 'c', value: MaximumCount + 1 }, reason: 'ValueNotInSet', field: 'value' },
    { name: 'CountNotWhole', before: [begin], object: { type: 'Count', name: 'c', value: 1.5 }, reason: 'FieldWrongType', field: 'value' },
    {
        name: 'ShardPastItsCount',
        before: [begin, started],
        object: { type: 'UnitEnded', step: 'Tests', name: 'u', outcome: 'Passed', seconds: 0, shard: { index: 4, of: 3 } },
        reason: 'ValueNotInSet',
        field: 'shard.index',
    },
    { name: 'EventNameNotPascalCase', before: [begin], object: { type: 'Event', name: 'built', fields: [] }, reason: 'ValueNotInSet', field: 'name' },
    {
        name: 'TooManyEventFields',
        before: [begin],
        object: { type: 'Event', name: 'Built', fields: Array.from({ length: 17 }, (_, index) => ({ name: 'field' + String(index), value: true })) },
        reason: 'FieldPastBound',
        field: 'fields',
    },
    { name: 'BaselineNotJson', before: [begin], object: { type: 'Baseline', value: '{"a":1} {"b":2}' }, reason: 'NotJson' },
    {
        name: 'BaselinePastItsBound',
        before: [begin],
        object: { type: 'Baseline', value: '"' + 'b'.repeat(BaselineBound) + '"' },
        reason: 'FieldPastBound',
        field: 'value',
    },
    { name: 'StepUnknown', before: [begin], object: { type: 'Count', name: 'c', value: 0, step: 'Nowhere' }, reason: 'StepUnknown', field: 'step' },
    { name: 'StepsThatOverlap', before: [begin, started], object: { type: 'StepStarted', name: 'Build', phase: 'Build' }, reason: 'StepOverlaps' },
    {
        name: 'LandingOutsideVerify',
        before: [{ type: 'Begin', verb: 'Measure', project: 'example' }],
        object: { type: 'Landing', tree: ExampleCommit, message: 'm' },
        reason: 'ObjectMisplaced',
    },
    {
        name: 'DeclarationOutsideExplain',
        before: [begin],
        object: { type: 'Declaration', verbs: [], toolchains: new Map(), inputs: [], metrics: [], events: [] },
        reason: 'ObjectMisplaced',
    },
    {
        name: 'ObjectAfterEnd',
        before: [begin, { type: 'End', outcome: 'Passed', seconds: 1 }],
        object: { type: 'Count', name: 'c', value: 0 },
        reason: 'ObjectMisplaced',
    },
];

// The writer refuses what a reader would, with the reader's reason, the object's number and the field, writes
// nothing of the refused object, and the record goes on: it closes and reads whole with only what came before.
describe('the writer refuses what a reader would', function () {
    for(const refused of refusedCases) {
        for(const form of Forms) {
            test(refused.name + form.name, function () {
                const sink = new MemorySink();
                const writer = form.newWriter(sink);
                for(const object of refused.before) {
                    writer.write(object);
                }
                const written = sink.pieces.length;
                const refusal = refusalOf(function () {
                    writer.write(refused.object);
                });
                expect(refusal.reason).toBe(refused.reason);
                expect(refusal.field).toBe(refused.field);
                expect(refusal.object).toBe(refused.before.length + 1);
                expect(refusal.line).toBe(0);
                expect(refusal.early).toBe(refused.before.length);
                expect(sink.pieces.length).toBe(written);
                if(refused.before.length === 0) {
                    return;
                }
                writer.close();
                const result = form.read(sink.bytes(), {});
                expect(result.answer, result.answer === 'Refused' ? result.refusal.message : '').toBe('Read');
                expect(result.objects.length).toBe(refused.before.length);
            });
        }
    }
});

// A refused object takes no number: the next valid object is written in its place and the record reads whole.
describe('the next write after a refusal', function () {
    for(const form of Forms) {
        test(form.name, function () {
            const sink = new MemorySink();
            const writer = form.newWriter(sink);
            const ended: RecordObject = { type: 'StepEnded', name: 'Tests', phase: 'Test', outcome: 'Passed', seconds: 1 };
            writer.write(begin);
            writer.write(started);
            const refusal = refusalOf(function () {
                writer.write({ type: 'StepEnded', name: 'Tests', phase: 'Test', outcome: 'Passed', seconds: -1 });
            });
            expect(refusal.reason).toBe('ValueNotInSet');
            expect(refusal.object).toBe(3);
            writer.write(ended);
            writer.write({ type: 'End', outcome: 'Passed', seconds: 2 });
            writer.close();
            const result = readRecord(form, sink.bytes(), { exit: 0 });
            expect(result.outcome).toBe('Passed');
            expect(result.notes).toEqual([]);
            expect(result.objects.map((read) => read.number)).toEqual([1, 2, 3, 4]);
            expect(result.objects[2]?.object).toEqual(ended);
        });
    }
});

// A record with no objects is refused, since it would read as none, and the writer stays open; a closed writer
// writes nothing more, and a record closed without End still reads, saying so.
describe('closing the writer', function () {
    for(const form of Forms) {
        test(form.name, function () {
            const sink = new MemorySink();
            const writer = form.newWriter(sink);
            const empty = refusalOf(function () {
                writer.close();
            });
            expect(empty.reason).toBe('FirstNotBegin');
            expect(empty.object).toBe(0);
            expect(empty.field).toBeUndefined();
            expect(empty.early).toBe(0);
            expect(sink.pieces.length).toBe(0);

            writer.write(begin);
            writer.close();
            const written = sink.pieces.length;
            expect(
                thrownBy(function () {
                    writer.write({ type: 'End', outcome: 'Passed', seconds: 0 });
                }),
            ).toBeInstanceOf(WriterClosed);
            expect(
                thrownBy(function () {
                    writer.close();
                }),
            ).toBeInstanceOf(WriterClosed);
            expect(sink.pieces.length).toBe(written);

            const result = readRecord(form, sink.bytes(), { exit: 0 });
            expect(result.outcome).toBe('Failed');
            expect(result.notes).toEqual([{ kind: 'EndMissing' }]);
        });
    }
});

// A destination that throws breaks the writer: the call that met it answers WriterBroken saying what it was
// writing and why, and every later write and close answers the same, since an object half written can't read whole.
describe('a destination that throws breaks the writer', function () {
    for(const form of Forms) {
        test('writing an object ' + form.name, function () {
            const sink = new FailingSink(2);
            const writer = form.newWriter(sink);
            writer.write(begin);
            const broken = thrownBy(function () {
                writer.write(started);
            });
            if(!(broken instanceof WriterBroken)) {
                throw new Error('a failed destination answered ' + String(broken));
            }
            expect(broken.message).toBe('record: writing object 2: the disk is full');
            expect(
                thrownBy(function () {
                    writer.write(started);
                }),
            ).toBe(broken);
            expect(
                thrownBy(function () {
                    writer.close();
                }),
            ).toBe(broken);
            expect(sink.writes).toBe(2);
        });
    }

    test('writing the end line', function () {
        const sink = new FailingSink(2);
        const writer = LogForm.newWriter(sink);
        writer.write(begin);
        const broken = thrownBy(function () {
            writer.close();
        });
        if(!(broken instanceof WriterBroken)) {
            throw new Error('a failed end line answered ' + String(broken));
        }
        expect(broken.message).toBe('record: writing the end line: the disk is full');
        expect(
            thrownBy(function () {
                writer.close();
            }),
        ).toBe(broken);
        // Without its end line the log keeps nothing.
        const result = LogForm.read(sink.kept.bytes(), {});
        expect(result.answer === 'Refused' ? result.refusal.reason : result.answer).toBe('EndLineMissing');
    });
});
