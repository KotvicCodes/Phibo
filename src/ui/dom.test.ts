// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest"
import { createRoot, listen, memo, mountComponent, type Component } from "./component"
import { action, classNames, h, type Child } from "./dom"

function setup(render: () => Child) {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container, render)
  root.flush(true)
  return { container, root }
}

afterEach(() => {
  document.body.replaceChildren()
})

describe("h and createRoot", () => {
  it("renders user data as text, never as markup", () => {
    const tag = "<img src=x onerror=alert(1)>"
    const { container } = setup(() =>
      h("ul", null, h("li", { title: tag, "data-tag": tag }, tag))
    )

    const item = container.querySelector("li")!
    expect(item.textContent).toBe(tag)
    expect(item.childNodes).toHaveLength(1)
    expect(item.firstChild?.nodeType).toBe(Node.TEXT_NODE)
    expect(container.querySelector("img")).toBeNull()
    expect(item.getAttribute("title")).toBe(tag)
    expect(container.innerHTML).toContain("&lt;img src=x onerror=alert(1)&gt;")
  })

  it("rejects markup properties, inline handlers, and script URLs", () => {
    expect(() => setup(() => h("div", { innerHTML: "<b>x</b>" }))).toThrow()
    expect(() => setup(() => h("div", { onclick: "alert(1)" }))).toThrow()
    expect(() => setup(() => h("a", { href: " javascript:alert(1)" }))).toThrow()
    expect(() => setup(() => h("a", { href: "https://example.com" }))).not.toThrow()
  })

  it("rejects script URLs hidden by tabs, newlines, carriage returns, or case", () => {
    for (const href of [
      "java\tscript:alert(1)",
      "java\nscript:alert(1)",
      "java\rscript:alert(1)",
      "\n\tJaVa\r\nScRiPt:alert(1)",
      "\u0000 javascript:alert(1)",
      "VBScript:msgbox(1)",
      "vb\nscript:msgbox(1)"
    ]) {
      expect(() => setup(() => h("a", { href })), JSON.stringify(href)).toThrow()
    }

    expect(() => setup(() => h("img", { src: "java\nscript:alert(1)" }))).toThrow()
  })

  it("rejects data URLs where they would navigate but allows them as images", () => {
    expect(() => setup(() => h("a", { href: "data:text/html,<script>alert(1)</script>" }))).toThrow()
    expect(() => setup(() => h("a", { href: "da\nta:text/html,x" }))).toThrow()
    expect(() => setup(() => h("form", { action: "DATA:text/html,x" }))).toThrow()
    expect(() => setup(() => h("img", { src: "data:image/png;base64,AAAA" }))).not.toThrow()
  })

  it("checks the string a non-string url value turns into", () => {
    expect(() => setup(() => h("a", { href: ["javascript:alert(1)"] }))).toThrow()
    expect(() =>
      setup(() => h("a", { href: { toString: () => "java\nscript:alert(1)" } }))
    ).toThrow()
    expect(() => setup(() => h("a", { href: undefined }))).not.toThrow()
  })

  it("writes the same URL string that passed validation", () => {
    const toString = vi.fn()
      .mockReturnValueOnce("https://example.com")
      .mockReturnValue("javascript:alert(1)")
    const { container } = setup(() => h("a", { href: { toString } }))

    expect(container.querySelector("a")?.getAttribute("href")).toBe("https://example.com")
    expect(toString).toHaveBeenCalledTimes(1)
  })

  it("treats number and string keys as different items", () => {
    let keys: (string | number)[] = [1, "1"]
    const { container, root } = setup(() =>
      h("ul", null, keys.map((key) => h("li", { key }, `${typeof key}`)))
    )

    keys = [1, "1", 2]
    root.flush(true)

    expect(Array.from(container.querySelectorAll("li")).map((li) => li.textContent)).toEqual([
      "number",
      "string",
      "number"
    ])
  })

  it("removes every old node when siblings repeat a key", () => {
    let keys = ["a", "a"]
    const { container, root } = setup(() =>
      h("ul", null, keys.map((key, index) => h("li", { key }, `${index}`)))
    )

    keys = ["a", "b", "c"]
    root.flush(true)

    expect(container.querySelectorAll("li")).toHaveLength(3)
  })

  it("stops mounting once a mount callback destroys the root", () => {
    const mounted: string[] = []
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container, () => [
      h("p", { ref: (node) => node && root.destroy() }),
      h("p", { use: [action(() => void mounted.push("late"))] })
    ])

    root.flush(true)

    expect(mounted).toEqual([])
    expect(container.childNodes).toHaveLength(0)
  })

  it("runs an action's cleanup when its own initializer destroyed the root", () => {
    const events: string[] = []
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container, () =>
      h("p", {
        use: [
          action(() => {
            events.push("init")
            root.destroy()
            return { destroy: () => events.push("destroy") }
          })
        ]
      })
    )

    root.flush(true)

    expect(events).toEqual(["init", "destroy"])
  })

  it("renders boolean, aria, class, and style attributes", () => {
    let pressed = true
    const { container, root } = setup(() =>
      h("button", {
        class: ["chip", { active: pressed, crossed: false }],
        disabled: !pressed,
        "aria-pressed": pressed,
        style: pressed ? "width: 10%" : undefined
      })
    )
    const button = container.querySelector("button")!

    expect(button.className).toBe("chip active")
    expect(button.hasAttribute("disabled")).toBe(false)
    expect(button.getAttribute("aria-pressed")).toBe("true")
    expect(button.getAttribute("style")).toBe("width: 10%")

    pressed = false
    root.flush(true)

    expect(button.className).toBe("chip")
    expect(button.hasAttribute("disabled")).toBe(true)
    expect(button.getAttribute("aria-pressed")).toBe("false")
    expect(button.hasAttribute("style")).toBe(false)
  })

  it("updates text in place and keeps keyed nodes when reordering", () => {
    let items = ["a", "b", "c"]
    const { container, root } = setup(() =>
      h("ul", null, items.map((item) => h("li", { key: item }, item.toUpperCase())))
    )
    const [a, b, c] = Array.from(container.querySelectorAll("li"))

    items = ["c", "a", "d", "b"]
    root.flush(true)

    const after = Array.from(container.querySelectorAll("li"))
    expect(after.map((node) => node.textContent)).toEqual(["C", "A", "D", "B"])
    expect(after[0]).toBe(c)
    expect(after[1]).toBe(a)
    expect(after[3]).toBe(b)

    items = ["a"]
    root.flush(true)
    expect(Array.from(container.querySelectorAll("li"))).toEqual([a])
  })

  it("keeps focus on a keyed item that moves in a reorder", () => {
    let items = ["a", "b", "c", "d"]
    const { container, root } = setup(() =>
      h(
        "ul",
        null,
        items.map((item) =>
          h("li", { key: item }, h("button", { "data-item": item }, item))
        )
      )
    )
    const list = container.querySelector("ul")!
    const focused = container.querySelector<HTMLButtonElement>('[data-item="b"]')!
    const moved = vi.spyOn(list, "insertBefore")

    focused.focus()
    items = ["d", "c", "b", "a"]
    root.flush(true)

    expect(Array.from(list.children).map((node) => node.textContent)).toEqual([
      "d",
      "c",
      "b",
      "a"
    ])
    expect(moved.mock.calls.some(([node]) => node === focused.parentNode)).toBe(false)
    expect(document.activeElement).toBe(focused)

    items = ["b", "e", "d"]
    root.flush(true)

    expect(Array.from(list.children).map((node) => node.textContent)).toEqual([
      "b",
      "e",
      "d"
    ])
    expect(document.activeElement).toBe(focused)
    moved.mockRestore()
  })

  it("keeps the slots of siblings stable around conditional children", () => {
    let show = false
    const { container, root } = setup(() =>
      h(
        "div",
        null,
        show && h("p", null, "first"),
        h("p", { class: "second" }, "second")
      )
    )
    const second = container.querySelector(".second")

    show = true
    root.flush(true)

    expect(container.querySelector(".second")).toBe(second)
    expect(container.textContent).toBe("firstsecond")
  })

  it("does not overwrite what the user typed unless the bound value changes", () => {
    let value = "start"
    const { container, root } = setup(() =>
      h("input", {
        value,
        on: {
          input: (event) =>
            (value = (event.currentTarget as HTMLInputElement).value)
        }
      })
    )
    const input = container.querySelector("input")!

    input.focus()
    input.value = "typed"
    root.flush(true)
    expect(input.value).toBe("typed")
    expect(document.activeElement).toBe(input)

    input.dispatchEvent(new Event("input"))
    expect(value).toBe("typed")

    value = ""
    root.flush(true)
    expect(input.value).toBe("")
  })

  it("selects the option matching value after rendering the options", () => {
    let options = ["x", "y"]
    let value = "y"
    const { container, root } = setup(() =>
      h(
        "select",
        { value },
        options.map((option) => h("option", { value: option }, option))
      )
    )
    const select = container.querySelector("select")!

    expect(select.value).toBe("y")

    options = ["x", "y", "z"]
    value = "z"
    root.flush(true)
    expect(select.value).toBe("z")
  })

  it("re-renders after DOM event handlers", async () => {
    let count = 0
    const { container } = setup(() =>
      h("button", { on: { click: () => (count += 1) } }, `${count}`)
    )
    const button = container.querySelector("button")!

    button.click()
    await Promise.resolve()
    expect(button.textContent).toBe("1")
  })

  it("runs actions and refs once attached and cleans them up", () => {
    const events: string[] = []
    const track = (node: HTMLElement, parameter: string) => {
      events.push(`init ${parameter} ${node.isConnected}`)
      return {
        update: (next: string) => events.push(`update ${next}`),
        destroy: () => events.push("destroy")
      }
    }
    let parameter = "a"
    let show = true
    let ref: HTMLElement | null = null
    const { root } = setup(() =>
      show
        ? h("div", {
            use: [action(track, parameter)],
            ref: (node) => (ref = node)
          })
        : null
    )

    expect(ref).toBeInstanceOf(HTMLElement)
    parameter = "b"
    root.flush(true)
    show = false
    root.flush(true)

    expect(events).toEqual(["init a true", "update b", "destroy"])
    expect(ref).toBeNull()
  })

  it("removes element listeners when a node leaves and on root destroy", () => {
    const removed = vi.spyOn(HTMLElement.prototype, "removeEventListener")
    let show = true
    const { root } = setup(() =>
      h(
        "div",
        null,
        show && h("button", { on: { click: () => undefined } }),
        h("span", { on: { mouseenter: () => undefined } })
      )
    )

    show = false
    root.flush(true)
    expect(removed).toHaveBeenCalledWith("click", expect.any(Function))

    root.destroy()
    expect(removed).toHaveBeenCalledWith("mouseenter", expect.any(Function))
    removed.mockRestore()
  })

  it("builds class names from strings, lists, and maps", () => {
    expect(classNames(["a", false, { b: true, c: null }, ["d"]])).toBe("a b d")
  })
})

