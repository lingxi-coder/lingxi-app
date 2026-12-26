const STRONG_BOUNDARIES = new Set(['。', '！', '？', '!', '?', '；', ';', '\n']);
const SOFT_BOUNDARIES = new Set(['，', ',', '：', ':', '、']);

export class StreamingSpeechSegmenter {
  private readonly minimumSegmentLength: number;
  private readonly softBoundaryThreshold: number;
  private readonly hardBoundaryThreshold: number;

  private pendingText = '';
  private emittedText = '';
  private markdownCarry = '';
  private linkState: 'text' | 'label' | 'afterLabel' | 'url' = 'text';
  private linkLabel = '';
  private insideFencedCode = false;
  private inlineCodeDelimiterLength: number | null = null;
  private finished = false;

  constructor(options: {
    minimumSegmentLength?: number;
    softBoundaryThreshold?: number;
    hardBoundaryThreshold?: number;
  } = {}) {
    this.minimumSegmentLength = options.minimumSegmentLength ?? 6;
    this.softBoundaryThreshold = options.softBoundaryThreshold ?? 24;
    this.hardBoundaryThreshold = options.hardBoundaryThreshold ?? 64;
  }

  append(delta: string): string[] {
    if (this.finished || !delta) return [];
    const text = this.consumeMarkdown(delta);
    if (!text) return [];
    this.pendingText += text;
    return this.drainSegments();
  }

  finish(finalText: string): string[] {
    if (this.finished) return [];
    this.finished = true;
    const spokenFinal = sanitizeSpeakableText(finalText);
    // Compare the same spoken representation used for both streaming and final
    // output; raw Markdown delimiters must not make an emitted prefix differ.
    const spokenPrefix = sanitizeSpeakableText(this.emittedText);
    this.pendingText = spokenFinal.startsWith(spokenPrefix)
      ? spokenFinal.slice(spokenPrefix.length)
      : spokenFinal;
    this.markdownCarry = '';
    this.linkLabel = '';
    this.emittedText = '';
    this.insideFencedCode = false;

    const segments = this.drainSegments();
    const tail = this.pendingText.trim();
    this.pendingText = '';
    if (tail) segments.push(tail);
    return segments;
  }

  private consumeMarkdown(delta: string): string {
    if (!this.markdownCarry && !delta.includes('`')) {
      return this.insideFencedCode || this.inlineCodeDelimiterLength !== null ? '' : this.consumeLinks(delta);
    }
    const characters = [...this.markdownCarry, ...delta];
    this.markdownCarry = '';
    let output = '';

    for (let index = 0; index < characters.length; index += 1) {
      const character = characters[index]!;
      if (character === '`') {
        let runEnd = index;
        while (runEnd < characters.length && characters[runEnd] === '`') runEnd += 1;
        const count = runEnd - index;
        if (runEnd === characters.length && count < 3) {
          this.markdownCarry = '`'.repeat(count);
          break;
        }
        if (this.inlineCodeDelimiterLength !== null) {
          if (count === this.inlineCodeDelimiterLength) this.inlineCodeDelimiterLength = null;
        } else if (count >= 3) {
          this.insideFencedCode = !this.insideFencedCode;
        } else if (!this.insideFencedCode) {
          this.inlineCodeDelimiterLength = count;
          output += ' ';
        }
        index = runEnd - 1;
        continue;
      }
      if (!this.insideFencedCode && this.inlineCodeDelimiterLength === null) output += character;
    }

    return this.consumeLinks(output);
  }

  private consumeLinks(text: string): string {
    if (this.linkState === 'text' && !text.includes('[')) return text;
    // A label is provisional until the next character after ']'. Discard URL
    // characters as they arrive so a split link never rescans its entire URL.
    let output = '';
    for (const character of text) {
      if (this.linkState === 'url') {
        if (character === ')') {
          output += this.linkLabel;
          this.linkLabel = '';
          this.linkState = 'text';
        }
        continue;
      }
      if (this.linkState === 'label') {
        if (character === ']') this.linkState = 'afterLabel';
        else this.linkLabel += character;
        continue;
      }
      if (this.linkState === 'afterLabel') {
        if (character === '(') {
          this.linkState = 'url';
          continue;
        }
        output += '[' + this.linkLabel + ']';
        this.linkLabel = '';
        this.linkState = 'text';
      }
      if (character === '[') this.linkState = 'label';
      else output += character;
    }
    return output;
  }

  private drainSegments(): string[] {
    const segments: string[] = [];
    // Expand the batch into code points once. Rebuilding the entire unspoken
    // suffix after each sentence makes a long completed reply quadratic.
    const characters = [...this.pendingText];
    let start = 0;
    while (start < characters.length) {
      const end = this.nextBoundaryEnd(characters, start);
      if (end === null || end <= start) break;
      // A delta may stop halfway through the last code point at a hard cut.
      if (!this.finished && end === characters.length && /[\uD800-\uDBFF]$/.test(characters[end - 1]!)) break;
      const rawSegment = characters.slice(start, end).join('');
      if (!this.finished) this.emittedText += rawSegment;
      const segment = sanitizeSpeakableText(rawSegment);
      if (segment) segments.push(segment);
      start = end;
    }
    if (start > 0) this.pendingText = characters.slice(start).join('');
    return segments;
  }

  private nextBoundaryEnd(characters: readonly string[], start: number): number | null {
    const remaining = characters.length - start;
    if (remaining < this.minimumSegmentLength) return null;
    const limit = Math.min(characters.length, start + this.hardBoundaryThreshold);
    let softEnd: number | null = null;
    let fallbackEnd: number | null = null;
    for (let index = start; index < limit; index += 1) {
      if (index - start + 1 < this.minimumSegmentLength) continue;
      const character = characters[index]!;
      if (STRONG_BOUNDARIES.has(character)) return index + 1;
      if (SOFT_BOUNDARIES.has(character)) {
        softEnd = index + 1;
        fallbackEnd = index + 1;
      } else if (character === ' ' || character === '\t') {
        fallbackEnd = index + 1;
      }
    }
    if (remaining >= this.softBoundaryThreshold && softEnd !== null) return softEnd;
    if (remaining < this.hardBoundaryThreshold) return null;
    return fallbackEnd ?? limit;
  }
}

function stripLinkUrls(text: string): string {
  let output = '';
  let copyFrom = 0;
  let start = text.indexOf('[');
  while (start !== -1) {
    // All opening brackets before the first ']' share that same label end.
    // Skip them together, even if the link is malformed or incomplete.
    const labelEnd = text.indexOf(']', start + 1);
    if (labelEnd === -1) break;
    if (labelEnd === start + 1 || text[labelEnd + 1] !== '(' || text[labelEnd + 2] === ')') {
      start = text.indexOf('[', labelEnd + 1);
      continue;
    }
    const urlEnd = text.indexOf(')', labelEnd + 2);
    if (urlEnd === -1) break;
    output += text.slice(copyFrom, start) + text.slice(start + 1, labelEnd);
    copyFrom = urlEnd + 1;
    start = text.indexOf('[', copyFrom);
  }
  return output + text.slice(copyFrom);
}

export function sanitizeSpeakableText(markdown: string): string {
  const withoutCode = markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/(`{1,2})(?!`)[\s\S]*?\1(?!`)/g, ' ');
  return stripLinkUrls(withoutCode)
    .replace(/^[#>*-]+\s*/gm, '')
    .replace(/[*_~]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/ ([，。！？；：、,.!?;:])/g, '$1')
    .replace(/([，。！？；：、,.!?;:]) /g, '$1')
    .trim();
}
