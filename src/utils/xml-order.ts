import sax from 'sax';

/**
 * xml2js groups same-named siblings, so a rebuilt document turns A,B,A into A,A,B.
 * The loader records where a saved document interleaves siblings, and the binder writer
 * puts its elements back into that order, moving whole elements only.
 */
export interface ElementOrder {
	name: string;
	key?: string;
	children: ElementOrder[];
	/** This element or a descendant interleaves differently named siblings. */
	interleaved: boolean;
}

interface Sibling {
	name: string;
	key?: string;
}

// Scrivener identifies binder items by UUID (3.x) or ID (2.x); labels and statuses by ID.
export const KEY_ATTRIBUTES = ['UUID', 'ID'] as const;

/** Marks `node` interleaved when it or a descendant is, and drops the children of a subtree that is not: the saved order needs no more. */
export function closeElementOrder(node: ElementOrder): void {
	node.interleaved =
		interleavesChildren(node.children) || node.children.some((child) => child.interleaved);
	if (!node.interleaved) node.children = [];
}

export function interleavesChildren(children: readonly Sibling[]): boolean {
	const seen = new Set<string>();
	let previous: string | undefined;
	for (const { name } of children) {
		if (name === previous) continue;
		if (seen.has(name)) return true;
		seen.add(name);
		previous = name;
	}
	return false;
}

/** The document's element order, or undefined when no siblings are interleaved. */
export function readElementOrder(xml: string): ElementOrder | undefined {
	const parser = sax.parser(true);
	const stack: ElementOrder[] = [];
	let root: ElementOrder | undefined;
	parser.onerror = (error) => {
		throw error;
	};
	parser.onopentag = (tag) => {
		const attributes = tag.attributes as Record<string, string>;
		const key = KEY_ATTRIBUTES.map((name) => attributes[name]).find(
			(value) => value !== undefined
		);
		const node: ElementOrder = { name: tag.name, key, children: [], interleaved: false };
		stack[stack.length - 1]?.children.push(node);
		root ??= node;
		stack.push(node);
	};
	parser.onclosetag = () => {
		const node = stack.pop();
		if (node) closeElementOrder(node);
	};
	parser.write(xml).close();
	return root?.interleaved ? root : undefined;
}

/** Pairs each built child with its saved counterpart: by key when it has one, else by position among same-named siblings. */
export function pairChildren(
	children: readonly Sibling[],
	reference: readonly ElementOrder[]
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
export function interleave(
	children: readonly Sibling[],
	reference: readonly ElementOrder[]
): number[] {
	const queues = new Map<string, number[]>();
	children.forEach((child, index) => {
		(queues.get(child.name) ?? queues.set(child.name, []).get(child.name)!).push(index);
	});
	// A cursor per name: shifting would make a long sibling list quadratic.
	const taken = new Map<string, number>();
	const order: number[] = [];
	for (const { name } of reference) {
		const queue = queues.get(name);
		const index = taken.get(name) ?? 0;
		if (!queue || index >= queue.length) continue;
		order.push(queue[index]);
		taken.set(name, index + 1);
	}
	for (const [name, queue] of queues) {
		const rest = queue.slice(taken.get(name) ?? 0);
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
