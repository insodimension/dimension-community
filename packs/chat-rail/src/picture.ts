export const PICTURE_TYPES = "image/png,image/jpeg,image/webp";
const PICTURE_SIDE = 128;

/** The middle square of a picture, small enough to keep with the collection. */
export async function pictureOf(file: Blob): Promise<string> {
	const bitmap = await createImageBitmap(file);
	const side = Math.min(bitmap.width, bitmap.height);
	const canvas = document.createElement("canvas");
	canvas.width = PICTURE_SIDE;
	canvas.height = PICTURE_SIDE;
	const context = canvas.getContext("2d");
	if (!context) throw new Error("no 2d canvas");
	context.imageSmoothingQuality = "high";
	context.drawImage(
		bitmap,
		(bitmap.width - side) / 2,
		(bitmap.height - side) / 2,
		side,
		side,
		0,
		0,
		PICTURE_SIDE,
		PICTURE_SIDE,
	);
	bitmap.close();
	return canvas.toDataURL("image/webp", 0.88);
}
