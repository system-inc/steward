package main

import (
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"

	"github.com/system-inc/steward/go/record"
	"github.com/system-inc/steward/go/steward"
)

// conformanceDirectory holds the fixtures, relative to the project's root.
const conformanceDirectory = "conformance"

// fixtureDirectories are the directories the generator writes under its -output directory, which is
// conformanceDirectory unless another is named.
var fixtureDirectories = []string{"record", "verbs"}

// generateFixtures runs the conformance generator with -write into a scratch directory, then hands each file it
// wrote to Context.Generated, and each fixture in the tree it no longer writes to Context.RemoveGenerated. Both
// compare against the tree and change only what differs, so each drift is a Generated finding. Had the
// generator written the real tree itself, every file would already match by the time Generated compared, and
// no drift could ever be seen.
func generateFixtures(stepContext *steward.Context) error {
	scratch, failure := os.MkdirTemp("", "steward-generate-")
	if failure != nil {
		return fmt.Errorf("a scratch directory for the generator couldn't be made: %v", causeOf(failure))
	}
	// The scratch directory is this step's own, made above, so removing it removes nothing else.
	defer os.RemoveAll(scratch)

	written, failure := stepContext.RunTool(steward.Tool{
		Name:      "go",
		Arguments: []string{"run", ".", "-write", "-output", scratch},
		Directory: generatorDirectory,
	})
	if failure != nil {
		return failure
	}
	if written.Failed() {
		// The scratch directory is a path on this machine outside the project's root, so the writer can't take
		// it out of the generator's words; it is named in words here instead.
		lines := written.Lines()
		for index, line := range lines {
			lines[index] = strings.ReplaceAll(line, scratch, "<scratch>")
		}
		return stepContext.Failure(record.Failure{
			Message: "the conformance generator failed to write its cases",
			Lines:   lines,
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
				return fmt.Errorf("the generator's %s couldn't be read back: %v", file, causeOf(failure))
			}
			fixture := path.Join(conformanceDirectory, file)
			generated[fixture] = true
			if failure := stepContext.Generated(fixture, content); failure != nil {
				return failure
			}
		}
	}

	// A fixture no case writes any more is removed, since a case that tests nothing would still be read by every
	// implementation's suite and counted as passing.
	for _, directory := range fixtureDirectories {
		files, failure := filesUnder(stepContext.WorkingDirectory, path.Join(conformanceDirectory, directory))
		if failure != nil {
			return failure
		}
		for _, file := range files {
			if generated[file] {
				continue
			}
			if failure := stepContext.RemoveGenerated(file); failure != nil {
				return failure
			}
		}
	}
	return nil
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
		return nil, fmt.Errorf("%s couldn't be listed: %v", directory, causeOf(failure))
	}
	slices.Sort(files)
	return files, nil
}
