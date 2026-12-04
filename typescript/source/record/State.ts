// What a reader knows of a record so far: enough to check each new object's place, and to give the answer once
// the record ends. The writer keeps one too and admits each object through it, so a record it writes reads back
// as Read by construction.

import * as NodeCrypto from 'node:crypto';

import type { JsonObject } from './Json.ts';
import { memberOf, parseJsonObjectBytes } from './Json.ts';
import type { DeclaredEvent, FieldType, ObjectType, Outcome, StepOutcome } from './Objects.ts';
import type { Problem } from './Shape.ts';
import { checkObjectShape, fieldProblem, joinPath, ObjectCountBounds, plainProblem } from './Shape.ts';

// The project's events, as a runner took them from a source it trusts, never from the Declaration the candidate's
// own steward prints.
export interface EventDeclaration {
    readonly events: ReadonlyArray<DeclaredEvent>;
}

// An object that passed its shape and its place, ready to be accepted.
export interface Admitted {
    readonly object: JsonObject;
    readonly objectType: ObjectType;
    // The object's JSON text, decoded from its bytes.
    readonly text: string;
}

interface StepKey {
    readonly name: string;
    readonly phase: string;
}

export class RecordState {
    readonly declaration: EventDeclaration | undefined;
    objectCount = 0;
    verb = '';
    readonly typeCounts = new Map<ObjectType, number>();
    openStep: StepKey | undefined = undefined;
    readonly started = new Set<string>();
    readonly endedOutcomes = new Map<string, StepOutcome>();
    // The order steps first appeared in, the order a reader's notes name them.
    readonly stepOrder: string[] = [];
    readonly notedSteps = new Set<string>();
    anyStep = false;
    endedNotPassed = false;
    seenMachine = false;
    seenBaseline = false;
    seenLanding = false;
    endOutcome: Outcome | undefined = undefined;
    readonly failureSteps = new Set<string>();
    // The sha256 of every object's text, each followed by a newline, as the end line checks.
    readonly recordHash = NodeCrypto.createHash('sha256');

    constructor(declaration: EventDeclaration | undefined) {
        this.declaration = declaration;
    }

    // Checks the next object's bytes, its shape and then its place, changing nothing. The caller then accepts it,
    // so a refused object leaves the state as it was.
    admit(bytes: Uint8Array): { readonly admitted: Admitted; readonly problem: undefined } | { readonly admitted: undefined; readonly problem: Problem } {
        const parsed = parseJsonObjectBytes(bytes);
        if(parsed === undefined) {
            return { admitted: undefined, problem: plainProblem('NotJson') };
        }
        const shaped = checkObjectShape(parsed.object, bytes.length);
        if(shaped.problem !== undefined) {
            return { admitted: undefined, problem: shaped.problem };
        }
        const bound = ObjectCountBounds.get(shaped.objectType);
        if(bound !== undefined && (this.typeCounts.get(shaped.objectType) ?? 0) + 1 > bound) {
            return { admitted: undefined, problem: plainProblem('FieldPastBound') };
        }
        const placeProblem = this.checkPlace(parsed.object, shaped.objectType);
        if(placeProblem !== undefined) {
            return { admitted: undefined, problem: placeProblem };
        }
        return { admitted: { object: parsed.object, objectType: shaped.objectType, text: parsed.text }, problem: undefined };
    }

    // Checks an object's place, in the order of Record.md's reasons table.
    checkPlace(object: JsonObject, objectType: ObjectType): Problem | undefined {
        const number = this.objectCount + 1;
        if((number === 1) !== (objectType === 'Begin')) {
            return plainProblem('FirstNotBegin');
        }
        const isExplainSecond = this.verb === 'Explain' && number === 2;
        const misplaced =
            this.endOutcome !== undefined ||
            (this.seenLanding && objectType !== 'End') ||
            (objectType === 'Machine' && (this.seenMachine || this.anyStep)) ||
            (objectType === 'Baseline' && this.seenBaseline) ||
            (isExplainSecond && objectType !== 'Declaration') ||
            (objectType === 'Declaration' && !isExplainSecond) ||
            (objectType === 'Landing' && (this.seenLanding || this.verb !== 'Verify' || this.openStep !== undefined || this.endedNotPassed));
        if(misplaced) {
            return plainProblem('ObjectMisplaced');
        }

        switch(objectType) {
            case 'StepStarted': {
                const name = textOf(object, 'name');
                if(this.openStep !== undefined) {
                    return plainProblem('StepOverlaps');
                }
                if(this.started.has(name) || this.endedOutcomes.has(name)) {
                    return fieldProblem('StepRepeated', 'name');
                }
                return undefined;
            }
            case 'StepEnded': {
                const name = textOf(object, 'name');
                const outcome = textOf(object, 'outcome');
                const matchesOpen = this.matchesOpenStep(object);
                if((outcome === 'Passed' || outcome === 'Failed') && !matchesOpen) {
                    return fieldProblem('StepNotStarted', 'name');
                }
                // A step ends at most once, and a skipped or replayed end of a step started before closes it only when it
                // is the open step under the same phase.
                if(this.endedOutcomes.has(name) || (this.started.has(name) && !matchesOpen)) {
                    return fieldProblem('StepRepeated', 'name');
                }
                return undefined;
            }
            case 'UnitEnded':
            case 'Count':
            case 'Finding':
            case 'Failure':
            case 'Artifact': {
                const step = memberOf(object, 'step');
                if(step?.kind === 'String' && !this.started.has(step.value) && !this.endedOutcomes.has(step.value)) {
                    return fieldProblem('StepUnknown', 'step');
                }
                return undefined;
            }
            case 'Event':
                if(this.declaration !== undefined) {
                    return this.checkEventDeclared(object, this.declaration);
                }
                return undefined;
            default:
                return undefined;
        }
    }

