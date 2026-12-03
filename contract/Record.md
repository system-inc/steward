# The record

Every verb prints a record: typed lines that say what the steward did, in an order and a form any runner can read without knowing the project. A terminal, a continuous integration service and a merge queue all read the same lines. The record never decides the verdict. The exit code does (Verbs.md), and a record that disagrees with its exit is read as the exit says, with the disagreement named.

This file is the format, version 1. The conformance suite (`conformance/`) pins every rule here with a fixture, and a rule with no fixture is not yet part of the contract.

## Objects

The record is a sequence of JSON objects, one per line when written plainly. Every object has a `type`, from the closed set below. A reader refuses a record holding a `type` it doesn't know, whole, naming the type, since a reader that skipped one could miss a failure.

Field names are camelCase. A value chosen from a closed set is PascalCase. Times are seconds as JSON numbers. Sizes are bytes as JSON integers. A field marked `?` may be absent; absent never means zero, passed or unchanged.

### Begin, first and once

```json
{"type":"Begin","format":"StewardRecord","version":1,"verb":"Verify","project":"<name>","commit":"<40 hex>"}
```

- `verb`: `Verify`, `Measure`, `Release`, `Generate` or `Explain`.
- `project`: the project's own name for itself, the one its steward declares.
- `commit`: the commit the steward judged, read from the checkout. Absent when the checkout has none.

A record whose first object isn't `Begin` is refused. A `version` a reader doesn't know is refused, naming it.

### Machine

```json
{"type":"Machine","model":"Mac16,9","chip":"Apple M4 Max","cores":16,"memoryBytes":68719476736,"os":"macOS","osVersion":"27.2","load":2.4,"toolchains":{"go":"1.27.4"}}
```

At most one, before the first step. Every field is what the steward read from the machine, never what it was told. A fact it couldn't read is absent, never guessed.

### StepStarted and StepEnded

```json
{"type":"StepStarted","name":"Build","phase":"Build"}
{"type":"StepEnded","name":"Build","phase":"Build","seconds":41.2,"outcome":"Passed"}
{"type":"StepEnded","name":"Tests","phase":"Test","seconds":778.3,"outcome":"Passed","parts":[{"name":"plain","seconds":512.0},{"name":"race","seconds":266.3,"beside":true}]}
```

- `name`: free text, the project's own word for the step. Names are unique within a record.
- `phase`: from the closed set: `Prepare`, `Preflight`, `Build`, `Check`, `Test`, `Measure`, `Package`, `Publish`, `Deploy`. An unknown phase is refused. Steps line up across projects by phase, never by name.
- `outcome`: `Passed`, `Failed`, `Skipped` or `Replayed`. `Replayed` means the step's verdict was read from a kept verdict whose inputs match, not run again; it counts as passed. `Skipped` means it didn't run, and is never read as passed (Verbs.md, fail closed).
- `parts?`: the step's own pieces, each with `name`, `seconds` and `beside?` (true when it ran beside the previous part rather than after it).

Every `StepStarted` is closed by a `StepEnded` of the same name before `End`. Steps don't nest. A record with a started step that never ended is read as that step `Failed`, said why.

### UnitEnded

```json
{"type":"UnitEnded","step":"Tests","name":"front_door","outcome":"Passed","seconds":96.4,"shard":{"index":2,"of":3},"why":"its imports changed","slowest":{"name":"TestEveryDirectory","seconds":41.0}}
```

One unit of a step's work finished: a package's tests, a target's build, a generated file. `step` names its step. `outcome` is from StepEnded's set. `why?` says in words why it ran rather than replayed. `shard?` and `slowest?` as shown.

### Count

```json
{"type":"Count","step":"Tests","name":"packages replayed","value":441}
```

A named whole number. `step?` names the step it belongs to.

### Metric

```json
{"type":"Metric","name":"cold root","value":1.84,"unit":"s","better":"Lower","measured":"Measured"}
```

