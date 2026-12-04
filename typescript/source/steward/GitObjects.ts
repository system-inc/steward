// Reads a commit's first parent from git's own object files, loose or packed, with no git on the machine.

import { Buffer } from 'node:buffer';
import * as NodeCrypto from 'node:crypto';
import * as NodeFileSystem from 'node:fs';
import * as NodePath from 'node:path';
import * as NodeZlib from 'node:zlib';

import { isLowercaseHex } from '../record/Shape.ts';
import { commonDirectoryOf } from './Checkout.ts';
import { causeOf, isMissing } from './Context.ts';
import { messageOf } from './Outcomes.ts';

// How many deltas a read follows to reach an object's whole content. Git writes no chain deeper than 4095,
// pack.depth's ceiling, and a chain that loops, such as a reference delta whose base is itself, would otherwise hold
// the read forever.
const deltaChainDeepest = 4095;

// The most bytes an object's content and each delta's may take, so a history naming a huge object can't take the
// steward's memory. A commit, and any object git keeps a commit as a delta of, is far smaller.
const objectBytesMost = 64 * 1024 * 1024;

// The four bytes that open a pack index of version 2 or later, which version 1 never does.
const packIndexMagic = Buffer.from([0xff, 0x74, 0x4f, 0x63]);

// A version 2 pack index's magic, version and fan-out table: what comes before its names.
const packIndexHeaderBytes = 8 + 256 * 4;

// The most bytes a pack entry's type, size and base take before its deflated content: a size of nine bytes at most
// and a base's name of twenty, or a distance shorter than that.
const entryLeadBytesMost = 64;

// What an object holds, as git's own types say it.
type ObjectKind = 'Commit' | 'Tree' | 'Blob' | 'Tag';

// Every kind an object may be.
const objectKinds: ReadonlyArray<ObjectKind> = ['Commit', 'Tree', 'Blob', 'Tag'];

// Each kind as a loose object's header spells it, which is also what its name is hashed over.
const objectKindWords: Readonly<Record<ObjectKind, string>> = { Commit: 'commit', Tree: 'tree', Blob: 'blob', Tag: 'tag' };

// Each whole object's kind by the type number a pack entry carries. 6 and 7 are deltas, read apart, and 5 is held by
// no object.
const packedKinds: ReadonlyMap<number, ObjectKind> = new Map([
    [1, 'Commit'],
    [2, 'Tree'],
    [3, 'Blob'],
    [4, 'Tag'],
]);

// The type number of a pack entry that is a delta of a base at an earlier offset in the same pack.
const packedOffsetDelta = 6;

// The type number of a pack entry that is a delta of a base named by its object name, anywhere in the store.
const packedReferenceDelta = 7;

// Where an object's entry is read from: by its name, loose or in whichever pack holds it, or at an offset in one pack,
// as an offset delta names its base.
type ObjectPlace = { readonly type: 'Named'; readonly name: string } | PackedPlace;

interface PackedPlace {
    readonly type: 'Packed';
    readonly packPath: string;
    readonly offset: number;
}

// A whole object as the store keeps it: its kind and its content.
interface WholeEntry {
    readonly type: 'Whole';
    readonly kind: ObjectKind;
    readonly content: Buffer;
}

// One entry as the store keeps it: a whole object, or a delta of the object at its base.
type StoredEntry = WholeEntry | { readonly type: 'Delta'; readonly delta: Buffer; readonly base: ObjectPlace };

// Reads the commit named from the objects of the git directory, with no git on the machine, and answers its first
// parent, undefined for a commit with none. It throws for anything it can't read whole, never a guess: an object that
// isn't there, isn't a commit, or whose content isn't what its name says.
export function readFirstParent(gitDirectory: string, commit: string): string | undefined {
    const object = new ObjectStore(gitDirectory).read(commit);
    if(object.kind !== 'Commit') {
        throw new Error(commit + ' is a ' + objectKindWords[object.kind] + ', and a commit was asked for');
    }
    return firstParentOf(commit, object.content);
}

