package steward_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/system-inc/steward/go/record"
	"github.com/system-inc/steward/go/steward"
)

// fakeTools is a ToolRunner that starts nothing: every program it is asked for is found under /fake/bin, except
// those named missing, and running one does what the test says, noting each command it was handed.
type fakeTools struct {
	missing []string
	does    func(cancel context.Context, command steward.ToolCommand) (int, error)
	mutex   sync.Mutex
	ran     []steward.ToolCommand
}

func (fake *fakeTools) runner() steward.ToolRunner {
	return steward.ToolRunner{
		Find: func(name string) (string, error) {
			if slices.Contains(fake.missing, name) {
				return "", errors.New("not found")
			}
			return "/fake/bin/" + name, nil
		},
		Run: func(cancel context.Context, command steward.ToolCommand) (int, error) {
			fake.mutex.Lock()
			fake.ran = append(fake.ran, command)
			fake.mutex.Unlock()
			return fake.does(cancel, command)
		},
	}
}

func (fake *fakeTools) commands() []steward.ToolCommand {
	fake.mutex.Lock()
	defer fake.mutex.Unlock()
	return slices.Clone(fake.ran)
}

// toolProject holds verify with one step that runs tool and hands what it answered to seen.
func toolProject(tool steward.Tool, seen chan<- steward.ToolResult) steward.Project {
	return verifyProject(step(&journal{}, "Vet", record.PhaseCheck, func(stepContext *steward.Context) error {
		result, failure := stepContext.RunTool(tool)
		seen <- result
		return failure
	}))
}

// TestRunToolRefusesWithoutARunner refuses a step that runs a tool when the Environment was handed no runner,
// as every test's is, so no test can start a real program by accident.
func TestRunToolRefusesWithoutARunner(t *testing.T) {
	t.Parallel()
	seen := make(chan steward.ToolResult, 1)
	result := runVerb(t, toolProject(steward.Tool{Name: "go", Arguments: []string{"vet", "./..."}}, seen), setup{arguments: []string{"verify"}})
	expectExit(t, result, 2)
	expectRecord(t, readLog(t, result), "Begin Verify", "Started Vet", "Ended Vet Skipped", "End Refused")
	if !strings.Contains(result.stderr, "no way to run outside tools, so it can't run go") {
		t.Errorf("standard error doesn't say why:\n%s", result.stderr)
	}
}

// TestRunToolRefusesAToolNotOnThePath refuses the run, naming the tool, rather than failing it, since nothing
// was judged.
func TestRunToolRefusesAToolNotOnThePath(t *testing.T) {
	t.Parallel()
	fake := &fakeTools{missing: []string{"gofmt"}, does: func(context.Context, steward.ToolCommand) (int, error) { return 0, nil }}
	seen := make(chan steward.ToolResult, 1)
	result := runVerb(t, toolProject(steward.Tool{Name: "gofmt", Arguments: []string{"-l", "."}}, seen), setup{arguments: []string{"verify"}, tools: fake.runner()})
	expectExit(t, result, 2)
	if !strings.Contains(result.stderr, "gofmt isn't on the path, and this steward needs it") {
		t.Errorf("standard error doesn't name the tool:\n%s", result.stderr)
	}
	if len(fake.commands()) != 0 {
		t.Errorf("ran %v", fake.commands())
	}
}

