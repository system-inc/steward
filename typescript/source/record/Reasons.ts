// Why a reader refused a record, one of Record.md's closed set, so every implementation names the same one for
// the same record. Listed in the order Record.md's reasons table lists them.
export type Reason =
    | 'LineTooLong'
    | 'FrameMalformed'
    | 'PieceMissing'
    | 'PieceOutOfOrder'
    | 'EndLineRepeated'
    | 'ObjectTooLarge'
    | 'EndLineMissing'
    | 'CountDisagrees'
    | 'HashDisagrees'
    | 'NotJson'
    | 'TypeUnknown'
    | 'VersionUnknown'
    | 'FieldMissing'
    | 'FieldWrongType'
    | 'ValueNotInSet'
    | 'FieldPastBound'
    | 'FieldUnknown'
    | 'FirstNotBegin'
    | 'ObjectMisplaced'
    | 'StepOverlaps'
    | 'StepNotStarted'
    | 'StepRepeated'
    | 'StepUnknown'
    | 'EventUndeclared';

// A note a reader adds to a record it read, saying what changed or explains the outcome, in the order a reader
// applies them.
export type NoteKind = 'EndMissing' | 'StepNeverEnded' | 'FailureNotSaid' | 'ExitUnknown' | 'RecordSaysFailed' | 'EndDisagreesWithExit';

// Says why there is no record: the reason, where it was found, and how many objects were read before it, which a
// runner may already have told people about. It is an Error, so a writer's refusal can travel as one.
export class Refusal extends Error {
    readonly reason: Reason;
    // The log's line, counting from 1, for a reason about frames; zero when none is named.
    readonly line: number;
    // The object's number, counting from 1, for a reason about an object; zero when none is named.
    readonly object: number;
    // The field the reason is about, keys and array indices joined by dots; absent when none is named. A key may be
    // the empty string, so absence is said by undefined alone.
    readonly field: string | undefined;
    // How many objects were read before the refusal.
    readonly early: number;

    constructor(reason: Reason, line: number, object: number, field: string | undefined, early: number) {
        let text = 'record refused: ' + reason;
        if(line > 0) {
            text += ' at line ' + String(line);
        }
        if(object > 0) {
            text += ' at object ' + String(object);
        }
        if(field !== undefined) {
            text += ' in field ' + JSON.stringify(field);
        }
        super(text);
        this.name = 'Refusal';
        this.reason = reason;
        this.line = line;
        this.object = object;
        this.field = field;
        this.early = early;
    }
}
