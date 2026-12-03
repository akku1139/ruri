import { mountEachAnchor } from "./each.ts"
import { AMBIGUOUS_ELEMENT_NAMES, MATHML_ELEMENT_NAMES, SVG_ELEMENT_NAMES } from "./generated/namespaces.ts"
import { hydrationState } from "./internal/hydrationState.ts"
import { Signal } from "./signal.ts"
import { HYDRATION_MARKER, ServerComment, ServerElement, ServerFragment, ServerRaw, ServerText } from "./server/element.ts"
import type { AllElementTagNameMap, Child, Children, ElementAttributes, SignalLike } from "./types.ts"
import { registerCleanup } from "./utils/cleanup.ts"
import { isValidAttributeName } from "./utils/html.ts"
import { applyStyleObject, styleObjectToString } from "./utils/style.ts"

const HTML_NAMESPACE = "http://www.w3.org/1999/xhtml"
const SVG_NAMESPACE = "http://www.w3.org/2000/svg"
const MATHML_NAMESPACE = "http://www.w3.org/1998/Math/MathML"

const EVENT_ATTRIBUTE_PATTERN = /^on[a-z]+$/

export class HydrationMismatchError extends Error {
  constructor(message: string) {
    super(`hydration mismatch: ${message}`)
  }
}

/**
 * While hydration is in progress the factories run in "record mode":
 * they build lightweight server nodes that remember every prop (including
 * event handlers and signals) and every reactive text slot. render.ts then
 * transplants those bindings onto the real server-rendered DOM.
 */
type AnyElement = HTMLElement | SVGElement | MathMLElement
type ElementRefLike = (element: AnyElement) => void

const resolveNamespace = (tagName: string, xmlns: unknown): string => {
  if(xmlns === SVG_NAMESPACE || (SVG_ELEMENT_NAMES.has(tagName) && !AMBIGUOUS_ELEMENT_NAMES.has(tagName))) {
    return SVG_NAMESPACE
  }
  if(xmlns === MATHML_NAMESPACE || MATHML_ELEMENT_NAMES.has(tagName)) {
    return MATHML_NAMESPACE
  }
  return HTML_NAMESPACE
}

const namespaceCache = new Map<string, string>()

/** Cached namespace resolution for the common case (no xmlns override). */
const namespaceFor = (tagName: string): string => {
  let namespace = namespaceCache.get(tagName)
  if(namespace === undefined) {
    namespace = resolveNamespace(tagName, undefined)
    namespaceCache.set(tagName, namespace)
  }
  return namespace
}

/** Converts a child value to string for text content. */
const stringifyChild = (value: unknown): string => {
  if(typeof value === "string") {
    return value
  }
  if(typeof value === "number" || typeof value === "bigint") {
    return String(value)
  }
  try {
    return JSON.stringify(value) ?? ""
  } catch {
    // Objects like `Object.create(null)` cannot be stringify
    return String(value)
  }
}

/**
 * Converts a class value to string for the class attribute.
 *
 * The object form is a conditional list: `{ active: isActive }` includes a key
 * when its value is truthy (see the {@link ClassList} contract in types.ts), so
 * `0`, `NaN` and `""` all mean "off".
 */
const classValueToString = (value: unknown): string => {
  if(value === null || value === undefined || value === false || value === "") {
    return ""
  }
  if(typeof value === "string") {
    return value
  }
  if(Array.isArray(value)) {
    return value.map((item) => String(item)).join(" ")
  }
  if(value !== null && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>)
        .filter(([, enabled]) => Boolean(enabled))
        .map(([name]) => name)
        .join(" ")
  }
  return stringifyChild(value)
}

/** Checks if a child should be skipped during rendering. */
const isSkippedChild = (child: Child): child is null | undefined | boolean =>
  child === null || child === undefined || typeof child === "boolean"

/** Checks if a value follows the SignalLike interface contract. */
const isSignalLike = (value: unknown): value is SignalLike<unknown> =>
  value !== null && typeof value === "object"
  && "peek" in value && "subscribe" in value && "value" in value

