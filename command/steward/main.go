// Command steward is this repository's own steward, built on its own library from the checkout it judges, so
// the library's first user is the repository that holds it and a pull request here is judged the way every
// project's is. Run it from the repository's root:
//
//	go run ./command/steward verify
//	go run ./command/steward generate
//	go run ./command/steward explain
package main

import (
	"os"

	"github.com/system-inc/steward/go/record"
	"github.com/system-inc/steward/go/steward"
)

// goVersion is the Go toolchain every module here is judged with, as `go env GOVERSION` reports it without
// its go prefix. gofmt's layout and vet's checks change between releases, so one version judges them all.
const goVersion = "1.27.4"

// project is this repository as its steward declares it. Explain comes from the library.
var project = steward.Project{
	Name:       "steward",
	Toolchains: map[string]string{"go": goVersion},
	Verify: &steward.Verb{Steps: []steward.Step{
		{Name: "Toolchain", Phase: record.PhasePreflight, Run: checkToolchain},
		{Name: "Format", Phase: record.PhasePreflight, Run: checkFormat},
		{Name: "Dashes", Phase: record.PhasePreflight, Run: checkDashes},
		{Name: "Vet", Phase: record.PhaseCheck, Run: vetModules},
		{Name: "Fixtures", Phase: record.PhaseCheck, Run: checkFixtures},
		{Name: "Names", Phase: record.PhaseCheck, Run: checkNames},
		{Name: "Tests", Phase: record.PhaseTest, Run: runTests},
	}},
	Generate: &steward.Verb{Steps: []steward.Step{
		{Name: "Toolchain", Phase: record.PhasePreflight, Run: checkToolchain},
		{Name: "Fixtures", Phase: record.PhaseBuild, Run: generateFixtures},
	}},
}

func main() {
	os.Exit(steward.Run(project, os.Args[1:], steward.FromProcess()))
}
