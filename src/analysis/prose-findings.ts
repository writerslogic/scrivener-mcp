import { checkStyle } from 'bluepencil-node';
import { collectProseExamples } from 'narrative-lens';

export type ProseFinding = ReturnType<typeof collectProseExamples>[number];

// Narrative Lens 0.5 left cliché, filter-word and passive-voice checks to BluePencil.
const STYLE_RULES: Record<string, { issueType: string; suggestion: string }> = {
	cliche: { issueType: 'cliche', suggestion: 'Replace the stock phrase with a specific image.' },
	'cliche-idiom': {
		issueType: 'cliche',
		suggestion: 'Replace the stock idiom with a specific image.',
	},
	'cliche-fiction': {
		issueType: 'cliche',
		suggestion: 'Replace the stock fiction phrase with a specific image.',
	},
	'cliche-essay': {
		issueType: 'cliche',
		suggestion: 'Replace the stock phrase with a plain, specific statement.',
	},
	filter: {
		issueType: 'filter_word',
		suggestion: 'Show what the viewpoint character perceives instead of naming the perception.',
	},
	passive: {
		issueType: 'passive_voice',
		suggestion: 'Consider naming who acts and using the active voice.',
	},
};

export const CLICHE_RULES = new Set(
	Object.entries(STYLE_RULES)
		.filter(([, rule]) => rule.issueType === 'cliche')
		.map(([name]) => name)
);

/** Lens prose examples plus BluePencil's cliché, filter-word and passive findings for one text. */
export function collectProseFindings(content: string): ProseFinding[] {
	const findings = collectProseExamples([content]);
	for (const finding of checkStyle(content, { format: 'plain' }).findings) {
		const rule = STYLE_RULES[finding.rule];
		if (rule)
			findings.push({
				sceneId: 0,
				issueType: rule.issueType,
				snippet: finding.location.excerpt,
				suggestion: rule.suggestion,
			});
	}
	return findings;
}
