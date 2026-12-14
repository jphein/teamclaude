// A bounded JSON.parse for client request bodies (security scan 12-11 F6).
//
// A request body is up to proxy.maxBodyBytes (64 MiB by default), and the cap bounds the bytes, not the tree a
// parse builds from them: 64 MiB of `{},{},...` is about 22 million objects, over a gigabyte of heap and seconds of
// a blocked event loop, and the body was parsed again on every forward attempt. Every whole-body parse on the
// request path goes through parseRequestJson, which first runs a scan that allocates nothing: it counts values
// (each container and each comma outside a string) and nesting depth, skips string contents with indexOf, and
// stops at the first limit crossed. A body over either limit is refused as if it were not JSON, which every caller
// already handles (forward the body untouched, no thread, no rewrite). Every call scans: a verdict kept per Buffer
// would judge identity, not bytes, and a Buffer (or a view sharing its memory) rewritten after an approval would
// skip the scan (xreview PR 143 r1). The scan is linear, skips strings with indexOf and stops at the first limit,
// so it costs far less than the parse it guards.
//
// Real conversations are mostly string bytes: a long Claude Code session has thousands of messages and tens of
// thousands of content blocks, far under MAX_PARSE_VALUES.

export const MAX_PARSE_VALUES = 1_000_000;
export const MAX_PARSE_DEPTH = 256;

/**
 * Whether a JSON text stays within the value and depth limits. Malformed input is not judged here (the parse
 * refuses it); an unterminated string ends the scan as within, since it holds no structure.
 * @param {Buffer} buf
 * @param {{ maxValues?: number, maxDepth?: number }} [limits]
 */
export function jsonShapeWithin(buf, { maxValues = MAX_PARSE_VALUES, maxDepth = MAX_PARSE_DEPTH } = {}) {
  let values = 0;
  let depth = 0;
  const len = buf.length;
  for (let i = 0; i < len; i++) {
    const b = buf[i];
    if (b === 0x22) {                                              // a string: jump to its closing quote
      let j = i + 1;
      for (;;) {
        const q = buf.indexOf(0x22, j);
        if (q === -1) return true;
        let run = 0;
        while (q - run - 1 > i && buf[q - run - 1] === 0x5c) run++;
        if (run % 2 === 0) { i = q; break; }                       // an even run of backslashes: it closes
        j = q + 1;                                                 // escaped: still inside
      }
    } else if (b === 0x7b || b === 0x5b) {                         // { [
      if (++values > maxValues || ++depth > maxDepth) return false;
    } else if (b === 0x7d || b === 0x5d) {                         // } ]
      depth--;
    } else if (b === 0x2c) {                                       // ,
      if (++values > maxValues) return false;
    }
  }
  return true;
}

/**
 * JSON.parse a request body, refusing (with a RangeError, as a caller's `catch` takes a SyntaxError) one whose
 * shape is over the limits.
 * @param {Buffer|string} body
 * @returns {any}
 */
export function parseRequestJson(body) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  if (!jsonShapeWithin(buf)) throw new RangeError('request body has too many JSON values or is nested too deeply to parse');
  return JSON.parse(buf.toString('utf8'));
}