// TestRunTool runs the tool found on the path in its directory under the root, hands a step that takes standard
// output the tool's words as written, keeps standard error with the root taken out, passes it on to the step's
// standard error, and answers a failing exit as a result rather than an error.
func TestRunTool(t *testing.T) {
	t.Parallel()
	directory := t.TempDir()
	fake := &fakeTools{does: func(_ context.Context, command steward.ToolCommand) (int, error) {
		fmt.Fprintf(command.StandardOutput, "listed %s/a.go\n", command.Directory)
		fmt.Fprintf(command.StandardError, "%s/a.go:3: a value is never read\nand the end, unended", command.Directory)
		return 1, nil
	}}
	var standardOutput bytes.Buffer
	seen := make(chan steward.ToolResult, 1)
	tool := steward.Tool{Name: "go", Arguments: []string{"vet", "./..."}, Directory: "go/steward", StandardOutput: &standardOutput}
	result := runVerb(t, toolProject(tool, seen), setup{arguments: []string{"verify"}, directory: directory, tools: fake.runner()})
	expectExit(t, result, 0)
	ran := <-seen

	commands := fake.commands()
	if len(commands) != 1 || commands[0].Path != "/fake/bin/go" || !slices.Equal(commands[0].Arguments, []string{"vet", "./..."}) ||
		commands[0].Directory != filepath.Join(directory, "go", "steward") {
		t.Fatalf("ran %+v", commands)
	}
	if want := "listed " + filepath.Join(directory, "go", "steward") + "/a.go\n"; standardOutput.String() != want {
		t.Errorf("standard output taken is %q, want %q as the tool wrote it", standardOutput.String(), want)
	}
	if want := "go/steward/a.go:3: a value is never read\nand the end, unended"; string(ran.Output) != want {
		t.Errorf("output kept is %q, want %q", ran.Output, want)
	}
	if !ran.Failed() || ran.ExitCode != 1 || ran.OutputCut != 0 {
		t.Errorf("result %+v", ran)
	}
	if lines := ran.Lines(); !slices.Equal(lines, []string{"go/steward/a.go:3: a value is never read", "and the end, unended"}) {
		t.Errorf("lines %q", lines)
	}
	if !strings.Contains(result.stderr, "go/steward/a.go:3: a value is never read\n") || strings.Contains(result.stderr, directory) {
		t.Errorf("standard error doesn't hold the tool's words with the root taken out:\n%s", result.stderr)
	}
}

// TestRunToolKeepsBothStreams keeps standard output beside standard error when the step doesn't take it, in the
// order the tool wrote them.
func TestRunToolKeepsBothStreams(t *testing.T) {
	t.Parallel()
	fake := &fakeTools{does: func(_ context.Context, command steward.ToolCommand) (int, error) {
		fmt.Fprint(command.StandardOutput, "first\n")
		fmt.Fprint(command.StandardError, "second\n")
		fmt.Fprint(command.StandardOutput, "third\n")
		return 0, nil
	}}
	seen := make(chan steward.ToolResult, 1)
	result := runVerb(t, toolProject(steward.Tool{Name: "go", Arguments: []string{"run", "."}}, seen), setup{arguments: []string{"verify"}, tools: fake.runner()})
	expectExit(t, result, 0)
	ran := <-seen
	if string(ran.Output) != "first\nsecond\nthird\n" || ran.Failed() {
		t.Errorf("result %+v, output %q", ran, ran.Output)
	}
	if commands := fake.commands(); len(commands) != 1 || commands[0].Directory != result.directory {
		t.Errorf("with no directory named the tool ran in %+v, want the root", commands)
	}
}

