// Package steward is the skeleton every project's steward runs on: the verbs of contract/Verbs.md, their
// arguments, inputs, exit codes, step order and record, so a project's own command/steward/main.go holds
// only its own steps and calls Run.
//
//	func main() {
//		os.Exit(steward.Run(project, os.Args[1:], steward.FromProcess()))
//	}
package steward

import (
	"io"
	"os"
	"strings"
	"time"

	"github.com/system-inc/steward/go/record"
)

// Project is everything a project declares about its steward: who it is, what it needs, what it reads,
// what it measures and prints, and the steps of each verb it holds. Explain is always held and built in.
type Project struct {
	// Name is the project's own name for itself, as Begin carries it.
	Name string
	// Toolchains maps each toolchain the project needs to its version, for explain's declaration.
	Toolchains map[string]string
	// Inputs are the variables the project reads beyond the STEWARD_ ones, such as a toolchain's root. A step
	// reads one through Context.Variable, which reads no variable this list doesn't name.
	Inputs []string
	// Metrics are every metric the project measures. A step's Metric must be one of them, with the same
	// unit and direction, so a number compared across runs always means the same thing.
	Metrics []record.DeclaredMetric
	// Events are the project's own events. A step's Event must match one, as a runner holding this
	// declaration would require.
	Events []record.DeclaredEvent

	// Each verb the project holds. A nil verb isn't held, and running it is refused, naming it.
	Verify   *Verb
	Measure  *Verb
	Release  *Verb
	Generate *Verb
}

// Verb is one verb a project holds: its steps, its own flags and its deadline.
type Verb struct {
	// Steps run in the contract's phase order; within a phase, in the order given here.
	Steps []Step
	// Flags are the project's own flags for this verb. None of them may be needed to do the whole job, and
	// an argument no flag names is refused.
	Flags []Flag
	// Deadline is the verb's whole time. Past it, every step's context is cancelled and the verb ends
	// TimedOut, exit 124. Zero means no deadline.
	Deadline time.Duration
}

// Step is one step of a verb, with the project's own name for it and the phase it belongs to.
type Step struct {
	// Name is unique within the verb, since a record holds each step name once.
	Name  string
	Phase record.Phase
	// Run does the step's work. Nil is Passed; Replayed(), Refuse(reason) and NotNow(reason) say the rest;
	// any other error is Failed.
	Run func(*Context) error
}

// Flag is one flag a project adds to a verb.
type Flag struct {
	// Name is spelled without its dashes: "quick" is given as --quick.
	Name string
	// TakesValue is true for a flag given as --name <value> or --name=<value>, false for a switch.
	TakesValue bool
	// Help says in a line what the flag does, for --help.
	Help string
}

// Environment is everything Run reads from the process it runs in. FromProcess reads it from the real
// process; a test builds one by hand, so nothing in this package touches the real process's variables,
// streams or clock.
type Environment struct {
	StandardOutput io.Writer
	StandardError  io.Writer
	// Variables are the process's environment variables, each name to its value.
	Variables map[string]string
	// WorkingDirectory is the project's root, an absolute path: a record's path and every generated file
	// are read from it.
	WorkingDirectory string
	// StandardOutputIsTerminal decides where a record goes when no --record is given: kept back from a
	// person's terminal, framed onto anything else.
	StandardOutputIsTerminal bool
	// Now reads the clock, for each step's seconds and the verb's.
	Now func() time.Time
}

// FromProcess reads the Environment of the running process. It is the only place this package reads the
// real environment, streams or clock.
func FromProcess() Environment {
	variables := map[string]string{}
	for _, entry := range os.Environ() {
		if name, value, found := strings.Cut(entry, "="); found {
			variables[name] = value
		}
	}
	// A working directory that can't be read stays empty, and Run refuses rather than guess one.
	workingDirectory, _ := os.Getwd()
	isTerminal := false
	if information, failure := os.Stdout.Stat(); failure == nil {
		isTerminal = information.Mode()&os.ModeCharDevice != 0
	}
	return Environment{
		StandardOutput:           os.Stdout,
		StandardError:            os.Stderr,
		Variables:                variables,
		WorkingDirectory:         workingDirectory,
		StandardOutputIsTerminal: isTerminal,
		Now:                      time.Now,
	}
}
