import { EachFragment, initializeRows, mountEachAnchor, subscribeReconciliation } from "./each.ts"
import { hydrationState } from "./internal/hydrationState.ts"
import type { Signal, SignalLike } from "./types.ts"
import { HYDRATION_MARKER, ServerComment, ServerElement, ServerFragment, ServerRaw, ServerText, type ServerChildNode } from "./server/element.ts"
import {
  HydrationMismatchError,
  applyAttribute,
  bindAttributeSignal,
} from "./tagFactory.ts"
import { runCleanups, registerCleanup } from "./utils/cleanup.ts"

/**
 * Appends `node` to `container`.
 *
 * List anchors produced by `each()` build their rows only once they are
 * attached, so a root-level `render(container, each(...))` must initialize them
 * here - the element factories do it for nested children
 * ({@link import("./tagFactory.ts").appendChild}).
 */
export const render = (container: ParentNode, node: Node): void => {
  container.append(node)
  mountEachAnchor(node)
}

const isSignalLikeValue = (value: unknown): value is SignalLike<unknown> =>
    value !== null && typeof value === "object"
    && "peek" in value && "subscribe" in value && "value" in value

const isWhitespaceOnly = (node: Node): boolean =>
  node.nodeType === 3 && (node as Text).data.replaceAll(/\s/g, "").length === 0

const isMarkerComment = (node: Node): boolean =>
  node.nodeType === 8 && (node as Comment).data === HYDRATION_MARKER

/**
 * Nodes the *container* may hold that the component did not render: template
 * whitespace and comments around the mount point. Nested nodes are never
 * skipped - a whitespace-only text node or a non-marker comment inside an
 * element is part of the rendered tree (`p({}, " ")` is real output).
 */
const isSkippableAtMount = (node: Node): boolean =>
  isWhitespaceOnly(node) || (node.nodeType === 8 && !isMarkerComment(node))

const describeReal = (node: Node | undefined): string => {
  if(node === undefined) {
    return "the end of the rendered DOM"
  }
  if(node.nodeType === 1) {
    return `<${(node as Element).localName ?? (node as Element).tagName}>`
  }
  if(node.nodeType === 3) {
    return `text ${JSON.stringify((node as Text).data)}`
  }
  return `node type ${node.nodeType}`
}

/**
 * Walks the recorded server tree and the real DOM side by side, parent first,
 * transplanting event handlers, reactive attributes and reactive text slots
 * onto the existing nodes.
 */
class Transplanter {
  realNodes: Array<Node>
  realIndex = 0

  /**
   * `atMount` filters nodes the container may hold but the component did not
   * render (see {@link isSkippableAtMount}). Everything inside an adopted
   * element must be accounted for by the blueprint.
   */
  constructor(realParent: Node & ParentNode, atMount = false) {
    const nodes = [...realParent.childNodes]
    this.realNodes = atMount ? nodes.filter((node) => !isSkippableAtMount(node)) : nodes
  }

  atEnd(): boolean {
    return this.realIndex >= this.realNodes.length
  }

  next(): Node | undefined {
    const node = this.realNodes[this.realIndex]
    this.realIndex++
    return node
  }

  /**
   * Registers a node created during replay (a split text remainder) in place of
   * the already-consumed one, so the following checks see it.
   */
  adoptSibling(node: Node): void {
    this.realNodes.splice(this.realIndex, 0, node)
  }

  /**
   * Consumes the real nodes produced by a raw HTML child (`innerHTML`) and
   * checks they parse to exactly that markup.
   *
   * Raw children have no blueprint structure - the SSR node is opaque HTML - so
   * they are matched by re-parsing the expected string and comparing the real
   * nodes node by node. Nothing inside them is adopted: the markup is opaque,
   * which is precisely why `innerHTML` is an escape hatch.
   */
  expectRaw(raw: ServerRaw): void {
    const expected = parseHTMLFragment(raw.html)
    const start = this.realIndex
    const consumed = this.realNodes.slice(start, start + expected.length)
    if(consumed.length !== expected.length) {
      throw new HydrationMismatchError(
        `expected ${expected.length} node(s) from innerHTML but found ${consumed.length}`,
      )
    }
    for(let index = 0; index < expected.length; index++) {
      if(!isomorphicNode(consumed[index]!, expected[index]!)) {
        throw new HydrationMismatchError(
          `innerHTML does not match the rendered DOM at node ${index + 1}`,
        )
      }
    }
    this.realIndex = start + expected.length
  }

  /** Consumes the next text node and asserts it holds exactly `expected`. */
  expectText(expected: string): void {
    const node = this.next()
    if(node === undefined || node.nodeType !== 3) {
      throw new HydrationMismatchError(`expected text ${JSON.stringify(expected)} but found ${describeReal(node)}`)
    }
    if((node as Text).data !== expected) {
      throw new HydrationMismatchError(`expected text ${JSON.stringify(expected)} but found ${JSON.stringify((node as Text).data)}`)
    }
  }