describe("component lifecycle", () => {
  it("mounts, updates, and destroys a component with its listeners", async () => {
    const container = document.createElement("div")
    let destroyed = false
    let keydowns = 0

    function createCounter(
      props: { label: string },
      invalidate: () => void
    ): Component<{ label: string }> {
      let current = props
      const stop = listen(window, "keydown", () => {
        keydowns += 1
        invalidate()
      })

      return {
        update(next) {
          current = next
        },
        render: () => h("p", null, `${current.label} ${keydowns}`),
        destroy() {
          stop()
          destroyed = true
        }
      }
    }

    const mounted = mountComponent(container, createCounter, { label: "Keys" })
    expect(container.textContent).toBe("Keys 0")

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }))
    await Promise.resolve()
    expect(container.textContent).toBe("Keys 1")

    mounted.update({ label: "Presses" })
    await Promise.resolve()
    expect(container.textContent).toBe("Presses 1")

    mounted.destroy()
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }))
    expect(keydowns).toBe(1)
    expect(destroyed).toBe(true)
    expect(container.childNodes).toHaveLength(0)
  })

  it("memo retries a computation that threw instead of serving a stale result", () => {
    const compute = vi.fn((value: string) => {
      if (value === "b" && compute.mock.calls.length === 2) {
        throw new Error("failed")
      }

      return value.toUpperCase()
    })
    const cached = memo(compute)

    expect(cached("a")).toBe("A")
    expect(() => cached("b")).toThrow("failed")
    expect(cached("b")).toBe("B")
    expect(compute).toHaveBeenCalledTimes(3)
  })

  it("memo recomputes only when an argument changes identity", () => {
    const compute = vi.fn((list: number[], factor: number) =>
      list.map((value) => value * factor)
    )
    const cached = memo(compute)
    const list = [1, 2]

    expect(cached(list, 2)).toEqual([2, 4])
    expect(cached(list, 2)).toBe(cached(list, 2))
    expect(compute).toHaveBeenCalledTimes(1)
    cached([1, 2], 2)
    expect(compute).toHaveBeenCalledTimes(2)
  })
})
