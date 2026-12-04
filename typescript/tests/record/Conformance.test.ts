// Holds the reader to every case under conformance/record: the same input in, the same answer out, compared as JSON
// values with the case's expected.json. It also checks that it read as many cases as there are directories, since a
// directory it didn't read is a test that passes too easily.

import * as NodeFileSystem from 'node:fs';
import * as NodePath from 'node:path';

import { describe as describeSuite, expect, test } from 'vitest';

import { encodeObject } from '../../source/record/Encode.ts';
import type { DeclaredEvent, FieldType } from '../../source/record/Objects.ts';
import type { ReadObject, ReadOptions, ReadResult } from '../../source/record/Reader.ts';
import { readFile, readLog } from '../../source/record/Reader.ts';
import { answerAsValue } from '../support/Answers.ts';
import { caseNames, conformanceDirectory, describe, matches, member, parseValue, readValue, ValueObject } from '../support/Values.ts';

const casesDirectory = conformanceDirectory('record');
const cases = caseNames(casesDirectory);
const fieldTypes: ReadonlyArray<FieldType> = ['String', 'Number', 'Boolean'];

describeSuite('the record conformance cases', function () {
    test('there are cases to read', function () {
        expect(cases.length).toBeGreaterThan(0);
    });

    let ran = 0;
    for(const caseName of cases) {
        test(caseName, function () {
            const caseDirectory = NodePath.join(casesDirectory, caseName);
            const given = readValue(NodePath.join(caseDirectory, 'case.json'));
            const early: ReadObject[] = [];
            const exit = member(given, 'exit');
            const declaration = member(given, 'declaration');
            const options: ReadOptions = {
                ...(typeof exit === 'number' ? { exit: exit } : {}),
                ...(declaration instanceof ValueObject ? { declaration: { events: declaredEvents(declaration) } } : {}),
                onObject: function (read) {
                    early.push(read);
                },
            };

            const form = member(given, 'form');
            let result: ReadResult;
            if(form === 'Log') {
                result = readLog(NodeFileSystem.readFileSync(NodePath.join(caseDirectory, 'input.log')), options);
            }
            else if(form === 'File') {
                result = readFile(NodeFileSystem.readFileSync(NodePath.join(caseDirectory, 'input.jsonl')), options);
            }
            else {
                throw new Error('form ' + describe(form ?? null) + ' is neither Log nor File');
            }

            const expected = readValue(NodePath.join(caseDirectory, 'expected.json'));
            const actual = answerAsValue(result);
            expect(matches(expected, actual), 'got ' + describe(actual) + '\nwant ' + describe(expected)).toBe(true);
            // Every object read was handed to the caller early, in order, the same object the answer holds.
            expect(early).toEqual(result.objects);
            // The typed objects carry everything the text did: written again, each is the same JSON value.
            for(const read of result.objects) {
                const encoded = encodeObject(read.object, []);
                expect(encoded.problem, 'object ' + String(read.number) + " doesn't encode again").toBeUndefined();
                if(encoded.text !== undefined) {
                    const again = parseValue(encoded.text, 'the object written again');
                    const original = parseValue(read.text, 'the object as read');
                    expect(matches(original, again), 'object ' + String(read.number) + ' encodes again as ' + encoded.text + ', from ' + read.text).toBe(true);
                }
            }
            ran++;
        });
    }

    test('every case directory was read', function () {
        expect(ran).toBe(cases.length);
    });
});

// The declaration a case hands its reader, in the case's own order, which the strict parser keeps.
function declaredEvents(declaration: ValueObject): DeclaredEvent[] {
    const events: DeclaredEvent[] = [];
    for(const [name, fields] of declaration.members) {
        const declaredFields = fields instanceof ValueObject ? [...fields.members] : [];
        events.push({
            name: name,
            fields: declaredFields.map(([fieldName, fieldType]) => ({
                name: String(fieldName),
                type: fieldTypes.find((known) => known === fieldType) ?? 'String',
            })),
        });
    }
    return events;
}
