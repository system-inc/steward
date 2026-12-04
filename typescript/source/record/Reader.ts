// Reads a record the way contract/Record.md's Reading says, answering Read or Refused, so a terminal, a continuous
// integration service and a merge queue all read the same lines the same way. A reader takes its input a chunk at a
// time as it arrives, so a runner can read a steward's output while it still runs and hear each object as soon as
// its last piece arrives.

import { Buffer } from 'node:buffer';

import { decodeObject } from './Decode.ts';
import type { NoteKind } from './Reasons.ts';
import { Refusal } from './Reasons.ts';
import type { Outcome, RecordObject } from './Objects.ts';
import type { Problem } from './Shape.ts';
import { isLowercaseHex, plainProblem } from './Shape.ts';
import type { EventDeclaration } from './State.ts';
import { RecordState } from './State.ts';
import { EndLinePrefix, FrameLineBound, FramePrefix, PiecesBound } from './Writer.ts';

// The exit codes contract/Verbs.md names. Every other code reads as not good.
export const ExitOutcomes: ReadonlyMap<number, Outcome> = new Map<number, Outcome>([
    [0, 'Passed'],
    [1, 'Failed'],
    [2, 'Refused'],
    [75, 'NotNow'],
    [124, 'TimedOut'],
]);

// One note on a record that read. step names the step a note is about, and is absent for a note about the whole
// record; a step's name may be the empty string, so absence is said by undefined alone.
export interface Note {
    readonly kind: NoteKind;
    readonly step?: string;
}

// One object as a reader read it.
export interface ReadObject {
    // Counts the record's objects from 1.
    readonly number: number;
    readonly object: RecordObject;
    // The object's JSON text exactly as it arrived.
    readonly text: string;
}

// What a reader is handed besides the record.
export interface ReadOptions {
    // The steward's exit code, absent when the reader is handed none, as when a person hands a file to explain.
    readonly exit?: number;
    // When present, holds every event to what it declares.
    readonly declaration?: EventDeclaration;
    // When present, receives each object as soon as it is read and checked, before the end line. Until the whole
    // record reads, nothing such an object holds is proven, so it may drive only what can be taken back, such as a
    // notice to people, and never a landing, a publish, a verdict or a kept record.
    readonly onObject?: (read: ReadObject) => void;
}

// A reader's whole answer. Read holds every object in order, the outcome once every note is applied, and the notes
// in the order Record.md applies them. Refused means there is no record and the outcome is Failed; its objects are
// the ones read early, and its refusal says why.
export type ReadResult =
    | { readonly answer: 'Read'; readonly outcome: Outcome; readonly notes: ReadonlyArray<Note>; readonly objects: ReadonlyArray<ReadObject> }
    | { readonly answer: 'Refused'; readonly outcome: 'Failed'; readonly objects: ReadonlyArray<ReadObject>; readonly refusal: Refusal };

// Splits bytes into lines without their newlines, keeping at most limit + 1 bytes of a line when a limit is set, so a
// reader never holds an ordinary line of any length.
class LineSplitter {
    readonly limit: number | undefined;
    readonly onLine: (line: Uint8Array, tooLong: boolean) => void;
    pieces: Uint8Array[] = [];
    kept = 0;
    tooLong = false;
    // Whether anything of the current line has arrived, so a source that ends right after a newline has no last line.
    started = false;

    constructor(limit: number | undefined, onLine: (line: Uint8Array, tooLong: boolean) => void) {
        this.limit = limit;
        this.onLine = onLine;
    }

    push(chunk: Uint8Array): void {
        let start = 0;
        while(start < chunk.length) {
            const newline = chunk.indexOf(0x0a, start);
            const end = newline < 0 ? chunk.length : newline;
            this.keep(chunk.subarray(start, end));
            this.started = true;
            if(newline < 0) {
                return;
            }
            this.emit();
            start = newline + 1;
        }
    }

    // Ends the input: a last line without its newline is read as if it had one.
    finish(): void {
        if(this.started) {
            this.emit();
        }
    }

    keep(segment: Uint8Array): void {
        if(segment.length === 0) {
            return;
        }
        if(this.limit === undefined) {
            this.pieces.push(segment.slice());
            this.kept += segment.length;
            return;
        }
        const room = this.limit + 1 - this.kept;
        if(room > 0) {
            const taken = segment.subarray(0, Math.min(room, segment.length));
            this.pieces.push(taken.slice());
            this.kept += taken.length;
        }
        if(this.kept > this.limit) {
            this.tooLong = true;
        }
    }

    emit(): void {
        const line = new Uint8Array(this.kept);
        let offset = 0;
        for(const piece of this.pieces) {
            line.set(piece, offset);
            offset += piece.length;
        }
        const tooLong = this.tooLong;
        this.pieces = [];
        this.kept = 0;
        this.tooLong = false;
        this.started = false;
        this.onLine(line, tooLong);
    }
}

