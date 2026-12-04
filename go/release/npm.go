package release

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"github.com/system-inc/steward/go/record"
	"github.com/system-inc/steward/go/steward"
)

// A release reaches npm as one package per platform holding its binary, each with npm's `os` and `cpu` so a package
// manager installs only the machine's own, and a dispatcher package a person installs, whose launcher finds the
// platform's binary and checks it against the SHA256SUMS it carries before running it. The platform packages share
// the dispatcher's scope and carry its name as a stem, @scope/tool-darwin-arm64, so a second tool in the scope
// shipping binaries the same way never collides with it.

// Npm is how a release packages its binaries for npm.
type Npm struct {
	// Scope is the npm scope every package publishes under, "@example".
	Scope string
	// Name is the dispatcher's name inside the scope, the package a person installs, and the stem of every platform
	// package's name.
	Name string
	// Commands are the command names the dispatcher installs, each npm's `bin` naming the launcher. Empty is Name.
	Commands []string
	// Description says what the tool does, for the dispatcher's manifest.
	Description string
	// License is an SPDX expression; Author and Repository, npm's own fields, with Repository in npm's
	// git+https://...git spelling, which npm rewrites any other into with a warning on every package.
	License    string
	Author     string
	Repository string
	// OverrideVariable is the variable a person sets to run a binary of their own instead, such as one they built,
	// which the launcher runs unchecked.
	OverrideVariable string
	// Files are files every package carries, relative to the project's root, such as the license.
	Files []string
	// DispatcherFiles are files or directories only the dispatcher carries, relative to the project's root.
	DispatcherFiles []string
	// Output is the directory the packages are staged in, relative to the project's root: each package's directory
	// is its name without the scope, as node_modules lays a scope out, and the tarballs npm packs are beside them.
	Output string
}

// npmName is a package name's part after the scope: small letters, digits and the punctuation npm allows.
var npmName = regexp.MustCompile(`^[a-z0-9][a-z0-9._~-]*$`)

// variableName is an environment variable's name, as a launcher reads one.
var variableName = regexp.MustCompile(`^[A-Z_][A-Z0-9_]*$`)

// check refuses an Npm that can't package.
func (npm Npm) check() error {
	scope, scoped := strings.CutPrefix(npm.Scope, "@")
	switch {
	case !scoped || !npmName.MatchString(scope):
		return fmt.Errorf("release: an npm scope is @ and a name, and was given %q", npm.Scope)
	case !npmName.MatchString(npm.Name):
		return fmt.Errorf("release: an npm package's name is small letters, digits and ._~-, and was given %q", npm.Name)
	case !variableName.MatchString(npm.OverrideVariable):
		return fmt.Errorf("release: the launcher's override is a variable's name, and was given %q", npm.OverrideVariable)
	case !isRelative(npm.Output):
		return fmt.Errorf("release: the packages' output is a directory relative to the project's root, and was given %q", npm.Output)
	}
	for _, command := range npm.Commands {
		if !npmName.MatchString(command) {
			return fmt.Errorf("release: a command's name is small letters, digits and ._~-, and was given %q", command)
		}
	}
	for _, file := range slices.Concat(npm.Files, npm.DispatcherFiles) {
		if !isRelative(file) {
			return fmt.Errorf("release: a packaged file is relative to the project's root, and was given %q", file)
		}
	}
	return nil
}

// commands are the dispatcher's command names.
func (npm Npm) commands() []string {
	if len(npm.Commands) == 0 {
		return []string{npm.Name}
	}
	return npm.Commands
}

// PackageName is the platform package for target, @scope/name-<os>-<cpu> in npm's spelling, since npm resolves it.
func (npm Npm) PackageName(target Target) string {
	return npm.Scope + "/" + npm.Name + "-" + target.NpmOperatingSystem() + "-" + target.NpmArchitecture()
}

// DispatcherName is the package a person installs.
func (npm Npm) DispatcherName() string {
	return npm.Scope + "/" + npm.Name
}

