// A reader's answer in the conformance fixtures' expected.json shape, as a value.

import type { ReadResult } from '../../source/record/Reader.ts';
import type { Value } from './Values.ts';
import { parseValue, ValueList, ValueObject } from './Values.ts';

export function answerAsValue(result: ReadResult): Value {
    const answer = new Map<string, Value>([['answer', result.answer]]);
    if(result.answer === 'Refused') {
        answer.set('reason', result.refusal.reason);
        if(result.refusal.line > 0) {
            answer.set('line', result.refusal.line);
        }
        if(result.refusal.object > 0) {
            answer.set('object', result.refusal.object);
        }
        if(result.refusal.field !== undefined) {
            answer.set('field', result.refusal.field);
        }
        answer.set('early', result.refusal.early);
        return new ValueObject(answer);
    }
    answer.set('outcome', result.outcome);
    answer.set(
        'notes',
        new ValueList(
            result.notes.map(function (note) {
                const written = new Map<string, Value>([['note', note.kind]]);
                if(note.step !== undefined) {
                    written.set('step', note.step);
                }
                return new ValueObject(written);
            }),
        ),
    );
    answer.set('objects', new ValueList(result.objects.map((read) => parseValue(read.text, 'object ' + String(read.number)))));
    return new ValueObject(answer);
}
