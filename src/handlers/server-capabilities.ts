// Progressive tool activation requires clients to subscribe to tools/list_changed.

export const SERVER_CAPABILITIES = {
	tools: { listChanged: true },
	resources: {},
	extensions: { 'io.modelcontextprotocol/ui': {} },
} as const;

export const SERVER_INSTRUCTIONS =
	"When the writer asks you to change their manuscript text, propose the edits with review_changes (action 'propose') instead of calling write_document. The writer then previews, applies, rejects or undoes each edit in Draftbridge or through review_changes. Use write_document only when the writer explicitly asks for an immediate in-place change.";