// Packages are what PackNpm staged.
type Packages struct {
	// Version is the version every package carries.
	Version string
	// Platforms are each target's package, in the build's order, and Dispatcher the one a person installs.
	Platforms  []StagedPackage
	Dispatcher StagedPackage
}

// all are every package in the order they publish: the platforms first, since the dispatcher depends on them and an
// install between would resolve a dispatcher whose binaries aren't there yet.
func (packages Packages) all() []StagedPackage {
	return append(slices.Clone(packages.Platforms), packages.Dispatcher)
}

// StagedPackage is one package staged for npm.
type StagedPackage struct {
	// Name is its npm name, with the scope.
	Name string
	// Directory is where it is staged, relative to the project's root.
	Directory string
	// Tarball is the tarball npm packed of it, relative to the project's root: what publishes.
	Tarball string
}

// PackNpm stages a package for each of built's binaries and the dispatcher in npm's output, checks every platform's
// binary against the dispatcher's SHA256SUMS as the launcher will, then packs each with npm and records an Artifact for
// each tarball. A file that doesn't match its sum fails the step with a Failure.
func PackNpm(stepContext *steward.Context, npm Npm, build Build, built Built) (Packages, error) {
	if failure := npm.check(); failure != nil {
		return Packages{}, failure
	}
	root := stepContext.WorkingDirectory
	output := filepath.Join(root, filepath.FromSlash(npm.Output))
	if failure := os.MkdirAll(output, 0o755); failure != nil {
		return Packages{}, fmt.Errorf("making %s: %w", npm.Output, unwrapPath(failure))
	}
	packages := Packages{Version: built.Version}
	shipped := []string{}
	optional := map[string]string{}
	for _, binary := range built.Binaries {
		name := npm.PackageName(binary.Target)
		directory := strings.TrimPrefix(name, npm.Scope+"/")
		executable := build.Binary + binary.Target.executableSuffix()
		if failure := copyFile(filepath.Join(root, filepath.FromSlash(built.path(binary))), filepath.Join(output, directory, "bin", executable), 0o755); failure != nil {
			return Packages{}, failure
		}
		if failure := copyFiles(root, npm.Files, filepath.Join(output, directory)); failure != nil {
			return Packages{}, failure
		}
		manifest, failure := marshalManifest(map[string]any{
			"name":        name,
			"version":     built.Version,
			"description": fmt.Sprintf("The %s binary for %s.", build.Binary, binary.Target),
			"license":     npm.License,
			"author":      npm.Author,
			"repository":  map[string]string{"type": "git", "url": npm.Repository},
			"os":          []string{binary.Target.NpmOperatingSystem()},
			"cpu":         []string{binary.Target.NpmArchitecture()},
			// Only the binary and the shared files ship: without a list npm takes whatever is in the directory.
			"files": append([]string{"bin/"}, npm.Files...),
		})
		if failure != nil {
			return Packages{}, failure
		}
		if failure := writeFile(filepath.Join(output, directory, "package.json"), manifest, 0o644); failure != nil {
			return Packages{}, failure
		}
		// Pinned exactly: the dispatcher and the binary are one release split across packages, so a resolver free
		// to pick another version of the binary would pair them across releases.
		optional[name] = built.Version
		shipped = append(shipped, directory+"/bin/"+executable)
		packages.Platforms = append(packages.Platforms, StagedPackage{Name: name, Directory: npm.Output + "/" + directory})
	}

	dispatcher := filepath.Join(output, npm.Name)
	sums, failure := Sums(output, shipped)
	if failure != nil {
		return Packages{}, failure
	}
	if failure := writeFile(filepath.Join(dispatcher, SumsFileName), sums, 0o644); failure != nil {
		return Packages{}, failure
	}
	if failure := writeFile(filepath.Join(dispatcher, "bin", npm.Name), []byte(Launcher(npm, build.Binary)), 0o755); failure != nil {
		return Packages{}, failure
	}
	if failure := copyFiles(root, slices.Concat(npm.Files, npm.DispatcherFiles), dispatcher); failure != nil {
		return Packages{}, failure
	}
	commands := map[string]string{}
	for _, command := range npm.commands() {
		commands[command] = "bin/" + npm.Name
	}
	files := []string{"bin/", SumsFileName}
	for _, file := range slices.Concat(npm.Files, npm.DispatcherFiles) {
		files = append(files, file)
	}
	manifest, failure := marshalManifest(map[string]any{
		"name":                 npm.DispatcherName(),
		"version":              built.Version,
		"description":          npm.Description,
		"license":              npm.License,
		"author":               npm.Author,
		"repository":           map[string]string{"type": "git", "url": npm.Repository},
		"bin":                  commands,
		"files":                files,
		"optionalDependencies": optional,
	})
	if failure != nil {
		return Packages{}, failure
	}
	if failure := writeFile(filepath.Join(dispatcher, "package.json"), manifest, 0o644); failure != nil {
		return Packages{}, failure
	}
	packages.Dispatcher = StagedPackage{Name: npm.DispatcherName(), Directory: npm.Output + "/" + npm.Name}

	differing, failure := CheckPackages(root, npm, packages)
	if failure != nil {
		return Packages{}, failure
	}
	if len(differing) > 0 {
		return Packages{}, failStep(stepContext, record.Failure{
			Message: "a platform package's binary doesn't match the dispatcher's " + SumsFileName + ", so the launcher would refuse it",
			Lines:   record.FailureLines(differing),
		})
	}
	for index, staged := range packages.all() {
		tarball, failure := packTarball(stepContext, npm, staged)
		if failure != nil {
			return Packages{}, failure
		}
		if index < len(packages.Platforms) {
			packages.Platforms[index].Tarball = tarball
		} else {
			packages.Dispatcher.Tarball = tarball
		}
	}
	return packages, nil
}

