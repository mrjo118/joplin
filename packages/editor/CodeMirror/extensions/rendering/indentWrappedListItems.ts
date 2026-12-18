import { ensureSyntaxTree } from '@codemirror/language';
import { StateEffect } from '@codemirror/state';
import { Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate } from '@codemirror/view';
import { SyntaxNode } from '@lezer/common';

const refreshIndent = StateEffect.define<void>();

type ItemIndent = {
	from: number;
	markerWidth: number;
	wrapIndent: string;
};

// Three digits, a list delimiter, and a space for top-level ordered lists.
// Unlike a width based on the items currently in the list, this stays put
// when a new item is inserted.
const orderedListColumnWidth = '5ch';

const listPrefix = (lineText: string, markerOffset: number) => {
	const markerAndContent = lineText.slice(markerOffset);
	const prefix = markerAndContent.match(/^(?:[-+*]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/);
	if (!prefix) return null;
	return lineText.slice(0, markerOffset + prefix[0].length);
};

const listContext = (list: SyntaxNode) => {
	// Find the root item whose fixed-width marker shifts this sublist.
	let outerList = list;
	let outerItem: SyntaxNode = null;
	let isNested = false;
	for (let ancestor = list.parent; ancestor; ancestor = ancestor.parent) {
		if (ancestor.name === 'ListItem') outerItem = ancestor;
		if (ancestor.name === 'OrderedList' || ancestor.name === 'BulletList') {
			outerList = ancestor;
			isNested = true;
		}
	}
	return {
		isNested,
		outerMarker: isNested && outerList.name === 'OrderedList' ? outerItem?.getChild('ListMark') : null,
	};
};

// The marker can be a rendered checkbox or bullet, or a number left as text.
// Measure its rendered width so the first line stays in place while wraps
// move under the text.
const measureIndents = (view: EditorView): ItemIndent[] => {
	const result: ItemIndent[] = [];
	const outerMarkerWidths = new Map<number, number>();
	let canvasContext: CanvasRenderingContext2D = null;
	const getOuterMarkerWidth = (marker: SyntaxNode) => {
		if (outerMarkerWidths.has(marker.from)) return outerMarkerWidths.get(marker.from);
		const line = view.state.doc.lineAt(marker.from);
		const markerOffset = marker.from - line.from;
		const prefix = listPrefix(line.text, markerOffset)?.slice(markerOffset);
		if (!prefix || /\[[ xX]\][ \t]+$/.test(prefix)) return null;

		// The parent item may be outside the viewport, so measure its source
		// prefix without depending on its rendered DOM.
		if (!canvasContext) {
			canvasContext = view.dom.ownerDocument.createElement('canvas').getContext('2d');
			if (canvasContext) {
				const style = getComputedStyle(view.contentDOM);
				canvasContext.font = style.font || `${style.fontSize} ${style.fontFamily}`;
			}
		}
		const width = canvasContext?.measureText(prefix).width ?? prefix.length * view.defaultCharacterWidth;
		outerMarkerWidths.set(marker.from, width);
		return width;
	};
	for (const { from, to } of view.visibleRanges) {
		ensureSyntaxTree(view.state, to)?.iterate({
			from, to,
			enter: node => {
				if (node.name !== 'ListMark' || node.node.parent?.name !== 'ListItem') return;

				const line = view.state.doc.lineAt(node.from);
				const prefix = listPrefix(line.text, node.from - line.from);
				if (!prefix) return;

				const lineStart = view.coordsAtPos(line.from, -1);
				const markerStart = view.coordsAtPos(node.from, -1);
				const textStart = view.coordsAtPos(line.from + prefix.length, -1);
				if (!lineStart || !markerStart || !textStart) return;

				const markerWidth = Math.abs(textStart.left - lineStart.left);
				if (markerWidth <= 0) return;

				const list = node.node.parent.parent;
				const isCheckbox = /\[[ xX]\][ \t]+$/.test(prefix);
				const leadingWidth = Math.abs(markerStart.left - lineStart.left);
				const { isNested, outerMarker } = list ? listContext(list) : { isNested: false, outerMarker: null };
				const outerMarkerWidth = outerMarker ? getOuterMarkerWidth(outerMarker) : null;
				let wrapIndent = `${Math.round(markerWidth * 10) / 10}px`;
				if (list?.name === 'OrderedList' && !isCheckbox && !isNested) {
					wrapIndent = `calc(${Math.round(leadingWidth * 10) / 10}px + ${orderedListColumnWidth})`;
				} else if (outerMarkerWidth !== null) {
					// Shift the sublist by the same amount as its top-level marker.
					wrapIndent = `calc(${wrapIndent} + ${orderedListColumnWidth} - ${Math.round(outerMarkerWidth * 10) / 10}px)`;
				}
				result.push({
					from: line.from,
					markerWidth: Math.round(markerWidth * 10) / 10,
					wrapIndent,
				});
			},
		});
	}
	return result;
};

const indentWrappedListItems = ViewPlugin.fromClass(class {
	public decorations: DecorationSet = Decoration.none;
	private measuredIndents = '';

	public constructor(view: EditorView) {
		this.scheduleMeasure(view);
	}

	public update(update: ViewUpdate) {
		if (update.docChanged) this.decorations = this.decorations.map(update.changes);
		if (update.docChanged || update.selectionSet || update.viewportChanged || update.geometryChanged) {
			this.scheduleMeasure(update.view);
		}
	}

	private scheduleMeasure(view: EditorView) {
		view.requestMeasure({
			key: this,
			read: () => measureIndents(view),
			write: (indents: ItemIndent[]) => {
				const signature = indents.map(({ from, markerWidth, wrapIndent }) => `${from}:${markerWidth}:${wrapIndent}`).join(',');
				if (signature === this.measuredIndents) return;
				this.measuredIndents = signature;
				this.decorations = Decoration.set(indents.map(({ from, markerWidth, wrapIndent }) => {
					return Decoration.line({
						attributes: { style: `margin-inline-start: ${wrapIndent}; text-indent: -${markerWidth}px` },
					}).range(from);
				}), true);

				// A measure callback runs during CodeMirror's update. Apply the new
				// decorations in the next transaction, after that update finishes.
				queueMicrotask(() => {
					if (view.plugin(indentWrappedListItems) === this) {
						view.dispatch({ effects: refreshIndent.of() });
					}
				});
			},
		});
	}
}, { decorations: plugin => plugin.decorations });

export default indentWrappedListItems;
