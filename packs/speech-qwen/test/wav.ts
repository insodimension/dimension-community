import type { Pcm16Clip } from "../src/kit/wav";

const RIFF = 0x46464952;
const WAVE = 0x45564157;
const FMT = 0x20746d66;
const DATA = 0x61746164;
const PCM_FORMAT = 1;
const EXTENSIBLE_FORMAT = 0xfffe;
const RIFF_HEADER_BYTES = 12;
const CHUNK_HEADER_BYTES = 8;
const STREAMED_DATA_SIZE = 0xffffffff;

export function parseWavPcm16Mono(bytes: Uint8Array): Pcm16Clip {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (bytes.byteLength < RIFF_HEADER_BYTES || view.getUint32(0, true) !== RIFF || view.getUint32(8, true) !== WAVE) {
		throw new Error("the audio is not a WAV file");
	}
	let sampleRate: number | undefined;
	for (let at = RIFF_HEADER_BYTES; at + CHUNK_HEADER_BYTES <= bytes.byteLength; ) {
		const id = view.getUint32(at, true);
		const declared = view.getUint32(at + 4, true);
		const body = at + CHUNK_HEADER_BYTES;
		if (id === FMT) {
			const format = view.getUint16(body, true);
			const channels = view.getUint16(body + 2, true);
			const bits = view.getUint16(body + 14, true);
			if ((format !== PCM_FORMAT && format !== EXTENSIBLE_FORMAT) || channels !== 1 || bits !== 16) {
				throw new Error(
					`the WAV audio is format ${format}, ${channels} channel(s), ${bits}-bit; expected 16-bit mono PCM`,
				);
			}
			sampleRate = view.getUint32(body + 4, true);
		} else if (id === DATA) {
			if (sampleRate === undefined) throw new Error("the WAV audio has its samples before its format");
			const available = bytes.byteLength - body;
			const length = declared === STREAMED_DATA_SIZE ? available : Math.min(declared, available);
			return { sampleRate, pcm: bytes.subarray(body, body + length - (length % 2)) };
		}
		at = body + declared + (declared % 2);
	}
	throw new Error("the WAV audio has no samples");
}
