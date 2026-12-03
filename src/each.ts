import { hydrationState } from "./internal/hydrationState.ts"
import { Signal, createEffect, type ReactiveHandle } from "./signal.ts"
import { ServerFragment, ServerRaw, ServerText } from "./server/element.ts"
import type { Child } from "./types.ts"
import { registerCleanup, runCleanupsFor } from "./utils/cleanup.ts"
import { hasBoundSubtree, takeBoundGeneration } from "./tagFactory.ts"

const EACH_ANCHOR_DATA = "ruri:each"

export interface EachOptions<T> {
  /**
   * Stable identity of an item across updates. Defaults to the item value
   * itself (objects are keyed by identity).
   */
  key?: (item: T) => unknown
}

export interface EachController<T> {
  items: Signal<readonly T[]>
  render: (item: T, index: Signal<number>) => Child
  options: EachOptions<T>
  rows: Array<Row<T>>
}

interface Row<T> {
  readonly key: unknown
  /**
   * The row's real DOM nodes, in order. Usually one element, but a render that
   * returns a fragment (or an array) contributes several siblings - those must
   * be tracked as a range or the DOM can no longer be replaced/removed.
   */
  nodes: Array<Node>
  /** First node of {@link nodes} (used by the fast paths). */
  node: Node
  /** Server rows only: top-level nodes their markup serializes to. */
  topLevelNodes: number
  readonly index: Signal<number>
  /**
   * True when the current row root has no event/signal bindings in its
   * subtree. Cached at create/replace time so tryPatchRow avoids DFS.
   */
  patchable: boolean
  /** Apply a new item / index; no-ops when both are unchanged. */
  update(item: T, index: number): void
  dispose(): void
}

/** Last node of a row range (the anchor for "insert after this row"). */
const lastNodeOf = (row: Row<any>): Node => row.nodes[row.nodes.length - 1]!

/**
 * The node a new row goes after, for a list ending with `rows`.
 *
 * A row may render nothing (an empty fragment), so the last *rendered* node is
 * not necessarily the last row's: scanning back keeps the append position
 * correct, and falls back to the anchor when no row rendered anything.
 */
const tailNodeOf = (rows: Array<Row<any>>, anchor: Comment): Node | null => {
  for(let index = rows.length - 1; index >= 0; index--) {
    const nodes = rows[index]!.nodes
    if(nodes.length > 0) {
      return nodes[nodes.length - 1]!
    }
  }
  // Nothing rendered at all: insert right after the anchor.
  return anchor
}

/** Removes every node of `row` from its parent. */
const removeRow = (row: Row<any>): void => {
  for(const node of row.nodes) {
    node.parentNode?.removeChild(node)
  }
}

const autoKeys = new WeakMap<object, symbol>()

/**
 * Identity key for an item that has none of its own.
 *
 * A `Symbol` (not a string like "#auto:0"): primitive items are keyed by their
 * own value, so a string item could collide with a generated key and hand one
 * item's row - and its row-local state - to a different item.
 */
const autoKeyOf = (item: object): symbol => {
  let key = autoKeys.get(item)
  if(key === undefined) {
    key = Symbol("ruri.each.item")
    autoKeys.set(item, key)
  }
  return key
}

const keyOf = <T>(controller: EachController<T>, item: T): unknown => {
  if(controller.options.key) {
    return controller.options.key(item)
  }
  if(item !== null && (typeof item === "object" || typeof item === "function")) {
    return autoKeyOf(item as object)
  }
  return item
}

/**
 * A reactive list renderer with keyed reconciliation:
 *
 * ```js
 * ul({}, each(todos, (todo) => li({}, todo.text)))
 * ```
 *
 * When the items signal changes, existing rows keep their DOM nodes and are
 * moved / updated / removed by key instead of being rebuilt.
 *
 * Every row owns a per-item signal: when an item object is replaced for an
 * existing key, only that row re-renders (its root node is swapped in place),
 * all other rows are left untouched. The render function must return a single
 * node (the row root).
 */
