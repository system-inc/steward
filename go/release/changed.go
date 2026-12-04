package release

import (
	"bufio"
	"errors"
	"fmt"
	"go/parser"
	"go/token"
	"io"
	"maps"
	"path"
	"slices"
	"strconv"
	"strings"

	"github.com/system-inc/steward/go/tree"
)

// What a release ships changed when anything it is built from changed, read from git alone at two commits, never by
// built bytes, since a signed binary is never byte for byte the same twice. A binary is built from every package of
// the project's own modules its command's imports reach, each read by what a build of it reads, and from the module
// and workspace files that pin what it links from outside. An input that can't be read counts as changed, since only
// what is shown the same is.

// Shipped is one thing a release ships, and what it is built from.
type Shipped struct {
	// Name names it in the answer.
	Name string
	// Commands are the directories of the Go commands that build it, relative to the project's root with forward
	// slashes, such as "command/tool". Each is compared through every package of the project's own modules its
	// imports reach, by what a build of each reads: its files but its tests, and what its `//go:embed` lines name.
	Commands []string
	// Paths are files or directories compared whole, relative to the project's root: a script that builds it, a
	// submodule it links, a schema it carries.
	Paths []string
	// Pins are what a file names that builds it, such as the Go toolchain a changelog or a workflow names, each
	// compared by what its Read finds.
	Pins []Pin
}

// Pin is something a file in the tree names that decides what a release builds.
type Pin struct {
	// File is the file, relative to the project's root.
	File string
	// What says what it names, for the answer: "the Go it's built with".
	What string
	// Read finds it in the file's contents, empty when the file names none. Nil reads the file whole.
	Read func(contents string) string
}

// read is what the pin names in contents.
func (pin Pin) read(contents string) string {
	if pin.Read == nil {
		return contents
	}
	return pin.Read(contents)
}

// moduleFiles pin what a binary links from outside the project's own modules, and how the workspace resolves.
var moduleFiles = []string{"go.mod", "go.sum", "go.work", "go.work.sum"}

// Changes is what changed of a release's shipped things since the last release in the checkout's history.
type Changes struct {
	// Since is the release compared with, empty Tag when the history holds none, and then everything ships.
	Since Released
	// Head is the commit compared, the checkout's HEAD.
	Head string
	// Changed names each shipped thing that changed, in the order they were declared.
	Changed []string
	// Because says, for each that changed, the first of its inputs that differs: "<name> by <input>".
	Because []string
	// Notes say what else the reader should know, such as a newer tag passed over since HEAD's history doesn't hold
	// its commit.
	Notes []string
}

// Line is the answer in one line: `shipped changed: <names>`, or `shipped unchanged`.
func (changes Changes) Line() string {
	if len(changes.Changed) == 0 {
		return "shipped unchanged"
	}
	return "shipped changed: " + strings.Join(changes.Changed, ", ")
}

// Said is what was compared and why each changed, in sentences.
func (changes Changes) Said() string {
	said := ""
	if changes.Since.Tag == "" {
		said = "compared with no release: no release tag is in HEAD's history, so everything ships"
	} else {
		reasons := "none of what they are built from differs"
		if len(changes.Because) > 0 {
			reasons = strings.Join(changes.Because, "; ")
		}
		said = fmt.Sprintf("%s compared with %s (%s): %s", shortCommit(changes.Head), changes.Since.Tag, shortCommit(changes.Since.Commit), reasons)
	}
	return strings.Join(append([]string{said}, changes.Notes...), ". ")
}

// shortCommit is a commit's first 12 digits, the length people read.
func shortCommit(commit string) string {
	if len(commit) <= 12 {
		return commit
	}
	return commit[:12]
}