// Reads a commit's first parent from its content: the parents follow its tree, before any other header, and the
// first of them is the first parent.
function firstParentOf(commit: string, content: Buffer): string | undefined {
    const headerEnd = content.indexOf('\n\n');
    // Latin-1 keeps one character a byte, so no byte that isn't text can pass as a hex digit.
    const header = content.subarray(0, headerEnd < 0 ? content.length : headerEnd).toString('latin1');
    const lines = header.split('\n');
    const treeLine = lines[0] ?? '';
    if(!treeLine.startsWith('tree ') || !isLowercaseHex(treeLine.slice('tree '.length), 40)) {
        throw new Error('the commit ' + commit + " doesn't start with its tree");
    }
    const parentLine = lines[1];
    if(parentLine === undefined || !parentLine.startsWith('parent ')) {
        return undefined;
    }
    const parent = parentLine.slice('parent '.length);
    if(!isLowercaseHex(parent, 40)) {
        throw new Error('the commit ' + commit + " names a parent that isn't 40 lowercase hex digits");
    }
    return parent;
}

// Reads objects from a git directory's store, loose or packed.
class ObjectStore {
    // The objects directory: a linked worktree's is its repository's, which commondir names.
    readonly directory: string;

    constructor(gitDirectory: string) {
        this.directory = NodePath.join(commonDirectoryOf(gitDirectory), 'objects');
    }

    // Reads an object by its name and holds its content to its name, so a store that answers another object's content
    // for a name fails closed. A delta's chain is followed one entry at a time, each file closed before the next is
    // opened, then the deltas are applied from the whole object up, so a deep or looping chain holds no file open and
    // stops at deltaChainDeepest.
    read(name: string): WholeEntry {
        if(!isLowercaseHex(name, 40)) {
            throw new Error(JSON.stringify(name) + " isn't an object's name, 40 lowercase hex digits");
        }
        const deltas: Buffer[] = [];
        let place: ObjectPlace = { type: 'Named', name: name };
        let whole: WholeEntry;
        for(;;) {
            if(deltas.length > deltaChainDeepest) {
                throw new Error('the object ' + name + " can't be read: its chain of deltas is deeper than " + String(deltaChainDeepest));
            }
            let entry: StoredEntry;
            try {
                entry = this.readPlace(place);
            }
            catch(error) {
                let message = messageOf(error);
                if(deltas.length > 0 && place.type === 'Named') {
                    message = 'the base ' + place.name + ' of a delta: ' + message;
                }
                throw new Error('the object ' + name + " can't be read: " + message, { cause: error });
            }
            if(entry.type === 'Whole') {
                whole = entry;
                break;
            }
            deltas.push(entry.delta);
            place = entry.base;
        }
        let content = whole.content;
        for(const delta of deltas.toReversed()) {
            content = explained('the object ' + name + " can't be read: a delta of its chain", () => applyDelta(content, delta));
        }
        const hashed = objectName(whole.kind, content);
        if(hashed !== name) {
            throw new Error('the object ' + name + ' holds content whose name is ' + hashed);
        }
        return { type: 'Whole', kind: whole.kind, content: content };
    }

    // Reads the one entry at place: a loose object or a pack entry by its name, or a pack entry by its offset.
    readPlace(place: ObjectPlace): StoredEntry {
        let packed: PackedPlace;
        if(place.type === 'Named') {
            const loose = this.readLoose(place.name);
            if(loose !== undefined) {
                return loose;
            }
            packed = this.findPacked(place.name);
        }
        else {
            packed = place;
        }
        return explained('the pack ' + NodePath.basename(packed.packPath), () => readPackEntry(packed.packPath, packed.offset));
    }