export const each = <T>(
  items: Signal<readonly T[]>,
  render: (item: T, index: Signal<number>) => Child,
  options: EachOptions<T> = {},
): Node => {
  const controller: EachController<T> = { items, render, options, rows: [] }

  if(typeof document === "undefined" || hydrationState.depth > 0) {
    const fragment = new EachFragment(controller)
    for(const [index, item] of items.peek().entries()) {
      const row = createRow(controller, item, index, { serverMode: true })
      fragment.append(row.node as unknown as string)
      fragment.rowNodeCounts.push(row.topLevelNodes)
    }
    return fragment as unknown as Node
  }

  const anchor = document.createComment(EACH_ANCHOR_DATA)
  subscribeReconciliation(anchor, controller)
  ownController.set(anchor, controller)
  anchorMounts.set(anchor, (): void => {
    reconcile(anchor, controller)
  })

  return anchor
}

export class EachFragment<T> extends ServerFragment {
  readonly controller: EachController<T>
  /**
   * Real DOM nodes each row serializes to, in row order.
   *
   * A row may span several siblings (a fragment row is `dt` + `dd`), and the
   * serialized markup flattens that structure - hydration needs the partition to
   * hand every row the nodes that belong to it.
   */
  rowNodeCounts: Array<number> = []

  constructor(controller: EachController<T>) {
    super()
    this.controller = controller
  }
}

/**
 * Runs the detached nodes' cleanups, reporting rather than throwing.
 *
 * The nodes are already out of the document and the row already tracks its new
 * ones; letting a user cleanup's error escape here would abort the reconcile.
 */
const disposeNodesIsolated = (nodes: Array<Node>): void => {
  for(const node of nodes) {
    try {
      runCleanupsFor(node)
    } catch(error) {
      console.error("[ruri] a node cleanup threw while replacing a row", error)
    }
  }
}

/**
 * Disposes one row during reconciliation, reporting rather than throwing.
 *
 * The row is already out of the DOM by now; rethrowing a user cleanup's error
 * from here would abort the reconcile and leave the list half-updated.
 */
const disposeRowIsolated = (row: Row<any>): void => {
  try {
    row.dispose()
  } catch(error) {
    console.error("[ruri] a row cleanup threw during reconciliation", error)
  }
}

/**
 * Runs every step even if one throws, then rethrows the first failure.
 *
 * Teardown is not optional: a row's user cleanup throwing must not leave the
 * remaining rows subscribed (that is the leak the teardown exists to prevent).
 */
const runAllIsolated = (steps: Array<() => void>): void => {
  let failure: { error: unknown } | null = null
  for(const step of steps) {
    try {
      step()
    } catch(error) {
      failure ??= { error }
    }
  }
  if(failure !== null) {
    throw failure.error
  }
}

const anchorMounts = new WeakMap<Comment, () => void>()

/**
 * Anchors whose items changed while they were detached. Reconciling them on
 * mount builds the rows the update asked for.
 */
const pendingReconciles = new WeakSet<Comment>()

/** Controller owning each live anchor (a mount may need to re-reconcile it). */
const ownController = new WeakMap<Comment, EachController<any>>()

/** Called by the element factory right after an each-anchor was attached. */
export const mountEachAnchor = (child: unknown): void => {
  if(child === null || typeof child !== "object" || (child as { nodeType?: number }).nodeType !== 8) {
    return
  }
  const anchor = child as Comment
  const mount = anchorMounts.get(anchor)
  if(mount === undefined) {
    return
  }
  anchorMounts.delete(anchor)
  mount()
  if(pendingReconciles.has(anchor)) {
    pendingReconciles.delete(anchor)
    reconcile(anchor, ownController.get(anchor)!)
  }
}

export const isEachFragment = (node: unknown): node is EachFragment<never> =>
  node instanceof EachFragment

/** Builds live rows referencing already-rendered nodes (used by hydration). */
/**
 * Builds live rows around already-rendered DOM (hydration).
 *
 * `ranges` maps each item to the nodes it rendered (a fragment row is several);
 * without it the list is assumed to be one node per item.
 */
export const initializeRows = <T>(
  anchor: Comment,
  controller: EachController<T>,
  nodes: Array<Node>,
  ranges?: Array<Array<Node>>,
): void => {
  const items = controller.items.peek()
  const rowNodes = ranges ?? items.map((_, index) => (nodes[index] === undefined ? [] : [nodes[index]!]))
  controller.rows = items.map((item, index) =>
      createRow(controller, item, index, { anchor, initialNodes: rowNodes[index] ?? [] }))
}

