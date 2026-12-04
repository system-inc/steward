// The commit a checkout has checked out, read from git's own files, so the steward needs no git on the machine to
// name it.

import * as NodeFileSystem from 'node:fs';
import * as NodePath from 'node:path';

import { isLowercaseHex, isRelativePath } from '../record/Shape.ts';

// How many symbolic references readHead follows before it gives up, so a loop of them can't hold it.
const headReadsMost = 8;

// The commit the checkout at root has checked out. The project's root is the checkout's root: a .git above it isn't
// looked for, since a directory the steward wasn't handed is no checkout of the project's. Undefined for anything it
// can't read whole, never a guess: no .git, a HEAD naming a branch with no commit yet, or a commit that isn't 40
// lowercase hex digits, as a SHA-256 repository's are.
export function readHead(root: string): string | undefined {
    const gitDirectory = gitDirectoryOf(root);
    if(gitDirectory === undefined) {
        return undefined;
    }
    const commonDirectory = commonDirectoryOf(gitDirectory);
    const headText = readText(NodePath.join(gitDirectory, 'HEAD'));
    if(headText === undefined) {
        return undefined;
    }
    let value = headText.trim();
    for(let read = 0; read < headReadsMost; read++) {
        if(!value.startsWith('ref: ')) {
            return isLowercaseHex(value, 40) ? value : undefined;
        }
        const reference = value.slice('ref: '.length);
        if(!reference.startsWith('refs/') || !isRelativePath(reference)) {
            return undefined;
        }
        const resolved = readReference(gitDirectory, commonDirectory, reference);
        if(resolved === undefined) {
            return undefined;
        }
        value = resolved;
    }
    return undefined;
}

// The directory holding the repository's shared references and objects: the git directory itself, or for a linked
// worktree, which keeps its own HEAD and shares the rest, the one its commondir names.
export function commonDirectoryOf(gitDirectory: string): string {
    const text = readText(NodePath.join(gitDirectory, 'commondir'));
    if(text === undefined) {
        return gitDirectory;
    }
    const named = text.trim();
    return NodePath.isAbsolute(named) ? named : NodePath.join(gitDirectory, named);
}

// The git directory of the checkout at root: its .git directory, or the directory a .git file names, as a linked
// worktree or a submodule has.
export function gitDirectoryOf(root: string): string | undefined {
    const dotGit = NodePath.join(root, '.git');
    let information: NodeFileSystem.Stats;
    try {
        information = NodeFileSystem.statSync(dotGit);
    }
    catch {
        return undefined;
    }
    if(information.isDirectory()) {
        return dotGit;
    }
    const text = readText(dotGit);
    if(text === undefined) {
        return undefined;
    }
    const trimmed = text.trim();
    if(!trimmed.startsWith('gitdir: ')) {
        return undefined;
    }
    const named = trimmed.slice('gitdir: '.length);
    if(named === '') {
        return undefined;
    }
    return NodePath.isAbsolute(named) ? named : NodePath.join(root, named);
}

// One reference as git keeps it: a loose file, in the worktree's own git directory or the shared one, and otherwise a
// line of the shared packed-refs.
function readReference(gitDirectory: string, commonDirectory: string, reference: string): string | undefined {
    for(const directory of [gitDirectory, commonDirectory]) {
        const text = readText(NodePath.join(directory, ...reference.split('/')));
        if(text !== undefined) {
            return text.trim();
        }
    }
    const packed = readText(NodePath.join(commonDirectory, 'packed-refs'));
    if(packed === undefined) {
        return undefined;
    }
    for(const line of packed.split(/\r?\n/u)) {
        const space = line.indexOf(' ');
        if(space >= 0 && line.slice(space + 1) === reference) {
            return line.slice(0, space);
        }
    }
    return undefined;
}

// A file's text, or undefined when it can't be read as a file.
function readText(path: string): string | undefined {
    try {
        return NodeFileSystem.readFileSync(path, 'utf8');
    }
    catch {
        return undefined;
    }
}
