// Holds a frame's numbers to how every implementation compares them: exactly, by their digits, up to the largest a
// 64-bit signed integer holds and saturating there, so numbers past what a float holds exactly still name the same
// reason in every language.

import { describe, expect, test } from 'vitest';

import { readLog } from '../../source/record/Reader.ts';

// The reason a log of one line is refused for, or Read when it isn't.
function reasonOf(line: string): string {
    const result = readLog(new TextEncoder().encode(line + '\n'), {});
    return result.answer === 'Refused' ? result.refusal.reason : result.answer;
}

describe("a frame's numbers", function () {
    // 16-digit numbers are exact in a 64-bit integer, so a piece past its pieces breaks the grammar even where a float
    // would round the two to one value.
    test('compare exactly past what a float holds', function () {
        expect(reasonOf('steward-record: 1 2000000000000000/1000000000000000 eyJ9')).toBe('FrameMalformed');
        expect(reasonOf('steward-record: 1 9007199254740993/9007199254740992 eyJ9')).toBe('FrameMalformed');
    });

    // Past the largest 64-bit integer both numbers are held at it, so neither is past the other and the frame is out of
    // order instead, as a reader that saturates there says.
    test('saturate at the largest 64-bit integer', function () {
        expect(reasonOf('steward-record: 1 99999999999999999999/99999999999999999998 eyJ9')).toBe('PieceOutOfOrder');
    });
});