interface PendingObject {
    readonly number: number;
    readonly pieces: number;
    nextPiece: number;
    readonly parts: Uint8Array[];
}

// One reader's walk through one record.
class Reading {
    readonly options: ReadOptions;
    readonly state: RecordState;
    readonly objects: ReadObject[] = [];
    // The frames' order: the next object expected, and the object whose pieces are arriving, if any.
    expectedObject = 1;
    pending: PendingObject | undefined = undefined;
    endLineSeen = false;

    constructor(options: ReadOptions) {
        this.options = options;
        this.state = new RecordState(options.declaration);
    }

    // Reads one line of a log: its length, its grammar, its order, then its pieces, then the object it completes.
    logLine(lineNumber: number, line: Uint8Array, tooLong: boolean): Problem | undefined {
        const isFrame = startsWith(line, FramePrefix);
        const isEndLine = startsWith(line, EndLinePrefix);
        if(!isFrame && !isEndLine) {
            return undefined;
        }
        if(tooLong || line.length > FrameLineBound) {
            return lineProblem('LineTooLong', lineNumber);
        }
        const text = Buffer.from(line).toString('latin1');
        if(isEndLine) {
            return this.endLine(lineNumber, text);
        }
        return this.frame(lineNumber, text);
    }

    endLine(lineNumber: number, line: string): Problem | undefined {
        const parsed = parseEndLine(line);
        if(parsed === undefined) {
            return lineProblem('FrameMalformed', lineNumber);
        }
        if(this.pending !== undefined) {
            return lineProblem('PieceMissing', lineNumber);
        }
        if(this.endLineSeen) {
            return lineProblem('EndLineRepeated', lineNumber);
        }
        if(parsed.count !== this.state.objectCount) {
            return lineProblem('CountDisagrees', lineNumber);
        }
        if(parsed.digest !== this.state.recordHash.copy().digest('hex')) {
            return lineProblem('HashDisagrees', lineNumber);
        }
        if(this.state.objectCount === 0) {
            // A record with no objects is refused as one whose first object isn't Begin, naming no object.
            return plainProblem('FirstNotBegin');
        }
        this.endLineSeen = true;
        return undefined;
    }

    frame(lineNumber: number, line: string): Problem | undefined {
        const parsed = parseFrame(line);
        if(parsed === undefined) {
            return lineProblem('FrameMalformed', lineNumber);
        }
        const pending = this.pending;
        if(pending !== undefined && parsed.objectNumber === pending.number && parsed.pieces !== pending.pieces) {
            // Every frame of an object says the same number of pieces; one that changes it breaks the grammar.
            return lineProblem('FrameMalformed', lineNumber);
        }
        let current: PendingObject;
        if(pending !== undefined) {
            if(parsed.objectNumber !== pending.number) {
                return lineProblem('PieceMissing', lineNumber);
            }
            if(parsed.piece !== pending.nextPiece) {
                return lineProblem('PieceOutOfOrder', lineNumber);
            }
            pending.nextPiece++;
            pending.parts.push(parsed.decoded);
            current = pending;
        }
        else {
            // Once the end line has arrived, any later frame is a second end of the record, whatever it numbers.
            if(this.endLineSeen) {
                return lineProblem('EndLineRepeated', lineNumber);
            }
            if(parsed.objectNumber !== this.expectedObject || parsed.piece !== 1) {
                return lineProblem('PieceOutOfOrder', lineNumber);
            }
            if(parsed.pieces > PiecesBound) {
                return lineProblem('ObjectTooLarge', lineNumber);
            }
            current = { number: parsed.objectNumber, pieces: parsed.pieces, nextPiece: 2, parts: [parsed.decoded] };
            this.pending = current;
        }
        if(current.nextPiece > current.pieces) {
            this.pending = undefined;
            this.expectedObject++;
            // An object is checked as soon as its last piece arrives, before any later line.
            return this.object(Buffer.concat(current.parts));
        }
        return undefined;
    }

    // Reads one object's text: its shape, then its place, then hands it early to the caller.
    object(bytes: Uint8Array): Problem | undefined {
        const admitted = this.state.admit(bytes);
        if(admitted.problem !== undefined) {
            admitted.problem.objectNumber = this.state.objectCount + 1;
            return admitted.problem;
        }
        this.state.accept(admitted.admitted, bytes);
        const read: ReadObject = {
            number: this.state.objectCount,
            object: decodeObject(admitted.admitted.objectType, admitted.admitted.object, admitted.admitted.text),
            text: admitted.admitted.text,
        };
        this.objects.push(read);
        this.options.onObject?.(read);
        return undefined;
    }