export const subscribeReconciliation = <T>(anchor: Comment, controller: EachController<T>): void => {
  const onChange = (): void => {
    reconcile(anchor, controller)
  }
  controller.items.subscribe(onChange)
  registerCleanup(anchor, () => {
    controller.items.unsubscribe(onChange)
    // Every row owns an effect that subscribes to whatever signals its render
    // function reads. Tearing the list down must dispose them, or the row
    // closures, their item objects and those signals stay alive after the DOM is
    // gone - so one row's failing cleanup must not strand the others.
    const rows = controller.rows
    controller.rows = []
    runAllIsolated(rows.map((row) => () => row.dispose()))
  })
}

/** True when an element has a single text child and no element children. */
const isPlainTextElement = (node: Node): boolean => {
  if(node.nodeType !== 1) {
    return false
  }
  const children = (node as ParentNode).childNodes
  if(children.length === 0) {
    return true
  }
  if(children.length !== 1) {
    return false
  }
  return children[0]!.nodeType === 3
}

/**
 * Fast path for the common list-row shape: same tag, at most one text child.
 * Updates text in place without attribute scans or recursive sameShape.
 */
const tryPatchPlainText = (current: Node, rendered: Node): boolean => {
  if(current.nodeType !== 1 || rendered.nodeType !== 1) {
    return false
  }
  const currentEl = current as Element
  const renderedEl = rendered as Element
  if(currentEl.tagName !== renderedEl.tagName) {
    return false
  }
  if(!isPlainTextElement(current) || !isPlainTextElement(rendered)) {
    return false
  }
  // Attribute-bearing rows fall through to the general path.
  if(currentEl.hasAttributes() || renderedEl.hasAttributes()) {
    return false
  }
  const currentText = currentEl.firstChild as Text | null
  const renderedText = renderedEl.firstChild as Text | null
  const next = renderedText?.data ?? ""
  if(currentText === null) {
    if(next !== "") {
      currentEl.append(document.createTextNode(next))
    }
  } else if(currentText.data !== next) {
    currentText.data = next
  }
  return true
}

/** Checks if two nodes have the same shape for patching optimization. */
const sameShape = (oldNode: Node, newNode: Node): boolean => {
  if(oldNode.nodeType !== newNode.nodeType) {
    return false
  }
  if(oldNode.nodeType === 3) {
    return true
  }
  if((oldNode as Element).tagName !== (newNode as Element).tagName) {
    return false
  }
  const oldChildren = (oldNode as ParentNode).childNodes
  const newChildren = (newNode as ParentNode).childNodes
  if(oldChildren.length !== newChildren.length) {
    return false
  }
  for(let index = 0; index < oldChildren.length; index++) {
    const oldChild = oldChildren[index]!
    const newChild = newChildren[index]!
    if(oldChild.nodeType === 8 || newChild.nodeType === 8 || hasBoundSubtree(oldChild) || hasBoundSubtree(newChild)) {
      return false
    }
    if(!sameShape(oldChild, newChild)) {
      return false
    }
  }
  return true
}

const patchInto = (oldNode: Node, newNode: Node): void => {
  if(oldNode.nodeType === 3) {
    const next = (newNode as Text).data
    if((oldNode as Text).data !== next) {
      ;(oldNode as Text).data = next
    }
    return
  }
  const element = oldNode as HTMLElement
  const source = newNode as HTMLElement

  // Skip attribute churn when neither side has attributes (common list rows).
  if(source.hasAttributes() || element.hasAttributes()) {
    for(const name of source.getAttributeNames()) {
      const value = source.getAttribute(name)
      if(element.getAttribute(name) !== value) {
        if(value === null) {
          element.removeAttribute(name)
        } else {
          element.setAttribute(name, value)
        }
      }
    }
    for(const name of element.getAttributeNames()) {
      if(source.getAttribute(name) === null) {
        element.removeAttribute(name)
      }
    }
  }

  // `value` / `checked` are DOM properties, not attributes: copying attributes
  // leaves a reused <input> showing the previous item's state.
  syncLiveProperty(element, source, "value")
  syncLiveProperty(element, source, "checked")

  const oldChildren = (oldNode as ParentNode).childNodes
  const newChildren = (newNode as ParentNode).childNodes
  for(let index = 0; index < oldChildren.length; index++) {
    patchInto(oldChildren[index]!, newChildren[index]!)
  }
}

