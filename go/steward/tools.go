package steward

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/system-inc/steward/go/record"
)

// ToolOutputKept is how much of what a tool said RunTool keeps: its last 4 MiB, many times what a Failure's
// lines hold, and bounded so a tool that talks without end can't take the machine's memory with it.
const ToolOutputKept = 4 << 20

// lineHeldMost is how long a line RunTool holds back while it waits for the line to end. A root split across
// two writes is taken out only once the line is whole, and a line longer than this is passed on as it stands.
const lineHeldMost = 64 << 10

// ToolRunner is how a run starts outside programs for its steps. FromProcess wires the real ones; a test hands
// fakes, so no test starts a program. Its zero value runs nothing, and a step that asks is refused.
type ToolRunner struct {
	// Find answers the path of the program a name names, looked up on the path the steward runs with, or an
	// error when it isn't there.
	Find func(name string) (string, error)
	// Run runs one program to its end and answers its exit code: 0, another code it exited with, or -1 when a
	// signal stopped it. It stops the program when cancel ends, and answers an error only when the program
	// couldn't be started or waited for.
	Run func(cancel context.Context, command ToolCommand) (int, error)
}

// ToolCommand is one program for a ToolRunner to run.
type ToolCommand struct {
	// Path is the program, as Find answered it.
	Path      string
	Arguments []string
	// Directory is where it runs, an absolute path under the project's root.
	Directory string
	// StandardOutput and StandardError take what the program writes on each. They may be the same writer, and
	// then it is written to from one goroutine at a time.
	StandardOutput io.Writer
	StandardError  io.Writer
}

// Tool is an outside program a step asks RunTool to run.
type Tool struct {
	// Name is the program, found on the path the steward runs with.
	Name      string
	Arguments []string
	// Directory is where it runs, relative to the project's root with forward slashes. Empty is the root.
	Directory string
	// StandardOutput, when set, takes what the tool writes on standard output, whole and as written, for a step
	// that reads it, such as one that parses a tool's report. The result's Output then keeps standard error
	// alone. Unset, both streams go to Output, in the order the tool wrote them.
	StandardOutput io.Writer
}

// ToolResult is how a tool's run ended, and what it said.
type ToolResult struct {
	// ExitCode is the code the tool exited with, -1 when a signal stopped it.
	ExitCode int
	// Output is the end of what the tool said, at most ToolOutputKept bytes, with the project's root taken out
	// of each line.
	Output []byte
	// OutputCut is how many bytes the tool said before Output that weren't kept, 0 when Output is all of it.
	OutputCut int64
	// Seconds is how long it ran.
	Seconds float64
}

// Failed says whether the tool exited with any code but 0.
func (result ToolResult) Failed() bool {
	return result.ExitCode != 0
}

// Lines are Output's last lines held to a Failure's bounds, ready for its Lines: at most 30, the first saying
// how many came before when there were more, each at most 400 characters. When Output was cut, its first line
// is left out, since it may be the end of a line whose start wasn't kept.
func (result ToolResult) Lines() []string {
	text := string(result.Output)
	if result.OutputCut > 0 {
		_, text, _ = strings.Cut(text, "\n")
	}
	text = strings.TrimRight(text, "\r\n")
	if text == "" {
		return nil
	}
	lines := strings.Split(text, "\n")
	for index, line := range lines {
		lines[index] = strings.TrimSuffix(line, "\r")
	}
	return record.FailureLines(lines)
}

