import { MATHML_ELEMENT_NAMES, SVG_ELEMENT_NAMES } from "../src/generated/namespaces.ts"

const siblingOf = (node: ShimNode, offset: 1 | -1): ShimNode | null => {
  const parent = node.parentNode
  if(parent === null) {
    return null
  }
  const siblings = parent.childNodes
  const index = siblings.indexOf(node) + offset
  return siblings[index] ?? null
}

export type ShimNode = ShimElement | ShimText | ShimComment

/** Serializes a shim node back to markup (`innerHTML` / `outerHTML` support). */
const serializeNode = (node: ShimNode): string => {
  if(node instanceof ShimElement) {
    return node.outerHTML
  }
  if(node instanceof ShimComment) {
    return `<!--${node.data}-->`
  }
  return node.data
}

/** Sections a <tr> may live in; anything else means the parser inserts <tbody>. */
const TABLE_SECTIONS = new Set(["thead", "tbody", "tfoot"])

// https://html.spec.whatwg.org/multipage/syntax.html#void-elements
const VOID_ELEMENTS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
])

export class ShimText {
  readonly nodeType = 3
  data: string
  parentNode: ShimElement | null

  constructor(data: string) {
    this.data = data
    this.parentNode = null
  }

  get textContent(): string {
    return this.data
  }

  get nextSibling(): ShimNode | null {
    return siblingOf(this, 1)
  }

  get previousSibling(): ShimNode | null {
    return siblingOf(this, -1)
  }
}

export class ShimComment {
  readonly nodeType = 8
  data: string
  parentNode: ShimElement | null

  constructor(data: string) {
    this.data = data
    this.parentNode = null
  }

  get textContent(): string {
    return ""
  }

  get nextSibling(): ShimNode | null {
    return siblingOf(this, 1)
  }

  get previousSibling(): ShimNode | null {
    return siblingOf(this, -1)
  }
}

const VALUE_PROPERTY_TAGS = new Set(["input", "textarea", "select", "option", "button"])

/**
 * Matches the small selector subset tests use: `tag`, `.class`, `[attr]`,
 * `[attr="value"]` and one descendant combinator ("a b"), which is all the
 * framework's own markup queries need.
 */
const matchesSimple = (element: ShimElement, selector: string): boolean => {
  // `tag`, `.class`, `[attr]`, `[attr="value"]`, and combinations like `a[href]`.
  const tag = /^[a-zA-Z][\w-]*/.exec(selector)?.[0]
  if(tag !== undefined && element.tagName.toLowerCase() !== tag.toLowerCase()) {
    return false
  }
  let rest = selector.slice(tag?.length ?? 0)
  while(rest.length > 0) {
    const attribute = /^\[([\w-]+)(?:="([^"]*)")?\]/.exec(rest)
    if(attribute !== null) {
      const value = element.getAttribute(attribute[1]!)
      if(attribute[2] === undefined ? value === null : value !== attribute[2]) {
        return false
      }
      rest = rest.slice(attribute[0].length)
      continue
    }
    const className = /^\.([\w-]+)/.exec(rest)
    if(className !== null) {
      const classes = (element.getAttribute("class") ?? "").split(/\s+/)
      if(!classes.includes(className[1]!)) {
        return false
      }
      rest = rest.slice(className[0].length)
      continue
    }
    return false
  }
  return true
}

const matchesSelector = (element: ShimElement, selector: string): boolean => {
  const parts = selector.trim().split(/\s+/)
  if(parts.length === 1) {
    return matchesSimple(element, parts[0]!)
  }
  // Descendant combinator: the last part must match, an ancestor the rest.
  if(!matchesSimple(element, parts[parts.length - 1]!)) {
    return false
  }
  const rest = parts.slice(0, -1).join(" ")
  let node = element.parentNode
  while(node !== null) {
    if(matchesSelector(node, rest)) {
      return true
    }
    node = node.parentNode
  }
  return false
}

/**
 * Minimal `CSSStyleDeclaration`: enough of the platform contract for the style
 * object props (kebab-case names, custom properties, removal). A plain object
 * would hide exactly the custom-property bug this models.
 */
export class ShimStyleDeclaration {
  #properties = new Map<string, string>()

  get length(): number {
    return this.#properties.size
  }