/**
 * HTML boolean attributes are true when *present* (`hidden`, `disabled`,
 * `checked`); their value is always the empty string and `false` removes them.
 *
 * ARIA and enumerated attributes carry the *string* "true" / "false":
 * `aria-hidden="false"` is meaningful and `contenteditable="false"` is the
 * default. Treating those like HTML booleans silently changes their meaning.
 * https://html.spec.whatwg.org/multipage/common-microsyntaxes.html#boolean-attributes
 */
const HTML_BOOLEAN_ATTRIBUTES = new Set([
  "allowfullscreen", "async", "autofocus", "autoplay", "checked", "controls",
  "default", "defer", "disabled", "formnovalidate", "hidden", "inert",
  "ismap", "itemscope", "loop", "multiple", "muted", "nomodule", "novalidate",
  "open", "playsinline", "readonly", "required", "reversed", "selected",
  "shadowrootclonable", "shadowrootdelegatesfocus", "shadowrootserializable",
])

/** Attributes whose boolean values serialize as the string "true" / "false". */
const isStringifiedBooleanAttribute = (name: string): boolean =>
  name.startsWith("aria-") || !HTML_BOOLEAN_ATTRIBUTES.has(name.toLowerCase())

/** Applies a boolean attribute with the semantics of its own attribute class. */
const applyBooleanAttribute = (element: AnyElement | ServerElement, name: string, value: boolean): void => {
  if(!isStringifiedBooleanAttribute(name)) {
    if(value) {
      element.setAttribute(name, "")
    } else {
      element.removeAttribute(name)
    }
    return
  }
  // ARIA / enumerated: keep the attribute, carry the meaning in its value.
  element.setAttribute(name, value ? "true" : "false")
}

export const applyAttribute = (element: AnyElement, name: string, value: unknown): void => {
  if(name === "class") {
    const classes = classValueToString(value)
    if(classes) {
      element.setAttribute("class", classes)
    } else {
      element.removeAttribute("class")
    }
    return
  }
  if(name === "innerHTML") {
    element.innerHTML = stringifyChild(value)
    markBound(element)
    return
  }
  // Live DOM properties mirror form state, which no attribute reflects: reset
  // them *before* the generic removal branch, or `checked = false` / `value =
  // null` would drop the attribute and leave the property stale.
  if(name === "value" && "value" in element) {
    (element as HTMLInputElement).value = value === null || value === undefined
        ? ""
        : stringifyChild(value)
    return
  }
  if(name === "checked" && "checked" in element) {
    const checked = value === null || value === undefined
        ? false
        : value !== false && value !== "false"
    ;(element as HTMLInputElement).checked = checked
    // Keep the attribute in step so SSR and the client agree on the markup.
    if(checked) {
      element.setAttribute("checked", "")
    } else {
      element.removeAttribute("checked")
    }
    return
  }
  if(value === null || value === undefined) {
    element.removeAttribute(name)
    return
  }
  if(typeof value === "boolean") {
    // HTML booleans are presence-based; ARIA / enumerated carry "true"/"false".
    applyBooleanAttribute(element, name, value)
    return
  }
  if(typeof value === "string") {
    element.setAttribute(name, value)
    return
  }
  if(Array.isArray(value)) {
    element.setAttribute(name, value.map((item) => String(item)).join(" "))
    return
  }
  if(name === "style" && typeof value === "object") {
    applyStyleObject(element, value as Record<string, unknown>)
    return
  }
  element.setAttribute(name, stringifyChild(value))
}

export const boundElements: WeakSet<object> = new WeakSet()

/**
 * Bumped every time markBound runs. each() snapshots this around a row render
 * so patchable can be decided without DFS of the fresh tree.
 */
let boundGeneration = 0

export const takeBoundGeneration = (): number => boundGeneration

/**
 * Elements carrying event listeners or reactive attribute bindings. Row
 * updates must not patch through them in place - closures would go stale -
 * so such subtrees are swapped instead.
 */
export const markBound = (element: AnyElement): void => {
  boundElements.add(element)
  boundGeneration++
}

/**
 * Marks any node (a text node with a signal binding, an element) as carrying a
 * binding. `hasBoundSubtree` walks the tree, so a marked text node makes its
 * whole row unpatchable.
 */