// CheckPackages checks every platform package's bin/ against the dispatcher's SHA256SUMS, as the launcher does before
// it runs anything: each file the list names matches its sum, and every file in a bin/ is named, since npm publishes
// all of bin/ and an unnamed file would reach every install unchecked. It answers a line for each that doesn't, nil
// when all do.
func CheckPackages(root string, npm Npm, packages Packages) ([]string, error) {
	output := filepath.Join(root, filepath.FromSlash(npm.Output))
	sums, failure := os.ReadFile(filepath.Join(root, filepath.FromSlash(packages.Dispatcher.Directory), SumsFileName))
	if failure != nil {
		return nil, fmt.Errorf("reading the dispatcher's %s: %w", SumsFileName, unwrapPath(failure))
	}
	differing, failure := CheckSums(output, sums)
	if failure != nil {
		return nil, failure
	}
	listed, _ := ParseSums(sums)
	for _, platform := range packages.Platforms {
		directory := strings.TrimPrefix(platform.Directory, npm.Output+"/")
		entries, failure := os.ReadDir(filepath.Join(output, directory, "bin"))
		if failure != nil {
			return nil, fmt.Errorf("reading %s/bin: %w", directory, unwrapPath(failure))
		}
		for _, entry := range entries {
			file := directory + "/bin/" + entry.Name()
			if !slices.ContainsFunc(listed, func(sum Sum) bool { return sum.Path == file }) {
				differing = append(differing, file+" ships, and the dispatcher's "+SumsFileName+" doesn't name it")
			}
		}
	}
	return differing, nil
}

// packedEntry is the part of `npm pack --json`'s answer a release reads: the tarball's file name.
type packedEntry struct {
	Filename string `json:"filename"`
}