// TestRunToolKeepsTheEndOfItsOutput keeps the last ToolOutputKept bytes of a tool that talks past them, and its
// lines as a Failure holds them: the last 30, the first saying how many came before, each bounded.
func TestRunToolKeepsTheEndOfItsOutput(t *testing.T) {
	t.Parallel()
	const lineCount = 200000
	fake := &fakeTools{does: func(_ context.Context, command steward.ToolCommand) (int, error) {
		var chunk bytes.Buffer
		for index := range lineCount {
			fmt.Fprintf(&chunk, "line %06d of the tool's long account of itself\n", index+1)
			if chunk.Len() > 64<<10 {
				command.StandardError.Write(chunk.Bytes())
				chunk.Reset()
			}
		}
		fmt.Fprintf(&chunk, "%s\n", strings.Repeat("ü", 500))
		command.StandardError.Write(chunk.Bytes())
		return 2, nil
	}}
	seen := make(chan steward.ToolResult, 1)
	result := runVerb(t, toolProject(steward.Tool{Name: "go", Arguments: []string{"test", "./..."}}, seen), setup{arguments: []string{"verify"}, tools: fake.runner()})
	expectExit(t, result, 0)
	ran := <-seen
	if len(ran.Output) != steward.ToolOutputKept || ran.OutputCut == 0 {
		t.Fatalf("kept %d bytes with %d cut, want %d kept", len(ran.Output), ran.OutputCut, steward.ToolOutputKept)
	}
	if total := int64(len(ran.Output)) + ran.OutputCut; total != int64(lineCount*len("line 000001 of the tool's long account of itself\n")+len(strings.Repeat("ü", 500))+1) {
		t.Errorf("kept and cut add to %d bytes, not what the tool said", total)
	}
	lines := ran.Lines()
	if len(lines) != 30 || !strings.HasPrefix(lines[0], "[the first ") || lines[28] != "line 200000 of the tool's long account of itself" {
		t.Fatalf("%d lines, starting %q, then %q", len(lines), lines[0], lines[28])
	}
	if !strings.HasSuffix(lines[29], " [cut from 500 characters]") {
		t.Errorf("the long last line wasn't bounded: %q", lines[29][max(0, len(lines[29])-40):])
	}
}

// TestRunToolStopsAtTheDeadline cancels a tool still running when the verb's deadline passes, and the step that
// ran it times out.
func TestRunToolStopsAtTheDeadline(t *testing.T) {
	t.Parallel()
	fake := &fakeTools{does: func(cancel context.Context, _ steward.ToolCommand) (int, error) {
		select {
		case <-cancel.Done():
			return -1, nil
		case <-time.After(deadlineGuard):
			return 0, errors.New("the tool wasn't stopped")
		}
	}}
	seen := make(chan steward.ToolResult, 1)
	project := toolProject(steward.Tool{Name: "go", Arguments: []string{"test", "./..."}}, seen)
	project.Verify.Deadline = 20 * time.Millisecond
	result := runVerb(t, project, setup{arguments: []string{"verify"}, tools: fake.runner()})
	expectExit(t, result, 124)
	if ran := <-seen; ran.ExitCode != -1 {
		t.Errorf("a stopped tool answered %+v", ran)
	}
}

// TestRunToolStaysUnderTheRoot refuses a directory that would leave the project's root, running nothing.
func TestRunToolStaysUnderTheRoot(t *testing.T) {
	t.Parallel()
	for _, outside := range []string{"../elsewhere", "/elsewhere", "go/../.."} {
		fake := &fakeTools{does: func(context.Context, steward.ToolCommand) (int, error) { return 0, nil }}
		seen := make(chan steward.ToolResult, 1)
		result := runVerb(t, toolProject(steward.Tool{Name: "go", Directory: outside}, seen), setup{arguments: []string{"verify"}, tools: fake.runner()})
		expectExit(t, result, 1)
		if len(fake.commands()) != 0 {
			t.Errorf("%s: ran %v", outside, fake.commands())
		}
	}
}

// TestRunToolCouldNotStart answers an error for a program that couldn't be started, which fails the step.
func TestRunToolCouldNotStart(t *testing.T) {
	t.Parallel()
	fake := &fakeTools{does: func(context.Context, steward.ToolCommand) (int, error) {
		return -1, errors.New("exec format error")
	}}
	seen := make(chan steward.ToolResult, 1)
	result := runVerb(t, toolProject(steward.Tool{Name: "go"}, seen), setup{arguments: []string{"verify"}, tools: fake.runner()})
	expectExit(t, result, 1)
	expectRecord(t, readLog(t, result), "Begin Verify", "Started Vet", "Failure Vet: go couldn't be run: exec format error", "Ended Vet Failed", "End Failed")
	<-seen
}
