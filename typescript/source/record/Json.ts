// JSON.parse replaces nothing but lets a duplicate key win silently, forgets nothing a reader can see of a
// number's literal, and answers a value no type describes. The contract reads a duplicate key, invalid UTF-8 and
// a lone surrogate as NotJson, needs the order of an object's keys to name the first unknown field, and needs a
// number's literal to tell a count's 3 from 3.0. So the record is parsed with this strict parser, into this tree.

// One parsed JSON value. start and end are its span in the parsed text, so a Baseline keeps its value as received.
export type JsonNode = JsonNull | JsonBoolean | JsonNumber | JsonString | JsonArray | JsonObject;

export interface JsonNull {
    readonly kind: 'Null';
    start: number;
    end: number;
}

export interface JsonBoolean {
    readonly kind: 'Boolean';
    readonly value: boolean;
    start: number;
    end: number;
}

// A number keeps its literal text, so a count can tell 3 from 3.0.
export interface JsonNumber {
    readonly kind: 'Number';
    readonly literal: string;
    start: number;
    end: number;
}

export interface JsonString {
    readonly kind: 'String';
    readonly value: string;
    start: number;
    end: number;
}

export interface JsonArray {
    readonly kind: 'Array';
    readonly items: JsonNode[];
    start: number;
    end: number;
}

export interface JsonObject {
    readonly kind: 'Object';
    // In the order the text holds them.
    readonly members: JsonMember[];
    // Finds a member by key, and while parsing catches a duplicate key.
    readonly memberIndexes: Map<string, number>;
    start: number;
    end: number;
}

export interface JsonMember {
    readonly key: string;
    readonly value: JsonNode;
}

// The member under key, or undefined when the object has none.
export function memberOf(object: JsonObject, key: string): JsonNode | undefined {
    const index = object.memberIndexes.get(key);
    if(index === undefined) {
        return undefined;
    }
    return object.members[index]?.value;
}

// A number's value as a 64-bit float: infinite when the literal is past what one holds.
export function numberValue(node: JsonNumber): number {
    return Number(node.literal);
}

// Whether a number's value is held finite by a 64-bit float.
export function isFiniteNumber(node: JsonNumber): boolean {
    return Number.isFinite(numberValue(node));
}

// Whether a number is written with no fraction and no exponent, as a count is.
export function isIntegerLiteral(node: JsonNumber): boolean {
    return !/[.eE]/u.test(node.literal);
}

const strictDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// Text decoded from UTF-8, or undefined when the bytes aren't valid UTF-8. A byte order mark is kept as a
// character, never dropped, so text that starts with one is never read as text that doesn't.
export function decodeUtf8Strictly(bytes: Uint8Array): string | undefined {
    try {
        return strictDecoder.decode(bytes);
    }
    catch {
        return undefined;
    }
}

const encoder = new TextEncoder();

// Text as UTF-8 bytes.
export function encodeUtf8(text: string): Uint8Array {
    return encoder.encode(text);
}

// Parses bytes as exactly one JSON object, strictly: valid UTF-8, no lone surrogate, no duplicate key, nothing
// but whitespace around it. Answers undefined for anything else, with the text it decoded beside the object.
export function parseJsonObjectBytes(bytes: Uint8Array): { readonly object: JsonObject; readonly text: string } | undefined {
    const text = decodeUtf8Strictly(bytes);
    if(text === undefined) {
        return undefined;
    }
    const root = parseJson(text);
    if(root === undefined || root.kind !== 'Object') {
        return undefined;
    }
    return { object: root, text: text };
}

// Parses text as exactly one JSON value of any kind, strictly, as parseJsonObjectBytes does.
export function parseJson(text: string): JsonNode | undefined {
    const parser = new JsonParser(text);
    const root = parser.parse();
    if(root === undefined) {
        return undefined;
    }
    parser.skipSpace();
    if(parser.position !== text.length) {
        return undefined;
    }
    return root;
}

// A container still open while parsing, with the key its next value goes under.
interface OpenContainer {
    readonly node: JsonArray | JsonObject;
    pendingKey: string;
}