// packTarball packs one staged package with npm into npm's output, and records an Artifact for the tarball.
func packTarball(stepContext *steward.Context, npm Npm, staged StagedPackage) (string, error) {
	var answer bytes.Buffer
	result, failure := stepContext.RunTool(steward.Tool{
		Name:           "npm",
		Arguments:      []string{"pack", "./" + staged.Directory, "--pack-destination", "./" + npm.Output, "--json"},
		StandardOutput: &answer,
	})
	if failure != nil {
		return "", failure
	}
	var packed []packedEntry
	if result.Failed() || json.Unmarshal(answer.Bytes(), &packed) != nil || len(packed) != 1 || !isRelative(packed[0].Filename) || strings.Contains(packed[0].Filename, "/") {
		return "", failStep(stepContext, record.Failure{Where: new(staged.Name), Message: "npm pack couldn't pack " + staged.Name, Lines: result.Lines()})
	}
	tarball := npm.Output + "/" + packed[0].Filename
	if failure := recordFile(stepContext, tarball, nil); failure != nil {
		return "", failure
	}
	return tarball, nil
}

// recordFile records an Artifact for a file, relative to the project's root, with where it was published when it was.
func recordFile(stepContext *steward.Context, file string, where *string) error {
	path := filepath.Join(stepContext.WorkingDirectory, filepath.FromSlash(file))
	digest, failure := sha256File(path)
	if failure != nil {
		return failure
	}
	information, failure := os.Stat(path)
	if failure != nil {
		return fmt.Errorf("reading %s: %w", file, unwrapPath(failure))
	}
	return stepContext.Artifact(record.Artifact{Name: filepath.Base(path), Bytes: uint64(information.Size()), Sha256: digest, Where: where})
}

// marshalManifest writes a manifest as a formatter leaves it, two spaces and a last newline, so a staged release reads
// the same in a diff every time.
func marshalManifest(manifest map[string]any) ([]byte, error) {
	encoded, failure := json.MarshalIndent(manifest, "", "  ")
	if failure != nil {
		return nil, fmt.Errorf("writing a package's manifest: %w", failure)
	}
	return append(encoded, '\n'), nil
}

// copyFiles copies each of paths, a file or a directory relative to root, to the same path under destination.
func copyFiles(root string, paths []string, destination string) error {
	for _, relative := range paths {
		source := filepath.Join(root, filepath.FromSlash(relative))
		walked := filepath.WalkDir(source, func(path string, entry fs.DirEntry, failure error) error {
			if failure != nil {
				return failure
			}
			if entry.IsDir() {
				return nil
			}
			if !entry.Type().IsRegular() {
				return fmt.Errorf("%s holds something that isn't a regular file, which a package doesn't carry", relative)
			}
			inside, failure := filepath.Rel(root, path)
			if failure != nil {
				return failure
			}
			information, failure := entry.Info()
			if failure != nil {
				return failure
			}
			return copyFile(path, filepath.Join(destination, inside), information.Mode().Perm())
		})
		if walked != nil {
			return fmt.Errorf("copying %s into a package: %w", relative, unwrapPath(walked))
		}
	}
	return nil
}

// copyFile copies one file, making the directories it goes in, with mode.
func copyFile(source string, destination string, mode fs.FileMode) error {
	input, failure := os.Open(source)
	if failure != nil {
		return fmt.Errorf("opening %s: %w", filepath.Base(source), unwrapPath(failure))
	}
	defer input.Close() // Ignored: the file was only read, so a failed close loses nothing.
	if failure := os.MkdirAll(filepath.Dir(destination), 0o755); failure != nil {
		return fmt.Errorf("making the directory for %s: %w", filepath.Base(destination), unwrapPath(failure))
	}
	output, failure := os.OpenFile(destination, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, mode)
	if failure != nil {
		return fmt.Errorf("writing %s: %w", filepath.Base(destination), unwrapPath(failure))
	}
	_, copied := io.Copy(output, input)
	return errors.Join(copied, output.Close())
}

// writeFile writes one file, making the directories it goes in, with mode.
func writeFile(path string, content []byte, mode fs.FileMode) error {
	if failure := os.MkdirAll(filepath.Dir(path), 0o755); failure != nil {
		return fmt.Errorf("making the directory for %s: %w", filepath.Base(path), unwrapPath(failure))
	}
	if failure := os.WriteFile(path, content, mode); failure != nil {
		return fmt.Errorf("writing %s: %w", filepath.Base(path), unwrapPath(failure))
	}
	return os.Chmod(path, mode)
}
