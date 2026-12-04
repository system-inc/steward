package release

import (
	"bytes"
	"crypto/sha512"
	"encoding/base64"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/system-inc/steward/go/record"
	"github.com/system-inc/steward/go/steward"
)

// Publishing can't be taken back: npm refuses a version twice, and a release page is what people check an install
// against. So each publishing step reads the repository's release tags again before it writes, from GitHub rather
// than the checkout, since a release that finished while this one built may have taken the version or a higher one,
// and refuses a version that isn't higher than every release, or whose tag exists. The runner hands the credentials:
// npm's trusted publishing or a token, and a gh signed in to the repository.

// Page is a release's page on GitHub: its tag on the commit released, with SHA256SUMS attached.
type Page struct {
	// Repository is the GitHub repository, owner/name.
	Repository string
	// Title is the page's title. Empty is the version.
	Title string
	// NotesFile is a markdown file of the release's notes, relative to the project's root. Empty gives none.
	NotesFile string
}

// repositoryPattern is a GitHub repository, owner/name.
var repositoryPattern = regexp.MustCompile(`^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$`)

// check refuses a Page that can't be made.
func (page Page) check() error {
	if !repositoryPattern.MatchString(page.Repository) {
		return fmt.Errorf("release: a repository is owner/name, and was given %q", page.Repository)
	}
	if page.NotesFile != "" && !isRelative(page.NotesFile) {
		return fmt.Errorf("release: the notes file is relative to the project's root, and was given %q", page.NotesFile)
	}
	return nil
}

// RefuseTaken refuses the run unless version is higher than every release the repository on GitHub tags in the
// series, and its own tag doesn't exist, read through gh so a release that landed while this one built is seen.
func RefuseTaken(stepContext *steward.Context, repository string, versioning Versioning, version string) error {
	number, failure := versioning.Number(version)
	if failure != nil {
		return steward.Refuse(failure.Error())
	}
	var answer bytes.Buffer
	result, failure := stepContext.RunTool(steward.Tool{
		Name:           "gh",
		Arguments:      []string{"api", "--paginate", "repos/" + repository + "/git/matching-refs/tags/" + versioning.Tag(versioning.Series) + ".", "--jq", ".[].ref"},
		StandardOutput: &answer,
	})
	if failure != nil {
		return failure
	}
	if result.Failed() {
		return failStep(stepContext, record.Failure{Message: "gh couldn't list " + repository + "'s release tags, so whether " + version + " is free can't be said", Lines: result.Lines()})
	}
	for line := range strings.SplitSeq(answer.String(), "\n") {
		tag, isTag := strings.CutPrefix(strings.TrimSpace(line), "refs/tags/")
		if !isTag {
			continue
		}
		if tag == versioning.Tag(version) {
			return steward.Refuse("the tag " + tag + " exists already, so " + version + " is released once and not again")
		}
		tagged, isRelease := strings.CutPrefix(tag, versioning.tagPrefix())
		if !isRelease {
			continue
		}
		if other, failure := versioning.Number(tagged); failure == nil && other >= number {
			return steward.Refuse(fmt.Sprintf("%s is released already, and %s is no higher", tag, version))
		}
	}
	return nil
}

