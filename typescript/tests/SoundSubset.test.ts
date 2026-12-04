// Holds every TypeScript file of this package to the sound subset it is written in, so it can compile natively later:
// no `any`, no `as` cast of any kind, no non-null assertion, no type predicate the compiler takes on faith, and no
// comment that silences the compiler. The files are read by TypeScript's own scanner rather than a regular expression,
// so text in a string, a comment or a regular expression is never mistaken for code.

import * as NodeFileSystem from 'node:fs';
import * as NodePath from 'node:path';

import { SyntaxKind } from 'typescript/unstable/ast';
import { createScanner } from 'typescript/unstable/ast/scanner';
import { describe, expect, test } from 'vitest';

// One place the subset is broken.
interface Breach {
    readonly line: number;
    readonly rule: string;
}

// Tokens after which a slash starts a division rather than a regular expression: the end of something with a value.
const valueEnds = new Set<SyntaxKind>([
    SyntaxKind.Identifier,
    SyntaxKind.CloseParenToken,
    SyntaxKind.CloseBracketToken,
    SyntaxKind.NumericLiteral,
    SyntaxKind.StringLiteral,
    SyntaxKind.ThisKeyword,
    SyntaxKind.SuperKeyword,
    SyntaxKind.TrueKeyword,
    SyntaxKind.FalseKeyword,
    SyntaxKind.NullKeyword,
]);

// Tokens after which a `!` is a non-null assertion rather than a not: the end of an expression.
const assertionEnds = new Set<SyntaxKind>([SyntaxKind.Identifier, SyntaxKind.CloseParenToken, SyntaxKind.CloseBracketToken, SyntaxKind.ThisKeyword]);

// The comments that silence the compiler or a checker in place of a fix.
const silencingComment = /@ts-(ignore|expect-error|nocheck)\b|eslint-disable/u;

// Every place text breaks the subset, by line.
function breachesOf(text: string): Breach[] {
    const breaches: Breach[] = [];
    const scanner = createScanner(false, undefined, text);
    let previous: SyntaxKind = SyntaxKind.Unknown;
    // Inside an import or export statement `as` renames a binding, which casts nothing.
    let inModuleStatement = false;
    // How many template literals are open, and how many braces each has open inside its expression.
    const templateBraces: number[] = [];
    let line = 1;
    for(let token = scanner.scan(); token !== SyntaxKind.EndOfFile; token = scanner.scan()) {
        if(token === SyntaxKind.SlashToken || token === SyntaxKind.SlashEqualsToken) {
            if(!valueEnds.has(previous)) {
                token = scanner.reScanSlashToken();
            }
        }
        if(token === SyntaxKind.CloseBraceToken && templateBraces.length > 0) {
            const open = templateBraces[templateBraces.length - 1] ?? 0;
            if(open === 0) {
                token = scanner.reScanTemplateToken(false);
                if(token === SyntaxKind.TemplateTail) {
                    templateBraces.pop();
                }
            }
            else {
                templateBraces[templateBraces.length - 1] = open - 1;
            }
        }
        else if(token === SyntaxKind.OpenBraceToken && templateBraces.length > 0) {
            templateBraces[templateBraces.length - 1] = (templateBraces[templateBraces.length - 1] ?? 0) + 1;
        }
        if(token === SyntaxKind.TemplateHead) {
            templateBraces.push(0);
        }
        const tokenText = scanner.getTokenText();
        if(token === SyntaxKind.NewLineTrivia) {
            line++;
            continue;
        }
        if(token === SyntaxKind.SingleLineCommentTrivia || token === SyntaxKind.MultiLineCommentTrivia) {
            if(silencingComment.test(tokenText)) {
                breaches.push({ line: line, rule: 'a comment that silences the compiler' });
            }
            line += countNewlines(tokenText);
            continue;
        }
        if(token === SyntaxKind.WhitespaceTrivia || token === SyntaxKind.ConflictMarkerTrivia) {
            continue;
        }
        if(token === SyntaxKind.ImportKeyword || token === SyntaxKind.ExportKeyword) {
            inModuleStatement = true;
        }
        if(token === SyntaxKind.SemicolonToken) {
            inModuleStatement = false;
        }
        if(token === SyntaxKind.AnyKeyword && previous !== SyntaxKind.DotToken) {
            breaches.push({ line: line, rule: '`any`' });
        }
        if(token === SyntaxKind.AsKeyword && previous !== SyntaxKind.DotToken && !inModuleStatement) {
            breaches.push({ line: line, rule: 'an `as` cast' });
        }
        if(token === SyntaxKind.ExclamationToken && assertionEnds.has(previous)) {
            breaches.push({ line: line, rule: 'a non-null assertion' });
        }
        if(token === SyntaxKind.IsKeyword && previous !== SyntaxKind.DotToken) {
            breaches.push({ line: line, rule: 'a type predicate' });
        }
        line += countNewlines(tokenText);
        previous = token;
    }
    return breaches;
}

function countNewlines(text: string): number {
    let count = 0;
    for(const character of text) {
        if(character === '\n') {
            count++;
        }
    }
    return count;
}

// Every TypeScript file of the package but its dependencies and its build, relative to the package's root.
function packageFiles(): string[] {
    const root = NodePath.dirname(import.meta.dirname);
    const files: string[] = [];
    const walk = function (directory: string): void {
        for(const entry of NodeFileSystem.readdirSync(directory, { withFileTypes: true })) {
            const full = NodePath.join(directory, entry.name);
            if(entry.isDirectory() && entry.name !== 'node_modules' && entry.name !== 'build') {
                walk(full);
            }
            else if(entry.isFile() && entry.name.endsWith('.ts')) {
                files.push(NodePath.relative(root, full));
            }
        }
    };
    walk(root);
    return files.sort();
}

describe('the sound subset', function () {
    // The check finds each shape it refuses, so a clean answer below means the files hold none, not that it looked at
    // nothing.
    test('finds each shape it refuses', function () {
        const breaking = [
            'const a: any = 1;',
            'const b = c as string;',
            'const d = e as const;',
            'const f = g!.h;',
            'const i = j()!;',
            'function k(value: unknown): value is string { return true; }',
            '// @ts-ignore',
            '/* @ts-expect-error */',
            'const l = `${m as string}`;',
        ];
        for(const sample of breaking) {
            expect(breachesOf(sample), sample).toHaveLength(1);
        }
    });

    // What only looks like a refused shape is left alone: a namespace import's `as`, a renaming import or export, a
    // not, an inequality, and the words inside strings, comments, regular expressions and templates.
    test('leaves alone what only looks like one', function () {
        const fine = [
            "import * as NodeFileSystem from 'node:fs';",
            "import { a as b } from './c.ts';",
            "export { d as e } from './f.ts';",
            'const g = !h;',
            'const i = j !== k;',
            'const l = m != n;',
            "const o = 'as any x!';",
            '// a comment saying as any and value is string',
            'const p = /as any!/u.test(q);',
            'const r = `as any ${s} is t`;',
            'const u = expect.any(Number);',
            'const v = w / 2 / x;',
        ];
        for(const sample of fine) {
            expect(breachesOf(sample), sample).toEqual([]);
        }
    });

    // Every file of the package holds the subset.
    test('holds every file of the package', function () {
        const root = NodePath.dirname(import.meta.dirname);
        const found: string[] = [];
        for(const file of packageFiles()) {
            for(const breach of breachesOf(NodeFileSystem.readFileSync(NodePath.join(root, file), 'utf8'))) {
                found.push(file + ':' + String(breach.line) + ' ' + breach.rule);
            }
        }
        expect(found).toEqual([]);
    });
});