/** Copies a form-control property when both nodes have it. */
const syncLiveProperty = (target: HTMLElement, source: HTMLElement, property: "value" | "checked"): void => {
  if(!(property in target) || !(property in source)) {
    return
  }
  const next = (source as unknown as Record<"value" | "checked", unknown>)[property]
  if((target as unknown as Record<"value" | "checked", unknown>)[property] !== next) {
    (target as unknown as Record<"value" | "checked", unknown>)[property] = next
  }
}

/**
 * Copies a freshly rendered row onto the existing row node when both trees
 * are structurally identical and free of listeners / reactive bindings.
 * Returns false when the caller must fall back to replacing the node.
 */
const tryPatchRow = (
  currentNode: Node,
  rendered: Node,
  currentPatchable?: boolean,
  renderedPatchable?: boolean,
): boolean => {
  try {
    if(currentPatchable === false || (currentPatchable === undefined && hasBoundSubtree(currentNode))) {
      return false
    }
    // The patchability of the *rendered* tree decides whether reusing the old
    // node is safe, so it is checked before any in-place fast path: patching a
    // plain-text row into one that just gained an event handler or a signal
    // binding silently drops the new binding.
    if(renderedPatchable === false || (renderedPatchable === undefined && hasBoundSubtree(rendered))) {
      return false
    }
    // Cheap path for <li>text</li>-style rows (relabel benchmark).
    if(tryPatchPlainText(currentNode, rendered)) {
      return true
    }
    if(!sameShape(currentNode, rendered)) {
      return false
    }
    patchInto(currentNode, rendered)
    return true
  } catch {
    return false
  }
}

/**
 * Lightweight stand-in for Signal used only while serializing SSR rows.
 * Render functions may read `.value` / `.peek`; writes and subscriptions are no-ops.
 * Avoids allocating a real Signal (+ Set) per row on the server path.
 */
const ssrSignal = <T>(value: T): Signal<T> => {
  const box = {
    get value(): T {
      return value
    },
    set value(_next: T) {
      /* SSR rows are immutable */
    },
    peek(): T {
      return value
    },
    subscribe(_fn: () => void): void {},
    unsubscribe(_fn: () => void): boolean {
      return false
    },
    dispose(): void {},
  }
  return box as unknown as Signal<T>
}

