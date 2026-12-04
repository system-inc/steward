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

A step returns `'Passed'`, `'Replayed'` or nothing, which is Passed; it throws `Refuse` or `NotNow` (steward/Outcomes) to end the verb that way, and any other throw fails it. A step that records a Failure through its Context ends Failed whatever it returns.

## Checks

From this directory, with the dependencies laid by `pnpm install --frozen-lockfile`:

```
pnpm exec tsc --noEmit -p .    the strict type check
pnpm exec vitest run           the tests: both conformance suites, the sound subset, and each module's own
```

The repository's own steward runs both, from its root: `go run ./command/steward verify`.
