// A small in-house view layer: h() describes elements, patch() makes the
// real DOM match that description while reusing existing nodes, so focus,
// scroll positions, caret positions, and open <details> survive re-renders.
//
// Security: text only ever reaches the DOM through text nodes, and
// attributes through setAttribute. There is deliberately no way to pass
// markup: innerHTML-like properties, inline "on*" handler attributes, and
// javascript: URLs are rejected. Tag names, notes, dates, and other user
// data can therefore never be interpreted as HTML or script.

// A list item's identity among its siblings. Numbers and strings are
// distinct keys: 1 and "1" are two different items.
export type Key = string | number

export type ClassValue =
  | string
  | false
  | null
  | undefined
  | ClassValue[]
  | Record<string, boolean | null | undefined>

// An action: runs once the element is in the document, gets
// the new parameter on updates, and cleans up when the element is removed.
export interface ActionResult<P> {
  update?(parameter: P): void
  destroy?(): void
}

export type Action<P> = (node: HTMLElement, parameter: P) => ActionResult<P> | void

export interface ActionBinding {
  action: Action<never>
  parameter: unknown
}

export function action<P>(fn: Action<P>, parameter: P): ActionBinding
export function action(fn: Action<undefined>): ActionBinding
export function action<P>(fn: Action<P>, parameter?: P): ActionBinding {
  return { action: fn as Action<never>, parameter }
}

type EventHandlers = {
  [K in keyof HTMLElementEventMap]?: (event: HTMLElementEventMap[K]) => void
}

export interface Props {
  key?: Key
  class?: ClassValue
  style?: string
  // Receives the element once it is in the document, and null on removal.
  ref?: (node: HTMLElement | null) => void
  use?: ActionBinding[]
  on?: EventHandlers
  [attribute: string]: unknown
}

export interface VElement {
  kind: "element"
  tag: string
  key: Key | undefined
  props: Props
  children: VNode[]
  // Position identity among siblings, assigned by the parent's h() call.
  slot: string
  node: Element | null
}

export interface VText {
  kind: "text"
  text: string
  slot: string
  node: Text | null
}

export type VNode = VElement | VText

export type Child = VNode | string | number | boolean | null | undefined | Child[]

const svgNamespace = "http://www.w3.org/2000/svg"

// Attributes where presence means true. Every other attribute renders false
// as the string "false", which is what aria-* attributes need.
const booleanAttributes = new Set([
  "allowfullscreen",
  "autofocus",
  "checked",
  "disabled",
  "hidden",
  "inert",
  "multiple",
  "novalidate",
  "open",
  "readonly",
  "required",
  "selected"
])

const forbiddenProps = new Set(["innerhtml", "outerhtml", "srcdoc"])
const urlAttributes = new Set(["href", "src", "action", "formaction", "xlink:href"])
// Attributes that navigate, where a data: URL could carry a document.
const navigationAttributes = new Set(["href", "action", "formaction", "xlink:href"])
// Browsers drop ASCII tabs and newlines anywhere in a URL, and leading
// control characters and spaces, before they read the scheme, so the checks
// run on the URL the browser will actually see.
const scriptUrlPattern = /^[\u0000-\u0020]*(javascript|vbscript):/i
const dataUrlPattern = /^[\u0000-\u0020]*data:/i

function isUnsafeUrl(name: string, value: string) {
  const url = value.replace(/[\t\n\r]/g, "")

  return (
    scriptUrlPattern.test(url) ||
    (navigationAttributes.has(name) && dataUrlPattern.test(url))
  )
}

export function h(tag: string, props?: Props | null, ...children: Child[]): VElement {
  const normalized: VNode[] = []

  children.forEach((child, index) => normalizeChild(child, `${index}`, normalized))

  return {
    kind: "element",
    tag,
    key: props?.key,
    props: props ?? {},
    children: normalized,
    slot: "",
    node: null
  }
}

// Every argument position of h() is a slot, like a position in a template.
// A conditional child that renders nothing keeps its slot, so siblings after
// it are not mistaken for each other when it appears or disappears. Lists
// match items by key when given, else by index.
function normalizeChild(
  child: Child,
  slot: string,
  output: VNode[],
  listSlot?: string
) {
  if (child === null || child === undefined || typeof child === "boolean") {
    return
  }

  if (Array.isArray(child)) {
    child.forEach((item, index) =>
      normalizeChild(item, `${slot}.${index}`, output, slot)
    )
    return
  }

  if (typeof child === "string" || typeof child === "number") {
    output.push({ kind: "text", text: `${child}`, slot, node: null })
    return
  }

  child.slot =
    child.kind === "element" && child.key !== undefined
      ? `${listSlot ?? slot}:${typeof child.key === "number" ? "n" : "s"}${child.key}`
      : slot
  output.push(child)
}