class JsonParser {
    readonly text: string;
    position: number;

    constructor(text: string) {
        this.text = text;
        this.position = 0;
    }

    skipSpace(): void {
        while(this.position < this.text.length) {
            const character = this.text.charCodeAt(this.position);
            // Space, tab, line feed and carriage return are JSON's whitespace, and nothing else is.
            if(character !== 0x20 && character !== 0x09 && character !== 0x0a && character !== 0x0d) {
                return;
            }
            this.position++;
        }
    }

    // Reads one value with an explicit stack of open containers rather than recursion, since a record arrives from
    // code under judgment and its nesting has no bound but its length.
    parse(): JsonNode | undefined {
        const stack: OpenContainer[] = [];
        for(;;) {
            this.skipSpace();
            if(this.position >= this.text.length) {
                return undefined;
            }
            const start = this.position;
            const character = this.text[this.position];
            let completed: JsonNode;
            if(character === '{') {
                this.position++;
                const container: JsonObject = { kind: 'Object', members: [], memberIndexes: new Map(), start: start, end: 0 };
                this.skipSpace();
                if(this.peek('}')) {
                    this.position++;
                    container.end = this.position;
                    completed = container;
                }
                else {
                    const open: OpenContainer = { node: container, pendingKey: '' };
                    if(!this.readKey(open)) {
                        return undefined;
                    }
                    stack.push(open);
                    continue;
                }
            }
            else if(character === '[') {
                this.position++;
                const container: JsonArray = { kind: 'Array', items: [], start: start, end: 0 };
                this.skipSpace();
                if(this.peek(']')) {
                    this.position++;
                    container.end = this.position;
                    completed = container;
                }
                else {
                    stack.push({ node: container, pendingKey: '' });
                    continue;
                }
            }
            else if(character === '"') {
                const value = this.readString();
                if(value === undefined) {
                    return undefined;
                }
                completed = { kind: 'String', value: value, start: start, end: this.position };
            }
            else if(character === '-' || (character !== undefined && character >= '0' && character <= '9')) {
                if(!this.readNumber()) {
                    return undefined;
                }
                completed = { kind: 'Number', literal: this.text.slice(start, this.position), start: start, end: this.position };
            }
            else if(character === 't') {
                if(!this.readLiteral('true')) {
                    return undefined;
                }
                completed = { kind: 'Boolean', value: true, start: start, end: this.position };
            }
            else if(character === 'f') {
                if(!this.readLiteral('false')) {
                    return undefined;
                }
                completed = { kind: 'Boolean', value: false, start: start, end: this.position };
            }
            else if(character === 'n') {
                if(!this.readLiteral('null')) {
                    return undefined;
                }
                completed = { kind: 'Null', start: start, end: this.position };
            }
            else {
                return undefined;
            }

            // Attach the completed value to its container, and close every container that ends here.
            for(;;) {
                const parent = stack[stack.length - 1];
                if(parent === undefined) {
                    return completed;
                }
                if(parent.node.kind === 'Object') {
                    parent.node.memberIndexes.set(parent.pendingKey, parent.node.members.length);
                    parent.node.members.push({ key: parent.pendingKey, value: completed });
                }
                else {
                    parent.node.items.push(completed);
                }
                this.skipSpace();
                if(this.position >= this.text.length) {
                    return undefined;
                }
                if(this.peek(',')) {
                    this.position++;
                    if(parent.node.kind === 'Object' && !this.readKey(parent)) {
                        return undefined;
                    }
                    break;
                }
                const closing = parent.node.kind === 'Object' ? '}' : ']';
                if(!this.peek(closing)) {
                    return undefined;
                }
                this.position++;
                parent.node.end = this.position;
                stack.pop();
                completed = parent.node;
            }
        }
    }

    // Reads an object's key and its colon, refusing a key the object already holds.
    readKey(open: OpenContainer): boolean {
        this.skipSpace();
        if(!this.peek('"')) {
            return false;
        }
        const key = this.readString();
        if(key === undefined || open.node.kind !== 'Object' || open.node.memberIndexes.has(key)) {
            return false;
        }
        this.skipSpace();
        if(!this.peek(':')) {
            return false;
        }
        this.position++;
        open.pendingKey = key;
        return true;
    }

