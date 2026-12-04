package release

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// The launcher is a node script, so its checks are seen to hold only by running it with node. These tests run it on an
// install laid out in a temporary directory, its platform binary a shell script, with no network and nothing of the
// machine's but node itself, and skip where node isn't found.

// launcherNode is node's path, skipping the test when there is none.
func launcherNode(t *testing.T) string {
	t.Helper()
	node, failure := exec.LookPath("node")
	if failure != nil {
		t.Skip("node isn't on the path, and the launcher is a node script, so its checks can't be run here")
	}
	return node
}

// launcherInstalled is an install laid out as node_modules lays out a scope, for the machine node runs on.
type launcherInstalled struct {
	node     string
	root     string
	launcher string
	// binary is the platform package's binary, and preload a script node requires before the launcher.
	binary  string
	preload string
}

// installLauncher lays out the fixture's dispatcher, holding the launcher and a SHA256SUMS of its platform package's
// binary, and that platform package for the machine node runs on, its binary the shell script given.
func installLauncher(t *testing.T, script string) launcherInstalled {
	t.Helper()
	node := launcherNode(t)
	root := t.TempDir()
	installed := launcherInstalled{node: node, root: root}
	// Node names its own platform, process.platform and process.arch, which is what the launcher looks for.
	platform, _, _ := installed.run(t, "-p", "process.platform + '-' + process.arch")
	platform = strings.TrimSpace(platform)
	if platform == "" {
		t.Fatal("node didn't name its platform")
	}
	scope := filepath.Join(root, "node_modules", "@example")
	platformDirectory := "tool-" + platform
	installed.binary = filepath.Join(scope, platformDirectory, "bin", "tool")
	installed.launcher = filepath.Join(scope, "tool", "bin", "tool")
	installed.preload = filepath.Join(root, "preload.js")
	for path, content := range map[string]string{
		filepath.Join(scope, platformDirectory, "package.json"): `{"name": "@example/` + platformDirectory + `", "version": "1.2.3"}` + "\n",
		installed.binary: script,
		filepath.Join(scope, "tool", "package.json"): `{"name": "@example/tool", "version": "1.2.3"}` + "\n",
		filepath.Join(scope, "tool", SumsFileName):   sha256Hex(script) + "  " + platformDirectory + "/bin/tool\n",
		installed.launcher:                           Launcher(npmFixture(), "tool"),
		installed.preload:                            "delete process.execve;\n",
	} {
		if failure := writeFile(path, []byte(content), 0o755); failure != nil {
			t.Fatal(failure)
		}
	}
	return installed
}

// run runs node with arguments and answers what it printed on standard output and standard error and its exit status,
// -1 when a signal ended it. It hands node only a path for the shell script and a home in the test's
// directory, where the launcher remembers a verdict, so nothing of the machine's reaches it or is written.
func (installed launcherInstalled) run(t *testing.T, arguments ...string) (string, string, int) {
	t.Helper()
	deadline, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	command := exec.CommandContext(deadline, installed.node, arguments...)
	command.Dir = installed.root
	command.Env = []string{"PATH=/usr/bin:/bin", "HOME=" + filepath.Join(installed.root, "home"), "XDG_CACHE_HOME=" + filepath.Join(installed.root, "cache")}
	var output, said bytes.Buffer
	command.Stdout, command.Stderr = &output, &said
	failure := command.Run()
	var exited *exec.ExitError
	if failure != nil && !errors.As(failure, &exited) {
		t.Fatalf("node didn't run: %v", failure)
	}
	return output.String(), said.String(), command.ProcessState.ExitCode()
}

func TestLauncherRunsTheBinaryItsSumNames(t *testing.T) {
	installed := installLauncher(t, "#!/bin/sh\necho \"ran $*\"\nexit 3\n")
	output, said, exit := installed.run(t, installed.launcher, "first", "second")
	if exit != 3 || output != "ran first second\n" {
		t.Errorf("the launcher of a binary matching its sum exits %d and printed %q, %q, want the binary's 3 and %q", exit, output, said, "ran first second\n")
	}
}

func TestLauncherRefusesABinaryThatDoesntMatchItsSum(t *testing.T) {
	installed := installLauncher(t, "#!/bin/sh\necho ran\n")
	if failure := os.WriteFile(installed.binary, []byte("#!/bin/sh\necho tampered\n"), 0o755); failure != nil {
		t.Fatal(failure)
	}
	output, said, exit := installed.run(t, installed.launcher)
	if exit != 1 || output != "" {
		t.Errorf("the launcher of a changed binary exits %d and printed %q, want 1 and nothing run", exit, output)
	}
	if want := "doesn't match the checksum tool was released with, so it was not run"; !strings.Contains(said, want) {
		t.Errorf("the launcher said %q, want it to say %q", said, want)
	}
}

func TestLauncherRefusesAMissingBinary(t *testing.T) {
	installed := installLauncher(t, "#!/bin/sh\necho ran\n")
	if failure := os.Remove(installed.binary); failure != nil {
		t.Fatal(failure)
	}
	output, said, exit := installed.run(t, installed.launcher)
	if exit != 1 || output != "" {
		t.Errorf("the launcher of a missing binary exits %d and printed %q, want 1 and nothing run", exit, output)
	}
	if want := "is installed, and its binary is missing at"; !strings.Contains(said, want) {
		t.Errorf("the launcher said %q, want it to say %q", said, want)
	}

	platformDirectory := filepath.Dir(filepath.Dir(installed.binary))
	for _, path := range []string{filepath.Join(platformDirectory, "bin"), filepath.Join(platformDirectory, "package.json"), platformDirectory} {
		if failure := os.Remove(path); failure != nil {
			t.Fatal(failure)
		}
	}
	output, said, exit = installed.run(t, installed.launcher)
	if exit != 1 || output != "" || !strings.Contains(said, "is not installed") {
		t.Errorf("the launcher with no platform package exits %d and printed %q, %q, want 1 saying it is not installed", exit, output, said)
	}
}

func TestLauncherExitsAsAShellSaysASignal(t *testing.T) {
	// The binary stops itself with SIGTERM, 15. Where node can replace itself with the binary the caller sees the signal
	// with nothing between, so the preload takes that away and the launcher's own wait is the one seen.
	installed := installLauncher(t, "#!/bin/sh\nkill -TERM $$\n")
	output, said, exit := installed.run(t, "--require", installed.preload, installed.launcher)
	if exit != 128+15 {
		t.Errorf("the launcher of a binary SIGTERM stopped exits %d, printed %q, %q, want 143", exit, output, said)
	}
}
