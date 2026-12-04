// Lays git's own object files by hand, loose objects and packs with their version 2 indexes, so a test reads a
// history with no git on the machine and no child process. Names are hashed here rather than by the reader under
// test, so a reader that hashes wrong can't agree with itself.

import { Buffer } from 'node:buffer';
import * as NodeCrypto from 'node:crypto';
import * as NodeFileSystem from 'node:fs';
import * as NodePath from 'node:path';
import * as NodeZlib from 'node:zlib';

// The tree and commits the tests' histories hold. A commit names its tree and parents only by name, so the tree is
// never written: reading a commit's first parent reads nothing else.
export const ExampleTree = '7e'.repeat(20);
export const ExampleBaseA = 'a1'.repeat(20);
export const ExampleBaseB = 'b2'.repeat(20);

// What an object holds, as git's own types say it.
export type ObjectKind = 'Commit' | 'Tree' | 'Blob' | 'Tag';

// Each kind as a loose object's header spells it, which is also what its name is hashed over.
const objectKindWords: Readonly<Record<ObjectKind, string>> = { Commit: 'commit', Tree: 'tree', Blob: 'blob', Tag: 'tag' };

// Each whole kind's type number in a pack.
const packedTypeNumbers: Readonly<Record<ObjectKind, number>> = { Commit: 1, Tree: 2, Blob: 3, Tag: 4 };

// The type numbers of a pack entry that is a delta, of a base at an earlier offset or of a base named anywhere.
const packedOffsetDelta = 6;
const packedReferenceDelta = 7;

// A commit's content as git writes it: its tree, its parents in order, its author and committer, and its message.
export function commitText(message: string, ...parents: string[]): Buffer {
    let text = 'tree ' + ExampleTree + '\n';
    for(const parent of parents) {
        text += 'parent ' + parent + '\n';
    }
    text += 'author Example <example@example.com> 1764763200 +0000\n';
    text += 'committer Example <example@example.com> 1764763200 +0000\n\n';
    text += message + '\n';
    return Buffer.from(text);
}

// The name git gives an object: the sha1 of its kind, its size and its content.
export function objectName(kind: ObjectKind, content: Uint8Array): string {
    return NodeCrypto.createHash('sha1')
        .update(objectKindWords[kind] + ' ' + String(content.length) + '\0')
        .update(content)
        .digest('hex');
}

// A loose object's header: its kind and size, then a zero byte.
export function looseHeader(kind: ObjectKind, size: number): Buffer {
    return Buffer.from(objectKindWords[kind] + ' ' + String(size) + '\0');
}

// Text as zlib writes it, as git keeps a loose object and each pack entry.
export function deflated(text: Uint8Array): Buffer {
    return NodeZlib.deflateSync(text);
}

// Lays a loose object of kind and content in a git directory's store, and answers its name.
export function writeLoose(gitDirectory: string, kind: ObjectKind, content: Uint8Array): string {
    const name = objectName(kind, content);
    writeLooseAs(gitDirectory, name, looseHeader(kind, content.length), content);
    return name;
}

// Lays a loose file under name holding header then content deflated, whatever name the content has.
export function writeLooseAs(gitDirectory: string, name: string, header: Uint8Array, content: Uint8Array): void {
    const path = NodePath.join(gitDirectory, 'objects', name.slice(0, 2), name.slice(2));
    NodeFileSystem.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFileSystem.writeFileSync(path, deflated(Buffer.concat([header, content])));
}

// One entry a test lays in a pack: a whole object, or a delta of a base at an earlier entry of the same pack or of a
// base named anywhere. Name is the object the entry stands for, in the index, and the content a delta builds.
export type PackEntry =
    | { readonly type: 'Whole'; readonly name: string; readonly kind: ObjectKind; readonly content: Uint8Array }
    // offsetBase is the index of the base's entry; distance, when set, is laid in place of the true distance back.
    | { readonly type: 'OffsetDelta'; readonly name: string; readonly delta: Uint8Array; readonly offsetBase: number; readonly distance?: number }
    | { readonly type: 'ReferenceDelta'; readonly name: string; readonly delta: Uint8Array; readonly referenceBase: string };

// A whole object's entry, named by its kind and content.
export function wholeEntry(kind: ObjectKind, content: Uint8Array): PackEntry {
    return { type: 'Whole', name: objectName(kind, content), kind: kind, content: content };
}

// A pack entry's type and size: four bits of size in the first byte, seven in each after.
function entryHeader(typeNumber: number, size: number): Buffer {
    const header = [(typeNumber << 4) | (size & 0x0f)];
    let rest = Math.floor(size / 16);
    while(rest > 0) {
        header[header.length - 1] = (header[header.length - 1] ?? 0) | 0x80;
        header.push(rest & 0x7f);
        rest = Math.floor(rest / 128);
    }
    return Buffer.from(header);
}

// An offset delta's distance back to its base, as git writes it: most significant first, each byte before the last
// holding one less, so no distance has two spellings.
function offsetDistance(distance: number): Buffer {
    const encoded = [distance & 0x7f];
    for(let rest = Math.floor(distance / 128); rest > 0; rest = Math.floor(rest / 128)) {
        rest--;
        encoded.unshift(0x80 | (rest & 0x7f));
    }
    return Buffer.from(encoded);
}