export function classNames(value: ClassValue): string {
  if (!value) {
    return ""
  }

  if (typeof value === "string") {
    return value
  }

  if (Array.isArray(value)) {
    return value.map(classNames).filter(Boolean).join(" ")
  }

  return Object.entries(value)
    .filter(([, enabled]) => enabled)
    .map(([name]) => name)
    .join(" ")
}

interface ElementState {
  handlers: Map<string, (event: Event) => void>
  listener: (event: Event) => void
  actions: { binding: ActionBinding; result: ActionResult<unknown> | void }[]
}

const elementStates = new WeakMap<Element, ElementState>()

export interface PatchContext {
  // Called after every DOM event handler, so state changed by the handler
  // shows up in the next render.
  afterEvent: () => void
  // Mount work (actions, refs) that must wait until the node is attached.
  pending: (() => void)[]
}

function assertSafeProp(name: string, value: string | null) {
  const lower = name.toLowerCase()

  if (forbiddenProps.has(lower) || lower.startsWith("on")) {
    throw new Error(`Unsupported property: ${name}`)
  }

  // Checks the exact string setAttribute will write, so a non-string value
  // (an array, an object with toString) cannot slip a script URL past it.
  if (
    urlAttributes.has(lower) &&
    value !== null &&
    isUnsafeUrl(lower, value)
  ) {
    throw new Error(`Unsafe URL in ${name}`)
  }
}

function setAttribute(node: Element, name: string, value: unknown) {
  // Convert once: user-defined coercion can change on successive calls.
  const text = value === null || value === undefined ? null : `${value}`
  assertSafeProp(name, text)

  if (booleanAttributes.has(name)) {
    if (value) {
      node.setAttribute(name, "")
    } else {
      node.removeAttribute(name)
    }
    return
  }

  if (text === null) {
    node.removeAttribute(name)
  } else {
    node.setAttribute(name, text)
  }
}

const reservedProps = new Set([
  "key",
  "ref",
  "use",
  "on",
  "class",
  "style",
  "value",
  "checked"
])

function getState(node: Element, ctx: PatchContext): ElementState {
  let state = elementStates.get(node)

  if (!state) {
    const handlers = new Map<string, (event: Event) => void>()
    state = {
      handlers,
      listener: (event: Event) => {
        handlers.get(event.type)?.(event)
        ctx.afterEvent()
      },
      actions: []
    }
    elementStates.set(node, state)
  }

  return state
}

function updateHandlers(
  node: Element,
  oldOn: EventHandlers | undefined,
  newOn: EventHandlers | undefined,
  ctx: PatchContext
) {
  if (!oldOn && !newOn) {
    return
  }

  const state = getState(node, ctx)

  for (const type of Object.keys(oldOn ?? {})) {
    if (!newOn || !(type in newOn)) {
      state.handlers.delete(type)
      node.removeEventListener(type, state.listener)
    }
  }

  for (const [type, handler] of Object.entries(newOn ?? {})) {
    if (!state.handlers.has(type)) {
      node.addEventListener(type, state.listener)
    }

    state.handlers.set(type, handler as (event: Event) => void)
  }
}

function updateProps(
  node: Element,
  oldProps: Props,
  newProps: Props,
  ctx: PatchContext,
  isNew: boolean
) {
  const oldClass = isNew ? "" : classNames(oldProps.class)
  const newClass = classNames(newProps.class)

  if (isNew ? newClass !== "" : oldClass !== newClass) {
    if (newClass) {
      node.setAttribute("class", newClass)
    } else {
      node.removeAttribute("class")
    }
  }

  if (isNew ? newProps.style !== undefined : oldProps.style !== newProps.style) {
    setAttribute(node, "style", newProps.style ?? null)
  }

  for (const name of Object.keys(oldProps)) {
    if (!reservedProps.has(name) && !(name in newProps)) {
      setAttribute(node, name, null)
    }
  }

  for (const [name, value] of Object.entries(newProps)) {
    if (reservedProps.has(name) || (!isNew && oldProps[name] === value)) {
      continue
    }

    setAttribute(node, name, value)
  }

  if ("checked" in newProps && (isNew || oldProps.checked !== newProps.checked)) {
    const input = node as HTMLInputElement
    const checked = Boolean(newProps.checked)

    if (input.checked !== checked) {
      input.checked = checked
    }
  }

  updateHandlers(node, isNew ? undefined : oldProps.on, newProps.on, ctx)
}

