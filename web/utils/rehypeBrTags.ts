import type { Element, Root, RootContent } from "hast";

// A literal <br> written in a message (agents use it for line breaks inside
// table cells, where markdown has no other way to break a line) becomes a real
// line break. MDView does not render raw HTML — every other tag still shows as
// text — so this lets exactly one harmless tag through: remark turns each
// inline tag into its own `raw` node, and only a node that is nothing but
// <br>, <br/> or <br /> is swapped for a <br> element. Code spans and blocks
// hold their content as text, not raw nodes, so a <br> written there stays
// literal.
const BR_RE = /^<br\s*\/?>$/i;

type Parent = { children: RootContent[] };

function walk(parent: Parent) {
  for (let i = 0; i < parent.children.length; i++) {
    const child = parent.children[i]!;
    if (child.type === "raw" && BR_RE.test(child.value.trim())) {
      const br: Element = {
        type: "element",
        tagName: "br",
        properties: {},
        children: [],
      };
      parent.children[i] = br;
    } else if ("children" in child && Array.isArray(child.children)) {
      walk(child as Parent);
    }
  }
}

export function rehypeBrTags() {
  return (tree: Root) => {
    walk(tree as unknown as Parent);
  };
}
