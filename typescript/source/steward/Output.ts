// Standard output, shared by the steps' own text, each step's line and the record's frames. A frame is found only at
// the start of a line, so a step that printed half a line would hide the next frame from every reader and lose the
// record. The guard remembers whether the last byte written ended a line, and its line start view ends any open line
// before it writes.

import { encodeUtf8 } from '../record/Json.ts';
import type { ByteSink } from '../record/Writer.ts';

export class LineGuard implements ByteSink {
    readonly destination: ByteSink;
    midLine = false;
    // The view that always starts on a fresh line: the steps' lines and the record's frames are written through it,
    // each in one call, so nothing lands inside them.
    readonly lineStart: ByteSink;

    constructor(destination: ByteSink) {
        this.destination = destination;
        this.lineStart = {
            write: (bytes: Uint8Array): void => {
                if(this.midLine) {
                    this.write(encodeUtf8('\n'));
                }
                this.write(bytes);
            },
        };
    }

    // Writes the steps' own text as it is given.
    write(bytes: Uint8Array): void {
        this.destination.write(bytes);
        if(bytes.length > 0) {
            this.midLine = bytes[bytes.length - 1] !== 0x0a;
        }
    }
}

// Text from a record or a step, readied for a person's terminal: a control character, which could move the cursor or
// clear the screen, is shown as its escape rather than obeyed.
export function plain(text: string): string {
    let shown = '';
    for(const character of text) {
        const code = character.codePointAt(0) ?? 0;
        if(code < 0x20 || (code >= 0x7f && code < 0xa0)) {
            shown += '\\u00' + code.toString(16).padStart(2, '0');
            continue;
        }
        shown += character;
    }
    return shown;
}

// Writes text as UTF-8 to a sink.
export function writeText(sink: ByteSink, text: string): void {
    sink.write(encodeUtf8(text));
}