// ShippedChanged says which of shipped changed between the last release in the checkout's history and its HEAD. A
// pin HEAD doesn't name refuses the answer, since no release could be built from it; with no release in the history,
// every one changed, since none was released.
func ShippedChanged(git Git, versioning Versioning, shipped []Shipped) (Changes, error) {
	if len(shipped) == 0 {
		return Changes{}, errors.New("release: a release ships at least one thing, and none was declared")
	}
	head, failure := headCommit(git)
	if failure != nil {
		return Changes{}, failure
	}
	headListing, failure := readListing(git, head)
	if failure != nil {
		return Changes{}, failure
	}
	for _, thing := range shipped {
		for _, pin := range thing.Pins {
			named, failure := headListing.pinRead(git, pin)
			if failure != nil {
				return Changes{}, failure
			}
			if named == "" {
				return Changes{}, fmt.Errorf("%s at %s doesn't name %s, so no release could be built from it", pin.File, shortCommit(head), pin.What)
			}
		}
	}
	since, passed, failure := LastRelease(git, versioning)
	if failure != nil {
		return Changes{}, failure
	}
	changes := Changes{Since: since, Head: head, Notes: passed}
	if since.Tag == "" {
		for _, thing := range shipped {
			changes.Changed = append(changes.Changed, thing.Name)
		}
		return changes, nil
	}
	sinceListing, failure := readListing(git, since.Commit)
	if failure != nil {
		return Changes{}, failure
	}
	for _, thing := range shipped {
		differs, failure := thingDiffers(git, sinceListing, headListing, thing)
		if failure != nil {
			differs = "what it is built from, which could not be read: " + failure.Error()
		}
		if differs != "" {
			changes.Changed = append(changes.Changed, thing.Name)
			changes.Because = append(changes.Because, thing.Name+" by "+differs)
		}
	}
	return changes, nil
}

// thingDiffers names the first of thing's inputs that differs between two listings, or is empty when every one is the
// same: its pins, the module files, its paths, then every package its commands reach at either.
func thingDiffers(git Git, from *listing, to *listing, thing Shipped) (string, error) {
	for _, pin := range thing.Pins {
		before, failure := from.pinRead(git, pin)
		if failure != nil {
			return "", failure
		}
		now, failure := to.pinRead(git, pin)
		if failure != nil {
			return "", failure
		}
		if before == "" || before != now {
			return fmt.Sprintf("%s (%s)", pin.What, pin.File), nil
		}
	}
	paths := thing.Paths
	if len(thing.Commands) > 0 {
		paths = slices.Concat(moduleFiles, thing.Paths)
	}
	for _, entryPath := range paths {
		if from.object(entryPath) != to.object(entryPath) {
			return entryPath, nil
		}
	}
	if len(thing.Commands) == 0 {
		return "", nil
	}
	reached := map[string]bool{}
	for _, side := range []*listing{from, to} {
		directories, failure := side.importClosure(git, thing.Commands)
		if failure != nil {
			return "", failure
		}
		for _, directory := range directories {
			reached[directory] = true
		}
	}
	for _, directory := range slices.Sorted(maps.Keys(reached)) {
		before, failure := from.builtInputs(git, directory)
		if failure != nil {
			return "", failure
		}
		now, failure := to.builtInputs(git, directory)
		if failure != nil {
			return "", failure
		}
		if before != now {
			return directory, nil
		}
	}
	return "", nil
}

// listing is one commit's tree: every path's object, a directory's tree, a file's blob and a submodule's commit, and
// the blobs read from it so far.
type listing struct {
	objects     map[string]string
	directories map[string]bool
	read        map[string][]byte
}

// readListing lists commit's tree through git.
func readListing(git Git, commit string) (*listing, error) {
	output, failure := gitOutput(git, "ls-tree", "-r", "-t", "-z", "--full-tree", commit)
	if failure != nil {
		return nil, failure
	}
	entries, failure := tree.ParseListing(output)
	if failure != nil {
		return nil, failure
	}
	listed := &listing{objects: map[string]string{}, directories: map[string]bool{}, read: map[string][]byte{}}
	for _, entry := range entries {
		listed.objects[entry.Path] = entry.Object
		if entry.Type == "tree" {
			listed.directories[entry.Path] = true
		}
	}
	return listed, nil
}

// object is a path's object, or, for a path inside a submodule, the submodule's commit, which decides its content;
// empty when the path isn't in the tree.
func (listed *listing) object(entryPath string) string {
	for candidate := entryPath; candidate != "." && candidate != "/" && candidate != ""; candidate = path.Dir(candidate) {
		if object, found := listed.objects[candidate]; found {
			if candidate == entryPath {
				return object
			}
			return "inside " + candidate + " at " + object
		}
	}
	return ""
}

// pinRead is what pin names in this tree, empty when its file is missing or names none.
func (listed *listing) pinRead(git Git, pin Pin) (string, error) {
	object, found := listed.objects[pin.File]
	if !found || listed.directories[pin.File] {
		return "", nil
	}
	contents, failure := listed.readObjects(git, []string{object})
	if failure != nil {
		return "", failure
	}
	return pin.read(string(contents[object])), nil
}

