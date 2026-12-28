/**
 * Zero-dependency Protocol Buffers wire decoder (and encoder for tests)
 * implementing the subset of official `scip.proto` needed for code navigation:
 *
 * - Index:       documents = 2
 * - Document:    relative_path = 1, occurrences = 2, symbols = 3, language = 4
 * - Occurrence:  range = 1 (repeated int32), symbol = 2, symbol_roles = 3
 * - SymbolInfo:  symbol = 1, documentation = 3, display_name = 5
 */

export const SCIP_ROLE_DEFINITION = 0x1;
export const SCIP_ROLE_IMPORT = 0x2;
export const SCIP_ROLE_WRITE_ACCESS = 0x4;
export const SCIP_ROLE_READ_ACCESS = 0x8;

export interface ScipOccurrence {
  /** 1-based start line */
  line: number;
  /** 0-based start column */
  col: number;
  symbol: string;
  symbolRoles: number;
}

export interface ScipSymbolInfo {
  symbol: string;
  displayName?: string;
  documentation: string[];
}

export interface ScipDocument {
  relativePath: string;
  language?: string;
  occurrences: ScipOccurrence[];
  symbols: ScipSymbolInfo[];
}

export interface ScipIndex {
  documents: ScipDocument[];
}

class ProtoReader {
  private pos = 0;

  constructor(private readonly buf: Uint8Array) {}

  get eof(): boolean {
    return this.pos >= this.buf.length;
  }

  readVarint(): number {
    let result = 0;
    let shift = 0;
    while (this.pos < this.buf.length) {
      const byte = this.buf[this.pos++];
      // Handle 32/53-bit positive integers safely in JS
      result += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7;
      if (shift > 56) throw new Error("Invalid protobuf varint");
    }
    throw new Error("Truncated protobuf varint");
  }

  readTag(): { fieldNumber: number; wireType: number } {
    const tag = this.readVarint();
    return { fieldNumber: tag >>> 3, wireType: tag & 0x7 };
  }

  readBytes(): Uint8Array {
    const len = this.readVarint();
    const end = this.pos + len;
    if (end > this.buf.length) throw new Error("Truncated protobuf length-delimited field");
    const slice = this.buf.subarray(this.pos, end);
    this.pos = end;
    return slice;
  }

  readString(): string {
    return Buffer.from(this.readBytes()).toString("utf8");
  }

  skipField(wireType: number): void {
    switch (wireType) {
      case 0: // varint
        this.readVarint();
        break;
      case 1: // 64-bit
        if (this.pos + 8 > this.buf.length) throw new Error("Truncated protobuf 64-bit field");
        this.pos += 8;
        break;
      case 2: // length-delimited
        this.readBytes();
        break;
      case 5: // 32-bit
        if (this.pos + 4 > this.buf.length) throw new Error("Truncated protobuf 32-bit field");
        this.pos += 4;
        break;
      default:
        throw new Error(`Unsupported protobuf wire type: ${wireType}`);
    }
  }
}

function decodeOccurrence(buf: Uint8Array): ScipOccurrence | null {
  const reader = new ProtoReader(buf);
  const range: number[] = [];
  let symbol = "";
  let symbolRoles = 0;

  while (!reader.eof) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1) {
      if (wireType === 2) {
        // Packed repeated int32
        const packed = new ProtoReader(reader.readBytes());
        while (!packed.eof) {
          range.push(packed.readVarint());
        }
      } else if (wireType === 0) {
        // Unpacked repeated int32
        range.push(reader.readVarint());
      } else {
        reader.skipField(wireType);
      }
    } else if (fieldNumber === 2 && wireType === 2) {
      symbol = reader.readString();
    } else if (fieldNumber === 3 && wireType === 0) {
      symbolRoles = reader.readVarint();
    } else {
      reader.skipField(wireType);
    }
  }

  if (!symbol || range.length < 2) return null;
  return {
    line: range[0] + 1, // SCIP lines are 0-based
    col: range[1],
    symbol,
    symbolRoles,
  };
}

function decodeSymbolInfo(buf: Uint8Array): ScipSymbolInfo | null {
  const reader = new ProtoReader(buf);
  let symbol = "";
  let displayName: string | undefined;
  const documentation: string[] = [];

  while (!reader.eof) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1 && wireType === 2) {
      symbol = reader.readString();
    } else if (fieldNumber === 3 && wireType === 2) {
      documentation.push(reader.readString());
    } else if (fieldNumber === 5 && wireType === 2) {
      displayName = reader.readString();
    } else {
      reader.skipField(wireType);
    }
  }

  if (!symbol) return null;
  return { symbol, displayName, documentation };
}