    // Holds an event to the declaration the reader was handed: its name, then each of its fields in the order its
    // text holds them, listed and of the type said, then each declared field it lacks.
    checkEventDeclared(object: JsonObject, declaration: EventDeclaration): Problem | undefined {
        const name = textOf(object, 'name');
        const declared = declaration.events.find((event) => event.name === name);
        if(declared === undefined) {
            return fieldProblem('EventUndeclared', 'name');
        }
        const fields = memberOf(object, 'fields');
        if(fields?.kind !== 'Object') {
            return undefined;
        }
        for(const member of fields.members) {
            const listed = declared.fields.find((field) => field.name === member.key);
            if(listed === undefined || !nodeHasType(member.value.kind, listed.type)) {
                return fieldProblem('EventUndeclared', joinPath('fields', member.key));
            }
        }
        for(const declaredField of declared.fields) {
            if(memberOf(fields, declaredField.name) === undefined) {
                return fieldProblem('EventUndeclared', joinPath('fields', declaredField.name));
            }
        }
        return undefined;
    }

    hasEnded(name: string): boolean {
        return this.endedOutcomes.has(name);
    }

    matchesOpenStep(object: JsonObject): boolean {
        return this.openStep !== undefined && this.openStep.name === textOf(object, 'name') && this.openStep.phase === textOf(object, 'phase');
    }

    // Takes an admitted object into the record. bytes are its text as it arrived, hashed as the end line checks.
    accept(admitted: Admitted, bytes: Uint8Array): void {
        const object = admitted.object;
        this.objectCount++;
        this.typeCounts.set(admitted.objectType, (this.typeCounts.get(admitted.objectType) ?? 0) + 1);
        this.recordHash.update(bytes);
        this.recordHash.update('\n');
        switch(admitted.objectType) {
            case 'Begin':
                this.verb = textOf(object, 'verb');
                break;
            case 'Machine':
                this.seenMachine = true;
                break;
            case 'Baseline':
                this.seenBaseline = true;
                break;
            case 'Landing':
                this.seenLanding = true;
                break;
            case 'End':
                this.endOutcome = outcomeOf(textOf(object, 'outcome'));
                break;
            case 'StepStarted': {
                const name = textOf(object, 'name');
                this.openStep = { name: name, phase: textOf(object, 'phase') };
                this.started.add(name);
                this.noteStep(name);
                this.anyStep = true;
                break;
            }
            case 'StepEnded': {
                const name = textOf(object, 'name');
                const outcome = stepOutcomeOf(textOf(object, 'outcome'));
                if(this.matchesOpenStep(object)) {
                    this.openStep = undefined;
                }
                this.endedOutcomes.set(name, outcome);
                if(outcome === 'Failed' || outcome === 'Skipped') {
                    this.endedNotPassed = true;
                }
                this.noteStep(name);
                this.anyStep = true;
                break;
            }
            case 'Failure':
                this.failureSteps.add(textOf(object, 'step'));
                break;
            default:
                break;
        }
    }

    // Keeps the order steps first appeared in, the order a reader's notes name them.
    noteStep(name: string): void {
        if(this.notedSteps.has(name)) {
            return;
        }
        this.notedSteps.add(name);
        this.stepOrder.push(name);
    }
}

// The text under key of an object whose shape already passed, so the field is there and is a string.
export function textOf(object: JsonObject, key: string): string {
    const node = memberOf(object, key);
    return node?.kind === 'String' ? node.value : '';
}

function nodeHasType(kind: string, fieldType: FieldType): boolean {
    switch(fieldType) {
        case 'String':
            return kind === 'String';
        case 'Number':
            return kind === 'Number';
        case 'Boolean':
            return kind === 'Boolean';
    }
}

const outcomes: ReadonlyArray<Outcome> = ['Passed', 'Failed', 'Refused', 'NotNow', 'TimedOut'];
const stepOutcomes: ReadonlyArray<StepOutcome> = ['Passed', 'Failed', 'Skipped', 'Replayed'];

// An outcome read from text whose shape already passed. Text outside the set, which the shape refuses first, reads
// as Failed, so nothing unchecked ever reads as a pass.
export function outcomeOf(text: string): Outcome {
    return outcomes.find((outcome) => outcome === text) ?? 'Failed';
}

// A step's outcome read from text whose shape already passed, Failed for text outside the set, as outcomeOf.
export function stepOutcomeOf(text: string): StepOutcome {
    return stepOutcomes.find((outcome) => outcome === text) ?? 'Failed';
}
