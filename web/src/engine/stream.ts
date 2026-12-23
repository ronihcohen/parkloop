/**
 * Reads Overpass JSON piece by piece. A big city's map is hundreds of
 * megabytes of text, far more than a phone can hold at once, but each element
 * in it is small and can be packed down as soon as it is complete.
 */
import type { OsmElement } from './extract.ts';

const QUOTE = 34, BACKSLASH = 92, OPEN = 123, CLOSE = 125, LIST = 91, END = 93;

export class ElementReader {
  private readonly onElement: (e: OsmElement) => void;
  private readonly decoder = new TextDecoder();
  private depth = 0;
  private inText = false;
  private escaped = false;
  /** Inside the list that hangs directly off the outer object. */
  private inList = false;
  private inElement = false;
  /** Bytes of an element cut by the end of a piece. */
  private held: Uint8Array[] = [];
  /** Everything around the elements, which still has to be valid JSON at the end. */
  private frame: number[] = [];

  constructor(onElement: (e: OsmElement) => void) { this.onElement = onElement; }

  push(bytes: Uint8Array) {
    let from = 0;
    for (let i = 0; i < bytes.length; i++) {
      const c = bytes[i];
      if (this.inText) {
        if (this.escaped) this.escaped = false;
        else if (c === BACKSLASH) this.escaped = true;
        else if (c === QUOTE) this.inText = false;
        if (!this.inElement) this.frame.push(c);
        continue;
      }
      if (c === QUOTE) this.inText = true;
      else if (c === OPEN || c === LIST) {
        if (c === OPEN && this.inList && this.depth === 2) { this.inElement = true; from = i; }
        this.depth++;
        if (this.depth === 2 && c === LIST) { this.inList = true; this.frame.push(c); continue; }
      } else if (c === CLOSE || c === END) {
        this.depth--;
        if (this.inElement && this.depth === 2) {
          this.inElement = false;
          this.finish(bytes.subarray(from, i + 1));
          continue;
        }
        if (this.depth === 1) this.inList = false;
      }
      // Commas between elements go with the elements.
      if (!this.inElement && !(this.inList && this.depth === 2 && c === 44)) this.frame.push(c);
      // Not a map at all, such as an error page: no need to read on.
      if (this.frame.length > 1_000_000) throw new SyntaxError('Not Overpass JSON');
    }
    if (this.inElement) this.held.push(bytes.slice(from));
  }

  private finish(last: Uint8Array) {
    let text = '';
    for (const part of this.held) text += this.decoder.decode(part, { stream: true });
    this.held = [];
    this.onElement(JSON.parse(text + this.decoder.decode(last)) as OsmElement);
  }

  /** The rest of the answer. Throws when the text was cut short or is not JSON. */
  end(): { elements?: unknown; remark?: string } {
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(this.frame)));
  }
}
