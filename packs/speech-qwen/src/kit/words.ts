import type { CaptionWord } from "@dimension/sdk/provider";

const AUDIO_TAG = /\s*\[[A-Za-z][A-Za-z ,'-]{0,31}\]\s*/g;

export function stripAudioTags(text: string): string {
	return text.replace(AUDIO_TAG, " ").replace(/\s+/g, " ").trim();
}

function pauseWeight(token: string): number {
	if (/[.!?…]["')\]]*$/.test(token)) return 4;
	if (/[,;:—–]["')\]]*$/.test(token)) return 2;
	return 0;
}

export function estimateWords(text: string, startSeconds: number, durationSeconds: number): CaptionWord[] {
	const tokens = stripAudioTags(text).split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return [];
	const weights = tokens.map(token => token.length + pauseWeight(token));
	const total = weights.reduce((sum, weight) => sum + weight, 0);
	const words: CaptionWord[] = [];
	let cursor = 0;
	tokens.forEach((token, i) => {
		const start = startSeconds + cursor;
		const share = (weights[i]! / total) * durationSeconds;
		words.push({ w: token, s: Math.round(start * 1000) / 1000, e: Math.round((start + share) * 1000) / 1000 });
		cursor += share;
	});
	return words;
}