    // Reads a loose object: its kind, its size and its content, after a zero byte, deflated together in a file named
    // by its name. A name with no file answers undefined, so the packs are read next.
    readLoose(name: string): WholeEntry | undefined {
        let descriptor: number;
        try {
            descriptor = NodeFileSystem.openSync(NodePath.join(this.directory, name.slice(0, 2), name.slice(2)), 'r');
        }
        catch(error) {
            if(isMissing(error)) {
                return undefined;
            }
            // The path is the machine's, and the object's name says which file it was.
            throw new Error(causeOf(error), { cause: error });
        }
        let inflated: Buffer;
        try {
            inflated = explained('its loose file', () => inflateAt(descriptor, 0, objectBytesMost + 64));
        }
        finally {
            NodeFileSystem.closeSync(descriptor);
        }
        const zero = inflated.indexOf(0);
        const header = inflated.subarray(0, zero < 0 ? inflated.length : zero).toString('latin1');
        const content = inflated.subarray(zero + 1);
        const space = header.indexOf(' ');
        const word = header.slice(0, space);
        const sizeText = header.slice(space + 1);
        if(zero < 0 || space < 0 || !/^[0-9]+$/u.test(sizeText)) {
            throw new Error("its loose file doesn't open with a kind and a size");
        }
        const kind = kindOfWord(word);
        if(kind === undefined) {
            throw new Error('its loose file names the kind ' + JSON.stringify(word) + ', which no object has');
        }
        const size = Number(sizeText);
        if(size !== content.length) {
            throw new Error('its loose file says ' + sizeText + ' bytes and holds ' + String(content.length));
        }
        return { type: 'Whole', kind: kind, content: content };
    }

    // Finds the pack that holds an object, through the pack indexes of the store, and its offset there.
    findPacked(name: string): PackedPlace {
        const packDirectory = NodePath.join(this.directory, 'pack');
        let files: string[];
        try {
            files = NodeFileSystem.readdirSync(packDirectory);
        }
        catch {
            // A store with no pack directory, or one that can't be listed, holds no pack to read, as git's own glob
            // of the indexes answers.
            files = [];
        }
        const indexes = files.filter((file) => file.startsWith('pack-') && file.endsWith('.idx')).sort();
        const raw = Buffer.from(name, 'hex');
        for(const index of indexes) {
            const indexPath = NodePath.join(packDirectory, index);
            const offset = explained('the pack index ' + index, () => findInPackIndex(indexPath, raw));
            if(offset !== undefined) {
                return { type: 'Packed', packPath: indexPath.slice(0, -'.idx'.length) + '.pack', offset: offset };
            }
        }
        throw new Error('no loose object and no pack holds it');
    }
}

// Runs read and answers what it answers, or throws what it threw with context said before its message, as each layer
// of a read names where it was.
function explained<Value>(context: string, read: () => Value): Value {
    try {
        return read();
    }
    catch(error) {
        throw new Error(context + ': ' + messageOf(error), { cause: error });
    }
}

// The kind a loose object's header spells, or undefined for a word no kind has.
function kindOfWord(word: string): ObjectKind | undefined {
    return objectKinds.find((kind) => objectKindWords[kind] === word);
}

// The name git gives an object: the sha1 of its kind, its size and its content.
function objectName(kind: ObjectKind, content: Uint8Array): string {
    const hash = NodeCrypto.createHash('sha1');
    hash.update(objectKindWords[kind] + ' ' + String(content.length) + '\0');
    hash.update(content);
    return hash.digest('hex');
}

// Opens a file to read, throwing its cause without its path, which is the machine's own.
function openToRead(path: string): number {
    try {
        return NodeFileSystem.openSync(path, 'r');
    }
    catch(error) {
        throw new Error(causeOf(error), { cause: error });
    }
}

// Reads length bytes of an open file at position, throwing when the file ends first.
function readAt(descriptor: number, length: number, position: number): Buffer {
    const bytes = Buffer.alloc(length);
    let filled = 0;
    while(filled < length) {
        const read = NodeFileSystem.readSync(descriptor, bytes, filled, length - filled, position + filled);
        if(read === 0) {
            throw new Error('the file ends ' + String(length - filled) + ' bytes early');
        }
        filled += read;
    }
    return bytes;
}

