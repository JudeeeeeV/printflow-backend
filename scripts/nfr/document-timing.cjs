// NFR-PERF-03 helper. Creates test documents just under 20 MB (or another size) and times the
// same conversion code the API runs.
// Usage: node scripts/nfr/document-timing.cjs [output-folder] [runs] [size-in-MB]
//
// Timings from a laptop are only an early warning. For the evidence, upload the
// created files 10 times each to the deployed build and read the
// "Document processed ... ms=" lines from the server log.
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { tmpdir, cpus } = require('node:os');
const { join } = require('node:path');
const JSZip = require('jszip');
const sharp = require('sharp');
const { PDFDocument, StandardFonts } = require('pdf-lib');
require('ts-node').register({ transpileOnly: true });
const { PrintableDocumentService } = require('../../src/orders/printable-document.service.ts');

const folder = process.argv[2] || join(tmpdir(), 'printflow-nfr-files');
const RUNS = Number(process.argv[3] || 10);
const SIZE = Number(process.argv[4] || 20);
const LIMIT = SIZE * 1024 * 1024;
const TARGET = LIMIT * 0.975;
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

/** Photo-like image: smooth colour plus sensor-like noise, so it compresses like a photo. */
async function photo(width, height, sigma, format, quality) {
  const noise = await sharp({ create: { width, height, channels: 3, background: '#808080', noise: { type: 'gaussian', mean: 128, sigma } } }).png({ compressionLevel: 1 }).toBuffer();
  const gradient = Buffer.from(`<svg width="${width}" height="${height}"><defs><linearGradient id="g" x2="1" y2="1"><stop stop-color="#26a"/><stop offset="1" stop-color="#eb6"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/></svg>`);
  const image = sharp(noise).composite([{ input: gradient, blend: 'soft-light' }]).removeAlpha();
  return format === 'png' ? image.png().toBuffer() : image.jpeg({ quality }).toBuffer();
}

/** Scales the image until the file is close to, but under, the upload limit. */
async function sized(format, sigma, quality, width) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const buffer = await photo(width, Math.round(width * 1.4142), sigma, format, quality);
    if (buffer.length < LIMIT && buffer.length > LIMIT * 0.925) return buffer;
    width = Math.round(width * Math.sqrt(TARGET / buffer.length));
  }
  throw new Error(`Could not size the ${format}`);
}

async function manyPagePdf() {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const pages = SIZE * 5;
  for (let index = 0; index < pages; index++) {
    const page = pdf.addPage([595.28, 841.89]);
    const picture = await pdf.embedJpg(await sharp(await photo(1000, 600, 22, 'jpg', 72)).jpeg({ quality: 72 }).toBuffer());
    page.drawImage(picture, { x: 40, y: 480, width: 515, height: 309 });
    for (let line = 0; line < 28; line++) page.drawText(`Page ${index + 1}, line ${line + 1}. Sample text for the PrintFlow processing time test.`, { x: 40, y: 450 - line * 15, size: 10, font });
  }
  // Pad with one more picture stream per page until close to the limit.
  let bytes = Buffer.from(await pdf.save());
  if (bytes.length < TARGET) {
    const filler = require('node:crypto').randomBytes(Math.floor(TARGET - bytes.length));
    await pdf.attach(filler, 'padding.bin', { mimeType: 'application/octet-stream' });
    bytes = Buffer.from(await pdf.save());
  }
  return bytes;
}

async function docxWithImages() {
  const pictures = [];
  let total = 0;
  while (!total || total + pictures[0].length < TARGET) {
    const picture = await photo(1600, 1100, 25, 'jpg', 85);
    pictures.push(picture);
    total += picture.length;
  }
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="jpg" ContentType="image/jpeg"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  zip.file('word/_rels/document.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${pictures.map((_, i) => `<Relationship Id="p${i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/p${i}.jpg"/>`).join('')}</Relationships>`);
  const body = pictures.map((picture, i) => {
    zip.file(`word/media/p${i}.jpg`, picture, { compression: 'STORE' });
    const [cx, cy] = [5486400, 3771900];
    return `<w:p><w:r><w:t>Picture ${i + 1}. Sample text for the PrintFlow processing time test.</w:t></w:r></w:p><w:p><w:r><w:drawing><wp:inline><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${i + 1}" name="p${i}"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${i + 1}" name="p${i}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="p${i}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
  }).join('');
  zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>`);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

(async () => {
  mkdirSync(folder, { recursive: true });
  const kinds = [
    [`${SIZE}mb-document.pdf`, 'application/pdf', manyPagePdf],
    [`${SIZE}mb-images.docx`, DOCX, docxWithImages],
    [`${SIZE}mb-image.png`, 'image/png', () => sized('png', 12, undefined, Math.round(2600 * Math.sqrt(SIZE / 20)))],
    [`${SIZE}mb-photo.jpg`, 'image/jpeg', () => sized('jpg', 18, 92, Math.round(4800 * Math.sqrt(SIZE / 20)))],
  ];
  const service = new PrintableDocumentService();
  console.log(`NFR-PERF-03 local timing, ${new Date().toISOString()}, ${cpus()[0].model.trim()}, ${RUNS} runs per file\nFiles: ${folder}\n`);
  for (const [name, mimetype, create] of kinds) {
    const path = join(folder, name);
    if (!existsSync(path)) writeFileSync(path, await create());
    const buffer = readFileSync(path);
    if (buffer.length > LIMIT) throw new Error(`${name} is over ${SIZE} MB`);
    const size = `${(buffer.length / 1024 / 1024).toFixed(1)} MB`;
    const times = [];
    try {
      let pages;
      for (let run = 0; run < RUNS; run++) {
        const started = performance.now();
        ({ pageCount: pages } = await service.normalize({ buffer, mimetype, size: buffer.length, originalname: name }, 'A4'));
        times.push(Math.round(performance.now() - started));
      }
      const sorted = [...times].sort((a, b) => a - b);
      const middle = sorted.length / 2;
      const median = sorted.length % 2 ? sorted[Math.floor(middle)] : (sorted[middle - 1] + sorted[middle]) / 2;
      console.log(`${name} (${size}, ${pages} page(s)): median ${median} ms, max ${sorted.at(-1)} ms, ${median < 3000 ? 'under' : 'OVER'} 3 s\n  runs: ${times.join(', ')}`);
    } catch (error) {
      console.log(`${name} (${size}): not processed: ${error.message}`);
    }
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
