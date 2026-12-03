package main

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/system-inc/steward/go/steward"
)

// toolResult is what one run of an outside tool left.
type toolResult struct {
	standardOutput []byte
	// errorLines are the lines the tool wrote on standard error, with the project's root taken out of them.
	errorLines []string
	seconds    float64
	// failed is true when the tool ran and exited with a code other than 0.
	failed bool
}

// runTool runs an outside tool in directory, an absolute path, passing what it says on standard error on to
// the step's own so a person reading the log sees why. A steward judges the real tree with the real tools,
// unlike the library's hermetic tests. A tool that isn't on the path refuses the run rather than failing it,
// since nothing was judged. Only a tool that couldn't be started, or a deadline, answers an error.
func runTool(stepContext *steward.Context, directory string, name string, arguments ...string) (toolResult, error) {
	if _, failure := exec.LookPath(name); failure != nil {
		return toolResult{}, steward.Refuse(fmt.Sprintf("%s isn't on the path, and this steward needs it", name))
	}
	var standardOutput bytes.Buffer
	var standardError bytes.Buffer
	command := exec.CommandContext(stepContext, name, arguments...)
	command.Dir = directory
	command.Stdout = &standardOutput
	command.Stderr = io.MultiWriter(stepContext.StandardError, &standardError)
	began := time.Now()
	failure := command.Run()
	result := toolResult{
		standardOutput: standardOutput.Bytes(),
		errorLines:     linesOf(withoutRoot(standardError.String(), stepContext.WorkingDirectory)),
		seconds:        time.Since(began).Seconds(),
	}
	if stepContext.Err() != nil {
		return result, stepContext.Err()
	}
	var exitError *exec.ExitError
	if errors.As(failure, &exitError) {
		result.failed = true
		return result, nil
	}
	if failure != nil {
		return result, fmt.Errorf("%s couldn't be run: %v", name, failure)
	}
	return result, nil
}

// goModules are the directories holding a go.mod, relative to the project's root with forward slashes, in
// lexical order. They are found rather than listed, so a module added later is judged without anyone
// remembering to name it here.
func goModules(root string) ([]string, error) {
	var modules []string
	failure := filepath.WalkDir(root, func(path string, entry fs.DirEntry, walkFailure error) error {
		if walkFailure != nil {
			return walkFailure
		}
		if entry.IsDir() && entry.Name() == ".git" {
			return filepath.SkipDir
		}
		if !entry.IsDir() && entry.Name() == "go.mod" {
			relative, relativeFailure := filepath.Rel(root, filepath.Dir(path))
			if relativeFailure != nil {
				return relativeFailure
			}
			modules = append(modules, filepath.ToSlash(relative))
		}
		return nil
	})
	if failure != nil {
		return nil, fmt.Errorf("the project's modules couldn't be listed: %v", withoutRoot(failure.Error(), root))
	}
	if len(modules) == 0 {
		return nil, errors.New("no go.mod was found under the project's root, so there is nothing to judge")
	}
	return modules, nil
}

// projectFiles are every regular file under the project's root but git's own, relative to the root with
// forward slashes, in lexical order. The working tree is read rather than git's index, so a file not yet
// added is judged before it can be committed.
func projectFiles(root string) ([]string, error) {
	var files []string
	failure := filepath.WalkDir(root, func(path string, entry fs.DirEntry, walkFailure error) error {
		if walkFailure != nil {
			return walkFailure
		}
		if entry.IsDir() && entry.Name() == ".git" {
			return filepath.SkipDir
		}
		if !entry.Type().IsRegular() {
			return nil
		}
		relative, relativeFailure := filepath.Rel(root, path)
		if relativeFailure != nil {
			return relativeFailure
		}
		files = append(files, filepath.ToSlash(relative))
		return nil
	})
	if failure != nil {
		return nil, fmt.Errorf("the project's files couldn't be listed: %v", withoutRoot(failure.Error(), root))
	}
	return files, nil
}

// lineMatch is one line of a file that a rule matched, its column counted in characters from 1.
type lineMatch struct {
	line   uint64
	column uint64
	text   string
}

// matchLines finds the first match of pattern on each line of content.
func matchLines(content []byte, pattern *regexp.Regexp) []lineMatch {
	var matches []lineMatch
	for index, line := range bytes.Split(content, []byte("\n")) {
		location := pattern.FindIndex(line)
		if location == nil {
			continue
		}
		matches = append(matches, lineMatch{
			line:   uint64(index + 1),
			column: uint64(len([]rune(string(line[:location[0]]))) + 1),
			text:   string(line[location[0]:location[1]]),
		})
	}
	return matches
}

// withoutRoot takes the project's root out of text a tool printed, since every text a steward prints holds
// paths relative to the root, never the machine's own.
func withoutRoot(text string, root string) string {
	text = strings.ReplaceAll(text, root+string(filepath.Separator), "")
	return strings.ReplaceAll(text, root, ".")
}

// linesOf splits text into its lines, without the empty one a final newline leaves.
func linesOf(text string) []string {
	text = strings.TrimRight(text, "\n")
	if text == "" {
		return nil
	}
	return strings.Split(text, "\n")
}

// shellSafePattern is text a shell reads as one word as it stands.
var shellSafePattern = regexp.MustCompile(`^[A-Za-z0-9_./=:,+-]+$`)

// shellQuoted is text as one shell word, so a rerun line can be pasted as it is.
func shellQuoted(text string) string {
	if shellSafePattern.MatchString(text) {
		return text
	}
	return "'" + strings.ReplaceAll(text, "'", `'\''`) + "'"
}

// shellCommand is a command line a person can paste, each argument quoted as it needs.
func shellCommand(words ...string) string {
	quoted := make([]string, len(words))
	for index, word := range words {
		quoted[index] = shellQuoted(word)
	}
	return strings.Join(quoted, " ")
}

// readFile reads one of the project's files by its relative path, naming only that path when it can't.
func readFile(root string, relative string) ([]byte, error) {
	content, failure := os.ReadFile(filepath.Join(root, filepath.FromSlash(relative)))
	if failure != nil {
		return nil, fmt.Errorf("%s couldn't be read: %v", relative, causeOf(failure))
	}
	return content, nil
}

// causeOf keeps a file error's cause and drops its path, which is the machine's own.
func causeOf(failure error) error {
	var pathError *fs.PathError
	if errors.As(failure, &pathError) {
		return pathError.Err
	}
	return failure
}

// counted is a count with its noun, singular for one.
func counted(count int, one string, many string) string {
	if count == 1 {
		return "1 " + one
	}
	return fmt.Sprintf("%d %s", count, many)
}
