export function pcm16ToFloat(bytes: Uint8Array): Float32Array {
	const samples = new Float32Array(bytes.byteLength >> 1);
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	for (let i = 0; i < samples.length; i += 1) samples[i] = view.getInt16(i * 2, true) / 32768;
	return samples;
}

export class SampleAligner {
	#carry: number | null = null;

	push(chunk: Uint8Array): Uint8Array {
		let bytes = chunk;
		if (this.#carry !== null) {
			bytes = new Uint8Array(chunk.byteLength + 1);
			bytes[0] = this.#carry;
			bytes.set(chunk, 1);
			this.#carry = null;
		}
		if (bytes.byteLength % 2 === 0) return bytes;
		this.#carry = bytes[bytes.byteLength - 1]!;
		return bytes.subarray(0, bytes.byteLength - 1);
	}
}