  item(index: number): string {
    return [...this.#properties.keys()][index] ?? ""
  }

  getPropertyValue(property: string): string {
    return this.#properties.get(property) ?? ""
  }

  setProperty(property: string, value: string): void {
    if(value === "") {
      this.#properties.delete(property)
      return
    }
    this.#properties.set(property, value)
  }

  removeProperty(property: string): string {
    const previous = this.#properties.get(property) ?? ""
    this.#properties.delete(property)
    return previous
  }

  get cssText(): string {
    return [...this.#properties]
        .map(([property, value]) => `${property}: ${value};`)
        .join(" ")
  }

  set cssText(text: string) {
    this.#properties.clear()
    for(const declaration of text.split(";")) {
      const separator = declaration.indexOf(":")
      if(separator < 0) {
        continue
      }
      const property = declaration.slice(0, separator).trim()
      const value = declaration.slice(separator + 1).trim()
      if(property !== "") {
        this.#properties.set(property, value)
      }
    }
  }

}

export class ShimElement {
  [key: string]: unknown
  nodeType: number = 1
  namespaceURI: string | null
  tagName: string
  attributes: Map<string, string>
  childNodes: Array<ShimNode>
  listeners: Map<string, Array<(event: Event) => void>>
  style: ShimStyleDeclaration
  parentNode: ShimElement | null

  constructor(tagName: string, namespaceURI: string | null = null) {
    this.namespaceURI = namespaceURI
    this.tagName = tagName.toUpperCase()
    this.attributes = new Map()
    this.childNodes = []
    this.listeners = new Map()
    this.style = new ShimStyleDeclaration()
    this.parentNode = null
    if(VALUE_PROPERTY_TAGS.has(tagName)) {
      this.value = ""
      this.checked = false
    }
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value))
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }

  getAttributeNames(): Array<string> {
    return [...this.attributes.keys()]
  }

  /**
   * Models the platform `innerHTML` API on top of the shim's own parser, so
   * client-side `innerHTML` props produce the same tree a browser would.
   */
  get innerHTML(): string {
    return this.childNodes
        .map((child) => (child instanceof ShimElement ? child.outerHTML : (child as ShimText | ShimComment).data))
        .join("")
  }

  set innerHTML(html: string) {
    this.replaceChildren()
    for(const child of parseHtml(html).childNodes) {
      this.append(child)
    }
  }

  hasAttributes(): boolean {
    return this.attributes.size > 0
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name)
  }

  /** Matches a single simple selector, or nothing (see {@link matches}. */
  matches(selector: string): boolean {
    return matchesSelector(this, selector)
  }

  closest(selector: string): ShimElement | null {
    let node: ShimElement | null = this
    while(node !== null) {
      if(node.matches(selector)) {
        return node
      }
      node = node.parentNode
    }
    return null
  }

  get firstChild(): ShimNode | null {
    return this.childNodes[0] ?? null
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name)
  }

  append(...children: Array<ShimNode | string>): void {
    for(const child of children) {
      if(child instanceof ShimDocumentFragment) {
        const grandchildren = [...child.childNodes]
        child.childNodes = []
        this.append(...grandchildren)
        continue
      }
      const node = typeof child === "string" ? new ShimText(child) : child
      ;(node as { parentNode: ShimElement | null }).parentNode = this
      this.childNodes.push(node)
    }
  }

  addEventListener(type: string, listener: (event: Event) => void): void {
    const listeners = this.listeners.get(type) ?? []
    listeners.push(listener)
    this.listeners.set(type, listeners)
  }

  dispatch(type: string): void {
    for(const listener of this.listeners.get(type) ?? []) {
      listener(new Event(type))
    }
  }

  insertBefore(node: ShimNode, reference: ShimNode | null): ShimNode {
    if(node instanceof ShimDocumentFragment) {
      const children = [...node.childNodes]
      for(const child of children) {
        this.insertBefore(child, reference)
      }
      node.childNodes = []
      return children[0] ?? (node as unknown as ShimNode)
    }
    const currentIndex = this.childNodes.indexOf(node)
    if(currentIndex >= 0) {
      this.childNodes.splice(currentIndex, 1)
    }
    const targetIndex = reference === null ? this.childNodes.length : this.childNodes.indexOf(reference as ShimNode)
    if(targetIndex < 0) {
      this.childNodes.push(node)
    } else {
      this.childNodes.splice(targetIndex, 0, node)
    }
    ;(node as { parentNode: ShimElement | null }).parentNode = this
    return node
  }

  removeChild(node: ShimNode): ShimNode {
    const index = this.childNodes.indexOf(node)
    if(index >= 0) {
      this.childNodes.splice(index, 1)
      ;(node as { parentNode: ShimElement | null }).parentNode = null
    }
    return node
  }

  replaceChildren(...children: Array<ShimNode>): void {
    for(const child of this.childNodes) {
      ;(child as { parentNode: ShimElement | null }).parentNode = null
    }
    this.childNodes = []
    this.append(...children)
  }

  querySelectorAll(): Array<ShimElement> {
    const found: Array<ShimElement> = []
    const walk = (node: ShimNode): void => {
      if(!(node instanceof ShimElement)) {
        return
      }
      found.push(node)
      for(const child of node.childNodes) {
        walk(child)
      }
    }
    for(const child of this.childNodes) {
      walk(child)
    }
    return found
  }

  get textContent(): string {
    return this.childNodes
        .map((child) => child.textContent)
        .join("")
  }

  get nextSibling(): ShimNode | null {
    return siblingOf(this, 1)
  }

  get previousSibling(): ShimNode | null {
    return siblingOf(this, -1)
  }

  get outerHTML(): string {
    const attributes = [...this.attributes]
        .map(([name, value]) => ` ${name}="${value}"`)
        .join("")
    const name = this.tagName.toLowerCase()
    if(VOID_ELEMENTS.has(name)) {
      return `<${name}${attributes}>`
    }
    const children = this.childNodes
        .map((child) => serializeNode(child))
        .join("")
    return `<${name}${attributes}>${children}</${name}>`
  }
}

