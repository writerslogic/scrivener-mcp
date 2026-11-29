import { getLogger } from '../../core/logger.js';
import { splitIntoSentences } from '../../utils/text-metrics.js';

export interface EmotionalAnalysis {
	dominantEmotion: string;
	emotionalArc: { position: number; emotion: string; intensity: number }[];
	tensionLevel: number | null; // 0-100
	moodConsistency: number | null; // 0-100
}

const logger = getLogger('emotion-analyzer');

// Whole words and their inflections only: a bare stem would count "furniture" as anger.
const EMOTION_WORDS: Record<string, RegExp> = {
	joy: /\b(?:happ(?:y|ier|iest|ily|iness)|joy(?:s|ful|fully|ous)?|cheer(?:s|ed|ing|ful|fully)?|delight(?:s|ed|ful)?|pleased|pleasure|excit(?:ed|ement|ing)|glad(?:ly|ness)?|elat(?:ed|ion))\b/g,
	sadness:
		/\b(?:sad(?:ly|ness|der|dest)?|depress(?:ed|ing|ion)|grie(?:f|fs|ve|ved|ving)|sorrow(?:s|ful)?|melanchol(?:y|ic)|miser(?:y|able|ably)|despair(?:s|ed|ing)?)\b/g,
	anger: /\b(?:anger(?:ed)?|angr(?:y|ier|ily)|fur(?:y|ious|iously)|rag(?:e|ed|es|ing)|mad(?:der|dest|ly|ness)?|irritat(?:ed|ing|ion)|annoy(?:s|ed|ing|ance)?|hostil(?:e|ity))\b/g,
	fear: /\b(?:afraid|scar(?:e|ed|es|y|ier|iest)|terr(?:or|ors|ified|ifying)|anxi(?:ous|ously|ety)|worr(?:y|ied|ies|ying)|nervous(?:ly|ness)?|dread(?:s|ed|ful)?)\b/g,
	surprise:
		/\b(?:surpris(?:e|ed|es|ing|ingly)|shock(?:s|ed|ing)?|amaz(?:ed|ing|ement)|astonish(?:ed|ing|ment)|stun(?:s|ned|ning)?)\b/g,
	disgust:
		/\b(?:disgust(?:s|ed|ing)?|revolt(?:ed|ing)|repuls(?:ed|ive|ion)|sicken(?:s|ed|ing)?)\b/g,
};

export class EmotionAnalyzer {
	async analyzeEmotions(content: string): Promise<EmotionalAnalysis> {
		try {
			if (!content || content.trim().length === 0) {
				return this.getDefaultEmotionalAnalysis();
			}

			// Optimize word processing with regex patterns
			const lowerContent = content.toLowerCase();
			const words = lowerContent.split(/\s+/).filter((w) => w.length > 2);

			// Early exit for very small content
			if (words.length < 10) {
				return this.getDefaultEmotionalAnalysis();
			}

			const emotionCounts: Record<string, number> = {};
			for (const [emotion, pattern] of Object.entries(EMOTION_WORDS)) {
				emotionCounts[emotion] = lowerContent.match(pattern)?.length ?? 0;
			}

			const dominantEmotion =
				Object.entries(emotionCounts)
					.filter(([, count]) => count > 0)
					.sort((a, b) => b[1] - a[1])[0]?.[0] || 'neutral';

			// Simplified emotional arc for performance
			const segmentCount = Math.min(5, Math.max(2, Math.floor(content.length / 1000)));
			const segments = this.splitIntoSegments(content, segmentCount);
			const emotionalArc = segments.map((segment, index) => {
				const segmentEmotions = this.detectSegmentEmotion(segment);
				return {
					position: (index + 1) / segments.length,
					emotion: segmentEmotions.emotion,
					intensity: Math.min(segmentEmotions.intensity, 100),
				};
			});

			// Optimized tension level calculation
			const tensionPattern =
				/\b(fight|battle|conflict|struggle|tension|pressure|clash|dispute|argument)\w*/g;
			const tensionMatches = (lowerContent.match(tensionPattern) || []).length;
			const sentenceCount = Math.max(splitIntoSentences(content).length, 1);
			const tensionLevel = Math.min((tensionMatches / sentenceCount) * 100, 100);

			return {
				dominantEmotion,
				emotionalArc: emotionalArc.slice(0, 10), // Limit for memory
				tensionLevel: Math.max(0, tensionLevel),
				moodConsistency: null,
			};
		} catch (error) {
			logger.warn('Emotion analysis failed, using default', { error });
			return this.getDefaultEmotionalAnalysis();
		}
	}

	private splitIntoSegments(content: string, count: number): string[] {
		const segmentLength = Math.ceil(content.length / count);
		const segments: string[] = [];

		for (let i = 0; i < count; i++) {
			segments.push(content.slice(i * segmentLength, (i + 1) * segmentLength));
		}

		return segments;
	}

	private detectSegmentEmotion(segment: string) {
		const lower = segment.toLowerCase();
		const wordCount = Math.max(lower.split(/\s+/).filter(Boolean).length, 1);
		let maxEmotion = 'neutral';
		let maxCount = 0;
		for (const [emotion, pattern] of Object.entries(EMOTION_WORDS)) {
			const count = lower.match(pattern)?.length ?? 0;
			if (count > maxCount) {
				maxCount = count;
				maxEmotion = emotion;
			}
		}
		return {
			emotion: maxEmotion,
			intensity: Math.min((maxCount / wordCount) * 100, 100),
		};
	}

	getDefaultEmotionalAnalysis(): EmotionalAnalysis {
		return {
			dominantEmotion: 'unavailable',
			emotionalArc: [],
			tensionLevel: null,
			moodConsistency: null,
		};
	}
}
