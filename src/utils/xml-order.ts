import sax from 'sax';

/**
 * xml2js groups same-named siblings, so a rebuilt document turns A,B,A into A,A,B.
 * These helpers record where a saved document interleaves siblings and put a
 * rebuilt document's elements back into that order, moving whole elements only.
 */
export interface ElementOrder {
	name: string;
	key?: string;
	children: ElementOrder[];
	/** This element or a descendant interleaves differently named siblings. */
	interleaved: boolean;
}

interface ElementSpan extends ElementOrder {
	/** Index of the element's `<`. */
	start: number;
	/** Index just past the element's final `>`. */
	end: number;
	children: ElementSpan[];
}

// Scrivener identifies binder items by UUID (3.x) or ID (2.x); labels and statuses by ID.
const KEY_ATTRIBUTES = ['UUID', 'ID'] as const;

function parseSpans(xml: string): ElementSpan | undefined {
	const parser = sax.parser(true, { position: true });
	const stack: ElementSpan[] = [];
	let root: ElementSpan | undefined;
	parser.onerror = (error) => {
		throw error;
	};
	parser.onopentag = (tag) => {
		const attributes = tag.attributes as Record<string, string>;
		const key = KEY_ATTRIBUTES.map((name) => attributes[name]).find(
			(value) => value !== undefined
		);
		const span: ElementSpan = {
			name: tag.name,
			key,
			children: [],
			interleaved: false,
			start: parser.startTagPosition - 1,
			end: -1,
		};
		stack[stack.length - 1]?.children.push(span);
		root ??= span;
		stack.push(span);
	};
	parser.onclosetag = () => {
		const span = stack.pop();
		if (!span) return;
		span.end = parser.position;
		span.interleaved =
			interleavesChildren(span) || span.children.some((child) => child.interleaved);
	};
	parser.write(xml).close();
	return root;
}

function interleavesChildren(node: ElementOrder): boolean {
	const seen = new Set<string>();
	let previous: string | undefined;
	for (const { name } of node.children) {
		if (name === previous) continue;
		if (seen.has(name)) return true;
		seen.add(name);
		previous = name;
	}
	return false;
}

/** The document's element order, or undefined when no siblings are interleaved. */
export function readElementOrder(xml: string): ElementOrder | undefined {
	const root = parseSpans(xml);
	return root?.interleaved ? root : undefined;
}

/**
 * Reorders `built`'s elements to follow `original`'s interleaving. Elements keep
 * the relative order they have in `built` among same-named siblings, so moves,
 * insertions and deletions made through the object model survive.
 */
export function restoreElementOrder(built: string, original: ElementOrder | undefined): string {
	if (!original) return built;
	const root = parseSpans(built);
	if (!root || root.name !== original.name) return built;
	return built.slice(0, root.start) + render(built, root, original) + built.slice(root.end);
}

function render(xml: string, node: ElementSpan, reference: ElementOrder | undefined): string {
	const { children } = node;
	if (!reference?.interleaved || children.length === 0) return xml.slice(node.start, node.end);
	const references = pairChildren(children, reference.children);
	const rendered = children.map((child, index) => render(xml, child, references[index]));
	// Move each child with its indentation so pretty-printed output stays aligned.
	const leads = children.map((child) => lineStart(xml, child.start));
	const gaps = children
		.slice(1)
		.map((child, index) => xml.slice(children[index].end, leads[index + 1]));
	// Text between elements (mixed content) pins the order: only whitespace gaps are movable.
	const movable = gaps.every((gap) => gap === gaps[0] && gap.trim() === '');
	const order =
		movable && interleavesChildren(reference)
			? interleave(children, reference.children)
			: children.map((_, index) => index);
	let out = xml.slice(node.start, leads[0]);
	order.forEach((index, position) => {
		if (position > 0) out += movable ? gaps[0] : gaps[position - 1];
		out += xml.slice(leads[index], children[index].start) + rendered[index];
	});
	return out + xml.slice(children[children.length - 1].end, node.end);
}

function lineStart(xml: string, start: number): number {
	const begin = xml.lastIndexOf('\n', start - 1) + 1;
	return /^[ \t]*$/.test(xml.slice(begin, start)) ? begin : start;
}

/** Pairs each built child with its saved counterpart: by key when it has one, else by position among same-named siblings. */
function pairChildren(
	children: ElementSpan[],
	reference: ElementOrder[]
): (ElementOrder | undefined)[] {
	const byKey = new Map<string, ElementOrder>();
	const byName = new Map<string, ElementOrder[]>();
	for (const item of reference) {
		if (item.key !== undefined) byKey.set(`${item.name}\u0000${item.key}`, item);
		else (byName.get(item.name) ?? byName.set(item.name, []).get(item.name)!).push(item);
	}
	const taken = new Map<string, number>();
	return children.map((child) => {
		if (child.key !== undefined) return byKey.get(`${child.name}\u0000${child.key}`);
		const index = taken.get(child.name) ?? 0;
		taken.set(child.name, index + 1);
		return byName.get(child.name)?.[index];
	});
}

/** Fills the saved sequence of sibling names with built children, in their built order per name. */
function interleave(children: ElementSpan[], reference: ElementOrder[]): number[] {
	const queues = new Map<string, number[]>();
	children.forEach((child, index) => {
		(queues.get(child.name) ?? queues.set(child.name, []).get(child.name)!).push(index);
	});
	const order: number[] = [];
	for (const { name } of reference) {
		const next = queues.get(name)?.shift();
		if (next !== undefined) order.push(next);
	}
	for (const [name, rest] of queues) {
		if (rest.length === 0) continue;
		// Extra siblings follow the last placed sibling of their name; new names go last.
		let after = -1;
		for (let position = order.length - 1; position >= 0; position--) {
			if (children[order[position]].name === name) {
				after = position;
				break;
			}
		}
		if (after === -1) order.push(...rest);
		else order.splice(after + 1, 0, ...rest);
	}
	return order;
}
