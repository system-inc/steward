package gotest

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"sync"

	"github.com/system-inc/steward/go/record"
	"github.com/system-inc/steward/go/steward"
)

// failedTestsShown is how many failed tests of the red package get a Failure of their own; the rest are named in one
// more, so a package whose every test failed can't fill the record's bound on Failures.
const failedTestsShown = 20

// TestsRan is what RunTests ran, beside how it ended.
type TestsRan struct {
	// Runs are each go test that started, in the plan's order, with what it printed on standard output, a race run's
	// marked Race: what ExplainReruns reads to say why each package ran. A go test stopped part way holds what it
	// printed until then.
	Runs []TestRun
	// Red is why the run stopped at its first red, empty when nothing went red.
	Red string
}

// stoppedAtRed is the cause a red hands the run's shared stop, so every go test it stops answers it.
type stoppedAtRed struct {
	reason string
}

func (red stoppedAtRed) Error() string {
	return "stopped at the first red: " + red.reason
}

// RunTests runs a plan's go tests as one step's work, through stepContext.RunTool as `go test -json`, and records
// each package's result as a Unit the moment its stream says it: Passed, Failed, Replayed for a result Go's test cache
// replayed, Skipped for a package with no tests. A race run's units are named apart from the plain run's (the import
// path, then `-race` and its run).
//
// It fails fast. Every go test of the run shares one stop, handed to each as its Tool.Stop, and the first package that
// fails ends it with its reason, so every go test still running is stopped by the runner's signal to the process its
// own start returned, and every go test not yet started never starts: in series the jobs after the red, and the pass
// after the first. Only the red writes Failures: one for each failed test none of whose subtests failed, with its own
// last lines and the command that reruns it alone, or one for the package when it failed outside any test, in its
// build, its timeout or its process. What any stream says after the stop is not read, so a package that hadn't
// reported by then, in the red's go test or in one it stopped, is recorded Skipped, never Passed. A go test that
// fails without a package saying so, or ends without reporting a package it was handed, is a red of its own, with a
// Failure in go's words.
//
// A sharded package (Plan.Shards) is listed with `go test -list`, its top-level tests dealt into shards, and every
// shard run side by side as a go test of its own under the same stop, so a red in one stops its siblings and every
// other job. Each shard is a unit of its own, the package's name with the shard it ran as, its own outcome and
// seconds and its slowest top-level test, so a reader folds the package's shards by its name; a shard the red stopped
// is Skipped. Every test its listing holds must end exactly once across the shards, in the shard it was dealt, or each
// way they missed is a Failure naming the test and its package, written after any failing test's, and the run is red
// there. A pin its listing doesn't hold is a Failure
// too, since the plan names a test that isn't there, and a pin of another platform is set aside and said on the
// step's standard output.
//
// The step's own Context bounds everything: at its deadline every go test is stopped, and RunTests answers the
// deadline's error. A red answers an error saying it, beside its Failures. A plan that doesn't read answers an error
// and runs nothing.
func RunTests(stepContext *steward.Context, plan Plan) (TestsRan, error) {
	passes, planError := testPasses(plan)
	if planError != nil {
		return TestsRan{}, planError
	}
	stop, stopAll := context.WithCancelCause(stepContext)
	defer stopAll(nil)
	runner := &testsRunner{stepContext: stepContext, plan: plan, stop: stop, stopAll: stopAll, recorded: map[string]bool{},
		streams: map[*testInvocation]*invocationStream{}}
	for _, pass := range passes {
		if runner.isStopped() {
			break
		}
		if !plan.Beside {
			for _, job := range pass {
				runner.runJob(job)
			}
			continue
		}
		var jobs sync.WaitGroup
		for _, job := range pass {
			jobs.Go(func() { runner.runJob(job) })
		}
		jobs.Wait()
	}

	runner.mutex.Lock()
	defer runner.mutex.Unlock()
	// Every package a job was handed and that never reported, in a job the red stopped or one that never started, was
	// never judged.
	for _, pass := range passes {
		for _, job := range pass {
			if job.sharded != nil {
				runner.writeSkipped(job.sharded)
			}
			for _, invocation := range job.invocations {
				for _, importPath := range invocation.packages {
					runner.writeUnit(record.UnitEnded{Name: invocation.unitName(importPath), Outcome: record.StepSkipped})
				}
			}
		}
	}
	ran := TestsRan{Runs: runner.runs(passes), Red: runner.red}
	switch {
	case stepContext.Err() != nil:
		return ran, stepContext.Err()
	case runner.halted != nil:
		return ran, runner.halted
	case runner.red != "":
		return ran, stoppedAtRed{reason: runner.red}
	}
	return ran, runner.unwritten
}

