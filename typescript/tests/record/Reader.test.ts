// Holds the streaming reader to the whole one: a log handed over in pieces of any size, as a pipe hands it, reads
// to the same answer as the same bytes handed over at once, and each object reaches the caller as soon as its last
// piece arrives.

import { describe as describeSuite, expect, test } from 'vitest';

import { encodeUtf8 } from '../../source/record/Json.ts';
import type { RecordObject } from '../../source/record/Objects.ts';
import type { ReadObject, ReadResult } from '../../source/record/Reader.ts';
import { LogRecordReader, readLog, readLogStream } from '../../source/record/Reader.ts';
import { FrameLineBound } from '../../source/record/Writer.ts';
import { answerAsValue } from '../support/Answers.ts';
import { MemorySink } from '../support/Harness.ts';
import { describe, matches } from '../support/Values.ts';
import { greenVerifyRecord, LogForm, readRecord, writeRecord } from './Examples.ts';

// A log as a runner sees it: ordinary output before, between and after the frames, and one object large enough to
// travel in several pieces.
function exampleLog(): Uint8Array {
    const objects: RecordObject[] = [
        { type: 'Begin', verb: 'Verify', project: 'example' },
        { type: 'StepStarted', name: 'Tests', phase: 'Test' },
        { type: 'Failure', step: 'Tests', message: '😀'.repeat(4000), lines: Array.from({ length: 30 }, (_, index) => String(index) + ' ' + 'ü'.repeat(390)) },
        { type: 'StepEnded', name: 'Tests', phase: 'Test', outcome: 'Failed', seconds: 1 },
        { type: 'End', outcome: 'Failed', seconds: 2 },
    ];
    const sink = new MemorySink();
    sink.write(encodeUtf8('starting the steward\r\n' + 'y'.repeat(FrameLineBound * 2) + '\n'));
    const writer = LogForm.newWriter(sink);
    for(const [index, object] of objects.entries()) {
        writer.write(object);
        sink.write(encodeUtf8('compiling package ' + String(index) + ', ünïcode and all\n'));
    }
    writer.close();
    sink.write(encodeUtf8('the steward is done'));
    return sink.bytes();
}

// The same log with the second piece of object 3 lost, so the reader refuses it partway through.
function logMissingAPiece(): Uint8Array {
    const lines = new TextDecoder().decode(exampleLog()).split('\n');
    return encodeUtf8(lines.filter((line) => !line.startsWith('steward-record: 3 2/')).join('\n'));
}

// A random number source that gives the same numbers for the same seed on every machine, so a failing chunking can
// be run again.
function seededRandom(seed: number): () => number {
    let state = seed >>> 0;
    return function (): number {
        state = (state + 0x6d2b79f5) >>> 0;
        let mixed = state;
        mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
        mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
        return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
    };
}

// The bytes cut into consecutive chunks whose sizes size gives, each at least one byte.
function chunksOf(bytes: Uint8Array, size: () => number): Uint8Array[] {
    const chunks: Uint8Array[] = [];
    let start = 0;
    while(start < bytes.length) {
        const end = Math.min(bytes.length, start + Math.max(1, size()));
        chunks.push(bytes.slice(start, end));
        start = end;
    }
    return chunks;
}

// Feeds chunks to a streaming reader, keeping every object it hears and how many it had heard before finish.
function readInChunks(chunks: ReadonlyArray<Uint8Array>): { readonly result: ReadResult; readonly heard: ReadonlyArray<ReadObject>; readonly heardBeforeFinish: number } {
    const heard: ReadObject[] = [];
    const reader = new LogRecordReader({
        exit: 1,
        onObject: function (read) {
            heard.push(read);
        },
    });
    for(const chunk of chunks) {
        reader.push(chunk);
    }
    const heardBeforeFinish = heard.length;
    return { result: reader.finish(), heard: heard, heardBeforeFinish: heardBeforeFinish };
}

function expectSameAnswer(actual: ReadResult, expected: ReadResult): void {
    const actualValue = answerAsValue(actual);
    const expectedValue = answerAsValue(expected);
    expect(matches(expectedValue, actualValue), 'got ' + describe(actualValue) + '\nwant ' + describe(expectedValue)).toBe(true);
    expect(actual.objects).toEqual(expected.objects);
}

const logs = [
    { name: 'a log that reads', bytes: exampleLog(), answer: 'Read' },
    { name: 'a log missing a piece', bytes: logMissingAPiece(), answer: 'Refused' },
];