// Finds an object's offset in its pack through a version 2 pack index: a fan-out table of how many names start at or
// below each first byte, the names sorted, their checksums, then each offset in four bytes, or, with the top bit set,
// the place of its eight bytes in a table of large offsets. It reads only the bytes it needs, and answers undefined
// when the index doesn't hold the name.
function findInPackIndex(indexPath: string, name: Buffer): number | undefined {
    const descriptor = openToRead(indexPath);
    try {
        const header = explained("its header can't be read", () => readAt(descriptor, packIndexHeaderBytes, 0));
        if(!header.subarray(0, 4).equals(packIndexMagic) || header.readUInt32BE(4) !== 2) {
            throw new Error("it isn't a pack index of version 2");
        }
        const fanOut = (index: number): number => header.readUInt32BE(8 + index * 4);
        const count = fanOut(255);
        const firstByte = name[0] ?? 0;
        let low = firstByte > 0 ? fanOut(firstByte - 1) : 0;
        let high = fanOut(firstByte);
        if(low > high || high > count) {
            throw new Error("its fan-out table doesn't count up");
        }
        while(low < high) {
            const middle = low + Math.floor((high - low) / 2);
            const entry = explained("a name can't be read", () => readAt(descriptor, 20, packIndexHeaderBytes + middle * 20));
            const comparison = Buffer.compare(entry, name);
            if(comparison === 0) {
                return readPackOffset(descriptor, count, middle);
            }
            if(comparison < 0) {
                low = middle + 1;
            }
            else {
                high = middle;
            }
        }
        return undefined;
    }
    finally {
        NodeFileSystem.closeSync(descriptor);
    }
}

// Reads the offset of the index's entry at position, among count entries.
function readPackOffset(descriptor: number, count: number, position: number): number {
    // After the header come count names of 20 bytes and count checksums of 4, then the offsets.
    const small = explained("an offset can't be read", () => readAt(descriptor, 4, packIndexHeaderBytes + count * 24 + position * 4)).readUInt32BE(0);
    if(small < 0x80000000) {
        return small;
    }
    const large = explained("a large offset can't be read", () => readAt(descriptor, 8, packIndexHeaderBytes + count * 28 + (small - 0x80000000) * 8)).readBigUInt64BE(0);
    // An offset past what a number holds whole is past the end of any file this machine can read, and is refused
    // here rather than read as a nearby offset.
    if(large > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error('the large offset ' + String(large) + ' is past the end of any pack');
    }
    return Number(large);
}

// The bytes of a pack entry before its deflated content, read one at a time from where it starts.
class EntryLead {
    readonly bytes: Buffer;
    position = 0;

    constructor(bytes: Buffer) {
        this.bytes = bytes;
    }

    // The next byte, or undefined when the pack ends first.
    readByte(): number | undefined {
        const next = this.bytes[this.position];
        if(next !== undefined) {
            this.position++;
        }
        return next;
    }

    // The next length bytes, or undefined when the pack ends first.
    readBytes(length: number): Buffer | undefined {
        if(this.position + length > this.bytes.length) {
            return undefined;
        }
        const read = this.bytes.subarray(this.position, this.position + length);
        this.position += length;
        return read;
    }
}

