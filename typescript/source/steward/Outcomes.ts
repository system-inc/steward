// A step says how it ended by what it returns or throws: returning is Passed or Replayed (Project.ts, StepVerdict),
// and these say the rest. Any other throw is Failed.

// Ends the verb Refused, exit 2, saying why: an input it couldn't read, a toolchain that isn't there. The step and
// every one after it are recorded Skipped, since none of them judged anything.
export class Refuse extends Error {
    readonly reason: string;

    constructor(reason: string) {
        super(reason);
        this.name = 'Refuse';
        this.reason = reason;
    }
}

// Ends the verb NotNow, exit 75, saying why: the machine isn't quiet, or it is held, and the same run may pass later.
// The step and every one after it are recorded Skipped.
export class NotNow extends Error {
    readonly reason: string;

    constructor(reason: string) {
        super(reason);
        this.name = 'NotNow';
        this.reason = reason;
    }
}

// Answered by a Context whose step has already ended, since an object written then would belong to no open step. A
// step cut off by its verb's deadline meets it.
export class StepEnded extends Error {
    constructor() {
        super('steward: the step has ended, and writes nothing more to the record');
        this.name = 'StepEnded';
    }
}

// What Context.fail answers once the step's Failure is recorded, for the step to throw. A step that throws it ends
// Failed with that Failure alone, since the Failure already says why.
export class StepFailed extends Error {
    constructor() {
        super('steward: the step recorded why it failed');
        this.name = 'StepFailed';
    }
}

// A thrown value in words: an Error's message, or the value as text.
export function messageOf(thrown: unknown): string {
    if(thrown instanceof Error) {
        return thrown.message;
    }
    return String(thrown);
}