export const markBoundNode = (node: object): void => {
  boundElements.add(node)
  boundGeneration++
}

export const hasBoundSubtree = (root: Node): boolean => {
  const stack: Array<Node> = [root]
  while(stack.length > 0) {
    const node = stack.pop()!
    if(boundElements.has(node)) {
      return true
    }
    const children = (node as ParentNode).childNodes
    if(children !== undefined && typeof children.length === "number") {
      for(let index = 0; index < children.length; index++) {
        stack.push(children[index]!)
      }
    }
  }
  return false
}

export const bindAttributeSignal = (element: AnyElement, name: string, signal: SignalLike<unknown>): void => {
  markBound(element)
  applyAttribute(element, name, signal.peek())
  const update = (): void => {
    applyAttribute(element, name, signal.peek())
  }
  signal.subscribe(update)
  registerCleanup(element, () => {
    signal.unsubscribe(update)
  })
}

const appendChild = (parent: Node & ParentNode, child: Child): void => {
  if(isSkippedChild(child)) {
    return
  }
  if(Array.isArray(child)) {
    appendChildren(parent, child)
    return
  }
  if(isSignalLike(child)) {
    const text = document.createTextNode(stringifyChild(child.peek()))
    const update = (): void => {
      text.data = stringifyChild(child.peek())
    }
    child.subscribe(update)
    // The cleanup belongs to the text node, not to the parent: a parent may be a
    // DocumentFragment whose children get moved elsewhere (and the fragment
    // itself never reaches the tree unmount() walks), which used to leave the
    // subscription - and the node - alive after unmount.
    registerCleanup(text, () => {
      child.unsubscribe(update)
    })
    // A signal binding is not patchable: re-rendering a row in place would copy
    // the text into the old node while the old node keeps its own subscription,
    // so the fresh signal would never reach the DOM and the stale one would keep
    // writing to it. Mark the bound node itself - it may sit inside a fragment
    // row, where there is no enclosing element to mark.
    markBoundNode(text)
    parent.append(text)
    return
  }
  if(typeof child === "object") {
    const section = (parent as Node).nodeType === 1 ? sectionFor(parent, child) : null
    if(section !== null) {
      const last = parent.childNodes[parent.childNodes.length - 1] as (Node & ParentNode) | undefined
      if(last !== undefined && (last as { tagName?: string }).tagName?.toLowerCase() === section) {
        last.append(child as Node)
        return
      }
      const wrapper = document.createElement(section)
      parent.append(wrapper)
      wrapper.append(child as Node)
      return
    }
    parent.append(child as Node)
    mountEachAnchor(child)
    return
  }
  parent.append(stringifyChild(child))
}

/**
 * Appends children created by {@link tagFactory} factories or the JSX runtime.
 * Arrays are flattened, `null` / `undefined` / booleans are skipped and
 * signals become self-updating text nodes.
 */
export const appendChildren = (parent: Node & ParentNode, children: Children, start = 0): void => {
  for(let index = start; index < children.length; index++) {
    const child = children[index]
    // Fast path: plain strings are by far the most common child kind.
    if(typeof child === "string") {
      // The HTML parser merges adjacent text: append a run of strings as one
      // text node so the client tree has the same shape as the SSR blueprint
      // (and as the DOM the browser built from that SSR markup).
      let run = child
      while(index + 1 < children.length && typeof children[index + 1] === "string") {
        index++
        run += children[index] as string
      }
      parent.append(run)
      continue
    }
    appendChild(parent, child!)
  }
}

const applyProps = (
  element: AnyElement,
  props: Record<string, unknown>,
): void => {
  for(const name in props) {
    const value = props[name]
    if(value === undefined) {
      continue
    }
    if(typeof value === "function") {
      if(name === "ref") {
        (value as ElementRefLike)(element)
        markBound(element)
      } else if(EVENT_ATTRIBUTE_PATTERN.test(name)) {
        element.addEventListener(name.slice(2).toLowerCase(), value as EventListener)
        markBound(element)
      } else {
        applyAttribute(element, name, value)
      }
      continue
    }
    if(isSignalLike(value)) {
      bindAttributeSignal(element, name, value)
      continue
    }
    applyAttribute(element, name, value)
  }
}