// Value goes on after the children, so a <select> already has the option
// it should select.
function updateValue(node: Element, oldProps: Props, newProps: Props, isNew: boolean) {
  if (!("value" in newProps)) {
    return
  }

  const field = node as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement
  const value =
    newProps.value === null || newProps.value === undefined
      ? ""
      : `${newProps.value}`

  if (node instanceof HTMLSelectElement) {
    if (field.value !== value) {
      field.value = value
    }
    return
  }

  if ((isNew || oldProps.value !== newProps.value) && field.value !== value) {
    field.value = value
  }
}

function queueMount(node: Element, props: Props, ctx: PatchContext) {
  if (!props.use?.length && !props.ref) {
    return
  }

  ctx.pending.push(() => {
    if (props.use?.length) {
      const state = getState(node, ctx)

      for (const binding of props.use) {
        const result = binding.action(
          node as HTMLElement,
          binding.parameter as never
        )

        // The action itself can tear the node down (for example by
        // destroying the root). Its cleanup was not registered yet, so run
        // it now and mount nothing more on the released node.
        if (elementStates.get(node) !== state) {
          result?.destroy?.()
          return
        }

        state.actions.push({ binding, result })
      }
    }

    props.ref?.(node as HTMLElement)
  })
}

function updateMount(
  node: Element,
  oldProps: Props,
  newProps: Props,
  ctx: PatchContext
) {
  // Refs are usually fresh closures each render; only a removed ref is
  // cleared, a present one is simply pointed at the node again.
  if (newProps.ref) {
    if (oldProps.ref !== newProps.ref) {
      newProps.ref(node as HTMLElement)
    }
  } else {
    oldProps.ref?.(null)
  }

  const oldUse = oldProps.use ?? []
  const newUse = newProps.use ?? []

  if (oldUse.length === 0 && newUse.length === 0) {
    return
  }

  const state = getState(node, ctx)
  const sameActions =
    oldUse.length === newUse.length &&
    oldUse.every((binding, index) => binding.action === newUse[index].action)

  if (sameActions) {
    state.actions.forEach((entry, index) => {
      const binding = newUse[index]

      if (entry.binding.parameter !== binding.parameter) {
        entry.result?.update?.(binding.parameter)
      }

      entry.binding = binding
    })
    return
  }

  for (const entry of state.actions) {
    entry.result?.destroy?.()
  }

  state.actions = []
  queueMount(node, { use: newUse }, ctx)
}

function createNode(vnode: VNode, ctx: PatchContext, inSvg: boolean): Node {
  if (vnode.kind === "text") {
    vnode.node = document.createTextNode(vnode.text)
    return vnode.node
  }

  const svg = inSvg || vnode.tag === "svg"
  const node = svg
    ? document.createElementNS(svgNamespace, vnode.tag)
    : document.createElement(vnode.tag)

  vnode.node = node
  updateProps(node, {}, vnode.props, ctx, true)

  for (const child of vnode.children) {
    node.appendChild(createNode(child, ctx, svg && vnode.tag !== "foreignObject"))
  }

  updateValue(node, {}, vnode.props, true)
  queueMount(node, vnode.props, ctx)

  return node
}

// Runs cleanup for a subtree that is leaving the document: action destroy
// hooks, refs set to null, and every listener removed.
function releaseNode(vnode: VNode) {
  if (vnode.kind === "text" || !vnode.node) {
    return
  }

  for (const child of vnode.children) {
    releaseNode(child)
  }

  const state = elementStates.get(vnode.node)

  if (state) {
    for (const entry of state.actions) {
      entry.result?.destroy?.()
    }

    for (const type of state.handlers.keys()) {
      vnode.node.removeEventListener(type, state.listener)
    }

    state.actions = []
    state.handlers.clear()
    elementStates.delete(vnode.node)
  }

  vnode.props.ref?.(null)
}

