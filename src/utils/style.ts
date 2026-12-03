const toKebabCase = (property: string): string =>
  property.startsWith("--")
      ? property
      : property.replaceAll(/[A-Z]/g, (upper) => `-${upper.toLowerCase()}`)

export const styleObjectToString = (style: Record<string, unknown>): string =>
  Object.entries(style)
      .map(([property, value]) => `${toKebabCase(property)}: ${String(value)}`)
      .join("; ")

/**
 * Replaces an element's inline style with `style`.
 *
 * Replaces, not merges: a signal-driven style object must not keep properties
 * that were dropped from the object (`{ color: "red" }` -> `{ background: … }`).
 * Custom properties (`--accent`) are only assignable through setProperty, so
 * every entry goes through it rather than an object assignment.
 */
export const applyStyleObject = (element: Element, style: Record<string, unknown>): void => {
  const declaration = (element as HTMLElement).style
  if(declaration === undefined) {
    element.setAttribute("style", styleObjectToString(style))
    return
  }
  const next = new Map<string, string>()
  for(const [property, value] of Object.entries(style)) {
    if(value === null || value === undefined) {
      continue
    }
    next.set(property.startsWith("--") ? property : toKebabCase(property), String(value))
  }
  // Clear everything first so removed properties actually disappear.
  for(let index = declaration.length - 1; index >= 0; index--) {
    const property = declaration.item(index)
    if(property !== "" && !next.has(property)) {
      declaration.removeProperty(property)
    }
  }
  for(const [property, value] of next) {
    declaration.setProperty(property, value)
  }
}
