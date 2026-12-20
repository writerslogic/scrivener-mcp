import { constants as bufferConstants } from 'node:buffer';
import sax from 'sax';
import { BINDER_ATTRIBUTES, isRecord } from './scrivener-xml.js';
import {
	KEY_ATTRIBUTES,
	closeElementOrder,
	interleave,
	interleavesChildren,
	pairChildren,
	type ElementOrder,
} from './xml-order.js';

const CHARKEY = '_';
const ATTRKEY = '$';
// Binder XML repeats short values (types, dates, flags, field IDs) across every item.
const INTERN_LENGTH = 64;

type XmlObject = Record<string, unknown>;

// xml2js defines properties so a `__proto__` element stays data; plain assignment keeps the
// objects in fast mode for every other name.
function define(target: XmlObject, key: string, value: unknown): void {
	if (key !== '__proto__') {
		target[key] = value;
		return;
	}
	Object.defineProperty(target, key, {
		value,
		writable: true,
		enumerable: true,
		configurable: true,
	});
}

/**
 * Parses a binder exactly as xml2js does with `{ explicitArray: false, mergeAttrs: false }`, but
 * builds each value once and shares repeated short strings, so the parsed tree of a large binder
 * needs a fraction of the memory. The loader and writer depend on that object shape.
 */
export function parseBinderXml(xml: string): XmlObject | null {
	if (xml.trim() === '') return null;
	if (xml.charCodeAt(0) === 0xfeff) xml = xml.slice(1);
	const interned = new Map<string, string>();
	const intern = (value: string): string => {
		if (value.length > INTERN_LENGTH) return value;
		const known = interned.get(value);
		if (known !== undefined) return known;
		interned.set(value, value);
		return value;
	};
	const parser = sax.parser(true, { trim: false, normalize: false, xmlns: false });
	// Name, text and the CDATA flag stay on the stack: deleting them from the element, as
	// xml2js does, would switch every element to slow dictionary properties.
	const stack: Array<{ name: string; element: XmlObject; text: string; cdata: boolean }> = [];
	let result: XmlObject | null = null;
	let failure: Error | undefined;
	parser.onerror = (error) => {
		failure ??= error;
		parser.resume();
	};
	parser.onopentag = (node) => {
		const element: XmlObject = {};
		const attributes = node.attributes as Record<string, string>;
		for (const key in attributes) {
			if (!Object.prototype.hasOwnProperty.call(attributes, key)) continue;
			if (!(ATTRKEY in element)) element[ATTRKEY] = {};
			define(element[ATTRKEY] as XmlObject, intern(key), intern(attributes[key]));
		}
		stack.push({ name: intern(node.name), element, text: '', cdata: false });
	};
	parser.ontext = (value) => {
		const top = stack[stack.length - 1];
		if (top) top.text += value;
	};
	parser.oncdata = (value) => {
		const top = stack[stack.length - 1];
		if (top) {
			top.text += value;
			top.cdata = true;
		}
	};
	parser.onclosetag = () => {
		const { name, element, text, cdata } = stack.pop()!;
		let value: unknown;
		if (/^\s*$/.test(text) && !cdata)
			value = Object.keys(element).length ? element : intern(text);
		// xml2js creates the text key first, so kept text precedes attributes and children.
		else
			value = Object.keys(element).length
				? { [CHARKEY]: intern(text), ...element }
				: intern(text);
		const parent = stack[stack.length - 1]?.element;
		if (parent) {
			if (!(name in parent)) define(parent, name, value);
			else {
				if (!(parent[name] instanceof Array)) define(parent, name, [parent[name]]);
				(parent[name] as unknown[]).push(value);
			}
		} else result = { [name]: value };
	};
	parser.write(xml).close();
	if (failure) throw failure;
	return result;
}

const INDENT = '    ';
const DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>\n';
// Built strings go out in chunks: one long `+=` chain would keep millions of rope nodes alive.
const CHUNK_LENGTH = 1 << 16;
const OMIT = Symbol('omit');
// xmlbuilder's XML 1.0 rules, which the previous writer enforced; matching control and
// joining characters is their purpose.
/* eslint-disable no-control-regex, no-misleading-character-class */
const ILLEGAL_CHARACTER =
	/[\0-\x08\x0B\f\x0E-\x1F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:[^\uD800-\uDBFF]|^)[\uDC00-\uDFFF]/;
