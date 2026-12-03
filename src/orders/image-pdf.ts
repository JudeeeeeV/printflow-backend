import { type PDFDocument, type PDFRef } from 'pdf-lib';
import sharp from 'sharp';

export interface EmbeddedImage {
  ref: PDFRef;
  width: number;
  height: number;
}

const JPEG_START = 0xd8;
const JPEG_SCAN = 0xda;
const JPEG_ADOBE = 0xee;
const JPEG_COMMENT = 0xfe;

/**
 * Removes EXIF (including GPS position), thumbnails and comments without
 * touching the picture. The JFIF and Adobe markers describe its colours.
 */
export function stripJpegMetadata(buffer: Buffer): Buffer {
  if (buffer[0] !== 0xff || buffer[1] !== JPEG_START)
    throw new Error('Not a JPEG');
  const kept = [buffer.subarray(0, 2)];
  let offset = 2;
  while (offset + 4 <= buffer.length) {
    if (buffer[offset] !== 0xff) throw new Error('Invalid JPEG marker');
    const marker = buffer[offset + 1];
    if (marker === 0xff) {
      offset += 1; // Padding before a marker is allowed.
      continue;
    }
    if (marker === JPEG_SCAN) {
      kept.push(buffer.subarray(offset));
      return Buffer.concat(kept);
    }
    const end = offset + 2 + buffer.readUInt16BE(offset + 2);
    const metadata =
      (marker >= 0xe1 && marker <= 0xef && marker !== JPEG_ADOBE) ||
      marker === JPEG_COMMENT;
    if (!metadata) kept.push(buffer.subarray(offset, end));
    offset = end;
  }
  throw new Error('JPEG has no picture data');
}

/** PDF readers decode PNG picture data directly, so it is copied, not redone. */
function embedPngData(pdf: PDFDocument, png: Buffer): EmbeddedImage {
  let width = 0;
  let height = 0;
  let colors = 0;
  const data: Buffer[] = [];
  for (let offset = 8; offset + 12 <= png.length;) {
    const length = png.readUInt32BE(offset);
    const type = png.toString('latin1', offset + 4, offset + 8);
    const body = png.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      colors = { 0: 1, 2: 3 }[body[9]] ?? 0;
      // 8-bit grey or RGB, not interlaced: what the caller asked sharp for.
      if (body[8] !== 8 || !colors || body[12] !== 0)
        throw new Error('Unexpected PNG layout');
    } else if (type === 'IDAT') data.push(body);
    offset += length + 12;
  }
  const stream = pdf.context.stream(Buffer.concat(data), {
    Type: 'XObject',
    Subtype: 'Image',
    Width: width,
    Height: height,
    ColorSpace: colors === 1 ? 'DeviceGray' : 'DeviceRGB',
    BitsPerComponent: 8,
    Filter: 'FlateDecode',
    DecodeParms: {
      Predictor: 15,
      Colors: colors,
      BitsPerComponent: 8,
      Columns: width,
    },
  });
  return { ref: pdf.context.register(stream), width, height };
}

/**
 * Embeds an uploaded picture, upright, on white and in sRGB.
 *
 * - A JPEG that is already upright sRGB is copied unchanged.
 * - Any other JPEG is turned or colour-converted and saved at quality 95.
 * - Everything else stays lossless.
 */
export async function embedUploadedImage(
  pdf: PDFDocument,
  buffer: Buffer,
  limitInputPixels: number,
): Promise<EmbeddedImage> {
  const open = () => sharp(buffer, { failOn: 'error', limitInputPixels });
  const { format, orientation, icc, space } = await open().metadata();

  if (format !== 'jpeg') {
    const png = await open()
      .rotate()
      .flatten({ background: '#ffffff' })
      .toColourspace('srgb')
      .png({ palette: false, progressive: false })
      .toBuffer();
    return embedPngData(pdf, png);
  }

  let jpeg: Buffer;
  const upright = !orientation || orientation === 1;
  if (upright && !icc && (space === 'srgb' || space === 'b-w')) {
    // Reads the whole file, so a damaged or oversized picture is still refused.
    await open().resize({ width: 64 }).raw().toBuffer();
    jpeg = stripJpegMetadata(buffer);
  } else {
    jpeg = await open()
      .rotate()
      .toColourspace('srgb')
      .jpeg({ quality: 95, chromaSubsampling: '4:4:4' })
      .toBuffer();
  }
  // pdf-lib reads the underlying memory from its start, so small pooled
  // buffers must be copied first.
  const { ref, width, height } = await pdf.embedJpg(new Uint8Array(jpeg));
  return { ref, width, height };
}
