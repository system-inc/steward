// Holds the record to keeping the machine's paths out: a root is taken out of free text only where it stands as a
// whole path, and a field held to a grammar is written as given, refused rather than rewritten when it names a path
// on the machine.

import { describe, expect, test } from 'vitest';

import type { RecordObject } from '../../source/record/Objects.ts';
import { relativeToRoots } from '../../source/record/Roots.ts';
import { MemorySink } from '../support/Harness.ts';
import { FileForm, Forms, readRecord, refusalOf, typedObjects } from './Examples.ts';

const root = '/work/project';
const resolved = '/private/work/project';

// A path under a root becomes relative to it and the root alone becomes `.`, while a sibling that starts with the
// same letters, a longer path that ends with them, and a root that is empty or `/` alone are left as they are.
describe('relativeToRoots', function () {
    const cases: ReadonlyArray<{ readonly name: string; readonly text: string; readonly roots: ReadonlyArray<string>; readonly expected: string }> = [
        { name: 'a path under the root', text: '/work/project/a/b.go:3: x', roots: [root], expected: 'a/b.go:3: x' },
        { name: 'the root itself', text: 'cd /work/project', roots: [root], expected: 'cd .' },
        { name: 'the root quoted', text: '"/work/project" is the root', roots: [root], expected: '"." is the root' },
        { name: 'a root given with a trailing slash', text: 'cd /work/project/', roots: ['/work/project/'], expected: 'cd ' },
        { name: 'a path under a root given with a trailing slash', text: '/work/project/a.go', roots: ['/work/project//'], expected: 'a.go' },
        { name: "a root followed by a sentence's period", text: 'see /work/project.', roots: [root], expected: 'see ..' },
        { name: 'a root followed by a period and a space', text: 'in /work/project. Then', roots: [root], expected: 'in .. Then' },
        { name: 'siblings', text: '/work/project.old/a and /work/project-old/a', roots: [root], expected: '/work/project.old/a and /work/project-old/a' },
        { name: 'a sibling past ASCII', text: '/work/projecté/a', roots: [root], expected: '/work/projecté/a' },
        { name: 'a longer path ending with the root', text: '/mirror/work/project/a', roots: [root], expected: '/mirror/work/project/a' },
        { name: 'no root in the text', text: 'no root here', roots: [root], expected: 'no root here' },
        { name: 'the root slash alone', text: '/a/b', roots: ['/'], expected: '/a/b' },
        { name: 'an empty root', text: '/a/b', roots: [''], expected: '/a/b' },
        { name: 'a Windows root', text: 'C:\\work\\project\\a.go', roots: ['C:\\work\\project'], expected: 'a.go' },
        { name: 'a root twice, a sibling between', text: '/work/project/a /work/project-old /work/project', roots: [root], expected: 'a /work/project-old .' },
        { name: 'each root in turn', text: '/work/project/a and /private/work/project/b', roots: [root, resolved], expected: 'a and b' },
    ];
    for(const given of cases) {
        test(given.name, function () {
            expect(relativeToRoots(given.text, given.roots)).toBe(given.expected);
        });
    }
});

// The writer takes every root it was handed out of every free text, before the text is cut to its bound, so a cut
// never halves a root, and leaves text held to a grammar as it was given.
describe('the writer takes out the roots', function () {
    const lines: string[] = [];
    for(let index = 0; index < 40; index++) {
        lines.push(root + '/reader/frames.go:' + String(index + 1) + ': misread');
    }
    // A line whose root would straddle the 400th character is taken out first, so the cut never halves it.
    lines[39] = 'x'.repeat(380) + ' ' + root + '/reader/frames.go';
    const objects: RecordObject[] = [
        { type: 'Begin', verb: 'Verify', project: 'example' },
        { type: 'StepStarted', name: 'Tests', phase: 'Test' },
        { type: 'UnitEnded', step: 'Tests', name: root + '/reader', outcome: 'Passed', seconds: 1, why: 'its files under ' + resolved + '/reader changed' },
        { type: 'Finding', step: 'Tests', file: 'reader/frames.go', rule: 'Vet', message: 'see ' + root + '/reader/frames.go, and ' + root + '.' },
        {
            type: 'Failure',
            step: 'Tests',
            where: root,
            file: 'reader/frames.go',
            message: 'in ' + root + '-old and /elsewhere' + root + ', not ours',
            lines: lines,
            rerun: 'cd ' + root + ' && go test ./reader',
        },
        { type: 'Event', name: 'Said', fields: [{ name: 'text', value: resolved + '/out.txt' }] },
        { type: 'StepEnded', name: 'Tests', phase: 'Test', outcome: 'Failed', seconds: 1 },
        { type: 'End', outcome: 'Failed', seconds: 2 },
    ];
    for(const form of Forms) {
        test(form.name, function () {
            const sink = new MemorySink();
            const writer = form.newWriter(sink);
            writer.setRoots([root, resolved]);
            for(const object of objects) {
                writer.write(object);
            }
            writer.close();
            const read = typedObjects(readRecord(form, sink.bytes(), { exit: 1 }));
            const unit = read[2];
            const finding = read[3];
            const failure = read[4];
            const event = read[5];
            if(unit?.type !== 'UnitEnded' || finding?.type !== 'Finding' || failure?.type !== 'Failure' || event?.type !== 'Event') {
                throw new Error('the record read back holds other objects');
            }
            expect(unit.name).toBe('reader');
            expect(unit.why).toBe('its files under reader changed');
            expect(finding.file).toBe('reader/frames.go');
            expect(finding.message).toBe('see reader/frames.go, and ..');
            expect(failure.where).toBe('.');
            expect(failure.message).toBe('in ' + root + '-old and /elsewhere' + root + ', not ours');
            expect(failure.lines?.[28]).toBe('reader/frames.go:39: misread');
            expect(failure.lines?.[29]).toBe('x'.repeat(380) + ' reader/frames.go');
            expect(failure.rerun).toBe('cd . && go test ./reader');
            expect(event.fields[0]?.value).toBe('out.txt');
            // A file's text is the objects themselves, so no path under the root may be left anywhere in it.
            if(form === FileForm) {
                expect(sink.text()).not.toContain(root + '/');
            }
        });
    }
});

// A field held to a grammar is never rewritten: a Finding's file naming a path under the root is refused as a path
// on the machine, though the same path in its message is taken out.
describe('the writer leaves exact fields as given', function () {
    for(const form of Forms) {
        test(form.name, function () {
            const writer = form.newWriter(new MemorySink());
            writer.setRoots([root]);
            writer.write({ type: 'Begin', verb: 'Verify', project: 'example' });
            writer.write({ type: 'StepStarted', name: 'Tests', phase: 'Test' });
            const refusal = refusalOf(function () {
                writer.write({ type: 'Finding', step: 'Tests', file: root + '/a.go', rule: 'R', message: root + '/a.go' });
            });
            expect(refusal.reason).toBe('ValueNotInSet');
            expect(refusal.field).toBe('file');
        });
    }
});