function decodeDocument(buf: Uint8Array): ScipDocument {
  const reader = new ProtoReader(buf);
  let relativePath = "";
  let language: string | undefined;
  const occurrences: ScipOccurrence[] = [];
  const symbols: ScipSymbolInfo[] = [];

  while (!reader.eof) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1 && wireType === 2) {
      relativePath = reader.readString();
    } else if (fieldNumber === 2 && wireType === 2) {
      const occ = decodeOccurrence(reader.readBytes());
      if (occ) occurrences.push(occ);
    } else if (fieldNumber === 3 && wireType === 2) {
      const sym = decodeSymbolInfo(reader.readBytes());
      if (sym) symbols.push(sym);
    } else if (fieldNumber === 4 && wireType === 2) {
      language = reader.readString();
    } else {
      reader.skipField(wireType);
    }
  }

  return {
    relativePath: relativePath.replace(/\\/g, "/").replace(/^\/+/, ""),
    language,
    occurrences,
    symbols,
  };
}

export function decodeScipBinary(buffer: Uint8Array): ScipIndex {
  const reader = new ProtoReader(buffer);
  const documents: ScipDocument[] = [];

  while (!reader.eof) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 2 && wireType === 2) {
      const doc = decodeDocument(reader.readBytes());
      if (doc.relativePath) documents.push(doc);
    } else {
      reader.skipField(wireType);
    }
  }

  return { documents };
}

/**
 * Extracts searchable human names from a SCIP symbol string.
 * Examples:
 * - "scip-java maven com.acme:order 1.0 com/acme/order/OrderService#createOrder()."
 *   -> ["OrderService#createOrder", "OrderService.createOrder", "createOrder", "OrderService"]
 * - "cxx . . $ gateway/EdgeProxy#forwardRequest(int)."
 *   -> ["EdgeProxy#forwardRequest", "EdgeProxy::forwardRequest", "forwardRequest", "EdgeProxy"]
 */
export function extractScipSymbolTerms(symbol: string, displayName?: string): string[] {
  const terms = new Set<string>();
  if (displayName) terms.add(displayName);

  // Skip local symbols like "local 12"
  if (symbol.startsWith("local ")) {
    return [...terms];
  }

  // Descriptor part is typically the 5th space-separated segment in SCIP
  const parts = symbol.split(" ");
  const descriptor = parts.length >= 5 ? parts.slice(4).join(" ") : symbol;

  // Strip trailing SCIP descriptor suffixes (# . () [] ! :)
  const segments = descriptor
    .split(/[/#]/)
    .map((s) =>
      s
        .replace(/\(.*$/, "")
        .replace(/\[.*$/, "")
        .replace(/[.#!:]+$/g, "")
        .trim()
    )
    .filter(Boolean);

  if (segments.length > 0) {
    const last = segments[segments.length - 1];
    terms.add(last);
    if (segments.length >= 2) {
      const parent = segments[segments.length - 2];
      terms.add(`${parent}.${last}`);
      terms.add(`${parent}::${last}`);
      terms.add(`${parent}#${last}`);
    }
  }

  return [...terms];
}

// --- Lightweight encoder (used by tests & tooling to create valid .scip binary buffers) ---

function encodeVarint(value: number): number[] {
  const out: number[] = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return out;
}

function encodeLengthDelimited(fieldNumber: number, payload: Uint8Array): Uint8Array {
  const tag = encodeVarint((fieldNumber << 3) | 2);
  const len = encodeVarint(payload.length);
  return Buffer.concat([Buffer.from(tag), Buffer.from(len), payload]);
}

function encodeString(fieldNumber: number, value: string): Uint8Array {
  return encodeLengthDelimited(fieldNumber, Buffer.from(value, "utf8"));
}

function encodeVarintField(fieldNumber: number, value: number): Uint8Array {
  return Buffer.from([...encodeVarint((fieldNumber << 3) | 0), ...encodeVarint(value)]);
}

export function encodeScipBinary(index: ScipIndex): Uint8Array {
  const docChunks: Uint8Array[] = [];

  for (const doc of index.documents) {
    const parts: Uint8Array[] = [encodeString(1, doc.relativePath)];
    if (doc.language) parts.push(encodeString(4, doc.language));

    for (const occ of doc.occurrences) {
      const packedRange = Buffer.from([
        ...encodeVarint(Math.max(0, occ.line - 1)),
        ...encodeVarint(occ.col),
        ...encodeVarint(occ.col + 1),
      ]);
      const occPayload = Buffer.concat([
        encodeLengthDelimited(1, packedRange),
        encodeString(2, occ.symbol),
        ...(occ.symbolRoles ? [encodeVarintField(3, occ.symbolRoles)] : []),
      ]);
      parts.push(encodeLengthDelimited(2, occPayload));
    }

    for (const sym of doc.symbols) {
      const symParts: Uint8Array[] = [encodeString(1, sym.symbol)];
      for (const d of sym.documentation) symParts.push(encodeString(3, d));
      if (sym.displayName) symParts.push(encodeString(5, sym.displayName));
      parts.push(encodeLengthDelimited(3, Buffer.concat(symParts)));
    }

    docChunks.push(encodeLengthDelimited(2, Buffer.concat(parts)));
  }

  return Buffer.concat(docChunks);
}