const buildClientElement = (
  tagName: string,
  namespace: string,
  props: Record<string, unknown>,
  children: Children,
  childStart = 0,
): AnyElement => {
  const element: AnyElement = namespace === HTML_NAMESPACE
    ? document.createElement(tagName)
    : document.createElementNS(namespace, tagName) as AnyElement

  // EMPTY_PROPS and other empty objects skip the for-in entirely.
  if(props !== EMPTY_PROPS) {
    let hasKey = false
    for(const _ in props) {
      hasKey = true
      break
    }
    if(hasKey) {
      applyProps(element, props)
    }
  }
  appendChildren(element, children, childStart)
  return element
}

const applyServerAttribute = (element: ServerElement, name: string, value: unknown): void => {
  if(name === "class") {
    const classes = classValueToString(value)
    if(classes) {
      element.setAttribute("class", classes)
    }
    return
  }
  if(value === null || value === undefined) {
    return
  }
  if(typeof value === "function") {
    return
  }
  if(typeof value === "boolean") {
    // Same rule as the client: HTML booleans are presence-based, ARIA and
    // enumerated attributes serialize "true"/"false" and are never dropped.
    applyBooleanAttribute(element, name, value)
    return
  }
  if(Array.isArray(value)) {
    element.setAttribute(name, value.map((item) => String(item)).join(" "))
    return
  }
  if(name === "style" && typeof value === "object") {
    element.setAttribute(name, styleObjectToString(value as Record<string, unknown>))
    return
  }
  element.setAttribute(name, stringifyChild(value))
}

/**
 * The browser inserts a `<tbody>` between `<table>` and a bare `<tr>`; the
 * server tree and the client tree must contain it too, or hydration replays a
 * blueprint that cannot match the DOM the browser built.
 * https://html.spec.whatwg.org/multipage/tables.html#the-tbody-element
 */
const sectionFor = (parent: Node | ServerElement | ServerFragment, child: unknown): string | null => {
  const parentName = (parent instanceof ServerElement
      ? parent.tagName
      : (parent as { tagName?: string }).tagName)?.toLowerCase()
  if(parentName !== "table") {
    return null
  }
  const childName = child instanceof ServerElement
      ? child.tagName
      : typeof child === "object" && child !== null && "tagName" in (child as object)
          ? String((child as { tagName: string }).tagName).toLowerCase()
          : null
  return childName === "tr" ? "tbody" : null
}

const appendServerChild = (parent: ServerElement | ServerFragment, child: Child): void => {
  if(isSkippedChild(child)) {
    return
  }
  if(Array.isArray(child)) {
    appendServerChildren(parent, child)
    return
  }
  if(child instanceof Signal) {
    // Only an element can own a reactive slot: a fragment has no node to bind
    // to, and hydration needs the marker to belong to an element. A signal
    // directly inside a fragment (or as a portal's only content) is therefore
    // serialized as its initial text, which is all SSR could ever express.
    if(!(parent instanceof ServerElement)) {
      parent.append(stringifyChild(child.peek()))
      return
    }
    const markerIndex = parent.childNodes.length
    parent.ensureSignalChildren().set(markerIndex, child)
    parent.append(new ServerComment(HYDRATION_MARKER))
    // ServerText, not a string: the slot's initial text must not be merged
    // with the static text around it (see appendServerChildNodes).
    parent.append(new ServerText(stringifyChild(child.peek())))
    return
  }
  if(typeof child === "object") {
    const section = parent instanceof ServerElement ? sectionFor(parent, child) : null
    if(section !== null) {
      // Reuse the tbody already at the end, so consecutive rows share one.
      const last = parent.childNodes[parent.childNodes.length - 1]
      if(last instanceof ServerElement && last.tagName === section) {
        last.append(child as ServerElement)
        return
      }
      const wrapper = new ServerElement(section, (parent as ServerElement).namespaceURI)
      wrapper.append(child as ServerElement)
      parent.append(wrapper)
      return
    }
    parent.append(child as unknown as ServerElement | ServerFragment)
    return
  }
  parent.append(stringifyChild(child))
}