// testsRunner is one RunTests: its shared stop and what every job has reported, behind one mutex, since jobs side by
// side read their streams at once.
type testsRunner struct {
	stepContext *steward.Context
	plan        Plan
	stop        context.Context
	stopAll     context.CancelCauseFunc

	mutex sync.Mutex
	// red is why the run stopped at its first red, empty until one did.
	red string
	// halted is an error that ended the run without a red: a go test that couldn't be started, or a refusal.
	halted error
	// recorded is every unit written, by its name and its shard, so each is written once.
	recorded map[string]bool
	// streams is each go test's stream once it started, by its invocation.
	streams map[*testInvocation]*invocationStream
	// unwritten is the first object the record didn't take, answered when nothing else went wrong.
	unwritten error
}

// isStopped says whether the run has ended early: a red, a go test that couldn't start, or the step's deadline.
func (runner *testsRunner) isStopped() bool {
	runner.mutex.Lock()
	defer runner.mutex.Unlock()
	return runner.isStoppedHeld()
}

// isStoppedHeld is isStopped with the mutex held.
func (runner *testsRunner) isStoppedHeld() bool {
	return runner.red != "" || runner.halted != nil || runner.stepContext.Err() != nil
}

// runJob runs a job's go tests one after another, each only while the run isn't stopped, or a sharded package's
// shards.
func (runner *testsRunner) runJob(job testJob) {
	if job.sharded != nil {
		runner.runShardedJob(job)
		return
	}
	for index := range job.invocations {
		runner.runInvocation(job, &job.invocations[index])
	}
}

// runInvocation runs one go test, reading its stream as it comes, and judges how it ended.
func (runner *testsRunner) runInvocation(job testJob, invocation *testInvocation) {
	stream := &invocationStream{runner: runner, invocation: invocation, reports: map[string]*packageReport{},
		reported: map[string]bool{}, buildOutput: map[string][]string{}}
	runner.mutex.Lock()
	// A stopped run starts nothing more: in series the jobs after a red, and in a job the go tests after it.
	if runner.isStoppedHeld() {
		runner.mutex.Unlock()
		return
	}
	runner.streams[invocation] = stream
	runner.mutex.Unlock()

	variables, unset := runner.plan.Variables, runner.plan.Unset
	if invocation.shard > 0 {
		variables, unset = shardVariables(runner.plan)
	}
	result, runError := runner.stepContext.RunTool(steward.Tool{
		Name:           "go",
		Arguments:      invocation.arguments,
		Directory:      runner.plan.Directory,
		StandardOutput: stream,
		Variables:      variables,
		Unset:          unset,
		Stop:           runner.stop,
	})
	stream.flush()

	runner.mutex.Lock()
	defer runner.mutex.Unlock()
	// A go test the red stopped, or one that ended as the red was read, is judged no further: the stop's cause may
	// reach RunTool after the go test ended, so the run's own word decides.
	if runner.isStoppedHeld() {
		return
	}
	if runError != nil {
		runner.halted = runError
		runner.stopAll(runError)
		return
	}
	unreported := []string{}
	for _, importPath := range invocation.packages {
		if !stream.reported[importPath] {
			unreported = append(unreported, importPath)
		}
	}
	message := ""
	switch {
	case stream.unread:
		message = fmt.Sprintf("a line of the %s run's go test passed %d bytes, so its results weren't read whole",
			job.name, outputLineBound)
	case len(unreported) > 0:
		message = fmt.Sprintf("the %s run's go test ended without a result for %s", job.name,
			strings.Join(unreported, ", "))
	case result.Failed():
		message = fmt.Sprintf("the %s run's go test exited %d, and no package it tested said it failed", job.name,
			result.ExitCode)
	default:
		return
	}
	runner.writeFailure(record.Failure{
		Message: message,
		Lines:   result.Lines(),
		Rerun:   new(runner.command(slices.Clone(invocation.arguments))),
	})
	runner.stopAtRed(message)
}