- `better`: `Lower` or `Higher`.
- `measured`: `Measured` (taken this run), `Unchanged` (not taken, because nothing it depends on changed against the baseline) or `NotQuiet` (not taken, because the machine wasn't quiet enough to trust a number). A metric is compared across runs by `name` alone.

### Finding

```json
{"type":"Finding","step":"Verify","file":"source/Reader.ts","line":12,"column":4,"rule":"no-non-null-assertion","message":"..."}
```

Something a check reported about the project's own files. `file` is relative to the project's root, never a path on the machine. `line?` and `column?` count from 1.

### Failure

```json
{"type":"Failure","step":"Tests","where":"front_door","test":"TestEveryDirectory","file":"front_door/every_test.go","line":88,"message":"...","lines":["..."],"rerun":"go test ./front_door -run '^TestEveryDirectory$'"}
```

Why a step failed, in the steward's own words or the tool's. `lines?` holds the tool's own last lines about it, at most 30. `rerun?` is the command a person runs from the project's root to see the same failure alone. Every `StepEnded` with outcome `Failed` is preceded by at least one `Failure` naming its step; a failed step with none is read as failed with "no failure was said".

### Artifact

```json
{"type":"Artifact","step":"Package","name":"example-darwin-arm64.tar.gz","bytes":18874368,"sha256":"<64 hex>"}
```

Something the verb produced to keep or publish. `name` is a file name, never a path. A `Publish` step's artifact adds `where`, the public address it was published to.

### Baseline

```json
{"type":"Baseline","value":{"schema":3,"checks":{}}}
```

Any JSON the project wants handed back on its next run (Verbs.md, Inputs). The reader keeps it and never reads inside it. At most one.

### Event

```json
{"type":"Event","name":"BlockBuilt","fields":{"block":"stage3","units":120,"replayed":118}}
```

An event of the project's own, declared by `steward explain` (Verbs.md) with its fields and their types (`String`, `Number`, `Boolean`). `name` is PascalCase. An event the steward didn't declare, or a field outside its declaration, is refused at read, naming it. At most 16 fields an event and 32 declared events a project. A String field holds at most 400 characters.

### Declaration

```json
{"type":"Declaration","verbs":{"Verify":{"steps":[{"name":"Preflight","phase":"Preflight"},{"name":"Build","phase":"Build"}]}},"toolchains":{"go":"1.27.4"},"inputs":["STEWARD_EVENT","STEWARD_CACHE"],"metrics":[{"name":"cold root","unit":"s","better":"Lower"}],"events":{"BlockBuilt":{"block":"String","units":"Number"}}}
```

What the project checks and needs, printed by `explain` alone (Verbs.md): each verb it holds with its steps in order, the toolchains and versions it needs, the inputs it reads (Verbs.md, Inputs, and its own), the metrics it measures, and the events it declares with their fields' types. A verb it doesn't hold is absent. Exactly one, in an explain record, and none in any other.

### Landing

```json
{"type":"Landing","tree":"<40 hex>","message":"..."}
```

On a verify run asked to land a change, the tree the runner lands in place of the candidate and its commit message, when the project changes what lands (a stamped file, a regenerated index). At most one, and only after every step passed.

### End, last and once

```json
{"type":"End","outcome":"Passed","seconds":1171.2}
```

`outcome` is `Passed`, `Failed`, `Refused`, `NotNow` or `TimedOut`, matching the exit code (Verbs.md, Exit codes). A record with no `End` was cut off, and is read as failed.

## Bounds

A writer keeps every field within its bound, shortening a longer text and saying in it that it was cut and from how long. A reader refuses a record with a field past its bound, naming the field, since a reader that trusted a size it didn't check is the one that gets surprised.

| field | at most |
|---|---|
| a name, `step`, `where`, `test`, `file`, `rule`, `rerun` | 400 characters |
| `message` | 4,000 characters |
| `why` | 200 characters |
| `lines` | 30 lines of 400 characters each |
| an `Event`'s String field | 400 characters |
| `Failure` objects in a record | 400 |

The record as a whole has no bound. A runner that keeps only so much of a log says, when it lost the record's end, that the record was lost, never what it holds.

## Text fields

A text field (a `message`, a `why`, a name) is text, never markup: a reader escapes it for wherever it renders. It holds no path on the machine (`/Users/`, `/home/`, `/private/`, `/var/`, a drive letter), no address and no credential; the steward writes relative paths and the reader checks again before anything goes public, leaving a field out and saying why rather than showing it.

## On a log: frames

On a runner's log, the record travels framed, so that a line cut short, a line from another process, or a record cut off at the end is found rather than misread.

Each object is printed as one or more frames, in order:

```
steward-record: <object> <piece>/<pieces> <base64 of the piece>
```

- `<object>` counts the record's objects from 1.
- The object's JSON text, as UTF-8 bytes with no newline, is cut into `<pieces>` pieces, and `<piece>` counts them from 1. Each frame line, prefix included, is at most 16,384 bytes, under every runner's line cut found so far (32 KiB on one, 48 KiB on another).
- A reader may read each object as soon as its last piece arrives, so a runner can act on a `Failure` while the steward is still running.

The record closes with one line:

```
steward-record-end: <objects> <sha256 of the whole record>
```

where the whole record is every object's JSON text joined by `\n`, with a final `\n`. A reader keeps a record only when every object is whole, the count agrees and the sha256 agrees. Otherwise the record is none, and the reader says why in one sentence: a missing piece, a piece out of order, a second end, a count or a hash that disagrees, or no end at all.

Lines between frames that aren't frames are the steward's ordinary output, for people, and a reader passes over them.

## In a file

Written to a file (`--record <path>`, Verbs.md), the record is the plain JSON lines, one object per line, each ending `\n`, with no frames and no end line. A file has no line cut, and its last object is `End`.