// Reads the entry at offset in a pack of version 2 or 3: its type and size, then its content deflated, or for a delta
// where its base is and the delta deflated.
function readPackEntry(packPath: string, offset: number): StoredEntry {
    const descriptor = openToRead(packPath);
    try {
        const packBytes = NodeFileSystem.fstatSync(descriptor).size;
        const header = explained("its header can't be read", () => readAt(descriptor, 12, 0));
        const version = header.readUInt32BE(4);
        if(header.subarray(0, 4).toString('latin1') !== 'PACK' || (version !== 2 && version !== 3)) {
            throw new Error("it isn't a pack of version 2 or 3");
        }
        if(offset < 12 || offset >= packBytes) {
            throw new Error('the offset ' + String(offset) + ' is outside its entries');
        }
        const lead = new EntryLead(readAt(descriptor, Math.min(entryLeadBytesMost, packBytes - offset), offset));
        let next = lead.readByte();
        if(next === undefined) {
            throw new Error('the entry at ' + String(offset) + " can't be read");
        }
        const typeNumber = (next >> 4) & 7;
        // Sizes are summed by multiplying rather than shifting, since a shift holds only 32 bits.
        let size = next & 0x0f;
        for(let shift = 4; (next & 0x80) !== 0; shift += 7) {
            if(shift > 57) {
                throw new Error('the entry at ' + String(offset) + ' says a size too long to hold');
            }
            next = lead.readByte();
            if(next === undefined) {
                throw new Error('the entry at ' + String(offset) + ' is cut off');
            }
            size += (next & 0x7f) * 2 ** shift;
        }
        if(size > objectBytesMost) {
            throw new Error('the entry at ' + String(offset) + ' says ' + String(size) + ' bytes, past the ' + String(objectBytesMost) + ' an object may take');
        }
        let base: ObjectPlace | undefined;
        let kind: ObjectKind | undefined;
        if(typeNumber === packedOffsetDelta) {
            const distance = explained('the delta at ' + String(offset), () => readOffsetDistance(lead));
            // A distance of zero would name the delta itself, and one past the start names no entry.
            if(distance === 0 || distance > offset) {
                throw new Error('the delta at ' + String(offset) + ' names its base ' + String(distance) + ' bytes back, which is no earlier entry');
            }
            base = { type: 'Packed', packPath: packPath, offset: offset - distance };
        }
        else if(typeNumber === packedReferenceDelta) {
            const baseName = lead.readBytes(20);
            if(baseName === undefined) {
                throw new Error('the delta at ' + String(offset) + " is cut off before its base's name");
            }
            base = { type: 'Named', name: baseName.toString('hex') };
        }
        else {
            kind = packedKinds.get(typeNumber);
            if(kind === undefined) {
                throw new Error('the entry at ' + String(offset) + ' has the type ' + String(typeNumber) + ', which no entry has');
            }
        }
        const content = explained('the entry at ' + String(offset), () => inflateExactly(descriptor, offset + lead.position, size));
        if(kind !== undefined) {
            return { type: 'Whole', kind: kind, content: content };
        }
        if(base === undefined) {
            // Every type number either names a kind or names a base above, so this is never reached.
            throw new Error('the entry at ' + String(offset) + ' is neither whole nor a delta');
        }
        return { type: 'Delta', delta: content, base: base };
    }
    finally {
        NodeFileSystem.closeSync(descriptor);
    }
}

// Reads how far back an offset delta's base starts: seven bits a byte, most significant first, each byte after the
// first adding one before it shifts, so no distance has two spellings.
function readOffsetDistance(lead: EntryLead): number {
    let next = lead.readByte();
    if(next === undefined) {
        throw new Error("its base's distance is cut off");
    }
    let distance = next & 0x7f;
    while((next & 0x80) !== 0) {
        if(distance >= 2 ** 56) {
            throw new Error("its base's distance is too long to hold");
        }
        next = lead.readByte();
        if(next === undefined) {
            throw new Error("its base's distance is cut off");
        }
        distance = (distance + 1) * 128 + (next & 0x7f);
    }
    return distance;
}

// Whether bytes open with a zlib header naming deflate, a window zlib allows and no preset dictionary, which git
// never writes, so a file that isn't deflated at all says so rather than failing somewhere inside the stream.
function isZlibHeader(bytes: Buffer): boolean {
    const method = bytes[0];
    const flags = bytes[1];
    if(method === undefined || flags === undefined) {
        return false;
    }
    return (method & 0x0f) === 8 && method >> 4 <= 7 && (method * 256 + flags) % 31 === 0 && (flags & 0x20) === 0;
}

// The most deflated bytes read for a stream that may inflate to most bytes. Deflate grows content it can't shrink by
// a fraction of a percent, so a stream twice that long is none a deflater wrote, and the bound keeps a pack entry's
// read from taking the rest of a pack into memory.
function deflatedBytesMost(most: number): number {
    return most * 2 + 1024;
}