// A size as a delta's header writes it, seven bits a byte, least significant first.
export function deltaSize(size: number): Buffer {
    const encoded: number[] = [];
    let rest = size;
    for(;;) {
        const next = rest & 0x7f;
        rest = Math.floor(rest / 128);
        if(rest === 0) {
            encoded.push(next);
            return Buffer.from(encoded);
        }
        encoded.push(next | 0x80);
    }
}

// A delta building target from base: a copy of the base's first copied bytes, then the rest of target inserted.
export function deltaOf(base: Uint8Array, target: Uint8Array, copied: number): Buffer {
    // A copy from offset zero names no offset byte, and its size in one byte.
    const pieces = [deltaSize(base.length), deltaSize(target.length), Buffer.from([0x80 | 0x10, copied])];
    for(let start = copied; start < target.length; start += 0x7f) {
        const inserted = target.subarray(start, Math.min(target.length, start + 0x7f));
        pieces.push(Buffer.from([inserted.length]), Buffer.from(inserted));
    }
    return Buffer.concat(pieces);
}

// The bytes of a pack's entries: each entry's header, a delta's base, and its content or delta deflated, answering
// each entry's offset beside the whole.
function packEntries(entries: ReadonlyArray<PackEntry>): { readonly bytes: Buffer; readonly offsets: number[] } {
    const pieces: Buffer[] = [Buffer.from('PACK'), uint32(2), uint32(entries.length)];
    const offsets: number[] = [];
    let length = 12;
    for(const entry of entries) {
        offsets.push(length);
        let laid: Buffer[];
        switch(entry.type) {
            case 'Whole':
                laid = [entryHeader(packedTypeNumbers[entry.kind], entry.content.length), deflated(entry.content)];
                break;
            case 'ReferenceDelta':
                laid = [entryHeader(packedReferenceDelta, entry.delta.length), Buffer.from(entry.referenceBase, 'hex'), deflated(entry.delta)];
                break;
            case 'OffsetDelta': {
                const distance = entry.distance ?? length - (offsets[entry.offsetBase] ?? 0);
                laid = [entryHeader(packedOffsetDelta, entry.delta.length), offsetDistance(distance), deflated(entry.delta)];
                break;
            }
        }
        for(const piece of laid) {
            pieces.push(piece);
            length += piece.length;
        }
    }
    return { bytes: Buffer.concat(pieces), offsets: offsets };
}

function uint32(value: number): Buffer {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(value);
    return bytes;
}

function uint64(value: number): Buffer {
    const bytes = Buffer.alloc(8);
    bytes.writeBigUInt64BE(BigInt(value));
    return bytes;
}

function sha1(bytes: Uint8Array): Buffer {
    return NodeCrypto.createHash('sha1').update(bytes).digest();
}

// Lays a pack of entries and its version 2 index in a git directory's store, answering the index's path.
// largeOffsets puts every offset in the index's table of large offsets, as git does for one past two gigabytes, so
// that path is read too.
export function writePack(gitDirectory: string, entries: ReadonlyArray<PackEntry>, largeOffsets: boolean): string {
    const laid = packEntries(entries);
    const packHash = sha1(laid.bytes);
    const pack = Buffer.concat([laid.bytes, packHash]);

    const order = entries.map((_entry, index) => index).sort((first, second) => compareNames(entries[first]?.name ?? '', entries[second]?.name ?? ''));
    const names = order.map((position) => Buffer.from(entries[position]?.name ?? '', 'hex'));
    const pieces: Buffer[] = [Buffer.from([0xff, 0x74, 0x4f, 0x63]), uint32(2)];
    for(let byteValue = 0; byteValue < 256; byteValue++) {
        pieces.push(uint32(names.filter((name) => (name[0] ?? 0) <= byteValue).length));
    }
    pieces.push(...names);
    // The checksums of each entry's bytes are read by no reader here, and git checks them only when it copies.
    pieces.push(...order.map(() => uint32(0)));
    const large: Buffer[] = [];
    order.forEach(function (position, place) {
        const offset = laid.offsets[position] ?? 0;
        if(largeOffsets) {
            pieces.push(uint32(0x80000000 + place));
            large.push(uint64(offset));
            return;
        }
        pieces.push(uint32(offset));
    });
    pieces.push(...large, packHash);
    const withoutHash = Buffer.concat(pieces);
    const index = Buffer.concat([withoutHash, sha1(withoutHash)]);

    const directory = NodePath.join(gitDirectory, 'objects', 'pack');
    NodeFileSystem.mkdirSync(directory, { recursive: true });
    const stem = NodePath.join(directory, 'pack-' + packHash.toString('hex'));
    NodeFileSystem.writeFileSync(stem + '.pack', pack);
    NodeFileSystem.writeFileSync(stem + '.idx', index);
    return stem + '.idx';
}

// Orders names as their bytes do, which for lowercase hex is their text's order.
function compareNames(first: string, second: string): number {
    return first < second ? -1 : first > second ? 1 : 0;
}

// A checkout at root whose .git holds HEAD at head, when head is given, and an objects directory a test lays commits
// in, answering the git directory.
export function layCheckout(root: string, head?: string): string {
    const gitDirectory = NodePath.join(root, '.git');
    NodeFileSystem.mkdirSync(NodePath.join(gitDirectory, 'objects'), { recursive: true });
    if(head !== undefined) {
        NodeFileSystem.writeFileSync(NodePath.join(gitDirectory, 'HEAD'), head + '\n');
    }
    return gitDirectory;
}