  /** Joins a run of blueprint strings starting at `start`; returns its length. */
  static textRunLength(childNodes: ReadonlyArray<ServerChildNode>, start: number): number {
    let length = 0
    while(typeof childNodes[start + length] === "string") {
      length++
    }
    return length
  }

  expectMarker(): void {
    const node = this.next()
    if(node === undefined || !isMarkerComment(node)) {
      throw new HydrationMismatchError(`expected a reactive text slot but found ${describeReal(node)}`)
    }
  }

  expectElement(server: ServerElement): Element {
    const node = this.next()
    if(node === undefined || node.nodeType !== 1) {
      throw new HydrationMismatchError(`expected <${server.tagName}> but found ${describeReal(node)}`)
    }
    const element = node as Element
    if(!matchesServerElement(element, server)) {
      const expected = String(server.namespaceURI).replace("http://www.w3.org/", "")
      const actual = String(element.namespaceURI).replace("http://www.w3.org/", "")
      throw new HydrationMismatchError(
        `expected <${server.tagName}> in namespace ${expected || "html"} but found ${describeReal(node)} in ${actual || "html"}`,
      )
    }
    return element
  }
}

const HTML_NAMESPACES: Array<string | null> = [null, "", "http://www.w3.org/1999/xhtml"]

/**
 * Tag name and namespace comparison shared by the root check in `hydrate()` and
 * every child check in the transplanter.
 */
const matchesServerElement = (element: Element, server: ServerElement): boolean => {
  const actualName = (element.localName ?? element.tagName).toLowerCase()
  if(actualName !== server.tagName.toLowerCase()) {
    return false
  }
  const expectedNamespaces = HTML_NAMESPACES.includes(server.namespaceURI)
      ? HTML_NAMESPACES
      : [server.namespaceURI]
  return expectedNamespaces.includes(element.namespaceURI)
}

/** Text carried by a reactive slot's follow-up node, or null when there is none. */
const describeSlotText = (node: ServerChildNode | undefined): string | null => {
  if(node instanceof ServerText) {
    return node.data
  }
  return null
}

/**
 * Splits `prefix` off the head of a real text node, leaving any remainder in a
 * new sibling text node. Returns the prefix-owned node, or null when the text
 * does not start with `prefix` (a real mismatch).
 *
 * Needed because the HTML parser merges a reactive slot's initial text with the
 * static text that follows it: unmatched, `text.data = "4"` would drop the rest.
 */
const splitLeadingText = (text: Text, prefix: string): { owned: Text, remainder: Text | null } | null => {
  const data = text.data
  if(data === prefix) {
    return { owned: text, remainder: null }
  }
  if(!data.startsWith(prefix)) {
    return null
  }
  const rest = data.slice(prefix.length)
  const remainder = (text.ownerDocument ?? document).createTextNode(rest)
  text.parentNode?.insertBefore(remainder, text.nextSibling)
  text.data = prefix
  return { owned: text, remainder }
}

/**
 * Parses `html` into detached real nodes using the platform's own HTML parser,
 * so the comparison runs against exactly what the browser built.
 *
 * Only used while hydrating, where a document exists; the SSR module never
 * calls it. Parsing happens in a detached `<div>`, i.e. in "body" context:
 * `innerHTML` strings that are only valid inside `<table>` / `<select>` are
 * normalized by the parser and will therefore mismatch here (they mismatch in
 * the browser too, just less obviously).
 */
const parseHTMLFragment = (html: string): Array<Node> => {
  const host = document.createElement("div")
  host.innerHTML = html
  return [...host.childNodes]
}

/** Node-type/shape equality used to reconcile an opaque `innerHTML` child. */
const isomorphicNode = (real: Node, expected: Node): boolean => {
  if(real.nodeType !== expected.nodeType) {
    return false
  }
  if(real.nodeType === 1) {
    const realElement = real as Element
    const expectedElement = expected as Element
    if(realElement.localName !== expectedElement.localName
        || realElement.namespaceURI !== expectedElement.namespaceURI) {
      return false
    }
    const realAttributes = realElement.getAttributeNames().sort()
    const expectedAttributes = expectedElement.getAttributeNames().sort()
    if(realAttributes.length !== expectedAttributes.length) {
      return false
    }
    for(let index = 0; index < realAttributes.length; index++) {
      const name = realAttributes[index]!
      if(name !== expectedAttributes[index] || realElement.getAttribute(name) !== expectedElement.getAttribute(name)) {
        return false
      }
    }
    const realChildren = realElement.childNodes
    const expectedChildren = expectedElement.childNodes
    if(realChildren.length !== expectedChildren.length) {
      return false
    }
    for(let index = 0; index < realChildren.length; index++) {
      if(!isomorphicNode(realChildren[index]!, expectedChildren[index]!)) {
        return false
      }
    }
    return true
  }
  if(real.nodeType === 3) {
    return (real as Text).data === (expected as Text).data
  }
  if(real.nodeType === 8) {
    return (real as Comment).data === (expected as Comment).data
  }
  return true
}