    refused(problem: Problem): ReadResult {
        return {
            answer: 'Refused',
            outcome: 'Failed',
            objects: this.objects,
            refusal: new Refusal(problem.reason, problem.line, problem.objectNumber, problem.path, this.objects.length),
        };
    }

    // The answer for a record that read whole: the outcome the exit names, made only worse by each note in turn.
    read(): ReadResult {
        const state = this.state;
        const exit = this.options.exit;
        const exitOutcome = exit === undefined ? undefined : ExitOutcomes.get(exit);
        let outcome: Outcome = 'Failed';
        if(exitOutcome !== undefined) {
            outcome = exitOutcome;
        }
        else if(exit === undefined && state.endOutcome !== undefined) {
            outcome = state.endOutcome;
        }
        const notes: Note[] = [];
        const worsen = function (): void {
            if(outcome === 'Passed') {
                outcome = 'Failed';
            }
        };

        if(state.endOutcome === undefined) {
            notes.push({ kind: 'EndMissing' });
            worsen();
        }
        for(const name of state.stepOrder) {
            if(state.started.has(name) && !state.hasEnded(name)) {
                notes.push({ kind: 'StepNeverEnded', step: name });
                worsen();
            }
        }
        let anyStepFailed = false;
        for(const name of state.stepOrder) {
            if(state.endedOutcomes.get(name) === 'Failed') {
                anyStepFailed = true;
                if(!state.failureSteps.has(name)) {
                    notes.push({ kind: 'FailureNotSaid', step: name });
                }
            }
        }
        if(exit !== undefined && exitOutcome === undefined) {
            notes.push({ kind: 'ExitUnknown' });
            worsen();
        }
        if(outcome === 'Passed' && (anyStepFailed || (state.endOutcome !== undefined && state.endOutcome !== 'Passed'))) {
            notes.push({ kind: 'RecordSaysFailed' });
            worsen();
        }
        if(exitOutcome !== undefined && state.endOutcome !== undefined && state.endOutcome !== exitOutcome) {
            notes.push({ kind: 'EndDisagreesWithExit' });
        }
        return { answer: 'Read', outcome: outcome, notes: notes, objects: this.objects };
    }
}

// Reads a record framed on a runner's log, a chunk at a time, passing over every line that isn't a frame. push
// takes each chunk as it arrives and finish gives the answer once the log has ended; a record that doesn't read is an
// answer, never an error.
export class LogRecordReader {
    readonly reading: Reading;
    readonly lines: LineSplitter;
    lineNumber = 0;
    problem: Problem | undefined = undefined;

    constructor(options: ReadOptions) {
        this.reading = new Reading(options);
        this.lines = new LineSplitter(FrameLineBound, (line, tooLong) => {
            if(this.problem !== undefined) {
                return;
            }
            this.lineNumber++;
            this.problem = this.reading.logLine(this.lineNumber, line, tooLong);
        });
    }

    push(chunk: Uint8Array): void {
        if(this.problem === undefined) {
            this.lines.push(chunk);
        }
    }

    finish(): ReadResult {
        if(this.problem === undefined) {
            this.lines.finish();
        }
        if(this.problem !== undefined) {
            return this.reading.refused(this.problem);
        }
        if(!this.reading.endLineSeen) {
            return this.reading.refused(plainProblem('EndLineMissing'));
        }
        return this.reading.read();
    }
}

// Reads a record written to a file: its objects' JSON text, one a line, with no frames and no end line. A blank line
// is NotJson, and a last line without its newline is read as if it had one.
export class FileRecordReader {
    readonly reading: Reading;
    readonly lines: LineSplitter;
    problem: Problem | undefined = undefined;

    constructor(options: ReadOptions) {
        this.reading = new Reading(options);
        this.lines = new LineSplitter(undefined, (line) => {
            if(this.problem === undefined) {
                this.problem = this.reading.object(line);
            }
        });
    }

    push(chunk: Uint8Array): void {
        if(this.problem === undefined) {
            this.lines.push(chunk);
        }
    }

    finish(): ReadResult {
        if(this.problem === undefined) {
            this.lines.finish();
        }
        if(this.problem !== undefined) {
            return this.reading.refused(this.problem);
        }
        if(this.reading.state.objectCount === 0) {
            return this.reading.refused(plainProblem('FirstNotBegin'));
        }
        return this.reading.read();
    }
}

// Reads a whole log held in memory.
export function readLog(bytes: Uint8Array, options: ReadOptions): ReadResult {
    const reader = new LogRecordReader(options);
    reader.push(bytes);
    return reader.finish();
}

// Reads a whole file's record held in memory.
export function readFile(bytes: Uint8Array, options: ReadOptions): ReadResult {
    const reader = new FileRecordReader(options);
    reader.push(bytes);
    return reader.finish();
}