const createRow = <T>(
  controller: EachController<T>,
  item: T,
  index: number,
  options: {
    serverMode?: boolean
    anchor?: Comment
    /** The nodes the row starts with (one, or several for a fragment row). */
    initialNodes?: Array<Node>
  },
): Row<T> => {
  if(options.serverMode) {
    // SSR rows are never reconciled; skip real Signals and effects entirely.
    const indexSignal = ssrSignal(index)
    const rendered = renderRow(controller.render, item, indexSignal, true)
    // On the server a row is already-serialized markup, not a DOM node: append it
    // raw so the parent element does not escape it a second time.
    // `renderRow` hands back serialized markup for element rows, but a *string*
    // row is user text: the client makes it a text node, so SSR must emit it as
    // text (escaped) or `<img onerror=…>` in a list item becomes an element.
    const staticNode = (rendered.raw === false && rendered.nodes.length === 0
      ? new ServerText(rendered.serverText ?? "")
      : new ServerRaw(rendered.serverText ?? "")) as unknown as Node
    return {
      key: keyOf(controller, item),
      // The nodes the row stands for (a fragment row is two), which is what
      // hydration partitions the adopted DOM by.
      nodes: rendered.nodes.length > 0 ? rendered.nodes : [staticNode],
      node: staticNode,
      topLevelNodes: rendered.topLevelNodes,
      index: indexSignal,
      patchable: true,
      update: (): void => {},
      dispose: (): void => {},
    }
  }

  // Row item lives as a closed-over binding — not a Signal. The list controller
  // is the only writer; external code never observes per-row item signals.
  let currentItem = item
  // The lazy wrapper materializes the index Signal only when the render function
  // actually reads it, so no arity guess is needed: `Function#length` ignores
  // parameters with defaults (`(item, index = fallback) => …` reported 1 and
  // received a frozen NOOP_INDEX, freezing every row at index 0).
  let indexValue = index
  let indexSignal: Signal<number> | null = null
  const ensureIndex = (): Signal<number> => {
    if(indexSignal === null) {
      indexSignal = new Signal(indexValue)
    }
    return indexSignal
  }
  const indexRef: Signal<number> = {
    get value(): number {
      return ensureIndex().value
    },
    set value(next: number) {
      indexValue = next
      if(indexSignal !== null) {
        indexSignal.value = next
      }
    },
    peek(): number {
      return indexSignal === null ? indexValue : indexSignal.peek()
    },
    subscribe(fn: () => void): void {
      ensureIndex().subscribe(fn)
    },
    unsubscribe(fn: () => void): boolean {
      return indexSignal === null ? false : indexSignal.unsubscribe(fn)
    },
    dispose(): void {
      indexSignal?.dispose()
    },
  } as Signal<number>

  const anchor = options.anchor!
  // A row owns a *range* of sibling nodes: a fragment row (dt + dd, two <li>s,
  // …) contributes several. Tracking only the first would leave the rest of the
  // row in the DOM forever once it is replaced or removed.
  let nodes: Array<Node> = options.initialNodes ?? []
  const firstRendered = nodes[0] ?? null
  let firstRun = true
  let patchable = firstRendered === null ? true : !hasBoundSubtree(firstRendered)

  const row: Row<T> = {
    key: keyOf(controller, item),
    // Client rows never serialize; hydration uses the SSR counts.
    topLevelNodes: nodes.length,
    get nodes(): Array<Node> {
      return nodes
    },
    get node(): Node {
      return nodes[0]!
    },
    index: indexRef,
    patchable,
    update: (): void => {},
    dispose: (): void => {},
  }

  /** Replaces the row's real nodes with `rendered`, in place when possible. */
  const swapNodes = (rendered: Array<Node>): void => {
    const parent = anchor.parentNode
    const current = nodes
    if(parent !== null && current.length > 0) {
      const reference = current[0]!
      for(const node of rendered) {
        parent.insertBefore(node, reference)
      }
      for(const node of current) {
        node.parentNode?.removeChild(node)
      }
    }
    // Swap the tracked node list first: it is what the next update and the
    // removal path read, so a throwing user cleanup must not leave it pointing at
    // nodes that are no longer in the document.
    nodes = rendered
    disposeNodesIsolated(current)
  }

  // Fine-grained: the effect re-runs when signals read during render change,
  // or when update() replaces the item and calls handle.run().
  const handle: ReactiveHandle = createEffect((): void => {
    const boundBefore = takeBoundGeneration()
    const rendered = renderRow(controller.render, currentItem, indexRef, false)
    const renderedPatchable = takeBoundGeneration() === boundBefore
    const nextNodes = rendered.nodes

    if(firstRun) {
      firstRun = false
      if(nodes.length === 0) {
        nodes = nextNodes
        patchable = renderedPatchable
        row.patchable = patchable
        return
      }
      // Hydration adopted these nodes already; the throwaway tree is discarded.
      for(const node of nextNodes) {
        runCleanupsFor(node)
      }
      patchable = !nodes.some((node) => hasBoundSubtree(node))
      row.patchable = patchable
      return
    }

        // A single-node row can be patched in place; ranges are always swapped.
    if(nodes.length === 1 && nextNodes.length === 1) {
      const current = nodes[0]!
      const next = nextNodes[0]!
      if(next === current) {
        return
      }
      if(tryPatchRow(current, next, patchable, renderedPatchable)) {
        runCleanupsFor(next)
        return
      }
    }
    if(nextNodes.length === nodes.length && nextNodes.every((node: Node, index: number) => node === nodes[index])) {
      return
    }
    swapNodes(nextNodes)
    patchable = renderedPatchable
    row.patchable = patchable
  })

  row.update = (nextItem: T, nextIndex: number): void => {
    // Avoid double render when both item and index change: set the item first,
    // then write the index signal so its synchronous notify runs the effect once
    // with the new item. If only the item changes, run the effect explicitly.
    const itemChanged = !Object.is(currentItem, nextItem)
    const indexChanged = !Object.is(indexRef.peek(), nextIndex)
    if(itemChanged) {
      currentItem = nextItem
    }
    if(indexChanged) {
      indexRef.value = nextIndex
    }
    if(itemChanged && !indexChanged) {
      handle.run()
    }
  }

  row.dispose = (): void => {
    // Disposing the effect and the node cleanups are independent: a throwing user
    // cleanup must not skip the other half. `nodes` is left in place - the caller
    // has already removed them from the document (see disposeRowIsolated).
    runAllIsolated([
      () => handle.dispose(),
      ...nodes.map((node) => () => runCleanupsFor(node)),
    ])
  }
  return row
}