function removeNode(parent: Node, vnode: VNode) {
  releaseNode(vnode)

  if (vnode.node && vnode.node.parentNode === parent) {
    parent.removeChild(vnode.node)
  }
}

function sameKind(left: VNode, right: VNode) {
  return (
    left.kind === right.kind &&
    (left.kind === "text" || left.tag === (right as VElement).tag)
  )
}

function patchNode(oldNode: VNode, newNode: VNode, ctx: PatchContext, inSvg: boolean) {
  if (oldNode.kind === "text" || newNode.kind === "text") {
    const text = oldNode.node as Text
    newNode.node = text

    if ((oldNode as VText).text !== (newNode as VText).text) {
      text.nodeValue = (newNode as VText).text
    }
    return
  }

  const node = oldNode.node as Element
  const svg = inSvg || newNode.tag === "svg"

  newNode.node = node
  updateProps(node, oldNode.props, newNode.props, ctx, false)
  patchChildren(
    node,
    oldNode.children,
    newNode.children,
    ctx,
    svg && newNode.tag !== "foreignObject"
  )
  updateValue(node, oldNode.props, newNode.props, false)
  updateMount(node, oldNode.props, newNode.props, ctx)
}

export function patchChildren(
  parent: Node,
  oldChildren: VNode[],
  newChildren: VNode[],
  ctx: PatchContext,
  inSvg = false
) {
  // Fast path: same slots in the same order, the common case for a
  // re-render that only changed text or attributes.
  if (
    oldChildren.length === newChildren.length &&
    oldChildren.every((child, index) => child.slot === newChildren[index].slot)
  ) {
    oldChildren.forEach((oldChild, index) => {
      const newChild = newChildren[index]

      if (sameKind(oldChild, newChild)) {
        patchNode(oldChild, newChild, ctx, inSvg)
      } else {
        const node = createNode(newChild, ctx, inSvg)
        releaseNode(oldChild)
        parent.replaceChild(node, oldChild.node as Node)
      }
    })
    return
  }

  const oldBySlot = new Map<string, VNode>()
  // Repeated keys give siblings the same slot; only one can be reused, so
  // the others are removed instead of being left behind untracked.
  const unmatched: VNode[] = []

  for (const child of oldChildren) {
    const previous = oldBySlot.get(child.slot)

    if (previous) {
      unmatched.push(previous)
    }

    oldBySlot.set(child.slot, child)
  }

  for (const newChild of newChildren) {
    const oldChild = oldBySlot.get(newChild.slot)

    if (oldChild && sameKind(oldChild, newChild)) {
      oldBySlot.delete(newChild.slot)
      patchNode(oldChild, newChild, ctx, inSvg)
    } else {
      createNode(newChild, ctx, inSvg)
    }
  }

  for (const oldChild of [...unmatched, ...oldBySlot.values()]) {
    removeNode(parent, oldChild)
  }

  placeInOrder(
    parent,
    newChildren.map((child) => child.node as Node)
  )
}

// Puts the nodes in order, moving as few as possible. Moving a node detaches
// it for a moment, which makes the browser drop focus, so the node holding
// focus (or containing it) never moves: the others are placed around it.
function placeInOrder(parent: Node, nodes: Node[]) {
  const active = parent.ownerDocument?.activeElement ?? null
  const pinned = active
    ? nodes.findIndex((node) => node === active || node.contains(active))
    : -1

  if (pinned === -1) {
    let cursor = parent.firstChild

    for (const node of nodes) {
      if (node === cursor) {
        cursor = cursor.nextSibling
      } else {
        parent.insertBefore(node, cursor)
      }
    }
    return
  }

  for (let index = pinned - 1; index >= 0; index -= 1) {
    const next = nodes[index + 1]

    if (nodes[index].nextSibling !== next) {
      parent.insertBefore(nodes[index], next)
    }
  }

  for (let index = pinned + 1; index < nodes.length; index += 1) {
    const previous = nodes[index - 1]

    if (previous.nextSibling !== nodes[index]) {
      parent.insertBefore(nodes[index], previous.nextSibling)
    }
  }
}

// Normalizes a render result into the root's child list.
export function toChildren(content: Child): VNode[] {
  return h("root", null, content).children
}

export function releaseChildren(parent: Node, children: VNode[]) {
  for (const child of children) {
    removeNode(parent, child)
  }
}
