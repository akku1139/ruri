// HTML parser helpers for the shim DOM. The parser itself lives in dom-shim.ts
// (the shim needs it for `innerHTML`); this module keeps the historical import
// site for tests that only parse SSR markup.
import { parseHtml, ShimComment, ShimElement, ShimText, type ShimNode } from "./dom-shim.ts"

export { parseHtml, ShimText, ShimComment, ShimElement, type ShimNode }

export const firstElementChild = (node: ShimNode): ShimElement => {
  for(const child of (node as ShimElement).childNodes ?? []) {
    if(child instanceof ShimElement && !child.tagName.startsWith("#")) {
      return child
    }
  }
  throw new Error("no element child")
}
