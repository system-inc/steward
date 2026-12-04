// Holds the run to what STEWARD_REPLAY and the reading of the inputs promise beyond the conformance fixtures: under
// None nothing replayed passes, and a step that changes the variables later moves nothing a later step is handed.

import { afterAll, describe, expect, test } from 'vitest';

import type { Inputs } from '../../source/steward/Inputs.ts';
import { messageOf } from '../../source/steward/Outcomes.ts';
import { recordOf, runVerb, Scratch, stepOf, verifyProject } from './Support.ts';

const scratch = new Scratch('steward-inputs-');
const exampleBase = 'fedcba9876543210fedcba9876543210fedcba98';

afterAll(function () {
    scratch.remove();
});

describe('STEWARD_REPLAY', function () {
    // Under None nothing kept is read, so a unit that says it replayed is refused to the step that wrote it, and a step
    // that says its verdict was replayed fails; under Kept both are taken as said.
    test('fails what says it replayed under None, and takes it under Kept', async function () {
        const unitAnswers: string[] = [];
        const project = verifyProject(
            stepOf('Lint', 'Check', async function (context) {
                try {
                    context.unit({ name: 'reader', outcome: 'Replayed', seconds: 0 });
                    unitAnswers.push('written');
                }
                catch(error) {
                    unitAnswers.push(messageOf(error));
                }
                return undefined;
            }),
            stepOf('Tests', 'Test', async () => 'Replayed'),
        );
        const none = await runVerb(project, { arguments: ['verify'], directory: scratch.directory(), variables: new Map([['STEWARD_REPLAY', 'None']]) });
        expect(none.exit).toBe(1);
        expect(unitAnswers[0]).toContain('STEWARD_REPLAY is None');
        expect(recordOf(none)).toEqual([
            'Begin Verify',
            'Started Lint',
            'Ended Lint Passed',
            'Started Tests',
            'Failure Tests: the step says its verdict was replayed, and STEWARD_REPLAY is None, so nothing kept may be replayed',
            'Ended Tests Failed',
            'End Failed',
        ]);
        const kept = await runVerb(project, { arguments: ['verify'], directory: scratch.directory(), variables: new Map([['STEWARD_REPLAY', 'Kept']]) });
        expect(kept.exit).toBe(0);
        expect(unitAnswers[1]).toBe('written');
        expect(recordOf(kept)).toEqual(['Begin Verify', 'Started Lint', 'Unit Lint reader', 'Ended Lint Passed', 'Started Tests', 'Ended Tests Replayed', 'End Passed']);
    });
});

describe('the inputs', function () {
    // The inputs are read once as the run begins, so a step that changes the variables, even to values that wouldn't
    // read, moves nothing a later step is handed.
    test('are read once, before any step', async function () {
        const variables = new Map([['STEWARD_BASE', exampleBase]]);
        const seen: Inputs[] = [];
        const project = verifyProject(
            stepOf('Toolchain', 'Prepare', async function () {
                variables.set('STEWARD_BASE', 'HEAD^');
                variables.set('STEWARD_REPLAY', 'None');
                variables.set('STEWARD_EVENT', 'Land');
                return undefined;
            }),
            stepOf('Tests', 'Test', async function (context) {
                seen.push(context.inputs);
                return undefined;
            }),
        );
        const ran = await runVerb(project, { arguments: ['verify'], directory: scratch.directory(), variables: variables });
        expect(ran.exit).toBe(0);
        expect(seen[0]?.base).toBe(exampleBase);
        expect(seen[0]?.replay).toBe('Kept');
        expect(seen[0]?.event).toBe('Ask');
    });
});