// stopAtRed stops the run with reason, once: every go test still running is stopped, and none after starts. The
// mutex is held.
func (runner *testsRunner) stopAtRed(reason string) {
	runner.red = reason
	runner.stopAll(stoppedAtRed{reason: reason})
}

// writeUnit records a unit once, by its name and the shard it ran as. The mutex is held.
func (runner *testsRunner) writeUnit(unit record.UnitEnded) {
	key := unit.Name
	if unit.Shard != nil {
		key += fmt.Sprintf(" shard %d of %d", unit.Shard.Index, unit.Shard.Of)
	}
	if runner.recorded[key] {
		return
	}
	runner.recorded[key] = true
	runner.keepUnwritten(runner.stepContext.Unit(unit))
}

// writeFailure records a Failure. The mutex is held.
func (runner *testsRunner) writeFailure(failure record.Failure) {
	runner.keepUnwritten(runner.stepContext.Failure(failure))
}

func (runner *testsRunner) keepUnwritten(failure error) {
	if failure != nil && runner.unwritten == nil {
		runner.unwritten = failure
	}
}

// runs are the streams of the go tests that started, in the plan's order. The mutex is held.
func (runner *testsRunner) runs(passes [][]testJob) []TestRun {
	runs := []TestRun{}
	for _, pass := range passes {
		for _, job := range pass {
			invocations := job.invocations
			if job.sharded != nil {
				invocations = job.sharded.invocations
			}
			for index := range invocations {
				stream := runner.streams[&invocations[index]]
				if stream == nil {
					continue
				}
				// SplitRuns names the run's work directory from its own `WORK=` line, and a stream of one go test is
				// one run; it fails only on a line past its bound, which the stream already left out.
				split, _ := SplitRuns(stream.kept.Bytes())
				for _, run := range split {
					run.Race = invocations[index].race
					runs = append(runs, run)
				}
			}
		}
	}
	return runs
}

// command is a go test a person runs from the project's root, in the plan's directory, quoted for a shell.
func (runner *testsRunner) command(arguments []string) string {
	words := []string{"go"}
	if runner.plan.Directory != "" {
		words = append(words, "-C", runner.plan.Directory)
	}
	return shellCommand(append(words, arguments...)...)
}

// packageArgument is a package as go test takes it from the module's directory: `./<directory>` when the plan names
// its module, its import path when it doesn't.
func (runner *testsRunner) packageArgument(importPath string) string {
	module := runner.plan.Module
	switch {
	case module == "":
		return importPath
	case importPath == module:
		return "."
	}
	if inside, found := strings.CutPrefix(importPath, module+"/"); found {
		return "./" + inside
	}
	return importPath
}

// invocationStream reads one go test's standard output as it comes, a line at a time, and keeps it whole for
// ExplainReruns.
type invocationStream struct {
	runner     *testsRunner
	invocation *testInvocation

	// pending is the start of a line not yet ended, and kept everything read. unread is set once a line passed
	// outputLineBound and was dropped.
	pending []byte
	kept    bytes.Buffer
	unread  bool

	// reports are what each package said until it reported, reported every package that did, and buildOutput what go
	// said building each package, by the import path its build-output lines name.
	reports     map[string]*packageReport
	reported    map[string]bool
	buildOutput map[string][]string
}