// Inflates the zlib stream that starts at start in an open file whole, at most most bytes of it, to its end, where
// zlib checks its checksum. Bytes after the stream's end are not read as part of it, as a pack's next entry follows.
function inflateAt(descriptor: number, start: number, most: number): Buffer {
    const available = NodeFileSystem.fstatSync(descriptor).size - start;
    const window = Math.min(available, deflatedBytesMost(most));
    const deflated = readAt(descriptor, Math.max(window, 0), start);
    if(!isZlibHeader(deflated)) {
        throw new Error("it isn't deflated: it doesn't open with a zlib header");
    }
    let content: Buffer;
    try {
        // Node takes no bound below one byte, and a stream past most is refused below either way.
        content = NodeZlib.inflateSync(deflated, { maxOutputLength: Math.max(most, 1) });
    }
    catch(error) {
        const code = error instanceof Error && 'code' in error ? error.code : undefined;
        if(code === 'ERR_BUFFER_TOO_LARGE') {
            throw new Error('it inflates past the ' + String(most) + ' bytes it may take', { cause: error });
        }
        if(code === 'Z_BUF_ERROR' && window < available) {
            throw new Error("it doesn't inflate within the " + String(window) + ' deflated bytes it may take', { cause: error });
        }
        throw new Error("it doesn't inflate: " + messageOf(error), { cause: error });
    }
    if(content.length > most) {
        throw new Error('it inflates past the ' + String(most) + ' bytes it may take');
    }
    return content;
}

// Inflates what a pack entry says is size bytes, and holds it to that size.
function inflateExactly(descriptor: number, start: number, size: number): Buffer {
    const content = inflateAt(descriptor, start, size);
    if(content.length !== size) {
        throw new Error('it says ' + String(size) + ' bytes and inflates to ' + String(content.length));
    }
    return content;
}

// Builds an object from its base and a delta: the base's size and the result's, then instructions that either copy a
// run of the base or insert bytes the delta holds.
function applyDelta(base: Buffer, delta: Buffer): Buffer {
    let position = 0;
    const readSize = (): number => {
        let size = 0;
        for(let shift = 0; ; shift += 7) {
            const next = delta[position];
            if(next === undefined || shift > 57) {
                throw new Error('its sizes are cut off');
            }
            position++;
            size += (next & 0x7f) * 2 ** shift;
            if((next & 0x80) === 0) {
                return size;
            }
        }
    };
    const baseSize = readSize();
    const resultSize = readSize();
    if(baseSize !== base.length) {
        throw new Error('it is of a base of ' + String(baseSize) + ' bytes, and its base holds ' + String(base.length));
    }
    if(resultSize > objectBytesMost) {
        throw new Error('it builds ' + String(resultSize) + ' bytes, past the ' + String(objectBytesMost) + ' an object may take');
    }
    const result = Buffer.alloc(resultSize);
    let built = 0;
    for(let instruction = delta[position]; instruction !== undefined; instruction = delta[position]) {
        position++;
        if((instruction & 0x80) !== 0) {
            // The low four bits say which bytes of the copy's offset follow, the next three which of its size.
            let copyOffset = 0;
            let copySize = 0;
            for(let bit = 0; bit < 7; bit++) {
                if((instruction & (1 << bit)) === 0) {
                    continue;
                }
                const next = delta[position];
                if(next === undefined) {
                    throw new Error('a copy is cut off');
                }
                if(bit < 4) {
                    copyOffset += next * 2 ** (8 * bit);
                }
                else {
                    copySize += next * 2 ** (8 * (bit - 4));
                }
                position++;
            }
            if(copySize === 0) {
                copySize = 0x10000;
            }
            if(copyOffset + copySize > base.length) {
                throw new Error('a copy reaches past its base');
            }
            if(built + copySize > resultSize) {
                throw new Error('a copy builds past the size it says');
            }
            base.copy(result, built, copyOffset, copyOffset + copySize);
            built += copySize;
        }
        else if(instruction !== 0) {
            if(position + instruction > delta.length) {
                throw new Error('an insert is cut off');
            }
            if(built + instruction > resultSize) {
                throw new Error('an insert builds past the size it says');
            }
            delta.copy(result, built, position, position + instruction);
            built += instruction;
            position += instruction;
        }
        else {
            throw new Error('it holds the instruction zero, which git reserves');
        }
    }
    if(built !== resultSize) {
        throw new Error('it says ' + String(resultSize) + ' bytes and builds ' + String(built));
    }
    return result;
}