/**
 * Positions (indices into the given sequence) that belong to the longest
 * increasing subsequence - those rows do not need to move.
 */
const longestIncreasingSubsequence = (values: Array<number>): Set<number> => {
  const previous = new Int32Array(values.length).fill(-1)
  const tails: Array<number> = []
  const tailValues: Array<number> = []
  for(let index = 0; index < values.length; index++) {
    const value = values[index]!
    let low = 0
    let high = tailValues.length
    while(low < high) {
      const middle = (low + high) >> 1
      if(tailValues[middle]! < value) {
        low = middle + 1
      } else {
        high = middle
      }
    }
    if(low > 0) {
      previous[index] = tails[low - 1]!
    }
    tails[low] = index
    tailValues[low] = value
  }
  const keep = new Set<number>()
  for(let index = tails[tailValues.length - 1]!; index >= 0; index = previous[index]!) {
    keep.add(index)
  }
  return keep
}

const reconcile = <T>(anchor: Comment, controller: EachController<T>): void => {
  const parent = anchor.parentNode
  if(parent === null) {
    // Items changed before the anchor was mounted: rows created now could not be
    // inserted, and mounting would treat them as already-rendered. Reconcile
    // again right after mount instead (see mountEachAnchor).
    pendingReconciles.add(anchor)
    return
  }
  const nextItems = controller.items.peek()
  const oldRows = controller.rows

  // Shallow-copied arrays share item objects, so most updates only touch a
  // small region between an identical prefix and suffix. Trimming first keeps
  // everything below proportional to the changed region.
  const maxPrefix = Math.min(oldRows.length, nextItems.length)
  let prefix = 0
  while(prefix < maxPrefix && oldRows[prefix]!.key === keyOf(controller, nextItems[prefix] as T)) {
    prefix++
  }
  const maxSuffix = Math.min(oldRows.length - prefix, nextItems.length - prefix)
  let suffix = 0
  while(
    suffix < maxSuffix &&
    oldRows[oldRows.length - 1 - suffix]!.key === keyOf(controller, nextItems[nextItems.length - 1 - suffix] as T)
  ) {
    suffix++
  }

  const middleOldLen = oldRows.length - prefix - suffix
  const middleNewLen = nextItems.length - prefix - suffix

  // Same length, same key order for every row (e.g. relabel / field patch).
  // No structural work — just push updated items into existing rows.
  if(prefix === oldRows.length && prefix === nextItems.length) {
    for(let index = 0; index < oldRows.length; index++) {
      oldRows[index]!.update(nextItems[index] as T, index)
    }
    return
  }

  // --- Fast paths for pure tail mutations (no middle shuffle) ---------------
  // Append-only: shared full prefix, nothing to remove.
  if(suffix === 0 && middleOldLen === 0 && middleNewLen > 0) {
    const nextRows: Array<Row<T>> = oldRows.slice()
    // Insert after the last existing row (or after the anchor when empty).
    // `.nextSibling` of the last rendered node: an empty row renders nothing, so
    // the last row's own node list may be empty.
    const boundary: Node | null = tailNodeOf(oldRows, anchor)?.nextSibling ?? null
    const fragment = parent ? document.createDocumentFragment() : null
    for(let index = prefix; index < nextItems.length; index++) {
      const row = createRow(controller, nextItems[index] as T, index, { anchor })
      nextRows.push(row)
      fragment?.append(...row.nodes)
    }
    if(parent && fragment) {
      parent.insertBefore(fragment, boundary)
    }
    for(let index = prefix; index < nextRows.length; index++) {
      nextRows[index]!.update(nextItems[index] as T, index)
    }
    controller.rows = nextRows
    return
  }

  // Tail-remove only: shared prefix, nothing added, removed rows are a suffix.
  if(suffix === 0 && middleNewLen === 0 && middleOldLen > 0 && prefix + middleOldLen === oldRows.length) {
    for(let index = prefix; index < oldRows.length; index++) {
      const row = oldRows[index]!
      // Remove from the DOM first, then dispose: a user cleanup that throws must
      // not leave the row on screen, nor stop the remaining rows.
      removeRow(row)
      disposeRowIsolated(row)
    }
    const nextRows = oldRows.slice(0, prefix)
    for(let index = 0; index < nextRows.length; index++) {
      nextRows[index]!.update(nextItems[index] as T, index)
    }
    controller.rows = nextRows
    return
  }

  const middleOld = oldRows.slice(prefix, oldRows.length - suffix)

  // Match middle rows by key (single pass builds both maps).
  const rowByKey = new Map<unknown, Row<T>>()
  const middleOldIndexByKey = new Map<unknown, number>()
  for(let index = 0; index < middleOld.length; index++) {
    const row = middleOld[index]!
    rowByKey.set(row.key, row)
    middleOldIndexByKey.set(row.key, index)
  }
  const remaining = new Set(middleOld)

  const middleNextRows: Array<Row<T>> = []
  const reusedFlags: Array<boolean> = []
  /** Old-order index (within the middle region) of every reused row. */
  const reusedOldIndices: Array<number> = []

  for(let index = prefix; index < nextItems.length - suffix; index++) {
    const item = nextItems[index] as T
    const key = keyOf(controller, item)
    const existing = rowByKey.get(key)
    if(existing !== undefined) {
      remaining.delete(existing)
      middleNextRows.push(existing)
      reusedFlags.push(true)
      reusedOldIndices.push(middleOldIndexByKey.get(key) ?? -1)
      // Prevent duplicate-key collisions from reusing the same row twice.
      rowByKey.delete(key)
      continue
    }
    middleNextRows.push(createRow(controller, item, index, { anchor }))
    reusedFlags.push(false)
    reusedOldIndices.push(-1)
  }

  const lastOldRow = oldRows[oldRows.length - 1]
  // When suffix > 0 the region ends right before the first suffix row;
  // otherwise it ends at the very end of the old row run (null reference).
  let boundary: Node | null =
      lastOldRow === undefined
          ? anchor.nextSibling
          : suffix > 0
              ? oldRows[oldRows.length - suffix]!.nodes[0]!
              : lastNodeOf(lastOldRow).nextSibling

  for(const row of remaining) {
    // Same order as the tail path: the DOM change happens regardless of whether a
    // cleanup throws, and one failing row cannot strand the others.
    removeRow(row)
    disposeRowIsolated(row)
  }

  // Minimal-move reorder within the middle.
  // Skip the entire move pass when every reused row is already at its target
  // position and there are no newly created rows to insert (common CRUD path).
  let needsMove = false
  if(parent && middleNextRows.length > 0) {
    for(let position = 0; position < middleNextRows.length; position++) {
      if(!reusedFlags[position] || (reusedOldIndices[position] ?? -1) !== position) {
        needsMove = true
        break
      }
    }
  }

  // Small middles: skip LIS and move every non-identity position (cheaper than
  // allocating LIS structures for 1–2 movers like swap).
  // Large middles: LIS keeps the longest stable sequence in place.
  if(needsMove && parent && middleNextRows.length > 0) {
    const reusedPositions: Array<number> = []
    const oldIndexSequence: Array<number> = []
    for(let position = 0; position < middleNextRows.length; position++) {
      if(!reusedFlags[position]) {
        continue
      }
      reusedPositions.push(position)
      oldIndexSequence.push(reusedOldIndices[position] ?? -1)
    }

    const keptPositions = new Set<number>()
    const SMALL_MIDDLE = 8
    if(reusedPositions.length <= SMALL_MIDDLE) {
      // Keep a position only when it is already in increasing order relative
      // to the previous kept one (greedy, O(n), good enough for tiny middles).
      let last = -1
      for(let seqIndex = 0; seqIndex < reusedPositions.length; seqIndex++) {
        const oldIndex = oldIndexSequence[seqIndex]!
        if(oldIndex > last) {
          keptPositions.add(reusedPositions[seqIndex]!)
          last = oldIndex
        }
      }
    } else {
      const keep = longestIncreasingSubsequence(oldIndexSequence)
      for(const seqIndex of keep) {
        keptPositions.add(reusedPositions[seqIndex]!)
      }
    }

    let pending: Array<Node> = []
    const flushPending = (): void => {
      if(pending.length === 0) {
        return
      }
      const ordered = pending.reverse()
      const fragment = document.createDocumentFragment()
      for(const node of ordered) {
        fragment.append(node)
      }
      parent.insertBefore(fragment, boundary)
      boundary = ordered[0] ?? boundary
      pending = []
    }

    for(let position = middleNextRows.length - 1; position >= 0; position--) {
      const row = middleNextRows[position]!
      if(keptPositions.has(position)) {
        flushPending()
        boundary = row.nodes[0]!
        continue
      }
      pending.push(...row.nodes)
    }
    flushPending()
  }

  // Stitch prefix + reconciled middle + suffix back together.
  const nextRows: Array<Row<T>> = [
    ...oldRows.slice(0, prefix),
    ...middleNextRows,
    ...oldRows.slice(oldRows.length - suffix),
  ]

  // Applying new items last lets replaced rows swap their node in place
  // without interacting with the move pass above.
  // Signal setter skips notification when the value is === (same reference),
  // so unchanged items (same object) do not re-render their rows.
  for(let index = 0; index < nextRows.length; index++) {
    nextRows[index]!.update(nextItems[index] as T, index)
  }

  controller.rows = nextRows
}