// Write takes what the go test wrote and reads each line it ends.
func (stream *invocationStream) Write(text []byte) (int, error) {
	stream.runner.mutex.Lock()
	defer stream.runner.mutex.Unlock()
	stream.pending = append(stream.pending, text...)
	for {
		end := bytes.IndexByte(stream.pending, '\n')
		if end < 0 {
			break
		}
		stream.readLine(stream.pending[:end+1])
		stream.pending = stream.pending[end+1:]
	}
	if len(stream.pending) > outputLineBound {
		stream.unread = true
		stream.pending = nil
	}
	stream.pending = slices.Clone(stream.pending)
	return len(text), nil
}

// flush reads a last line the go test left unended.
func (stream *invocationStream) flush() {
	stream.runner.mutex.Lock()
	defer stream.runner.mutex.Unlock()
	if len(stream.pending) > 0 {
		stream.readLine(append(stream.pending, '\n'))
		stream.pending = nil
	}
}

// readLine reads one line of the stream. The runner's mutex is held, so a red read here stops every other stream
// before it reads another line, and nothing any stream says after the stop is judged.
func (stream *invocationStream) readLine(line []byte) {
	stream.kept.Write(line)
	runner := stream.runner
	if runner.isStoppedHeld() {
		return
	}
	var event testEvent
	// go test -json writes only events on standard output, and anything else there is no event to read.
	if json.Unmarshal(line, &event) != nil {
		return
	}
	if event.Action == "build-output" {
		stream.buildOutput[event.ImportPath] = append(stream.buildOutput[event.ImportPath],
			strings.TrimRight(event.Output, "\n"))
		return
	}
	if event.Package == "" {
		return
	}
	report := stream.reports[event.Package]
	if report == nil {
		report = &packageReport{}
		stream.reports[event.Package] = report
	}
	// A shard's top-level tests are kept for its package's coverage, and its package's end is one shard's, which the
	// package's one unit is read from in its place.
	if sharded := stream.invocation.sharded; sharded != nil && stream.invocation.shard > 0 &&
		event.Package == sharded.row.Package && slices.Contains([]string{"pass", "fail", "skip"}, event.Action) {
		if unit, isEnd := sharded.readEnd(event, stream.invocation.shard, report); isEnd {
			stream.reported[event.Package] = true
			delete(stream.reports, event.Package)
			runner.writeUnit(unit)
			if event.Action == "fail" {
				sharded.red = true
				stream.writeRed(unit.Name, event, report)
			}
			return
		}
	}
	switch {
	case event.Action == "output":
		report.read(event)
	case event.Test != "" && event.Action == "fail":
		if !slices.Contains(report.failedTests, event.Test) {
			report.failedTests = append(report.failedTests, event.Test)
		}
	case event.Test == "" && (event.Action == "pass" || event.Action == "fail" || event.Action == "skip"):
		stream.reported[event.Package] = true
		delete(stream.reports, event.Package)
		unit := record.UnitEnded{Name: stream.invocation.unitName(event.Package), Seconds: event.Elapsed}
		switch {
		case event.Action == "skip":
			// A package with no test files is skipped: it ran nothing, and says so.
			unit.Outcome = record.StepSkipped
		case event.Action == "fail":
			unit.Outcome = record.StepFailed
		case report.replayed:
			// Go's test cache replays a result only when every input its key holds is the same.
			unit.Outcome = record.StepReplayed
		default:
			unit.Outcome = record.StepPassed
		}
		runner.writeUnit(unit)
		if event.Action == "fail" {
			stream.writeRed(unit.Name, event, report)
		}
	}
}

