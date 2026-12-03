# Conformance

Fixtures every implementation of the contract must pass, byte for byte the same in every language. When two implementations disagree, the fixture in hand settles it, and when the contract and a fixture disagree, one of them is wrong and is fixed in the same pull request.

## record/

One directory per case, each a rule of contract/Record.md:

- `case.json`: what a reader is handed besides the input. `description` says the rule in a sentence. `form` is `Log` or `File`. `exit` is the steward's exit code, absent when the reader is handed none. `declaration`, when present, is the events declaration the reader is handed, from an event's name to its fields' types.
- `input.log` (a runner's log, holding frames among ordinary lines) or `input.jsonl` (a file of plain JSON lines).
- `expected.json`: the answer, as contract/Record.md's Reading section gives it:
  - `{"answer": "Read", "outcome", "notes": [{"note", "step"?}], "objects": [...]}`
  - `{"answer": "Refused", "reason", "line"?, "object"?, "field"?, "early"}`, where `early` is how many objects the reader read before it refused.

An implementation's test reads every directory, hands its reader the input with the exit and the declaration, and compares its answer with `expected.json` as JSON values. A case with no directory is no case, and a directory the test doesn't read is a test that passes too easily, so each implementation also checks that it read as many cases as there are directories.

## generator/

The fixtures are written by a program, since a frame's base64 and an end line's sha256 can't be typed by hand. Each case in generator/cases.go builds its input and states its expected answer by hand, never by running a reader, so a reader's mistake can't confirm itself.

```
cd conformance/generator
go run . -write    write every case under record/
go run .           read them back, and fail on any file that differs, is missing, or no case names
```

A change to a case is a change to cases.go, then `-write`, both in the same commit.
