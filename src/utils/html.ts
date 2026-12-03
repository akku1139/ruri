/**
 * Attribute names that may appear in serialized markup: a leading letter,
 * followed by anything but whitespace, quotes, `/`, `>` or `=` - those would
 * terminate the name and turn the rest into further attributes
 * (`"data-x onmouseover"` → a real `onmouseover`).
 *
 * https://html.spec.whatwg.org/multipage/syntax.html#syntax-attribute-name
 */
export const ATTRIBUTE_NAME_PATTERN: RegExp = /^[a-zA-Z][^\s"'/>=]*$/

export const isValidAttributeName = (name: string): boolean =>
  ATTRIBUTE_NAME_PATTERN.test(name)
