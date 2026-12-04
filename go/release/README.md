# go/release

A project's `steward release` from its declaration. The project says how it numbers its versions, what it ships and what that is built from, its targets, and where it publishes; the package gives it the steps.

## Declaring a release

```go
var declaration = release.Declaration{
	Versioning: release.Versioning{Series: "0.2", Numbered: release.NumberedByPullRequest},
	Shipped: []release.Shipped{
		{Name: "tool", Commands: []string{"command/tool"}, Paths: []string{"scripts/build.sh"}},
	},
	Build: release.Build{
		Binary:          "tool",
		Command:         "./command/tool",
		Targets:         []release.Target{{OperatingSystem: "darwin", Architecture: "arm64"}, {OperatingSystem: "linux", Architecture: "amd64"}},
		Toolchain:       "go1.27.4",
		VersionVariable: "main.version",
		CommitVariable:  "main.commit",
		Output:          "dist/binaries",
	},
	Npm:  &release.Npm{Scope: "@example", Name: "tool", OverrideVariable: "TOOL_BINARY", License: "MIT", Repository: "git+https://github.com/example/tool.git", Files: []string{"LICENSE"}, Output: "dist/npm"},
	Page: &release.Page{Repository: "example/tool", NotesFile: "dist/notes.md"},
}

project.Release = declaration.Verb()
project.Inputs = append(project.Inputs, declaration.Inputs()...)
```

`Npm`, `Page` and `Signing` are each left out by a project that doesn't publish there or doesn't sign. Each step is also an exported function taking the step's `Context`, so a project with a step of its own between them composes its own verb from the same parts.

## What a release does

| Step | Phase | What it holds |
|---|---|---|
| Version | Preflight | `--version` is of the series; numbered by pull request, it is the highest merged on HEAD's first-parent history; it is higher than every release tagged, with no tag of its own |
| Changed | Preflight | something shipped changed since the last release in HEAD's history, read from git alone; nothing changed refuses the run, so nothing is published |
| Binaries | Build | each target built by one recipe: the pinned toolchain with `GOTOOLCHAIN=local` and `GOENV=off`, `-trimpath -buildvcs=false`, `CGO_ENABLED` as declared, the version and commit stamped by `-X` and read back from the binary the machine can run |
| Signing | Build | the Mac binaries signed with the hardened runtime and notarized, with the identity the runner hands in |
| Sums | Build | SHA256SUMS in `shasum -a 256` form, an `Artifact` for each binary and the list; with `--expect-sums <file>`, equal to another builder's byte for byte |
| Packages | Package | a package per platform with npm's `os` and `cpu`, a dispatcher whose launcher checks the binary's sum before running it, each binary checked against the dispatcher's sums, and each packed |
| Npm | Publish | every package published with provenance, the platforms first and the dispatcher last, refused when the version is taken on GitHub or npm |
| Page | Publish | the tag and the GitHub release with SHA256SUMS, made once: run again, it finds the page it made |

`--dry-run` does every step but the two that publish.

## Before release: the plan

Release needs `--version` before it runs, since publishing can't be taken back, so a runner first asks what a release of the checkout would be. That is the project's own command beside the five verbs:

```go
if len(os.Args) > 1 && os.Args[1] == "release-plan" {
	os.Exit(release.PlanCommand(os.Args[2:], declaration, release.GitIn("."), os.Stdout, os.Stderr))
}
```

It prints `version=<version>` and `release=true` or `release=false`, which a workflow keeps as its outputs, and says on standard error what it compared and why. A release numbered by its runner is handed its number: `release-plan --number <n>`. It exits 1 when it can't answer, so a plan that can't answer never reads as nothing to release.

## What the runner gives

The runner checks out the whole history and its tags, hands credentials for npm's trusted publishing and a `gh` signed in to the repository, and for signing, the keychain holding the identity and the notary profile, named by the variables in `SigningInputs`.
