/**
 * Zero-dependency Protocol Buffers wire decoder (and encoder for tests)
 * implementing the subset of official `scip.proto` needed for code navigation & L2 call graphs:
 *
 * - Index:       documents = 2
 * - Document:    relative_path = 1, occurrences = 2, symbols = 3, language = 4
 * - Occurrence:  range = 1 (repeated int32), symbol = 2, symbol_roles = 3, enclosing_range = 7 (repeated int32)
 * - SymbolInfo:  symbol = 1, documentation = 3, display_name = 5, kind = 7 (varint), enclosing_symbol = 8
 */

export const SCIP_ROLE_DEFINITION = 0x1;
export const SCIP_ROLE_IMPORT = 0x2;
export const SCIP_ROLE_WRITE_ACCESS = 0x4;
export const SCIP_ROLE_READ_ACCESS = 0x8;
export const SCIP_ROLE_FORWARD_DEFINITION = 0x40;

export interface ScipOccurrence {
  /** 1-based start line */
  line: number;
  /** 0-based start column */
  col: number;
  /** Optional 1-based end line from SCIP enclosing_range (function/method body span) */
  endLine?: number;
  symbol: string;
  symbolRoles: number;
}

export interface ScipSymbolInfo {
  symbol: string;
  displayName?: string;
  documentation: string[];
  /** Optional SCIP SymbolInformation.Kind enum integer */
  kind?: number;
  /** Optional SCIP enclosing_symbol */
  enclosingSymbol?: string;
}

export interface ScipParsedSymbolMeta {
  name: string;
  qualifiedName: string;
  container?: string;
  kind: "method" | "function" | "class" | "struct" | "interface" | "enum" | "namespace" | "macro" | "field";
  isCallable: boolean;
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
  const enclosingRange: number[] = [];
  let symbol = "";
  let symbolRoles = 0;

  while (!reader.eof) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1 || fieldNumber === 7) {
      const target = fieldNumber === 1 ? range : enclosingRange;
      if (wireType === 2) {
        // Packed repeated int32
        const packed = new ProtoReader(reader.readBytes());
        while (!packed.eof) {
          target.push(packed.readVarint());
        }
      } else if (wireType === 0) {
        // Unpacked repeated int32
        target.push(reader.readVarint());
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
  // SCIP range/enclosing_range is either [startLine, startCol, endCol] (3 ints)
  // or [startLine, startCol, endLine, endCol] (4 ints); lines are 0-based.
  let endLine: number | undefined;
  if (enclosingRange.length >= 4) {
    endLine = enclosingRange[2] + 1;
  } else if (enclosingRange.length === 3) {
    endLine = enclosingRange[0] + 1;
  } else if (range.length >= 4) {
    endLine = range[2] + 1;
  }

  return {
    line: range[0] + 1, // SCIP lines are 0-based
    col: range[1],
    endLine,
    symbol,
    symbolRoles,
  };
}

function decodeSymbolInfo(buf: Uint8Array): ScipSymbolInfo | null {
  const reader = new ProtoReader(buf);
  let symbol = "";
  let displayName: string | undefined;
  const documentation: string[] = [];
  let kind: number | undefined;
  let enclosingSymbol: string | undefined;

  while (!reader.eof) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1 && wireType === 2) {
      symbol = reader.readString();
    } else if (fieldNumber === 3 && wireType === 2) {
      documentation.push(reader.readString());
    } else if (fieldNumber === 5 && wireType === 2) {
      displayName = reader.readString();
    } else if (fieldNumber === 7 && wireType === 0) {
      kind = reader.readVarint();
    } else if (fieldNumber === 8 && wireType === 2) {
      enclosingSymbol = reader.readString();
    } else {
      reader.skipField(wireType);
    }
  }

  if (!symbol) return null;
  return { symbol, displayName, documentation, kind, enclosingSymbol };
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

/**
 * Maps SCIP SymbolInformation.Kind integer (official scip.proto enum) to normalized kind.
 */
function mapScipProtoKind(scipKind?: number): ScipParsedSymbolMeta["kind"] | undefined {
  switch (scipKind) {
    case 9: // Constructor
    case 26: // Method
    case 27: // MethodAlias
    case 28: // MethodReceiver
    case 29: // MethodSpecification
    case 66: // AbstractMethod
    case 67: // Accessor
    case 68: // Method (alt)
    case 80: // StaticMethod
      return "method";
    case 17: // Function
      return "function";
    case 7: // Class
      return "class";
    case 49: // Struct
      return "struct";
    case 21: // Interface
    case 53: // Trait
      return "interface";
    case 11: // Enum
      return "enum";
    case 30: // Namespace
    case 35: // Package
    case 36: // PackageObject
      return "namespace";
    case 25: // Macro
      return "macro";
    default:
      return undefined;
  }
}

