package main

import (
	"bytes"
	"fmt"
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/system-inc/steward/go/record"
	"github.com/system-inc/steward/go/steward"
)

// generatorDirectory is the conformance generator's module, relative to the project's root.
const generatorDirectory = "conformance/generator"

// checkToolchain refuses the run unless the go on the path is the version the project declares, since a verdict
// from another toolchain would be a different judge's. gofmt comes with go, and the Format step that runs it is
// refused, naming it, when it isn't on the path.
func checkToolchain(stepContext *steward.Context) error {
	var standardOutput bytes.Buffer
	result, failure := stepContext.RunTool(steward.Tool{Name: "go", Arguments: []string{"env", "GOVERSION"}, StandardOutput: &standardOutput})
	if failure != nil {
		return failure
	}
	if result.Failed() {
		return steward.Refuse("go env GOVERSION failed, so the toolchain's version can't be read")
	}
	reported := strings.TrimSpace(standardOutput.String())
	if reported != "go"+goVersion {
		return steward.Refuse(fmt.Sprintf("this steward judges with go %s, and the go on the path reports %s", goVersion, reported))
	}
	return nil
}

// checkFormat holds every Go module to gofmt. gofmt is run from the root with the module as its argument, so
// the files it lists are already relative to the root.
func checkFormat(stepContext *steward.Context) error {
	modules, failure := goModules(stepContext.WorkingDirectory)
	if failure != nil {
		return failure
	}
	var unformatted []string
	for _, module := range modules {
		var standardOutput bytes.Buffer
		result, failure := stepContext.RunTool(steward.Tool{Name: "gofmt", Arguments: []string{"-l", module}, StandardOutput: &standardOutput})
		if failure != nil {
			return failure
		}
		listed := linesOf(standardOutput.String())
		outcome := record.StepPassed
		if result.Failed() || len(listed) > 0 {
			outcome = record.StepFailed
		}
		if failure := stepContext.Unit(record.UnitEnded{Name: module, Outcome: outcome, Seconds: result.Seconds}); failure != nil {
			return failure
		}
		for _, file := range listed {
			unformatted = append(unformatted, file)
			if failure := stepContext.Finding(record.Finding{File: file, Rule: "Gofmt", Message: "isn't laid out as gofmt lays it out"}); failure != nil {
				return failure
			}
		}
		// gofmt exits other than 0 only when it couldn't read a file, which lists nothing, so its own words say why.
		if result.Failed() {
			if failure := stepContext.Failure(record.Failure{
				Where:   new(module),
				Message: "gofmt couldn't read every file of " + module,
				Lines:   result.Lines(),
				Rerun:   new(shellCommand("gofmt", "-l", module)),
			}); failure != nil {
				return failure
			}
		}
	}
	if len(unformatted) == 0 {
		return nil
	}
	return stepContext.Failure(record.Failure{
		Message: "gofmt would lay out " + counted(len(unformatted), "file", "files") + " differently; gofmt -w fixes each",
		Lines:   unformatted,
		Rerun:   new(shellCommand(append([]string{"gofmt", "-d"}, unformatted...)...)),
	})
}

// dashPattern is an em-dash or an en-dash, spelled by code point so this file holds neither.
var dashPattern = regexp.MustCompile(`[\x{2013}\x{2014}]`)

// dashesKeptIn are where dashes belong: the conformance fixtures hold them on purpose, since a reader must
// read every character a record may carry.
var dashesKeptIn = []string{"conformance/record/", "conformance/verbs/"}

// dashesRerun finds every dash outside the fixtures from the root, in bash or zsh, spelling each dash in its
// UTF-8 bytes so the command holds neither.
const dashesRerun = `grep -rn -e $'\xe2\x80\x93' -e $'\xe2\x80\x94' --exclude-dir=.git . | grep -v -e '^./conformance/record/' -e '^./conformance/verbs/'`

// checkDashes refuses an em-dash or an en-dash in any file outside the fixtures. Readers clock them as written
// by a machine and stop reading, so this repository writes with commas and periods instead.
func checkDashes(stepContext *steward.Context) error {
	files, failure := projectFiles(stepContext.WorkingDirectory)
	if failure != nil {
		return failure
	}
	var found []string
	for _, file := range files {
		if slices.ContainsFunc(dashesKeptIn, func(kept string) bool { return strings.HasPrefix(file, kept) }) {
			continue
		}
		content, failure := readFile(stepContext.WorkingDirectory, file)
		if failure != nil {
			return failure
		}
		for _, match := range matchLines(content, dashPattern) {
			found = append(found, fmt.Sprintf("%s:%d", file, match.line))
			if failure := stepContext.Finding(record.Finding{
				File:    file,
				Line:    new(match.line),
				Column:  new(match.column),
				Rule:    "Dash",
				Message: "holds an em-dash or an en-dash; use a comma or a period, or say it another way",
			}); failure != nil {
				return failure
			}
		}
	}
	if len(found) == 0 {
		return nil
	}
	return stepContext.Failure(record.Failure{
		Message: "found an em-dash or an en-dash on " + counted(len(found), "line", "lines") + " outside the conformance fixtures",
		Lines:   found,
		Rerun:   new(dashesRerun),
	})
}