// PublishNpm publishes each staged package's tarball to npm, platforms first and the dispatcher last, with
// provenance, which signs each with the runner's identity, and records an Artifact for each with where it went. It
// refuses before publishing anything when the version is taken on GitHub (RefuseTaken). npm refuses a version twice,
// so a run that published some packages and then stopped is finished by running it again: a package npm serves at the
// version with this run's tarball, byte for byte by npm's integrity, is said and left as it is, only the packages npm
// lacks publish, and the Page step after goes on to make the page. A package npm serves with other bytes fails the
// step before anything is published, since what installs isn't what this run built.
func PublishNpm(stepContext *steward.Context, repository string, versioning Versioning, packages Packages) error {
	if failure := RefuseTaken(stepContext, repository, versioning, packages.Version); failure != nil {
		return failure
	}
	// Every package is read before any publishes, so a package served with other bytes stops the run with nothing
	// more published.
	servedAlready := map[string]bool{}
	for _, staged := range packages.all() {
		if staged.Tarball == "" {
			return fmt.Errorf("release: %s was never packed, so there is nothing of it to publish", staged.Name)
		}
		served, failure := onNpm(stepContext, staged.Name, packages.Version)
		if failure != nil {
			return failure
		}
		if served == "" {
			continue
		}
		packed, failure := integrityFile(filepath.Join(stepContext.WorkingDirectory, filepath.FromSlash(staged.Tarball)))
		if failure != nil {
			return failure
		}
		if served != packed {
			return failStep(stepContext, record.Failure{
				Where: new(staged.Name),
				Message: staged.Name + "@" + packages.Version + " is on npm already with other bytes than this run packed, so nothing is published. " +
					"A signed build is signed anew on each run, so a signed release that stopped partway is finished by releasing a new version",
				Lines: []string{"npm serves " + served, "this run packed " + packed},
			})
		}
		servedAlready[staged.Name] = true
	}
	for _, staged := range packages.all() {
		where := "https://www.npmjs.com/package/" + staged.Name + "/v/" + packages.Version
		if servedAlready[staged.Name] {
			_, _ = fmt.Fprintf(stepContext.StandardOutput, "%s@%s is on npm already with these bytes, so it isn't published again\n", staged.Name, packages.Version)
			if failure := recordFile(stepContext, staged.Tarball, &where); failure != nil {
				return failure
			}
			continue
		}
		result, failure := stepContext.RunTool(steward.Tool{Name: "npm", Arguments: []string{"publish", "./" + staged.Tarball, "--access", "public", "--provenance"}})
		if failure != nil {
			return failure
		}
		if result.Failed() {
			return failStep(stepContext, record.Failure{Where: new(staged.Name), Message: "npm couldn't publish " + staged.Name + "@" + packages.Version + "; running the release again publishes what is missing", Lines: result.Lines()})
		}
		if failure := recordFile(stepContext, staged.Tarball, &where); failure != nil {
			return failure
		}
	}
	return nil
}

// onNpm says what npm serves of name at version: the tarball's integrity in npm's sha512-<base64> spelling, empty when
// npm doesn't serve it. npm answers a version it lacks with nothing, and a package it lacks with E404; anything else it
// can't answer, or an integrity this release can't compare, fails the step, since a version it can't read may be there.
func onNpm(stepContext *steward.Context, name string, version string) (string, error) {
	var answer bytes.Buffer
	result, failure := stepContext.RunTool(steward.Tool{Name: "npm", Arguments: []string{"view", name + "@" + version, "dist.integrity"}, StandardOutput: &answer})
	if failure != nil {
		return "", failure
	}
	if result.Failed() {
		if bytes.Contains(result.Output, []byte("E404")) {
			return "", nil
		}
		return "", failStep(stepContext, record.Failure{Where: new(name), Message: "npm couldn't say whether " + name + "@" + version + " is published", Lines: result.Lines()})
	}
	served := strings.TrimSpace(answer.String())
	if served != "" && !integrityPattern.MatchString(served) {
		return "", failStep(stepContext, record.Failure{Where: new(name), Message: "npm serves " + name + "@" + version + " with an integrity that isn't one sha512, so whether it is this run's can't be said", Lines: []string{served}})
	}
	return served, nil
}

// integrityPattern is one integrity in the spelling npm's registry gives a tarball: sha512- and the digest's 64 bytes in
// standard base64.
var integrityPattern = regexp.MustCompile(`^sha512-[A-Za-z0-9+/]{86}==$`)

// integrityFile is a file's integrity as npm spells a tarball's, sha512- and the digest in standard base64, so a
// tarball packed here compares with the one npm serves.
func integrityFile(path string) (string, error) {
	file, failure := os.Open(path)
	if failure != nil {
		return "", fmt.Errorf("opening %s for its integrity: %w", filepath.Base(path), unwrapPath(failure))
	}
	defer file.Close() // Ignored: the file was only read, so a failed close loses nothing.
	hash := sha512.New()
	if _, failure := io.Copy(hash, file); failure != nil {
		return "", fmt.Errorf("reading %s for its integrity: %w", filepath.Base(path), unwrapPath(failure))
	}
	return "sha512-" + base64.StdEncoding.EncodeToString(hash.Sum(nil)), nil
}