function cleanDescriptorToken(raw: string): string {
  return raw
    .replace(/^`|`$/g, "")
    .replace(/\(.*$/, "")
    .replace(/\[.*$/, "")
    .replace(/[.#!:]+$/g, "")
    .trim();
}

/**
 * Parses a SCIP symbol string (e.g. `cxx . . $ can/CanEngine#processFrame(3f4a1b).`
 * or `scip-java maven com.acme:order 1.0 com/acme/OrderService#createOrder().`) into
 * human-readable name, container, qualifiedName, kind, and callable classification.
 */
export function parseScipSymbolMeta(
  symbol: string,
  displayName?: string,
  scipKind?: number
): ScipParsedSymbolMeta {
  const parts = symbol.split(" ");
  const descriptor = parts.length >= 5 ? parts.slice(4).join(" ") : symbol;

  // Detect descriptor suffix before stripping:
  // `foo().` or `foo(disambiguator).` -> method/function
  // `Foo#` -> class/struct/interface
  // `FOO!` -> macro
  // `ns/` -> namespace
  const isMethodDescriptor = /\([^)]*\)\.$/.test(descriptor);
  const isTypeDescriptor = descriptor.endsWith("#");
  const isMacroDescriptor = descriptor.endsWith("!");
  const isNamespaceDescriptor = descriptor.endsWith("/");

  // Split descriptor into hierarchy tokens while preserving `#` vs `/` boundary
  const hashIdx = descriptor.lastIndexOf("#");
  const hasTypeParent = hashIdx > 0 && hashIdx < descriptor.length - 1;
  const rawTokens = descriptor.split(/[/#]/).filter(Boolean);
  const cleanedTokens = rawTokens.map(cleanDescriptorToken).filter(Boolean);

  const lastToken = cleanedTokens[cleanedTokens.length - 1] || displayName || symbol;
  const parentToken = cleanedTokens.length >= 2 ? cleanedTokens[cleanedTokens.length - 2] : undefined;
  const name = (displayName && displayName.trim()) || lastToken;

  let kind: ScipParsedSymbolMeta["kind"] = mapScipProtoKind(scipKind) ?? "field";
  if (kind === "field") {
    if (isMethodDescriptor) {
      kind = hasTypeParent ? "method" : "function";
    } else if (isTypeDescriptor) {
      kind = "class";
    } else if (isMacroDescriptor) {
      kind = "macro";
    } else if (isNamespaceDescriptor) {
      kind = "namespace";
    }
  }

  const isCallable = kind === "method" || kind === "function";
  const isCpp = symbol.startsWith("cxx ") || symbol.startsWith("scip-clang ");
  const sep = isCpp ? "::" : ".";
  const qualifiedName = parentToken && parentToken !== name ? `${parentToken}${sep}${name}` : name;

  return {
    name,
    qualifiedName,
    container: parentToken,
    kind,
    isCallable,
  };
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
      const occFields: Uint8Array[] = [
        encodeLengthDelimited(1, packedRange),
        encodeString(2, occ.symbol),
      ];
      if (occ.symbolRoles) {
        occFields.push(encodeVarintField(3, occ.symbolRoles));
      }
      if (occ.endLine && occ.endLine >= occ.line) {
        const packedEnclosing = Buffer.from([
          ...encodeVarint(Math.max(0, occ.line - 1)),
          ...encodeVarint(0),
          ...encodeVarint(Math.max(0, occ.endLine - 1)),
          ...encodeVarint(0),
        ]);
        occFields.push(encodeLengthDelimited(7, packedEnclosing));
      }
      parts.push(encodeLengthDelimited(2, Buffer.concat(occFields)));
    }

    for (const sym of doc.symbols) {
      const symParts: Uint8Array[] = [encodeString(1, sym.symbol)];
      for (const d of sym.documentation) symParts.push(encodeString(3, d));
      if (sym.displayName) symParts.push(encodeString(5, sym.displayName));
      if (typeof sym.kind === "number") symParts.push(encodeVarintField(7, sym.kind));
      if (sym.enclosingSymbol) symParts.push(encodeString(8, sym.enclosingSymbol));
      parts.push(encodeLengthDelimited(3, Buffer.concat(symParts)));
    }

    docChunks.push(encodeLengthDelimited(2, Buffer.concat(parts)));
  }

  return Buffer.concat(docChunks);
}