// Reads a log from a stream, such as a steward's standard output, hearing each object as it arrives.
export async function readLogStream(source: AsyncIterable<Uint8Array>, options: ReadOptions): Promise<ReadResult> {
    const reader = new LogRecordReader(options);
    for await (const chunk of source) {
        reader.push(chunk);
    }
    return reader.finish();
}

function lineProblem(reason: Problem['reason'], line: number): Problem {
    return { reason: reason, line: line, objectNumber: 0 };
}

function startsWith(line: Uint8Array, prefix: string): boolean {
    if(line.length < prefix.length) {
        return false;
    }
    for(let index = 0; index < prefix.length; index++) {
        if(line[index] !== prefix.charCodeAt(index)) {
            return false;
        }
    }
    return true;
}

// Parses `steward-record: <object> <piece>/<pieces> <base64>`, with the base64 standard, padded, never empty and
// decoded strictly, and the piece at most the pieces. The line was read byte for byte as Latin-1, so any byte past
// ASCII is a character no part of the grammar takes.
function parseFrame(line: string): { readonly objectNumber: number; readonly piece: number; readonly pieces: number; readonly decoded: Uint8Array } | undefined {
    const prefix = FramePrefix + ' ';
    if(!line.startsWith(prefix)) {
        return undefined;
    }
    const objectNumber = cutPositive(line.slice(prefix.length), ' ');
    if(objectNumber === undefined) {
        return undefined;
    }
    const piece = cutPositive(objectNumber.rest, '/');
    if(piece === undefined) {
        return undefined;
    }
    const pieces = cutPositive(piece.rest, ' ');
    if(pieces === undefined) {
        return undefined;
    }
    const encoded = pieces.rest;
    // The piece is held to at most the pieces by their digits, since numbers past 2^53 differ there though a float can't
    // tell them apart.
    if(compareDecimals(piece.digits, pieces.digits) > 0 || encoded === '' || !/^[A-Za-z0-9+/=]+$/u.test(encoded)) {
        return undefined;
    }
    const decoded = Buffer.from(encoded, 'base64');
    // Padding bits are zero exactly when the bytes encode back to the same text, and the same check refuses padding
    // in the middle and a length that isn't a whole number of groups.
    if(decoded.toString('base64') !== encoded) {
        return undefined;
    }
    return { objectNumber: objectNumber.number, piece: piece.number, pieces: pieces.number, decoded: new Uint8Array(decoded) };
}

// Parses `steward-record-end: <objects> <sha256>`, the count in decimal with no leading zero and the sha256 in
// lowercase hex.
function parseEndLine(line: string): { readonly count: number; readonly digest: string } | undefined {
    const prefix = EndLinePrefix + ' ';
    if(!line.startsWith(prefix)) {
        return undefined;
    }
    const rest = line.slice(prefix.length);
    const space = rest.indexOf(' ');
    if(space < 0) {
        return undefined;
    }
    const countText = rest.slice(0, space);
    const digest = rest.slice(space + 1);
    if(!isLowercaseHex(digest, 64)) {
        return undefined;
    }
    if(countText === '0') {
        return { count: 0, digest: digest };
    }
    const count = parsePositive(countText);
    if(count === undefined) {
        return undefined;
    }
    return { count: count, digest: digest };
}

// Reads a decimal of 1 or more with no leading zero, up to separator, as a number and as its digits.
function cutPositive(text: string, separator: string): { readonly number: number; readonly digits: string; readonly rest: string } | undefined {
    const index = text.indexOf(separator);
    if(index < 0) {
        return undefined;
    }
    const digits = text.slice(0, index);
    const number = parsePositive(digits);
    if(number === undefined) {
        return undefined;
    }
    return { number: number, digits: heldDigits(digits), rest: text.slice(index + 1) };
}

// Reads a decimal of 1 or more with no leading zero. A number past what a float holds exactly is held at the largest
// it does, which is past any object, piece or count a reader expects and so never matches one.
function parsePositive(digits: string): number | undefined {
    if(!/^[1-9][0-9]*$/u.test(digits)) {
        return undefined;
    }
    if(compareDecimals(digits, String(Number.MAX_SAFE_INTEGER)) > 0) {
        return Number.MAX_SAFE_INTEGER;
    }
    return Number(digits);
}

// The largest number every implementation holds a frame's numbers to: a 64-bit signed integer's, at which Go's reader
// holds anything larger.
const largestHeldDigits = '9223372036854775807';

// Digits held at largestHeldDigits, so two numbers compare as every implementation compares them.
function heldDigits(digits: string): string {
    return compareDecimals(digits, largestHeldDigits) > 0 ? largestHeldDigits : digits;
}

// Compares two decimals of digits alone with no leading zero, exactly, at any length: below zero when first is less.
function compareDecimals(first: string, second: string): number {
    if(first.length !== second.length) {
        return first.length - second.length;
    }
    return first < second ? -1 : first > second ? 1 : 0;
}