/** What one row render produced: its real nodes. */
interface RowRender {
  nodes: Array<Node>
  /** Server-mode renders return serialized text instead of nodes. */
  serverText: string | null
  /**
   * Top-level nodes `serverText` serializes to.
   *
   * Not `nodes.length`: the server tree may nest fragments (they collapse),
   * contain empty ones (they vanish) or hold a raw child (it may emit several
   * elements). The browser parses exactly this many, and hydration partitions
   * the adopted DOM by it.
   */
  topLevelNodes: number
  /** Whether `serverText` is markup (false for a plain string row). */
  raw: boolean
}

/**
 * Top-level nodes a server tree node contributes to its parent's markup.
 *
 * A fragment is transparent (its children are emitted in its place) and an empty
 * one contributes nothing, which is why counting logical children is wrong.
 */
const countTopLevelServerNodes = (node: unknown): number => {
  if(node === null || node === undefined || typeof node === "boolean") {
    return 0
  }
  if(typeof node === "string" || typeof node === "number") {
    return 1
  }
  if(node instanceof ServerFragment) {
    let total = 0
    for(const child of node.childNodes) {
      total += countTopLevelServerNodes(child)
    }
    return total
  }
  return 1
}

const renderRow = <T>(
  render: (item: T, index: Signal<number>) => Child,
  item: T,
  indexSignal: Signal<number>,
  serverMode: boolean,
): RowRender => {
  const rendered = render(item, indexSignal) as Child
  if(rendered === null || rendered === undefined || typeof rendered === "boolean") {
    throw new TypeError("each() render must return a single element")
  }
  if(typeof rendered === "string" || typeof rendered === "number") {
    if(serverMode) {
      // `nodes` stays empty and `raw` is false: this is text, not markup.
      return { nodes: [], serverText: String(rendered), topLevelNodes: 1, raw: false }
    }
    return { nodes: [document.createTextNode(String(rendered))], serverText: null, topLevelNodes: 1, raw: false }
  }
  if((rendered as Node).nodeType === 11) {
    // A JSX fragment row: its children are moved out on insertion, so take the
    // snapshot now and treat the row as a range of siblings.
    const fragment = rendered as DocumentFragment
    const children = [...fragment.childNodes]
    return { nodes: children, serverText: null, topLevelNodes: children.length, raw: false }
  }
  if(serverMode) {
    // Server rows are appended as serialized text, so pass it through as well.
    // A JSX fragment row is a ServerFragment: its children are serialized where it
    // sits, so the top-level count is theirs, recursively.
    return {
      nodes: rendered instanceof ServerFragment ? rendered.childNodes as unknown as Array<Node> : [rendered as Node],
      serverText: (rendered as { serialize?: () => string }).serialize?.() ?? "",
      topLevelNodes: countTopLevelServerNodes(rendered),
      raw: true,
    }
  }
  return { nodes: [rendered as Node], serverText: null, topLevelNodes: 1, raw: false }
}