// vetFindingPattern is one finding go vet prints: a file, its line and column, and what it found.
var vetFindingPattern = regexp.MustCompile(`^(?:\./)?([^\s:]+\.go):(\d+):(\d+): (.+)$`)

// vetModules runs go vet over every package of every module, each from its own directory. Every module is
// vetted even after one fails, so one run says all there is to fix.
func vetModules(stepContext *steward.Context) error {
	modules, failure := goModules(stepContext.WorkingDirectory)
	if failure != nil {
		return failure
	}
	for _, module := range modules {
		result, failure := stepContext.RunTool(steward.Tool{Name: "go", Arguments: []string{"vet", "./..."}, Directory: module})
		if failure != nil {
			return failure
		}
		outcome := record.StepPassed
		if result.Failed() {
			outcome = record.StepFailed
		}
		if failure := stepContext.Unit(record.UnitEnded{Name: module, Outcome: outcome, Seconds: result.Seconds}); failure != nil {
			return failure
		}
		if !result.Failed() {
			continue
		}
		for _, line := range linesOf(string(result.Output)) {
			parts := vetFindingPattern.FindStringSubmatch(line)
			if parts == nil {
				continue
			}
			file := path.Join(module, parts[1])
			// A finding outside the module is in a file this step didn't vet, and a Finding names only the
			// project's own files.
			if strings.HasPrefix(file, "../") {
				continue
			}
			lineNumber, _ := strconv.ParseUint(parts[2], 10, 64)
			columnNumber, _ := strconv.ParseUint(parts[3], 10, 64)
			if failure := stepContext.Finding(record.Finding{
				File: file, Line: new(lineNumber), Column: new(columnNumber), Rule: "Vet", Message: parts[4],
			}); failure != nil {
				return failure
			}
		}
		if failure := stepContext.Failure(record.Failure{
			Where:   new(module),
			Message: "go vet found problems in " + module,
			Lines:   result.Lines(),
			Rerun:   new(shellCommand("go", "-C", module, "vet", "./...")),
		}); failure != nil {
			return failure
		}
	}
	return nil
}

// checkFixtures runs the conformance generator's own drift check, which fails on any fixture that differs from
// the case that writes it, is missing, or is written by no case.
func checkFixtures(stepContext *steward.Context) error {
	result, failure := stepContext.RunTool(steward.Tool{Name: "go", Arguments: []string{"run", "."}, Directory: generatorDirectory})
	if failure != nil {
		return failure
	}
	if !result.Failed() {
		return nil
	}
	// The generator lists each file that drifted on its own line, relative to its own directory.
	for _, line := range linesOf(string(result.Output)) {
		listed, isListed := strings.CutPrefix(line, "  ../")
		if !isListed {
			continue
		}
		message := "differs from the case that writes it"
		if trimmed, noCase := strings.CutSuffix(listed, " (no case names it)"); noCase {
			listed, message = trimmed, "is a fixture no case writes"
		}
		if failure := stepContext.Finding(record.Finding{File: "conformance/" + listed, Rule: "Drift", Message: message}); failure != nil {
			return failure
		}
	}
	return stepContext.Failure(record.Failure{
		Message: "the conformance fixtures differ from the cases that write them; go run ./command/steward generate writes them again",
		Lines:   result.Lines(),
		Rerun:   new(shellCommand("go", "-C", generatorDirectory, "run", ".")),
	})
}

// projectWords are the projects that use this library, which this repository never names. Each is built
// from two pieces so this file doesn't name them either, and the rule can't flag its own list.
var projectWords = []string{"co" + "here", "lo" + "om", "ada" + "mic", "za" + "ch", "shack" + "ler"}

// projectWordsPattern finds any of projectWords as a whole word, in any case.
var projectWordsPattern = regexp.MustCompile(`(?i)\b(?:` + strings.Join(projectWords, "|") + `)\b`)

// checkNames refuses a file that names a project using the library, since a library that knows its users
// grows rules for them that no other project can read.
func checkNames(stepContext *steward.Context) error {
	files, failure := projectFiles(stepContext.WorkingDirectory)
	if failure != nil {
		return failure
	}
	var found []string
	for _, file := range files {
		content, failure := readFile(stepContext.WorkingDirectory, file)
		if failure != nil {
			return failure
		}
		for _, match := range matchLines(content, projectWordsPattern) {
			found = append(found, fmt.Sprintf("%s:%d %s", file, match.line, match.text))
			if failure := stepContext.Finding(record.Finding{
				File:    file,
				Line:    new(match.line),
				Column:  new(match.column),
				Rule:    "ProjectName",
				Message: "names " + match.text + ", a project that uses this library, and this repository names none",
			}); failure != nil {
				return failure
			}
		}
	}
	if len(found) == 0 {
		return nil
	}
	return stepContext.Failure(record.Failure{
		Message: "found a project that uses this library named on " + counted(len(found), "line", "lines"),
		Lines:   found,
		Rerun:   new(shellCommand("grep", "-rniwE", strings.Join(projectWords, "|"), "--exclude-dir=.git", ".")),
	})
}