    readLiteral(literal: string): boolean {
        if(!this.text.startsWith(literal, this.position)) {
            return false;
        }
        this.position += literal.length;
        return true;
    }

    // Reads JSON's number grammar: -?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?
    readNumber(): boolean {
        if(this.peek('-')) {
            this.position++;
        }
        if(this.peek('0')) {
            this.position++;
        }
        else if(!this.readDigits()) {
            return false;
        }
        if(this.peek('.')) {
            this.position++;
            if(!this.readDigits()) {
                return false;
            }
        }
        if(this.peek('e') || this.peek('E')) {
            this.position++;
            if(this.peek('+') || this.peek('-')) {
                this.position++;
            }
            if(!this.readDigits()) {
                return false;
            }
        }
        return true;
    }

    readDigits(): boolean {
        const start = this.position;
        while(this.position < this.text.length) {
            const character = this.text.charCodeAt(this.position);
            if(character < 0x30 || character > 0x39) {
                break;
            }
            this.position++;
        }
        return this.position > start;
    }

    peek(character: string): boolean {
        return this.text[this.position] === character;
    }

    // Reads a string from its opening quote, decoding escapes and refusing a raw control character or a surrogate
    // that isn't half of a pair.
    readString(): string | undefined {
        this.position++;
        let decoded = '';
        let runStart = this.position;
        while(this.position < this.text.length) {
            const character = this.text.charCodeAt(this.position);
            if(character === 0x22) {
                decoded += this.text.slice(runStart, this.position);
                this.position++;
                return decoded;
            }
            if(character < 0x20) {
                return undefined;
            }
            if(character >= 0xd800 && character <= 0xdfff) {
                // Raw text holds a surrogate only as half of a pair, the high half first.
                const low = this.text.charCodeAt(this.position + 1);
                if(character > 0xdbff || !(low >= 0xdc00 && low <= 0xdfff)) {
                    return undefined;
                }
                this.position += 2;
                continue;
            }
            if(character !== 0x5c) {
                this.position++;
                continue;
            }
            decoded += this.text.slice(runStart, this.position);
            this.position++;
            const escape = this.text[this.position];
            switch(escape) {
                case '"':
                    decoded += '"';
                    break;
                case '\\':
                    decoded += '\\';
                    break;
                case '/':
                    decoded += '/';
                    break;
                case 'b':
                    decoded += '\b';
                    break;
                case 'f':
                    decoded += '\f';
                    break;
                case 'n':
                    decoded += '\n';
                    break;
                case 'r':
                    decoded += '\r';
                    break;
                case 't':
                    decoded += '\t';
                    break;
                case 'u': {
                    const unit = this.readHexadecimalUnit();
                    if(unit === undefined) {
                        return undefined;
                    }
                    if(unit >= 0xd800 && unit <= 0xdbff) {
                        // A high surrogate stands only as the first half of a pair.
                        if(this.text[this.position + 1] !== '\\' || this.text[this.position + 2] !== 'u') {
                            return undefined;
                        }
                        this.position += 2;
                        const low = this.readHexadecimalUnit();
                        if(low === undefined || low < 0xdc00 || low > 0xdfff) {
                            return undefined;
                        }
                        decoded += String.fromCharCode(unit, low);
                    }
                    else if(unit >= 0xdc00 && unit <= 0xdfff) {
                        return undefined;
                    }
                    else {
                        decoded += String.fromCharCode(unit);
                    }
                    break;
                }
                default:
                    return undefined;
            }
            this.position++;
            runStart = this.position;
        }
        return undefined;
    }

    // Reads the four hex digits after `\u`, leaving the position on the last of them.
    readHexadecimalUnit(): number | undefined {
        const digits = this.text.slice(this.position + 1, this.position + 5);
        if(!/^[0-9A-Fa-f]{4}$/u.test(digits)) {
            return undefined;
        }
        this.position += 4;
        return Number.parseInt(digits, 16);
    }
}
