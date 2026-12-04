// Takes each root, an absolute path such as the project's root, out of text: a path under a root is written
// relative to it, and the root itself as `.`, so text a steward builds holds no path on its machine
// (contract/Record.md, Text). A root is taken out only where it stands as a whole path, so a sibling that starts
// with the same letters, such as /work/project-old beside /work/project, and a longer path that ends with them are
// left as they are. An empty root, and `/` alone, are no root and take nothing out.
export function relativeToRoots(text: string, roots: ReadonlyArray<string>): string {
    let relative = text;
    for(const root of roots) {
        relative = relativeToRoot(relative, root.replace(/[/\\]+$/u, ''));
    }
    return relative;
}

function relativeToRoot(text: string, root: string): string {
    if(root === '' || !text.includes(root)) {
        return text;
    }
    let built = '';
    let rest = text;
    for(;;) {
        const index = rest.indexOf(root);
        if(index < 0) {
            break;
        }
        let after = rest.slice(index + root.length);
        // A root preceded by a name's character or a separator is the end of a longer path, and one followed by a
        // name's character is the start of a sibling, so neither is this root.
        const before = index > 0 ? rest.charCodeAt(index - 1) : -1;
        if((before >= 0 && (continuesName(before) || isSeparator(before))) || (after !== '' && continuesNameAt(after))) {
            built += rest.slice(0, index + root.length);
            rest = after;
            continue;
        }
        built += rest.slice(0, index);
        if(after !== '' && isSeparator(after.charCodeAt(0))) {
            after = after.slice(1);
        }
        else {
            built += '.';
        }
        rest = after;
    }
    return built + rest;
}

function isSeparator(character: number): boolean {
    return character === 0x2f || character === 0x5c;
}

// Whether a character can be part of a file's name: a letter, a digit, one of the marks names commonly hold, or a
// character past ASCII, which is read as a name's to keep a path whole.
function continuesName(character: number): boolean {
    if((character >= 0x61 && character <= 0x7a) || (character >= 0x41 && character <= 0x5a) || (character >= 0x30 && character <= 0x39)) {
        return true;
    }
    if(character >= 0x80) {
        return true;
    }
    return '_-+~@'.includes(String.fromCharCode(character));
}

// Whether text, which follows a root, carries the root's last name on: a name's character, or a dot followed by
// one, as in project.old. A dot that ends a sentence leaves the root whole.
function continuesNameAt(text: string): boolean {
    if(continuesName(text.charCodeAt(0))) {
        return true;
    }
    return text.charCodeAt(0) === 0x2e && text.length > 1 && continuesName(text.charCodeAt(1));
}