// However the bytes arrive, the answer is the one the whole log gives, and every object read was heard before
// finish, in order, the same objects the answer holds.
describeSuite('the streaming reader gives the whole answer', function () {
    for(const log of logs) {
        const whole = readLog(log.bytes, { exit: 1 });

        test(log.name + ' read whole', function () {
            expect(whole.answer).toBe(log.answer);
            expect(whole.objects.length).toBeGreaterThanOrEqual(2);
        });

        test(log.name + ' one byte at a time', function () {
            const streamed = readInChunks(chunksOf(log.bytes, () => 1));
            expectSameAnswer(streamed.result, whole);
            expect(streamed.heardBeforeFinish).toBe(whole.objects.length);
            expect(streamed.heard).toEqual(streamed.result.objects);
        });

        for(const seed of [1, 2, 3, 42, 2026]) {
            test(log.name + ' in random chunks, seed ' + String(seed), function () {
                const random = seededRandom(seed);
                // Sizes from one byte to past a frame line, so a chunk may end inside a frame, a character, or a newline.
                const chunks = chunksOf(log.bytes, () => 1 + Math.floor(random() * FrameLineBound * 1.5));
                expect(chunks.length).toBeGreaterThan(1);
                const streamed = readInChunks(chunks);
                expectSameAnswer(streamed.result, whole);
                expect(streamed.heardBeforeFinish).toBe(whole.objects.length);
                expect(streamed.heard).toEqual(streamed.result.objects);
            });
        }

        test(log.name + ' from a stream', async function () {
            const random = seededRandom(7);
            const chunks = chunksOf(log.bytes, () => 1 + Math.floor(random() * 4096));
            const source = (async function* (): AsyncGenerator<Uint8Array> {
                for(const chunk of chunks) {
                    yield chunk;
                }
            })();
            expectSameAnswer(await readLogStream(source, { exit: 1 }), whole);
        });
    }

    test('the refusal names the line of the piece after the lost one', function () {
        const refused = readLog(logMissingAPiece(), { exit: 1 });
        if(refused.answer !== 'Refused') {
            throw new Error('a log missing a piece read');
        }
        const lines = new TextDecoder().decode(logMissingAPiece()).split('\n');
        expect(refused.refusal.reason).toBe('PieceOutOfOrder');
        expect(refused.refusal.line).toBe(lines.findIndex((line) => line.startsWith('steward-record: 3 3/')) + 1);
        expect(refused.refusal.early).toBe(2);
    });
});

// The reader hands each object to the caller as soon as it is read, while the steward is still writing: the
// Failure reaches the caller before anything after it is written.
test('the reader hands objects over early', function () {
    const heard: number[] = [];
    const reader = new LogRecordReader({
        exit: 1,
        onObject: function (read) {
            heard.push(read.number);
        },
    });
    const writer = LogForm.newWriter({
        write: function (bytes) {
            reader.push(bytes);
        },
    });
    writer.write({ type: 'Begin', verb: 'Verify', project: 'example' });
    writer.write({ type: 'StepStarted', name: 'Tests', phase: 'Test' });
    writer.write({ type: 'Failure', step: 'Tests', message: 'a test failed' });
    expect(heard).toEqual([1, 2, 3]);
    writer.write({ type: 'StepEnded', name: 'Tests', phase: 'Test', outcome: 'Failed', seconds: 2 });
    writer.write({ type: 'End', outcome: 'Failed', seconds: 3 });
    writer.close();
    const result = reader.finish();
    expect(result.answer).toBe('Read');
    expect(result.outcome).toBe('Failed');
    expect(result.objects.length).toBe(5);
    expect(heard).toEqual([1, 2, 3, 4, 5]);
});

// Only frames are held to the line bound: a person's output of any length is passed over, and a frame past the
// bound is refused at its line.
test('the reader passes over long ordinary lines', function () {
    const record = writeRecord(LogForm, [
        { type: 'Begin', verb: 'Verify', project: 'example' },
        { type: 'End', outcome: 'Passed', seconds: 1 },
    ]);
    const log = new Uint8Array([...encodeUtf8('x'.repeat(200000) + '\n'), ...record]);
    expect(readRecord(LogForm, log, { exit: 0 }).objects.length).toBe(2);

    const tooLong = new Uint8Array([...record, ...encodeUtf8('steward-record: 3 1/1 ' + 'A'.repeat(FrameLineBound) + '\n')]);
    const refused = readLog(tooLong, {});
    if(refused.answer !== 'Refused') {
        throw new Error('a frame past its bound read');
    }
    expect(refused.refusal.reason).toBe('LineTooLong');
    expect(refused.refusal.line).toBe(4);
});

// A record the writer wrote reads the same whether its log ends with a newline or not, since a last line without
// one is read as if it had one.
test('a log read without its last newline', function () {
    const bytes = writeRecord(LogForm, greenVerifyRecord());
    const trimmed = bytes.subarray(0, bytes.length - 1);
    expectSameAnswer(readLog(trimmed, { exit: 0 }), readLog(bytes, { exit: 0 }));
});