const bindTextSignal = (owner: Node & ParentNode, text: Text, signal: Signal<unknown>): void => {
  const update = (): void => {
    text.data = String(signal.peek())
  }
  signal.subscribe(update)
  registerCleanup(owner, () => {
    signal.unsubscribe(update)
  })
}

const transplantList = (
  transplanter: Transplanter,
  realParent: Node & ParentNode,
  serverParent: ServerElement | ServerFragment,
): void => {
  const childNodes = serverParent.childNodes

  for(let index = 0; index < childNodes.length; index++) {
    const node = childNodes[index]
    if(node === undefined) {
      break
    }

    if(typeof node === "string") {
      // A run of adjacent strings is one merged text node in the real DOM:
      // compare the concatenation, never the individual pieces.
      const runLength = Transplanter.textRunLength(childNodes, index)
      let expected = node
      for(let offset = 1; offset < runLength; offset++) {
        expected += childNodes[index + offset] as string
      }
      transplanter.expectText(expected)
      index += runLength - 1
      continue
    }

    if(node instanceof ServerComment) {
      transplanter.expectMarker()
      const signal = serverParent instanceof ServerElement
          ? serverParent.signalChildren?.get(index)
          : undefined
      if(signal) {
        // The marker and the following initial text form one reactive slot
        // sharing a single real text node.
        const initial = describeSlotText(childNodes[index + 1])
        const text = transplanter.next()
        if(text === undefined || text.nodeType !== 3) {
          throw new HydrationMismatchError("reactive text slot contains no text node")
        }
        if(initial !== null) {
          // The slot's initial text may share a real text node with static text
          // that follows it ("3" + "cd" -> "3cd"): give the signal its own node
          // so updates cannot eat the static remainder.
          const split = splitLeadingText(text as Text, initial)
          if(split === null) {
            throw new HydrationMismatchError(`expected text ${JSON.stringify(initial)} but found ${JSON.stringify((text as Text).data)}`)
          }
          bindTextSignal(realParent, split.owned, signal)
          if(split.remainder !== null) {
            // The static text that followed now lives in its own node, which the
            // transplanter has not seen yet (its list was snapshotted).
            transplanter.adoptSibling(split.remainder)
          }
          index++
        } else {
          bindTextSignal(realParent, text as Text, signal)
        }
      }
      continue
    }

    if(node instanceof ServerRaw) {
      transplanter.expectRaw(node)
      continue
    }

    if(node instanceof EachFragment) {
      adoptEachList(transplanter, realParent, node)
      continue
    }
    if(node instanceof ServerFragment) {
      transplantList(transplanter, realParent, node)
      continue
    }

    if(!(node instanceof ServerElement)) {
      break
    }
    const real = transplanter.expectElement(node)
    transplantElement(real, node)
  }

  if(!transplanter.atEnd()) {
    throw new HydrationMismatchError("unconsumed content after replay")
  }
}

const adoptEachList = (
  transplanter: Transplanter,
  realParent: Node & ParentNode,
  fragment: EachFragment<any>,
): void => {
  const start = transplanter.realIndex
  transplantList(transplanter, realParent, fragment)
  const consumed = transplanter.realNodes.slice(start, transplanter.realIndex)

  const itemCount = fragment.controller.items.peek().length
  // A row may span several siblings (a fragment row is `dt` + `dd`), so the flat
  // node list is grouped by the counts recorded while serializing. Comparing the
  // flat length against the item count would reject every such list and fall back
  // to a full client render.
  const counts = fragment.rowNodeCounts
  const expected = counts.length === itemCount
      ? counts.reduce((total, count) => total + count, 0)
      : itemCount
  if(consumed.length !== expected) {
    throw new HydrationMismatchError(`each() rendered ${itemCount} items but found ${consumed.length} nodes`)
  }

  const ranges: Array<Array<Node>> = []
  let offset = 0
  for(let index = 0; index < itemCount; index++) {
    const size = counts[index] ?? 1
    ranges.push(consumed.slice(offset, offset + size))
    offset += size
  }

  const anchor = document.createComment("ruri:each")
  const reference = consumed[0]
      ?? transplanter.realNodes[transplanter.realIndex]
      ?? null
  realParent.insertBefore(anchor, reference)

  initializeRows(anchor, fragment.controller, consumed, ranges)
  subscribeReconciliation(anchor, fragment.controller)
}