const LEGAL_NAME =
	/^([:A-Z_a-z\xC0-\xD6\xD8-\xF6\xF8-\u02FF\u0370-\u037D\u037F-\u1FFF\u200C\u200D\u2070-\u218F\u2C00-\u2FEF\u3001-\uD7FF\uF900-\uFDCF\uFDF0-\uFFFD]|[\uD800-\uDB7F][\uDC00-\uDFFF])([\x2D.0-:A-Z_a-z\xB7\xC0-\xD6\xD8-\xF6\xF8-\u037D\u037F-\u1FFF\u200C\u200D\u203F\u2040\u2070-\u218F\u2C00-\u2FEF\u3001-\uD7FF\uF900-\uFDCF\uFDF0-\uFFFD]|[\uD800-\uDB7F][\uDC00-\uDFFF])*$/;
/* eslint-enable no-control-regex, no-misleading-character-class */

type Text = { text: string };
type Child = { name: string; value: unknown };
type Item = Text | Child;

function isText(item: Item): item is Text {
	return 'text' in item;
}

class Output {
	private readonly parts: string[] = [];
	private chunk = '';
	private length = 0;

	write(value: string): void {
		this.length += value.length;
		if (this.length > bufferConstants.MAX_STRING_LENGTH)
			throw new RangeError(
				`The binder XML would exceed ${bufferConstants.MAX_STRING_LENGTH} characters, the most one string can hold`
			);
		this.chunk += value;
		if (this.chunk.length >= CHUNK_LENGTH) {
			this.parts.push(this.chunk);
			this.chunk = '';
		}
	}

	finish(): string {
		this.parts.push(this.chunk);
		return this.parts.join('');
	}
}

/** An own property as JSON.stringify would write it, or OMIT where it would leave it out. */
function property(record: XmlObject, key: string): unknown {
	return Object.prototype.propertyIsEnumerable.call(record, key)
		? jsonValue(record[key], key)
		: OMIT;
}

/** The value JSON.stringify would write, or OMIT where it would drop the property. */
function jsonValue(value: unknown, key: string): unknown {
	if (
		value !== null &&
		(typeof value === 'object' || typeof value === 'bigint') &&
		typeof (value as { toJSON?: unknown }).toJSON === 'function'
	)
		value = (value as { toJSON(key: string): unknown }).toJSON(key);
	switch (typeof value) {
		case 'string':
		case 'boolean':
			return value;
		case 'number':
			return Number.isFinite(value) ? value : null;
		case 'bigint':
			throw new TypeError(`Cannot write the BigInt value of ${key} to the binder`);
		case 'object':
			if (value === null) return null;
			if (value instanceof Number) return jsonValue(Number(value), key);
			if (value instanceof String) return String(value);
			if (value instanceof Boolean) return value.valueOf();
			// The JSON copy revived these as empty collections, which wrote empty elements.
			if (value instanceof Map || value instanceof Set) return {};
			return value;
		default:
			return OMIT;
	}
}

function checkCharacters(value: string): string {
	const match = ILLEGAL_CHARACTER.exec(value);
	if (match)
		throw new Error(
			`Invalid XML character U+${value.charCodeAt(match.index).toString(16)} at index ${match.index}`
		);
	return value;
}

function escapeText(value: string): string {
	checkCharacters(value);
	return /[&<>\r]/.test(value)
		? value
				.replace(/&/g, '&amp;')
				.replace(/</g, '&lt;')
				.replace(/>/g, '&gt;')
				.replace(/\r/g, '&#xD;')
		: value;
}