// writeRed writes the Failures of the run's first red package and stops the run. The runner's mutex is held.
func (stream *invocationStream) writeRed(unitName string, event testEvent, report *packageReport) {
	runner := stream.runner
	leaves := report.failedLeaves()
	reason := unitName + " failed"
	if len(leaves) > 0 {
		reason += ": " + strings.Join(leaves[:min(len(leaves), failedTestsShown)], ", ")
		if rest := len(leaves) - failedTestsShown; rest > 0 {
			reason += fmt.Sprintf(" and %d more", rest)
		}
	}
	for _, leaf := range leaves[:min(len(leaves), failedTestsShown)] {
		lines := report.testOutput[leaf]
		// A race report said under another test is the one this test failed on.
		if report.races > 0 && !slices.ContainsFunc(lines, func(line string) bool {
			return strings.TrimSpace(line) == raceReportStart
		}) {
			lines = slices.Concat(report.firstRace, lines)
		}
		runner.writeFailure(record.Failure{
			Where:   new(unitName),
			Test:    new(leaf),
			Message: leaf + " failed in " + unitName + stream.racesSaid(report),
			Lines:   record.FailureLines(lines),
			Rerun:   new(stream.rerun(event.Package, testRunPattern(leaf))),
		})
	}
	if rest := len(leaves) - failedTestsShown; rest > 0 {
		runner.writeFailure(record.Failure{
			Where: new(unitName),
			Message: fmt.Sprintf("and %d more tests failed in %s: %s", rest, unitName,
				strings.Join(leaves[failedTestsShown:], ", ")),
			Rerun: new(stream.rerun(event.Package, stream.invocation.run)),
		})
	}
	// A package that failed outside any test, or past its timeout beside a test that failed first, says so itself.
	if len(leaves) == 0 || len(report.timeout) > 0 || event.FailedBuild != "" {
		message, lines := unitName+" failed outside any test, in its process", slices.Concat(report.output,
			report.firstRace)
		switch {
		case event.FailedBuild != "":
			message, lines = unitName+" didn't build: "+event.FailedBuild, stream.buildOutput[event.FailedBuild]
		case len(report.timeout) > 0:
			message, lines = unitName+" timed out: "+timeoutSaid(report.timeout), report.timeout
		}
		runner.writeFailure(record.Failure{
			Where:   new(unitName),
			Message: message + stream.racesSaid(report),
			Lines:   record.FailureLines(lines),
			Rerun:   new(stream.rerun(event.Package, stream.invocation.run)),
		})
	}
	runner.stopAtRed(reason)
}

// timeoutSaid is a timeout's panic in a line, with the tests it names still running, since a Failure keeps the end of
// the goroutines' stacks after them and would cut them off.
func timeoutSaid(timeout []string) string {
	running := []string{}
	for _, line := range timeout[1:] {
		if strings.TrimSpace(line) == "running tests:" {
			continue
		}
		if !strings.HasPrefix(line, "\t\t") {
			break
		}
		running = append(running, strings.TrimSpace(line))
	}
	said := strings.TrimSpace(timeout[0])
	if len(running) > 0 {
		said += ", running " + strings.Join(running, ", ")
	}
	return said
}

// racesSaid is how many races the package reported, said after a Failure's message, and empty when it reported none.
func (stream *invocationStream) racesSaid(report *packageReport) string {
	switch report.races {
	case 0:
		return ""
	case 1:
		return " (the race detector reported a race in it)"
	}
	return fmt.Sprintf(" (the race detector reported %d races in it)", report.races)
}

// rerun is the command that runs one package's tests as this go test ran them, those run selects, or every one when
// run is empty: with -race for a race run.
func (stream *invocationStream) rerun(importPath string, run string) string {
	arguments := []string{"test"}
	if stream.invocation.race {
		arguments = append(arguments, "-race")
	}
	if run != "" {
		arguments = append(arguments, "-run", run)
	}
	return stream.runner.command(append(arguments, stream.runner.packageArgument(importPath)))
}

// testRunPattern is the -run pattern that matches exactly one test, each level of a subtest matched whole.
func testRunPattern(test string) string {
	levels := strings.Split(test, "/")
	for index, level := range levels {
		levels[index] = "^" + regexp.QuoteMeta(level) + "$"
	}
	return strings.Join(levels, "/")
}

// shellSafePattern is text a shell reads as one word as it stands.
var shellSafePattern = regexp.MustCompile(`^[A-Za-z0-9_./=:,+@-]+$`)

// shellCommand is a command line a person can paste, each word quoted as it needs.
func shellCommand(words ...string) string {
	quoted := make([]string, len(words))
	for index, word := range words {
		quoted[index] = word
		if !shellSafePattern.MatchString(word) {
			quoted[index] = "'" + strings.ReplaceAll(word, "'", `'\''`) + "'"
		}
	}
	return strings.Join(quoted, " ")
}
