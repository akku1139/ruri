import type { Signal } from "../signal.ts"
import { escapeHTML } from "../utils/escape.ts"
import { isValidAttributeName } from "../utils/html.ts"

// https://html.spec.whatwg.org/multipage/syntax.html#void-elements
const VOID_ELEMENTS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
])

// https://html.spec.whatwg.org/multipage/syntax.html#the-syntax-of-the-html-elements
const RAW_TEXT_ELEMENTS = new Set(["script", "style"])

/** Comment data used to mark reactive text slots for hydration. */
export const HYDRATION_MARKER = "ruri"

export type ServerChildNode =
    | ServerElement
    | ServerFragment
    | ServerComment
    | ServerRaw
    | ServerText
    | string

/**
 * Adjacent static strings are merged into a single text node. The HTML parser
 * does the same thing in the browser: `"hello", " ", "world"` becomes one Text
 * node holding `"hello world"`, so keeping them apart here would make the SSR
 * blueprint disagree with any DOM built from its own markup.
 */
const appendServerChildNodes = (target: Array<ServerChildNode>, children: Array<ServerChildNode>): void => {
  for(const child of children) {
    const last = target[target.length - 1]
    if(typeof child === "string" && typeof last === "string") {
      target[target.length - 1] = last + child
      continue
    }
    target.push(child)
  }
}

/**
 * Lightweight DOM replacement used when Ruri runs outside a browser.
 * {@link import("./renderToString.ts").renderToString | renderToString} serializes
 * trees made of these nodes.
 */
export class ServerElement {
  readonly tagName: string
  readonly namespaceURI: string | null
  /** Plain object: cheaper than a Map for the handful of attributes most elements carry. */
  readonly attributes: Record<string, string>
  childNodes: Array<ServerChildNode>
  /** All props as passed - recorded only while hydrating (see tagFactory). */
  hydrationProps: Array<[string, unknown]> | null
  signalChildren: Map<number, Signal<unknown>> | null

  constructor(tagName: string, namespaceURI: string | null = null) {
    this.tagName = tagName
    this.namespaceURI = namespaceURI
    this.attributes = {}
    this.childNodes = []
    this.hydrationProps = null
    this.signalChildren = null
  }

  ensureSignalChildren(): Map<number, Signal<unknown>> {
    return this.signalChildren ??= new Map()
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = value
  }

  removeAttribute(name: string): void {
    delete this.attributes[name]
  }

  append(...children: Array<ServerChildNode>): void {
    appendServerChildNodes(this.childNodes, children)
  }

  replaceChildren(...children: Array<ServerChildNode>): void {
    this.childNodes = []
    this.append(...children)
  }

  addEventListener(_type: string, _listener: EventListenerOrEventListenerObject): void {}

  private serializeAttributes(): string {
    let attributes = ""
    for(const name in this.attributes) {
      // An attribute *name* cannot be escaped: a name containing whitespace
      // serializes as several attributes, so `data-x onmouseover` becomes a real
      // `onmouseover`. Drop anything that is not a single valid name.
      if(!isValidAttributeName(name)) {
        continue
      }
      const value = this.attributes[name]!
      attributes += value === "" ? ` ${name}` : ` ${name}="${escapeHTML(value)}"`
    }
    return attributes
  }

  /**
   * Serializes the element progressively: the opening tag is yielded before
   * the children, so consumers can start sending bytes right away.
   */
  *serializeChunks(): Generator<string> {
    yield `<${this.tagName}${this.serializeAttributes()}>`

    if(VOID_ELEMENTS.has(this.tagName)) {
      return
    }

    const isRawText = RAW_TEXT_ELEMENTS.has(this.tagName)
    for(const child of this.childNodes) {
      if(typeof child === "string") {
        yield isRawText ? child : escapeHTML(child)
        continue
      }
      if(child instanceof ServerText) {
        // Same escaping rules as a plain string child of this element.
        yield isRawText ? child.data : escapeHTML(child.data)
        continue
      }
      yield* child.serializeChunks()
    }

    yield `</${this.tagName}>`
  }

  /**
   * Appends this node's HTML into `out` without intermediate subtree strings.
   */
  serializeInto(out: Array<string>): void {
    out.push(`<${this.tagName}${this.serializeAttributes()}>`)
    if(VOID_ELEMENTS.has(this.tagName)) {
      return
    }
    const isRawText = RAW_TEXT_ELEMENTS.has(this.tagName)
    const children = this.childNodes
    for(let index = 0; index < children.length; index++) {
      const child = children[index]!
      if(typeof child === "string") {
        out.push(isRawText ? child : escapeHTML(child))
      } else if(child instanceof ServerText) {
        out.push(isRawText ? child.data : escapeHTML(child.data))
      } else {
        child.serializeInto(out)
      }
    }
    out.push(`</${this.tagName}>`)
  }

  serialize(): string {
    const parts: Array<string> = []
    this.serializeInto(parts)
    return parts.join("")
  }
}

/**
 * A static text node that must stay its own node. Signals are recorded as a
 * {@link ServerComment} marker followed by a ServerText holding the initial
 * value: the browser merges *adjacent* text, so keeping the slot's text out of
 * the plain-string merging keeps the blueprint boundary intact.
 */
export class ServerText {
  data: string

  constructor(data: string) {
    this.data = data
  }

  serializeInto(out: Array<string>): void {
    out.push(escapeHTML(this.data))
  }

  serialize(): string {
    return escapeHTML(this.data)
  }

  *serializeChunks(): Generator<string> {
    yield escapeHTML(this.data)
  }
}

export class ServerComment {
  readonly data: string

  constructor(data: string) {
    // "-->" inside the data would close the comment early and turn the rest of
    // the string into markup. There is no escape sequence inside a comment, so
    // the only safe transformation is to break up the terminator.
    this.data = String(data).replaceAll("--", "- -")
  }

  serializeInto(out: Array<string>): void {
    out.push(`<!--${this.data}-->`)
  }

  serialize(): string {
    return `<!--${this.data}-->`
  }

  *serializeChunks(): Generator<string> {
    yield `<!--${this.data}-->`
  }
}

/** Emits pre-rendered HTML verbatim during serialization. */
export class ServerRaw {
  readonly html: string

  constructor(html: string) {
    this.html = html
  }

  serializeInto(out: Array<string>): void {
    out.push(this.html)
  }

  serialize(): string {
    return this.html
  }

  *serializeChunks(): Generator<string> {
    yield this.html
  }
}

export class ServerFragment {
  childNodes: Array<ServerChildNode>

  constructor() {
    this.childNodes = []
  }

  append(...children: Array<ServerChildNode>): void {
    appendServerChildNodes(this.childNodes, children)
  }

  serializeInto(out: Array<string>): void {
    const children = this.childNodes
    for(let index = 0; index < children.length; index++) {
      const child = children[index]!
      if(typeof child === "string") {
        out.push(escapeHTML(child))
      } else if(child instanceof ServerText) {
        out.push(escapeHTML(child.data))
      } else {
        child.serializeInto(out)
      }
    }
  }

  serialize(): string {
    const parts: Array<string> = []
    this.serializeInto(parts)
    return parts.join("")
  }

  *serializeChunks(): Generator<string> {
    for(const child of this.childNodes) {
      if(typeof child === "string") {
        yield escapeHTML(child)
        continue
      }
      if(child instanceof ServerText) {
        yield escapeHTML(child.data)
        continue
      }
      yield* child.serializeChunks()
    }
  }
}