// readObjects reads blobs by their objects through one `git cat-file --batch`, each once for this listing.
func (listed *listing) readObjects(git Git, objects []string) (map[string][]byte, error) {
	missing := []string{}
	for _, object := range objects {
		if _, kept := listed.read[object]; !kept && !slices.Contains(missing, object) {
			missing = append(missing, object)
		}
	}
	if len(missing) > 0 {
		output, failure := gitOutputWith(git, strings.Join(missing, "\n")+"\n", "cat-file", "--batch")
		if failure != nil {
			return nil, failure
		}
		fresh, failure := parseBatch(output, missing)
		if failure != nil {
			return nil, failure
		}
		maps.Copy(listed.read, fresh)
	}
	contents := map[string][]byte{}
	for _, object := range objects {
		contents[object] = listed.read[object]
	}
	return contents, nil
}

// parseBatch reads `git cat-file --batch`'s answer to objects, asked in that order: for each, a header of its name,
// type and size, then its bytes and a newline.
func parseBatch(output string, objects []string) (map[string][]byte, error) {
	reader := bufio.NewReader(strings.NewReader(output))
	contents := map[string][]byte{}
	for range objects {
		header, failure := reader.ReadString('\n')
		if failure != nil {
			return nil, fmt.Errorf("git cat-file's answer ended before every object: %w", failure)
		}
		fields := strings.Fields(header)
		if len(fields) != 3 {
			return nil, fmt.Errorf("git cat-file couldn't read %q", strings.TrimSpace(header))
		}
		size, failure := strconv.Atoi(fields[2])
		if failure != nil || size < 0 {
			return nil, fmt.Errorf("git cat-file's header %q holds no size", strings.TrimSpace(header))
		}
		body := make([]byte, size+1)
		if _, failure := io.ReadFull(reader, body); failure != nil {
			return nil, fmt.Errorf("reading %s from git cat-file: %w", fields[0], failure)
		}
		contents[fields[0]] = body[:size]
	}
	return contents, nil
}

// modules maps each of the project's own modules' paths to its directory: the root's, and each the workspace uses.
func (listed *listing) modules(git Git) (map[string]string, error) {
	directories := []string{"."}
	if object := listed.objects["go.work"]; object != "" {
		contents, failure := listed.readObjects(git, []string{object})
		if failure != nil {
			return nil, failure
		}
		directories = append(directories, WorkspaceUses(string(contents[object]))...)
	}
	modules := map[string]string{}
	for _, directory := range directories {
		object := listed.objects[path.Join(directory, "go.mod")]
		if object == "" {
			continue
		}
		contents, failure := listed.readObjects(git, []string{object})
		if failure != nil {
			return nil, failure
		}
		if modulePath := ModulePath(string(contents[object])); modulePath != "" {
			modules[modulePath] = directory
		}
	}
	return modules, nil
}

// importClosure is every directory of the project's own modules that starts' imports reach, starts included, reading
// every Go file but the tests whatever its build tags, so the set holds every file any target's build could link. A
// file that doesn't parse imports nothing, and its directory is still compared.
func (listed *listing) importClosure(git Git, starts []string) ([]string, error) {
	modules, failure := listed.modules(git)
	if failure != nil {
		return nil, failure
	}
	seen, queue := map[string]bool{}, []string{}
	for _, start := range starts {
		start = path.Clean(start)
		if !seen[start] {
			seen[start] = true
			queue = append(queue, start)
		}
	}
	for len(queue) > 0 {
		directory := queue[0]
		queue = queue[1:]
		sources := listed.goSources(directory)
		contents, failure := listed.readObjects(git, slices.Collect(maps.Values(sources)))
		if failure != nil {
			return nil, failure
		}
		for _, name := range slices.Sorted(maps.Keys(sources)) {
			file, failure := parser.ParseFile(token.NewFileSet(), name, contents[sources[name]], parser.ImportsOnly)
			if failure != nil {
				continue
			}
			for _, imported := range file.Imports {
				importPath, failure := strconv.Unquote(imported.Path.Value)
				if failure != nil {
					continue
				}
				if reached, ours := ownDirectory(modules, importPath); ours && !seen[reached] {
					seen[reached] = true
					queue = append(queue, reached)
				}
			}
		}
	}
	return slices.Sorted(maps.Keys(seen)), nil
}

