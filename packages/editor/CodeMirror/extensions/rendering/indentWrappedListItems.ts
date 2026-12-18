import { ensureSyntaxTree } from '@codemirror/language';
import { StateEffect } from '@codemirror/state';
import { Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate } from '@codemirror/view';

const refreshIndent = StateEffect.define<void>();

type ItemIndent = {
	from: number;
	markerWidth: number;
	firstWordFrom: number;
	firstWordTo: number;
};

const listPrefix = (lineText: string, markerOffset: number) => {
	const markerAndContent = lineText.slice(markerOffset);
	const prefix = markerAndContent.match(/^(?:[-+*]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/);
	if (!prefix) return null;
	return lineText.slice(0, markerOffset + prefix[0].length);
};

// The marker can be a rendered checkbox or bullet, or a number left as text.
// Measure its rendered width so the first line stays in place while wraps
// move under the text.
const measureIndents = (view: EditorView): ItemIndent[] => {
	const result: ItemIndent[] = [];
	for (const { from, to } of view.visibleRanges) {
		ensureSyntaxTree(view.state, to)?.iterate({
			from, to,
			enter: node => {
				if (node.name !== 'ListMark' || node.node.parent?.name !== 'ListItem') return;

				const line = view.state.doc.lineAt(node.from);
				const prefix = listPrefix(line.text, node.from - line.from);
				if (!prefix) return;

				const lineStart = view.coordsAtPos(line.from, -1);
				const textStart = view.coordsAtPos(line.from + prefix.length, -1);
				if (!lineStart || !textStart) return;

				const markerWidth = Math.abs(textStart.left - lineStart.left);
				if (markerWidth <= 0) return;

				const firstWordFrom = line.from + prefix.length;
				const firstWordTo = firstWordFrom + (line.text.slice(prefix.length).match(/^\S+/u)?.[0].length ?? 0);
				result.push({
					from: line.from,
					markerWidth: Math.round(markerWidth * 10) / 10,
					firstWordFrom,
					firstWordTo,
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
				const signature = indents.map(({ from, markerWidth, firstWordFrom, firstWordTo }) => `${from}:${markerWidth}:${firstWordFrom}:${firstWordTo}`).join(',');
				if (signature === this.measuredIndents) return;
				this.measuredIndents = signature;
				this.decorations = Decoration.set(indents.flatMap(({ from, markerWidth, firstWordFrom, firstWordTo }) => {
					const decorations = [Decoration.line({
						attributes: { style: `margin-inline-start: ${markerWidth}px; text-indent: -${markerWidth}px` },
					}).range(from)];
					if (firstWordTo > firstWordFrom) {
						// Let the first word split at the end of the marker line rather
						// than moving it wholesale to the next visual line.
						decorations.push(Decoration.mark({ attributes: { style: 'word-break: break-all' } }).range(firstWordFrom, firstWordTo));
					}
					return decorations;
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
