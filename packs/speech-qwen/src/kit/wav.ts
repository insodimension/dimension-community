export interface Pcm16Clip {
	readonly sampleRate: number;
	readonly pcm: Uint8Array;
}

const RIFF = 0x46464952;
const WAVE = 0x45564157;
const FMT = 0x20746d66;
const DATA = 0x61746164;
const PCM_FORMAT = 1;

export function pcm16Wav(clip: Pcm16Clip): Uint8Array {
	const out = new Uint8Array(44 + clip.pcm.byteLength);
	const view = new DataView(out.buffer);
	view.setUint32(0, RIFF, true);
	view.setUint32(4, 36 + clip.pcm.byteLength, true);
	view.setUint32(8, WAVE, true);
	view.setUint32(12, FMT, true);
	view.setUint32(16, 16, true);
	view.setUint16(20, PCM_FORMAT, true);
	view.setUint16(22, 1, true);
	view.setUint32(24, clip.sampleRate, true);
	view.setUint32(28, clip.sampleRate * 2, true);
	view.setUint16(32, 2, true);
	view.setUint16(34, 16, true);
	view.setUint32(36, DATA, true);
	view.setUint32(40, clip.pcm.byteLength, true);
	out.set(clip.pcm, 44);
	return out;
}

export function floatToPcm16(samples: Float32Array): Uint8Array {
	const out = new Uint8Array(samples.length * 2);
	const view = new DataView(out.buffer);
	for (let i = 0; i < samples.length; i++) {
		const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
		view.setInt16(i * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
	}
	return out;
}
