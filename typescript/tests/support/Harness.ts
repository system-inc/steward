// What a test hands run in place of the real process: a clock that moves the same on every machine, and streams held
// in memory.

import type { ByteSink } from '../../source/record/Writer.ts';

// A clock that moves half a second each time it is read, so every run's seconds are the same on any machine.
export function fakeClock(): () => number {
    let ticks = 0;
    const start = Date.UTC(2026, 11, 3, 12, 0, 0);
    return function (): number {
        ticks++;
        return start + ticks * 500;
    };
}

// A stream that keeps what is written to it.
export class MemorySink implements ByteSink {
    readonly pieces: Uint8Array[] = [];

    write(bytes: Uint8Array): void {
        this.pieces.push(bytes.slice());
    }

    bytes(): Uint8Array {
        const length = this.pieces.reduce((total, piece) => total + piece.length, 0);
        const joined = new Uint8Array(length);
        let offset = 0;
        for(const piece of this.pieces) {
            joined.set(piece, offset);
            offset += piece.length;
        }
        return joined;
    }

    text(): string {
        return new TextDecoder().decode(this.bytes());
    }
}