// RunTool runs an outside program in a directory under the project's root, and answers how it ended and what
// it said. What it says is passed on to the step's standard error as it comes, line by line with the project's
// root taken out, so a person reading the log sees why, and its end is kept in the result for a Failure's
// lines. The program is stopped when the verb's deadline passes.
//
// A program that isn't on the path refuses the run, naming it, since nothing was judged; so does a run whose
// Environment was handed no ToolRunner. A program that ran and exited with another code than 0 is no error:
// the result says it failed, and the step words why. Only a program that couldn't be started, or a deadline,
// answers an error.
func (stepContext *Context) RunTool(tool Tool) (ToolResult, error) {
	run := stepContext.run
	if run.environment.Tools.Find == nil || run.environment.Tools.Run == nil {
		return ToolResult{}, Refuse(fmt.Sprintf("this steward was handed no way to run outside tools, so it can't run %s", tool.Name))
	}
	if tool.Directory != "" && !isRelativePath(tool.Directory) {
		return ToolResult{}, fmt.Errorf("steward: a tool runs in a directory relative to the project's root, with no empty, . or .. segment, and was given %q", tool.Directory)
	}
	program, failure := run.environment.Tools.Find(tool.Name)
	if failure != nil {
		return ToolResult{}, Refuse(fmt.Sprintf("%s isn't on the path, and this steward needs it", tool.Name))
	}
	directory := stepContext.WorkingDirectory
	if tool.Directory != "" {
		directory = filepath.Join(directory, filepath.FromSlash(tool.Directory))
	}

	kept := &tailBuffer{limit: ToolOutputKept}
	said := &rootLines{roots: run.roots, kept: kept, person: stepContext.StandardError}
	command := ToolCommand{
		Path:           program,
		Arguments:      slices.Clone(tool.Arguments),
		Directory:      directory,
		StandardOutput: said,
		StandardError:  said,
	}
	if tool.StandardOutput != nil {
		command.StandardOutput = tool.StandardOutput
	}
	began := run.environment.Now()
	exitCode, failure := run.environment.Tools.Run(stepContext, command)
	said.flush()
	output, cut := kept.contents()
	result := ToolResult{ExitCode: exitCode, Output: output, OutputCut: cut, Seconds: run.secondsSince(began)}
	if stepContext.Err() != nil {
		return result, stepContext.Err()
	}
	if failure != nil {
		return result, fmt.Errorf("%s couldn't be run: %v", tool.Name, failure)
	}
	return result, nil
}

// tailBuffer keeps the last limit bytes written to it, and counts the bytes it let go.
type tailBuffer struct {
	limit   int
	kept    []byte
	dropped int64
}

func (tail *tailBuffer) write(text []byte) {
	tail.kept = append(tail.kept, text...)
	// Letting go only once twice the limit is held copies each byte at most a few times, however much is said.
	if len(tail.kept) > 2*tail.limit {
		tail.trim()
	}
}

func (tail *tailBuffer) trim() {
	if excess := len(tail.kept) - tail.limit; excess > 0 {
		tail.dropped += int64(excess)
		tail.kept = slices.Clone(tail.kept[excess:])
	}
}

// contents are the bytes kept, at most the limit, and how many came before them.
func (tail *tailBuffer) contents() ([]byte, int64) {
	tail.trim()
	return tail.kept, tail.dropped
}

// rootLines passes a tool's words on line by line, with the project's root taken out of each, to what RunTool
// keeps and to the step's standard error. It is written to from the tool's two streams, so it holds a mutex.
type rootLines struct {
	mutex   sync.Mutex
	roots   []string
	kept    *tailBuffer
	person  io.Writer
	pending []byte
}

func (lines *rootLines) Write(text []byte) (int, error) {
	lines.mutex.Lock()
	defer lines.mutex.Unlock()
	lines.pending = append(lines.pending, text...)
	start := 0
	for {
		end := bytes.IndexByte(lines.pending[start:], '\n')
		if end < 0 {
			break
		}
		lines.pass(lines.pending[start : start+end+1])
		start += end + 1
	}
	lines.pending = slices.Clone(lines.pending[start:])
	if len(lines.pending) > lineHeldMost {
		lines.pass(lines.pending)
		lines.pending = nil
	}
	return len(text), nil
}

// flush passes on a last line the tool left unended.
func (lines *rootLines) flush() {
	lines.mutex.Lock()
	defer lines.mutex.Unlock()
	if len(lines.pending) > 0 {
		lines.pass(lines.pending)
		lines.pending = nil
	}
}

func (lines *rootLines) pass(line []byte) {
	relative := []byte(record.RelativeToRoots(string(line), lines.roots...))
	lines.kept.write(relative)
	// A standard error that can't be written to loses only the copy a person would have read; the result
	// still holds the words.
	_, _ = lines.person.Write(relative)
}

// runToolCommand runs one program with os/exec, its variables the process's own, and stops it when cancel
// ends.
func runToolCommand(cancel context.Context, tool ToolCommand) (int, error) {
	command := exec.CommandContext(cancel, tool.Path, tool.Arguments...)
	command.Dir = tool.Directory
	command.Stdout = tool.StandardOutput
	command.Stderr = tool.StandardError
	// A child the program left holding its output would keep the run waiting once the program is stopped.
	command.WaitDelay = time.Second
	failure := command.Run()
	var exitError *exec.ExitError
	if errors.As(failure, &exitError) {
		return exitError.ExitCode(), nil
	}
	if failure != nil {
		return -1, failure
	}
	return 0, nil
}