export const appendServerChildren = (parent: ServerElement | ServerFragment, children: Children, start = 0): void => {
  for(let index = start; index < children.length; index++) {
    const child = children[index]
    // Fast path: plain strings are by far the most common child kind.
    if(typeof child === "string") {
      parent.append(child)
      continue
    }
    appendServerChild(parent, child!)
  }
}

const buildServerElement = (
  tagName: string,
  namespace: string,
  props: Record<string, unknown>,
  children: Children,
  childStart = 0,
): ServerElement => {
  const element = new ServerElement(tagName, namespace)

  const hydrating = hydrationState.depth > 0
  // Skip the props loop for the shared EMPTY_PROPS sentinel.
  if(props !== EMPTY_PROPS) for(const name in props) {
    const value = props[name]
    if(value === undefined) {
      continue
    }
    if(!isValidAttributeName(name)) {
      // An invalid name cannot be serialized safely (it would split into several
      // attributes); failing loudly beats dropping the prop silently.
      throw new TypeError(`invalid attribute name ${JSON.stringify(name)} on <${tagName}>`)
    }
    if(hydrating) {
      (element.hydrationProps ??= []).push([name, value])
    }
    if(name === "ref") {
      continue
    }
    if(name === "innerHTML" && typeof value === "string") {
      element.append(new ServerRaw(value))
      continue
    }
    if(name === "value" && tagName === "textarea") {
      // <textarea> has no value content attribute: its initial value must be the
      // child text, or the element renders empty without JavaScript.
      const initial = isSignalLike(value) ? value.peek() : value
      if(initial !== null && initial !== undefined && initial !== "") {
        element.append(new ServerText(stringifyChild(initial)))
      }
      continue
    }
    if(typeof value === "function") {
      continue
    }
    if(isSignalLike(value)) {
      applyServerAttribute(element, name, value.peek())
      continue
    }
    if(typeof value === "string") {
      element.attributes[name] = value
      continue
    }
    applyServerAttribute(element, name, value)
  }

  appendServerChildren(element, children, childStart)
  return element
}

export type Tag<T extends keyof AllElementTagNameMap> = {
  (props: ElementAttributes<T>, ...children: Children): AllElementTagNameMap[T]
  (...children: Children): AllElementTagNameMap[T]
}

type TagArguments<T extends keyof AllElementTagNameMap> =
  [props: ElementAttributes<T>, ...children: Children]
  | Children

const looksLikeProps = (firstArgument: unknown): boolean => {
  // Ordered by failure frequency on the hot path (strings, null, arrays first).
  if(firstArgument === null || typeof firstArgument !== "object") {
    return false
  }
  if(Array.isArray(firstArgument) || "nodeType" in firstArgument) {
    return false
  }
  if(firstArgument instanceof Signal || "serialize" in firstArgument) {
    return false
  }
  return true
}

const EMPTY_PROPS: Record<string, unknown> = {}

export const tagFactory = <T extends keyof AllElementTagNameMap>(tagName: T): Tag<T> => {
  const tagNameString = String(tagName)

  return (...args: TagArguments<T>): AllElementTagNameMap[T] => {
    const firstArgument = args[0]
    const hasProps = looksLikeProps(firstArgument)
    const props = (hasProps ? firstArgument : EMPTY_PROPS) as Record<string, unknown>
    // Avoid args.slice allocation on the hot create path: pass the args array
    // with a start index into append helpers via a lightweight view.
    const childArgs = args as Children
    const childStart = hasProps ? 1 : 0

    const namespace = props.xmlns === undefined
        ? namespaceFor(tagNameString)
        : resolveNamespace(tagNameString, props.xmlns)

    if(typeof document === "undefined" || hydrationState.depth > 0) {
      return buildServerElement(tagNameString, namespace, props, childArgs, childStart) as unknown as AllElementTagNameMap[T]
    }
    return buildClientElement(tagNameString, namespace, props, childArgs, childStart) as unknown as AllElementTagNameMap[T]
  }
}