// goSources are the Go files directly in directory but its tests, each name to its object.
func (listed *listing) goSources(directory string) map[string]string {
	sources := map[string]string{}
	for name, object := range listed.filesIn(directory) {
		if strings.HasSuffix(name, ".go") && !strings.HasSuffix(name, "_test.go") {
			sources[name] = object
		}
	}
	return sources
}

// filesIn are the entries directly in directory that aren't directories, each name to its object.
func (listed *listing) filesIn(directory string) map[string]string {
	prefix := directory + "/"
	if directory == "." || directory == "" {
		prefix = ""
	}
	files := map[string]string{}
	for entryPath, object := range listed.objects {
		name, inside := strings.CutPrefix(entryPath, prefix)
		if !inside || name == "" || strings.Contains(name, "/") || listed.directories[entryPath] {
			continue
		}
		files[name] = object
	}
	return files
}

// builtInputs is what a build of directory's package reads, as one text: each file directly in it but its tests, by
// name and object, and the object of each path its Go files' `//go:embed` lines name, by the pattern's first element,
// so an embedded file or directory that changed is a change. Its subdirectories are other packages, compared on their
// own when a build reaches them.
func (listed *listing) builtInputs(git Git, directory string) (string, error) {
	entries := []string{}
	for name, object := range listed.filesIn(directory) {
		if !strings.HasSuffix(name, "_test.go") {
			entries = append(entries, name+" "+object)
		}
	}
	sources := listed.goSources(directory)
	contents, failure := listed.readObjects(git, slices.Collect(maps.Values(sources)))
	if failure != nil {
		return "", failure
	}
	for _, object := range sources {
		for line := range strings.SplitSeq(string(contents[object]), "\n") {
			patterns, isEmbed := strings.CutPrefix(strings.TrimSpace(line), "//go:embed ")
			if !isEmbed {
				continue
			}
			for _, pattern := range strings.Fields(patterns) {
				first, _, _ := strings.Cut(strings.TrimPrefix(strings.Trim(pattern, "\"`"), "all:"), "/")
				entries = append(entries, "embed "+first+" "+listed.object(path.Join(directory, first)))
			}
		}
	}
	slices.Sort(entries)
	return strings.Join(entries, "\n"), nil
}

// ownDirectory is the directory of an import path in one of the project's own modules, by the longest module path
// that holds it.
func ownDirectory(modules map[string]string, importPath string) (string, bool) {
	longest := ""
	for modulePath := range modules {
		if (importPath == modulePath || strings.HasPrefix(importPath, modulePath+"/")) && len(modulePath) > len(longest) {
			longest = modulePath
		}
	}
	if longest == "" {
		return "", false
	}
	return path.Join(modules[longest], strings.TrimPrefix(importPath, longest)), true
}

// ModulePath is the path a go.mod's `module` line names, empty when it names none.
func ModulePath(goMod string) string {
	for line := range strings.SplitSeq(goMod, "\n") {
		words := strings.Fields(withoutComment(line))
		if len(words) == 2 && words[0] == "module" {
			return unquote(words[1])
		}
	}
	return ""
}

// WorkspaceUses are the directories a go.work's `use` lines name, each cleaned, in the order given.
func WorkspaceUses(goWork string) []string {
	uses := []string{}
	inBlock := false
	for line := range strings.SplitSeq(goWork, "\n") {
		words := strings.Fields(withoutComment(line))
		switch {
		case inBlock && len(words) == 1 && words[0] == ")":
			inBlock = false
		case inBlock && len(words) == 1:
			uses = append(uses, path.Clean(unquote(words[0])))
		case len(words) == 2 && words[0] == "use" && words[1] == "(":
			inBlock = true
		case len(words) == 2 && words[0] == "use":
			uses = append(uses, path.Clean(unquote(words[1])))
		}
	}
	return uses
}

// withoutComment is line without a `//` comment.
func withoutComment(line string) string {
	before, _, _ := strings.Cut(line, "//")
	return before
}

// unquote is word without the quotes a go.mod may put around a path.
func unquote(word string) string {
	if unquoted, failure := strconv.Unquote(word); failure == nil {
		return unquoted
	}
	return word
}