export class ShimDocument {
  head: ShimElement
  readonly listeners: Map<string, Array<(event: Event) => void>> = new Map()

  constructor() {
    this.head = new ShimElement("head")
  }

  addEventListener(type: string, listener: (event: Event) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }

  removeEventListener(type: string, listener: (event: Event) => void): void {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((entry) => entry !== listener))
  }

  /** Dispatches an event to the document listeners (test helper). */
  dispatch(type: string, event: Event): void {
    for(const listener of [...this.listeners.get(type) ?? []]) {
      listener(event)
    }
  }

  createElement(tagName: string): ShimElement {
    return new ShimElement(tagName)
  }

  createElementNS(namespaceURI: string, tagName: string): ShimElement {
    return new ShimElement(tagName, namespaceURI)
  }

  createTextNode(data: string): ShimText {
    return new ShimText(data)
  }

  createComment(data: string): ShimComment {
    return new ShimComment(data)
  }

  createDocumentFragment(): ShimDocumentFragment {
    return new ShimDocumentFragment()
  }
}

/**
 * A real DocumentFragment is node type 11 and is *not* an element: code that
 * special-cases fragments (row ranges, portal cleanup) must see the difference.
 */
export class ShimDocumentFragment extends ShimElement {
  constructor() {
    super("#document-fragment")
    this.nodeType = 11
  }
}

const SVG_NAMESPACE = "http://www.w3.org/2000/svg"
const MATHML_NAMESPACE = "http://www.w3.org/1998/Math/MathML"

const decodeEntities = (text: string): string =>
  text.replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&quot;", "\"")
      .replaceAll("&#039;", "'")
      .replaceAll("&amp;", "&")

const namespaceFor = (tagName: string): string | null => {
  if(SVG_ELEMENT_NAMES.has(tagName)) {
    return SVG_NAMESPACE
  }
  if(MATHML_ELEMENT_NAMES.has(tagName)) {
    return MATHML_NAMESPACE
  }
  return null
}

/**
 * Parses machine-generated Ruri SSR markup into a shim DOM tree so tests can
 * exercise hydration without a browser. Supports elements, attributes,
 * comments and text (with the entities produced by escapeHTML).
 */
export const parseHtml = (html: string): ShimElement => {
  const root = new ShimElement("#fragment")
  const stack: Array<ShimElement> = [root]
  let index = 0

  while(index < html.length) {
    if(html.startsWith("<!--", index)) {
      const end = html.indexOf("-->", index + 4)
      if(end < 0) throw new Error(`unterminated comment at ${index}`)
      stack.at(-1)!.append(new ShimComment(html.slice(index + 4, end)))
      index = end + 3
      continue
    }

    if(html.startsWith("</", index)) {
      const end = html.indexOf(">", index)
      if(end < 0) throw new Error(`unterminated closing tag at ${index}`)
      stack.pop()
      index = end + 1
      continue
    }

    if(html[index] === "<") {
      const match = /^<([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[^\s=/>]+(?:="[^"]*")?)*?)\s*(\/?)>/.exec(html.slice(index))
      if(!match) throw new Error(`unparsable tag at ${index}: ${html.slice(index, index + 60)}`)
      const rawName = match[1] ?? ""
      const attributeText = match[2] ?? ""
      const selfClose = match[3] ?? ""
      const element = new ShimElement(rawName, namespaceFor(rawName))
      for(const attributeMatch of attributeText.matchAll(/([^\s=/]+)(?:="([^"]*)")?/g)) {
        element.setAttribute(attributeMatch[1] ?? "", attributeMatch[2] ?? "")
      }
      // Browser tree construction inserts the elements a table implies:
      // <table><tr> becomes table > tbody > tr. Reproducing it keeps the shim
      // honest - hydration must cope with the DOM the browser really builds.
      const parent = stack.at(-1)!
      const parentName = parent.tagName.toLowerCase()
      if(rawName.toLowerCase() === "tr" && parentName === "table" && !TABLE_SECTIONS.has(parentName)) {
        const tbody = new ShimElement("tbody", parent.namespaceURI)
        parent.append(tbody)
        stack.push(tbody)
      }
      stack.at(-1)!.append(element)
      if(!selfClose && !VOID_ELEMENTS.has(rawName.toLowerCase())) {
        stack.push(element)
      }
      index += match[0].length
      continue
    }

    const nextTag = html.indexOf("<", index)
    const end = nextTag < 0 ? html.length : nextTag
    stack.at(-1)!.append(new ShimText(decodeEntities(html.slice(index, end))))
    index = end
  }

  return root
}

type GlobalWithDocument = typeof globalThis & { document?: unknown }

export const installDom = (): void => {
  ;(globalThis as GlobalWithDocument).document = new ShimDocument() as unknown as Document
}

export const uninstallDom = (): void => {
  delete (globalThis as unknown as Record<string, unknown>).document
}
