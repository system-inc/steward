# @system-inc/steward

The steward contract for TypeScript projects, the same contract as the Go module beside it and held to the same conformance fixtures. It is written in a sound subset of TypeScript (no `any`, no `as` cast, no non-null assertion, no type predicate taken on faith), so it can compile natively later; a test holds every file to it.

```
source/record/    the record: typed objects, a strict reader that answers Read or Refused, a writer that can't write what
                  a reader refuses, framed onto a log or lined into a file, and a reader that reads a log as it arrives
source/steward/   the verbs' skeleton: a Project, its Verbs and Steps in phases, arguments, --record and --help, the
                  STEWARD_ inputs read strictly, exit codes, fail fast, measure last, the Declaration for explain, a tool
                  runner, the machine reader, and the checkout's commit read from git's own files
source/vitest/    the test kit: runs vitest as one step's tool and reads its JSON report into a unit for each test file
```

Each module is imported from its own file, never through an index:

```ts
import { main } from '@system-inc/steward/steward/Process';
import type { Project } from '@system-inc/steward/steward/Project';
import { runVitest } from '@system-inc/steward/vitest/RunVitest';

const project: Project = {
    name: 'example',
    toolchains: new Map([['node', '24.14.1']]),
    verify: {
        steps: [
            {
                name: 'Tests',
                phase: 'Test',
                description: 'every test file passes',
                run: async function (context) {
                    await runVitest(context, {});
                    return undefined;
                },
            },
        ],
    },
};

await main(project);
```

A step returns `'Passed'`, `'Replayed'` or nothing, which is Passed; it throws `Refuse` or `NotNow` (steward/Outcomes) to end the verb that way, and any other throw fails it. A step fails with a reason of its own by throwing what `context.fail` answers, and a step that records a Failure through its Context ends Failed whatever it returns. `runVitest` answers only a green run and throws on a red one, so a step that goes on to publish after its tests stops there.

## Installing

The package ships JavaScript with a type declaration beside each file, built from the sources by `tsc -p tsconfig.build.json` into `build/`, which its exports name. Node won't strip types from a file under `node_modules`, so a project imports the build, never the sources. It needs Node 24.14.1 or later, and `@types/node` for its declarations.

```
pnpm add --save-dev @system-inc/steward
```

## A steward for a project that tests with vitest

A project's steward is one file it runs, such as `steward/Steward.ts`, holding only its own steps. A project with a vitest config for each of its suites gives each its own Test step, and checks its types as a step of its own through `context.runTool`, so a red in either says which:

```ts
import type { Context } from '@system-inc/steward/steward/Context';
import { main } from '@system-inc/steward/steward/Process';
import type { Project, Step } from '@system-inc/steward/steward/Project';
import { runVitest } from '@system-inc/steward/vitest/RunVitest';

// One Test step for each vitest config, named for the suite it runs.
function vitestStep(name: string, config: string): Step {
    return {
        name: name,
        phase: 'Test',
        description: 'every test under ' + config + ' passes',
        run: async function (context: Context) {
            await runVitest(context, { arguments: ['--config', config] });
            return undefined;
        },
    };
}

const project: Project = {
    name: 'example',
    toolchains: new Map([['node', '24.14.1']]),
    verify: {
        steps: [
            {
                name: 'Types',
                phase: 'Check',
                description: 'tsc finds nothing under the project\'s strict checks',
                run: async function (context: Context) {
                    const result = await context.runTool({ name: 'node_modules/.bin/tsc', arguments: ['--noEmit'] });
                    const lines = result.lines();
                    if(result.failed()) {
                        throw context.fail({ ...(lines === undefined ? {} : { lines: lines }), message: 'tsc found type errors', rerun: 'pnpm exec tsc --noEmit' });
                    }
                    return undefined;
                },
            },
            vitestStep('Node', 'vitest.node.config.ts'),
            vitestStep('Server', 'vitest.server.config.ts'),
        ],
    },
};

await main(project);
```

It runs as `node steward/Steward.ts verify`, since Node strips the types from a project's own files.

## Checks

From this directory, with the dependencies laid by `pnpm install --frozen-lockfile`:

```
pnpm exec tsc --noEmit -p .    the strict type check
pnpm run build                 the build into build/, which git ignores, as a pack makes it
pnpm exec vitest run           the tests: both conformance suites, the sound subset, each module's own, and the pack
                               check, which packs the package and installs it from the tarball into a scratch project
                               that imports it under node and type checks against its declarations
```

The repository's own steward runs all three, from its root: `go run ./command/steward verify`.