const transplantElement = (real: Element, server: ServerElement): void => {
  for(const [name, value] of server.hydrationProps ?? []) {
    if(typeof value === "function") {
      if(name === "ref") {
        (value as (element: Element) => void)(real)
      } else if(/^on[a-z]+$/.test(name)) {
        (real as unknown as HTMLElement).addEventListener(name.slice(2).toLowerCase(), value as EventListener)
      }
      continue
    }
    if(name === "innerHTML") {
      continue
    }
    if(isSignalLikeValue(value)) {
      bindAttributeSignal(real as never, name, value)
      continue
    }
    applyAttribute(real as never, name, value)
  }
  transplantList(new Transplanter(real), real, server)
}

const abortHydration = (): void => {
  hydrationState.depth--
}

/**
 * Adopts the server-rendered DOM instead of re-rendering it.
 *
 * While hydration is in progress the component runs in "record mode": the
 * element factories build a lightweight blueprint (server nodes) that
 * remembers every prop, event handler and reactive text slot. The blueprint
 * is then replayed against the real DOM: matching nodes are adopted (never
 * replaced), handlers are attached and signals are bound in place.
 *
 * Any mismatch aborts hydration and falls back to a full client-side render.
 */
export const hydrate = (container: ParentNode, component: () => Node): void => {
  if(typeof document === "undefined") {
    return
  }

  if(![...container.childNodes].some((node) => node.nodeType === 1)) {
    unmount(container)
    render(container, component())
    return
  }

  hydrationState.depth++

  let blueprint: Node
  try {
    blueprint = component()
  } catch (error) {
    abortHydration()
    if(!(error instanceof HydrationMismatchError)) {
      console.error("[ruri] hydration failed while replaying the component", error)
    }
    fallbackRender(container, component)
    return
  }

  try {
    if(blueprint instanceof ServerElement) {
      const root = firstMeaningfulElement(container)
      if(root === null) {
        throw new HydrationMismatchError("no server-rendered root element found")
      }
      // The root goes through the same tag / namespace check as every child:
      // adopting a <div> as if it were the blueprint's <main> would bind
      // handlers and signals to the wrong element.
      if(!matchesServerElement(root, blueprint)) {
        throw new HydrationMismatchError(
          `expected <${blueprint.tagName}> but found ${describeReal(root)}`,
        )
      }
      transplantElement(root, blueprint)
    } else if(blueprint instanceof EachFragment) {
      // A root-level list has no element to attach its anchor to, so the generic
      // fragment branch adopted the rows and stopped there - the list never
      // reconciled again.
      adoptEachList(new Transplanter(container, true), container, blueprint)
    } else if(blueprint instanceof ServerFragment) {
      transplantList(new Transplanter(container, true), container, blueprint)
    } else {
      throw new HydrationMismatchError("component did not produce a hydratable tree")
    }
  } catch (error) {
    abortHydration()
    if(!(error instanceof HydrationMismatchError)) {
      console.error("[ruri] hydration failed", error)
    }
    fallbackRender(container, component)
    return
  }

  hydrationState.depth--
}

const firstMeaningfulElement = (container: ParentNode): Element | null => {
  for(const node of container.childNodes) {
    if(isSkippableAtMount(node)) {
      continue
    }
    return node.nodeType === 1 ? node as Element : null
  }
  return null
}

/**
 * Re-renders `component` from scratch after a failed hydration.
 *
 * The component is built *before* the container is touched: if it throws again
 * (hydration failed because the component is broken, not because the DOM
 * mismatched), the server-rendered DOM is still on screen. Wiping first left the
 * user with an empty page and the error only in the console.
 */
/**
 * Re-renders `component` from scratch after a failed hydration.
 *
 * The component is built *before* the container is touched: if it throws again
 * (hydration failed because the component is broken, not because the DOM
 * mismatched), the server-rendered DOM stays on screen instead of an empty page.
 * That second failure is reported, never thrown - it would surface from
 * `hydrate()`, which is not where rendering errors belong.
 */
const fallbackRender = (container: ParentNode, component: () => Node): void => {
  let view: Node
  try {
    view = component()
  } catch(error) {
    console.error("[ruri] the component failed again while re-rendering", error)
    return
  }
  unmount(container)
  render(container, view)
}

/**
 * Tears a subtree down: runs every registered cleanup, then removes the nodes.
 *
 * Removal happens even when a cleanup throws - leaving the DOM attached after a
 * failed teardown is worse than the error, and the caller still sees the error.
 */
export const unmount = (container: ParentNode): void => {
  let failure: { error: unknown } | null = null
  try {
    runCleanups(container)
  } catch(error) {
    failure = { error }
  }
  container.replaceChildren()
  if(failure !== null) {
    throw failure.error
  }
}
