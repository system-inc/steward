// JSON values as the tests compare them: parsed with the record's own strict parser, so a fixture is read the way the
// contract reads, and compared by value, an object's keys in any order.

import * as NodeFileSystem from 'node:fs';
import * as NodePath from 'node:path';

import type { JsonNode } from '../../source/record/Json.ts';
import { numberValue, parseJson } from '../../source/record/Json.ts';

// A JSON array or object is a class of its own, so `instanceof` narrows a value to exactly one of them.
export type Value = null | boolean | number | string | ValueList | ValueObject;

export class ValueList {
    readonly items: ReadonlyArray<Value>;

    constructor(items: ReadonlyArray<Value>) {
        this.items = items;
    }
}

// An object's members in the order its text holds them.
export class ValueObject {
    readonly members: ReadonlyMap<string, Value>;

    constructor(members: ReadonlyMap<string, Value>) {
        this.members = members;
    }
}

// The text `<any>` in an expected value matches any text that isn't empty: wording the contract leaves to the
// implementation, such as an End's reason.
export const AnyText = '<any>';

export function valueOf(node: JsonNode): Value {
    switch(node.kind) {
        case 'Null':
            return null;
        case 'Boolean':
            return node.value;
        case 'Number':
            return numberValue(node);
        case 'String':
            return node.value;
        case 'Array':
            return new ValueList(node.items.map(valueOf));
        case 'Object': {
            const members = new Map<string, Value>();
            for(const entry of node.members) {
                members.set(entry.key, valueOf(entry.value));
            }
            return new ValueObject(members);
        }
    }
}

// Parses JSON text into a value, failing the test that asked when it isn't JSON.
export function parseValue(text: string, saying: string): Value {
    const node = parseJson(text);
    if(node === undefined) {
        throw new Error(saying + " isn't JSON");
    }
    return valueOf(node);
}

export function readValue(path: string): Value {
    return parseValue(NodeFileSystem.readFileSync(path, 'utf8'), path);
}

// Whether two values are equal. The expected text AnyText matches any text that isn't empty, and only as the value of
// a key in wildcardKeys, the places a fixture may leave wording to the implementation; by default it matches only
// itself.
export function matches(expected: Value, actual: Value, wildcardKeys: ReadonlySet<string> = new Set(), key: string = ''): boolean {
    if(expected === AnyText && wildcardKeys.has(key)) {
        return typeof actual === 'string' && actual !== '';
    }
    if(expected instanceof ValueObject) {
        if(!(actual instanceof ValueObject) || actual.members.size !== expected.members.size) {
            return false;
        }
        for(const [memberKey, entry] of expected.members) {
            const other = actual.members.get(memberKey);
            if(other === undefined || !matches(entry, other, wildcardKeys, memberKey)) {
                return false;
            }
        }
        return true;
    }
    if(expected instanceof ValueList) {
        if(!(actual instanceof ValueList) || actual.items.length !== expected.items.length) {
            return false;
        }
        return expected.items.every(function (entry, index) {
            const other = actual.items[index];
            return other !== undefined && matches(entry, other, wildcardKeys, key);
        });
    }
    return expected === actual;
}

// A value as JSON text, for a failure's message.
export function describe(value: Value): string {
    if(value instanceof ValueObject) {
        return '{' + [...value.members].map(([key, entry]) => JSON.stringify(key) + ':' + describe(entry)).join(',') + '}';
    }
    if(value instanceof ValueList) {
        return '[' + value.items.map(describe).join(',') + ']';
    }
    return JSON.stringify(value);
}

export function member(value: Value, key: string): Value | undefined {
    return value instanceof ValueObject ? value.members.get(key) : undefined;
}

// The directory holding the contract's conformance cases of one kind, found by walking up from this file to the
// repository that holds contract/, so the tests find them wherever the repository sits.
export function conformanceDirectory(kind: 'record' | 'verbs'): string {
    let directory = import.meta.dirname;
    for(;;) {
        const cases = NodePath.join(directory, 'conformance', kind);
        if(NodeFileSystem.existsSync(cases) && NodeFileSystem.existsSync(NodePath.join(directory, 'contract', 'Record.md'))) {
            return cases;
        }
        const parent = NodePath.dirname(directory);
        if(parent === directory) {
            throw new Error('no conformance/' + kind + ' beside contract/Record.md above the tests');
        }
        directory = parent;
    }
}

// The case directories under a conformance directory, by name.
export function caseNames(directory: string): string[] {
    return NodeFileSystem.readdirSync(directory, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
}
