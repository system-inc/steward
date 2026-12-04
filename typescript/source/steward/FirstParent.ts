// The library's own step that holds a Land's candidate to its base (contract/Verbs.md, verify): the merge the runner
// laid is judged only when the candidate is that merge, so a tree laid on anything but the base fails rather than
// being judged as though it were the merge.

import * as NodePath from 'node:path';

import { PhaseOrder } from '../record/Objects.ts';
import { gitDirectoryOf, readHead } from './Checkout.ts';
import type { Context } from './Context.ts';
import { readFirstParent } from './GitObjects.ts';
import { VariableBase, VariableCandidate, VariableHistory } from './Inputs.ts';
import { messageOf, Refuse } from './Outcomes.ts';
import type { Step, StepVerdict, Verb } from './Project.ts';

// The library's own step's name. A project's own step may not take it, since a record holds each step name once.
export const FirstParentStepName = 'FirstParent';

// What the FirstParent step checks, for --help and explain's declaration, and that it is the library's own rather
// than the project's.
const firstParentDescription = "the library's own step, run on Land with STEWARD_BASE set and on no other run: the candidate's first parent is that base";

const firstParentStep: Step = { name: FirstParentStepName, phase: 'Preflight', description: firstParentDescription, run: checkFirstParent };

// A verb's steps in the order they run: phase order, the project's own order within a phase, and the library's
// FirstParent first in Preflight when withFirstParent says it runs. It still runs after a Prepare step, since steps
// run in phase order whoever wrote them.
export function orderedSteps(held: Verb, withFirstParent: boolean): Step[] {
    const steps = withFirstParent ? [firstParentStep, ...held.steps] : [...held.steps];
    // Sorting is stable, so the project's own order within a phase is kept.
    return steps.sort((first, second) => PhaseOrder.indexOf(first.phase) - PhaseOrder.indexOf(second.phase));
}

// Passes when the candidate's first parent is STEWARD_BASE, reading the candidate from git's own files. The candidate
// is STEWARD_CANDIDATE, or the checkout's HEAD when that is unset, and its history is STEWARD_HISTORY's, or the
// checkout's when that is unset. A candidate it can't read is a refusal, never a pass.
async function checkFirstParent(context: Context): Promise<StepVerdict | undefined> {
    const inputs = context.inputs;
    // The step runs only with a base, and says so rather than read an absent one should that ever change.
    if(inputs.base === undefined) {
        throw new Refuse(VariableBase + ' is unset, and the first parent check needs the base to hold the candidate to');
    }
    const candidate = inputs.candidate ?? readHead(context.workingDirectory);
    if(candidate === undefined) {
        throw new Refuse(VariableCandidate + " is unset and the checkout's HEAD can't be read, so there is no candidate to hold to " + VariableBase);
    }
    let gitDirectory = gitDirectoryOf(context.workingDirectory);
    let source = "the checkout's history";
    if(inputs.history !== undefined) {
        gitDirectory = historyGitDirectory(context.workingDirectory, inputs.history);
        source = VariableHistory;
    }
    if(gitDirectory === undefined) {
        throw new Refuse('the checkout holds no git directory and ' + VariableHistory + ' is unset, so the candidate ' + candidate + " can't be read");
    }
    let parent: string | undefined;
    try {
        parent = readFirstParent(gitDirectory, candidate);
    }
    catch(error) {
        throw new Refuse('the candidate ' + candidate + " can't be read from " + source + ': ' + messageOf(error));
    }
    if(parent === undefined) {
        throw new Error('the candidate ' + candidate + ' has no parent, and ' + VariableBase + ' is ' + inputs.base + ", so it isn't a merge laid on the base");
    }
    if(parent !== inputs.base) {
        throw new Error(
            'the candidate ' + candidate + ' has the first parent ' + parent + ', and ' + VariableBase + ' is ' + inputs.base + ", so it isn't the merge laid on the base",
        );
    }
    return undefined;
}

// The git directory STEWARD_HISTORY names, read from the project's root when relative: the .git of a checkout, or the
// directory itself when it is a bare repository.
function historyGitDirectory(root: string, history: string): string {
    const directory = NodePath.isAbsolute(history) ? history : NodePath.join(root, history);
    return gitDirectoryOf(directory) ?? directory;
}
