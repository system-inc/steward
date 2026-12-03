package main

import (
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"

	"github.com/system-inc/steward/go/record"
	"github.com/system-inc/steward/go/steward"
)

// fixtureDirectories are the generator's output, relative to the project's root. The generator writes them
// as ../record and ../verbs from its own directory.
var fixtureDirectories = []string{"conformance/record", "conformance/verbs"}

// generateFixtures runs the conformance generator with -write into a scratch copy of the conformance
// directory, then hands each file it wrote to Context.Generated. Generated compares bytes and writes only a
// file that changed, so each drift is a Generated finding. Had the generator written the real tree itself,
// every file would already match by the time Generated compared, and no drift could ever be seen.
func generateFixtures(stepContext *steward.Context) error {
	root := stepContext.WorkingDirectory
	scratch, failure := os.MkdirTemp("", "steward-generate-")
	if failure != nil {
		return fmt.Errorf("a scratch directory for the generator couldn't be made: %v", causeOf(failure))
	}
	// The scratch directory is this step's own, made above, so removing it removes nothing else.
	defer os.RemoveAll(scratch)

	// The generator writes ../record and ../verbs from the directory it runs in, so it is built once and run
	// from a directory laid out as the repository's is, inside the scratch directory.
	program := filepath.Join(scratch, "generator")
	built, failure := runTool(stepContext, filepath.Join(root, filepath.FromSlash(generatorDirectory)), "go", "build", "-o", program, ".")
	if failure != nil {
		return failure
	}
	if built.failed {
		return stepContext.Failure(record.Failure{
			Message: "the conformance generator didn't build",
			Lines:   built.errorLines,
			Rerun:   new(shellCommand("go", "-C", generatorDirectory, "build", "-o", "/dev/null", ".")),
		})
	}
	scratchGenerator := filepath.Join(scratch, filepath.FromSlash(generatorDirectory))
	if failure := os.MkdirAll(scratchGenerator, 0o755); failure != nil {
		return fmt.Errorf("the generator's scratch directory couldn't be made: %v", causeOf(failure))
	}
	written, failure := runTool(stepContext, scratchGenerator, program, "-write")
	if failure != nil {
		return failure
	}
	if written.failed {
		return stepContext.Failure(record.Failure{
			Message: "the conformance generator failed to write its cases",
			Lines:   written.errorLines,
			Rerun:   new(shellCommand("go", "-C", generatorDirectory, "run", ".", "-write")),
		})
	}

	generated := map[string]bool{}
	for _, directory := range fixtureDirectories {
		files, failure := filesUnder(scratch, directory)
		if failure != nil {
			return failure
		}
		for _, file := range files {
			content, failure := os.ReadFile(filepath.Join(scratch, filepath.FromSlash(file)))
			if failure != nil {
				return fmt.Errorf("the generator's %s couldn't be read back", file)
			}
			generated[file] = true
			if failure := stepContext.Generated(file, content); failure != nil {
				return failure
			}
		}
	}

	// Generated writes and never deletes, so a fixture no case writes any more is named here for a person
	// to delete, and fails the step rather than staying as a case that tests nothing.
	var stale []string
	for _, directory := range fixtureDirectories {
		files, failure := filesUnder(root, directory)
		if failure != nil {
			return failure
		}
		for _, file := range files {
			if !generated[file] {
				stale = append(stale, file)
			}
		}
	}
	if len(stale) == 0 {
		return nil
	}
	for _, file := range stale {
		if failure := stepContext.Finding(record.Finding{File: file, Rule: "Drift", Message: "is a fixture no case writes; delete it"}); failure != nil {
			return failure
		}
	}
	return stepContext.Failure(record.Failure{
		Message: "no case writes " + counted(len(stale), "fixture", "fixtures") + " here, and generate deletes nothing; delete each by name",
		Lines:   stale,
		Rerun:   new(shellCommand("go", "-C", generatorDirectory, "run", ".")),
	})
}

// filesUnder are the regular files under directory, relative to root with forward slashes, in lexical order.
// A directory that isn't there holds nothing.
func filesUnder(root string, directory string) ([]string, error) {
	var files []string
	failure := filepath.WalkDir(filepath.Join(root, filepath.FromSlash(directory)), func(walked string, entry fs.DirEntry, walkFailure error) error {
		if walkFailure != nil {
			return walkFailure
		}
		if !entry.Type().IsRegular() {
			return nil
		}
		relative, relativeFailure := filepath.Rel(root, walked)
		if relativeFailure != nil {
			return relativeFailure
		}
		files = append(files, filepath.ToSlash(relative))
		return nil
	})
	if failure != nil && !os.IsNotExist(failure) {
		return nil, fmt.Errorf("%s couldn't be listed: %v", directory, withoutRoot(failure.Error(), root))
	}
	slices.Sort(files)
	return files, nil
}
