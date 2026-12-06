// Svelte action reporting an element's content width whenever it changes,
// so charts redraw at the new size instead of stretching.
export function observeWidth(node: HTMLElement, onWidth: (width: number) => void) {
  let callback = onWidth
  const observer = new ResizeObserver((entries) => {
    const width = entries[entries.length - 1]?.contentRect.width

    if (width !== undefined) {
      callback(width)
    }
  })

  observer.observe(node)
  callback(node.clientWidth)

  return {
    update(next: (width: number) => void) {
      callback = next
    },
    destroy() {
      observer.disconnect()
    }
  }
}