// PublishPage makes version's tag on commit and its GitHub release with sums attached, the SHA256SUMS at a path
// relative to the project's root, and records an Artifact for the sums with the page's address. It can be run again
// until it has: a page already made with these sums is the same page, and changes nothing. A page with other sums, a
// tag with no page, or a version no higher than the newest release fails or refuses it, and nothing is changed.
func PublishPage(stepContext *steward.Context, page Page, versioning Versioning, version string, commit string, sums string) error {
	if failure := page.check(); failure != nil {
		return failure
	}
	if !isCommit(commit) {
		return fmt.Errorf("release: a page names a full commit, 40 lowercase hex digits, and was given %q", commit)
	}
	tag := versioning.Tag(version)
	where := "https://github.com/" + page.Repository + "/releases/tag/" + tag
	local, failure := os.ReadFile(filepath.Join(stepContext.WorkingDirectory, filepath.FromSlash(sums)))
	if failure != nil {
		return fmt.Errorf("reading %s: %w", sums, unwrapPath(failure))
	}
	viewed, failure := stepContext.RunTool(steward.Tool{Name: "gh", Arguments: []string{"release", "view", tag, "--repo", page.Repository, "--json", "tagName"}})
	if failure != nil {
		return failure
	}
	if !viewed.Failed() {
		return samePage(stepContext, page, tag, where, sums, local)
	}
	if failure := RefuseTaken(stepContext, page.Repository, versioning, version); failure != nil {
		return failure
	}
	title := page.Title
	if title == "" {
		title = version
	}
	arguments := []string{"release", "create", tag, "./" + sums, "--repo", page.Repository, "--target", commit, "--title", title, "--latest"}
	if page.NotesFile != "" {
		arguments = append(arguments, "--notes-file", "./"+page.NotesFile)
	} else {
		arguments = append(arguments, "--notes", "")
	}
	result, failure := stepContext.RunTool(steward.Tool{Name: "gh", Arguments: arguments})
	if failure != nil {
		return failure
	}
	if result.Failed() {
		return failStep(stepContext, record.Failure{Where: new(tag), Message: "gh couldn't make the release " + tag + "; running the step again finds what was made", Lines: result.Lines()})
	}
	return recordFile(stepContext, sums, &where)
}

// samePage checks a page already made has the sums at sums, local, which is all a run made again needs; any other
// sums fail the step, and the page is left as it is, since a published page is never edited.
func samePage(stepContext *steward.Context, page Page, tag string, where string, sums string, local []byte) error {
	directory, failure := os.MkdirTemp("", "release-page-")
	if failure != nil {
		return fmt.Errorf("making a directory for the page's sums: %w", unwrapPath(failure))
	}
	defer os.RemoveAll(directory) // Ignored: a temporary directory left behind loses nothing.
	downloaded := filepath.Join(directory, SumsFileName)
	result, failure := stepContext.RunTool(steward.Tool{Name: "gh", Arguments: []string{"release", "download", tag, "--repo", page.Repository, "--pattern", SumsFileName, "--output", downloaded, "--clobber"}})
	if failure != nil {
		return failure
	}
	if result.Failed() {
		return failStep(stepContext, record.Failure{Where: new(tag), Message: "the release " + tag + " is made, and its " + SumsFileName + " couldn't be read", Lines: result.Lines()})
	}
	remote, failure := os.ReadFile(downloaded)
	if failure != nil {
		return fmt.Errorf("reading the page's %s: %w", SumsFileName, unwrapPath(failure))
	}
	if differing := SumsDiffer(remote, local); differing != nil {
		return failStep(stepContext, record.Failure{
			Where:   new(tag),
			Message: "the release " + tag + " is made already with other sums, so it is left as it is",
			Lines:   record.FailureLines(differing),
		})
	}
	_, _ = fmt.Fprintf(stepContext.StandardOutput, "the release %s is made already with these sums\n", tag)
	return recordFile(stepContext, sums, &where)
}