function escapeAttribute(value: string): string {
	checkCharacters(value);
	return /[&<"\t\n\r]/.test(value)
		? value
				.replace(/&/g, '&amp;')
				.replace(/</g, '&lt;')
				.replace(/"/g, '&quot;')
				.replace(/\t/g, '&#x9;')
				.replace(/\n/g, '&#xA;')
				.replace(/\r/g, '&#xD;')
		: value;
}

/** Serializes a parsed binder as xml2js's Builder did after the loader's JSON copy, without either copy. */
class BinderWriter {
	private readonly out = new Output();
	private readonly names = new Set<string>();
	private readonly indents = [''];
	private readonly ancestors = new Set<object>();

	build(structure: Record<string, unknown>, saved: ElementOrder | undefined) {
		// As the loader's copy did: drop load bookkeeping, and let a ScrivenerProject root stand alone.
		const project = property(structure, 'ScrivenerProject');
		let name = 'ScrivenerProject';
		let value: unknown = project;
		if (project === OMIT || !project) {
			const rest: XmlObject = {};
			for (const key of Object.keys(structure)) {
				if (key === '_loadTime' || key === '_modified') continue;
				const child = property(structure, key);
				if (child !== OMIT) define(rest, key, child);
			}
			const keys = Object.keys(rest);
			[name, value] = keys.length === 1 ? [keys[0], rest[keys[0]]] : ['root', rest];
		}
		this.out.write(DECLARATION);
		const order = this.element(name, value, 0, saved?.name === name ? saved : undefined);
		return { xml: this.out.finish(), order: order.interleaved ? order : undefined };
	}

	private name(name: string): string {
		if (this.names.has(name)) return name;
		checkCharacters(name);
		if (!LEGAL_NAME.test(name))
			throw new Error(`Invalid XML name: ${JSON.stringify(name.slice(0, 64))}`);
		this.names.add(name);
		return name;
	}

	private indent(level: number): string {
		return (this.indents[level] ??= INDENT.repeat(level));
	}

	/** Attribute pairs of an element, with a new binder item's own properties encoded as attributes. */
	private attributes(
		name: string,
		value: XmlObject
	): { pairs: [string, string][]; encoded?: Set<string> } {
		let source = property(value, ATTRKEY);
		let encoded: Set<string> | undefined;
		if (name === 'BinderItem' && (source === OMIT || !isRecord(source))) {
			const moved: XmlObject = {};
			for (const attribute of BINDER_ATTRIBUTES) {
				const child = property(value, attribute);
				if (child === OMIT) continue;
				moved[attribute] = child;
				(encoded ??= new Set()).add(attribute);
			}
			if (encoded) source = moved;
		}
		const pairs: [string, string][] = [];
		if (source === null || typeof source !== 'object') return { pairs, encoded };
		if (Array.isArray(source)) {
			if (source.length) this.name('0');
			return { pairs, encoded };
		}
		for (const attribute of Object.keys(source)) {
			const child = property(source as XmlObject, attribute);
			if (child === OMIT || child === null) continue;
			if (typeof child === 'object')
				throw new Error(
					`Attribute ${attribute} of <${name}> must be a string, number or boolean`
				);
			pairs.push([this.name(attribute), String(child)]);
		}
		return { pairs, encoded };
	}

	private key(name: string, value: unknown): string | undefined {
		if (!isRecord(value)) return undefined;
		const pairs = new Map(this.attributes(name, value).pairs);
		return KEY_ATTRIBUTES.map((attribute) => pairs.get(attribute)).find(
			(key) => key !== undefined
		);
	}

	/** An element's attributes and content, in the order xml2js's Builder emitted them. */
	private content(name: string, value: unknown): { pairs: [string, string][]; items: Item[] } {
		if (value === null) return { pairs: [], items: [] };
		if (typeof value !== 'object') return { pairs: [], items: [{ text: String(value) }] };
		const items: Item[] = [];
		if (Array.isArray(value)) {
			// The Builder wrote each entry's properties as sibling elements.
			for (let index = 0; index < value.length; index++) {
				const entry = jsonValue(value[index], String(index));
				if (typeof entry === 'string' && entry.length) this.name('0');
				if (entry === null || entry === OMIT || typeof entry !== 'object') continue;
				if (Array.isArray(entry)) {
					if (entry.length) this.name('0');
					continue;
				}
				for (const key of Object.keys(entry)) {
					const child = property(entry as XmlObject, key);
					if (child !== OMIT) items.push({ name: key, value: child });
				}
			}
			return { pairs: [], items };
		}
		const record = value as XmlObject;
		const { pairs, encoded } = this.attributes(name, record);
		for (const key of Object.keys(record)) {
			if (key === ATTRKEY || encoded?.has(key)) continue;
			const child = property(record, key);
			if (child === OMIT) continue;
			if (key === CHARKEY) {
				if (child === null || typeof child === 'object')
					throw new Error(`The text of <${name}> must be a string, number or boolean`);
				items.push({ text: String(child) });
			} else if (Array.isArray(child)) {
				for (let index = 0; index < child.length; index++) {
					const entry = jsonValue(child[index], String(index));
					items.push({ name: key, value: entry === OMIT ? null : entry });
				}
			} else items.push({ name: key, value: child });
		}
		return { pairs, items };
	}

	/** Writes one element without its trailing newline; returns its pruned element order. */
	private element(
		name: string,
		value: unknown,
		level: number,
		reference?: ElementOrder
	): ElementOrder {
		const container =
			value !== null && typeof value === 'object' ? (value as object) : undefined;
		if (container) {
			if (this.ancestors.has(container))
				throw new Error(`The binder structure loops back into <${name}>`);
			this.ancestors.add(container);
		}
		const { pairs, items } = this.content(name, value);
		const order: ElementOrder = { name, key: undefined, children: [], interleaved: false };
		let open = `${this.indent(level)}<${this.name(name)}`;
		for (const [attribute, text] of pairs) {
			open += ` ${attribute}="${escapeAttribute(text)}"`;
			if (order.key === undefined && attribute === 'UUID') order.key = text;
		}
		order.key ??= pairs.find(([attribute]) => attribute === 'ID')?.[1];
		this.out.write(open);
		if (items.every((item) => isText(item) && item.text === '')) this.out.write('/>');
		else if (items.length === 1 && isText(items[0]))
			this.out.write(`>${escapeText(items[0].text)}</${name}>`);
		else {
			this.out.write('>\n');
			const arranged = reference?.interleaved ? this.arrange(items, reference) : undefined;
			const count = arranged ? arranged.length : items.length;
			for (let index = 0; index < count; index++) {
				const item = arranged ? arranged[index].item : items[index];
				if (isText(item))
					this.out.write(`${this.indent(level + 1) + escapeText(item.text)}\n`);
				else {
					order.children.push(
						this.element(item.name, item.value, level + 1, arranged?.[index].saved)
					);
					this.out.write('\n');
				}
			}
			this.out.write(`${this.indent(level)}</${name}>`);
		}
		if (container) this.ancestors.delete(container);
		closeElementOrder(order);
		return order;
	}

	/**
	 * Children in writing order. Under an interleaved saved order, element children follow the
	 * saved sequence of names, unless text other than whitespace sits between them.
	 */
	private arrange(
		items: Item[],
		reference: ElementOrder
	): { item: Item; saved?: ElementOrder }[] {
		const positions: number[] = [];
		items.forEach((item, index) => {
			if (!isText(item)) positions.push(index);
		});
		const elements = positions.map((index) => items[index] as Child);
		const siblings = elements.map(({ name, value }) => ({ name, key: this.key(name, value) }));
		const saved = pairChildren(siblings, reference.children);
		const entries = items.map((item) => ({
			item,
			saved: undefined as ElementOrder | undefined,
		}));
		positions.forEach((index, element) => (entries[index].saved = saved[element]));
		// Each text child is written on its own line: the lines between two elements form their gap.
		const gaps = positions.slice(1).map(
			(index, gap) =>
				`\n${items
					.slice(positions[gap] + 1, index)
					.map((item) => `${escapeText((item as Text).text)}\n`)
					.join('')}`
		);
		const movable = gaps.every((gap) => gap === gaps[0] && gap.trim() === '');
		if (!movable || !interleavesChildren(reference.children) || positions.length === 0)
			return entries;
		const between = entries.slice(positions[0] + 1, positions[1] ?? positions[0] + 1);
		const placed = interleave(siblings, reference.children);
		return [
			...entries.slice(0, positions[0]),
			...placed.flatMap((element, position) => [
				...(position > 0 ? between : []),
				entries[positions[element]],
			]),
			...entries.slice(positions[positions.length - 1] + 1),
		];
	}
}

/**
 * Writes a binder exactly as xml2js's Builder did (pretty, four-space indent) from a JSON copy of
 * `structure`, with saved sibling interleaving restored, but in one pass over the live structure.
 * `structure` is not modified. Returns the XML and its element order for the next save.
 */
export function buildBinderXml(
	structure: Record<string, unknown>,
	saved?: ElementOrder
): { xml: string; order: ElementOrder | undefined } {
	return new BinderWriter().build(structure, saved);
}
