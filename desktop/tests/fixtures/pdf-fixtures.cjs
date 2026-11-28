'use strict';
// Small made-up PDFs, generated in the test: text, image-only, password-protected and hostile. No real documents.
const crypto = require('node:crypto');
const zlib = require('node:zlib');

const PAD = Buffer.from('28BF4E5E4E758A4164004E56FFFA01082E2E00B6D0683E802F0CA9FE6453697A', 'hex');
const rc4 = (key, data) => {
  const s = Array.from({ length: 256 }, (_, i) => i);
  for (let i = 0, j = 0; i < 256; i++) { j = (j + s[i] + key[i % key.length]) & 255; [s[i], s[j]] = [s[j], s[i]]; }
  const out = Buffer.alloc(data.length);
  for (let n = 0, i = 0, j = 0; n < data.length; n++) { i = (i + 1) & 255; j = (j + s[i]) & 255; [s[i], s[j]] = [s[j], s[i]]; out[n] = data[n] ^ s[(s[i] + s[j]) & 255]; }
  return out;
};
const md5 = (...parts) => crypto.createHash('md5').update(Buffer.concat(parts)).digest();
const padded = password => Buffer.concat([Buffer.from(password, 'latin1'), PAD]).subarray(0, 32);
const hex = data => `<${data.toString('hex')}>`;

// The standard security handler at revision 2: 40-bit RC4 keyed from the password.
function security(password) {
  const id = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
  const owner = rc4(md5(padded('owner')).subarray(0, 5), padded(password));
  const permissions = Buffer.from([0xfc, 0xff, 0xff, 0xff]);
  const key = md5(padded(password), owner, permissions, id).subarray(0, 5);
  return { id, key, dict: `<</Filter/Standard/V 1/R 2/O ${hex(owner)}/U ${hex(rc4(key, PAD))}/P -4>>`,
    stream: (number, data) => rc4(md5(key, Buffer.from([number & 255, (number >> 8) & 255, (number >> 16) & 255, 0, 0])).subarray(0, 10), data) };
}

// `objects` are object bodies from number 1; object 1 is the catalogue. A body is text, or { dict, data } for a stream.
function assemble(objects, { password, extra = '' } = {}) {
  const lock = password === undefined ? null : security(password);
  const chunks = [Buffer.from('%PDF-1.7\n%\xE2\xE3\xCF\xD3\n', 'latin1')];
  const offsets = [];
  let at = chunks[0].length;
  const put = data => { const part = Buffer.isBuffer(data) ? data : Buffer.from(data, 'latin1'); chunks.push(part); at += part.length; };
  objects.forEach((body, index) => {
    const number = index + 1;
    offsets.push(at);
    if (typeof body === 'string') { put(`${number} 0 obj\n${body}\nendobj\n`); return; }
    const data = lock ? lock.stream(number, body.data) : body.data;
    put(`${number} 0 obj\n<<${body.dict}/Length ${data.length}>>\nstream\n`); put(data); put('\nendstream\nendobj\n');
  });
  const total = objects.length + (lock ? 1 : 0);
  if (lock) { offsets.push(at); put(`${total} 0 obj\n${lock.dict}\nendobj\n`); }
  const xref = at;
  put(`xref\n0 ${total + 1}\n0000000000 65535 f \n${offsets.map(value => `${String(value).padStart(10, '0')} 00000 n \n`).join('')}`);
  put(`trailer\n<</Size ${total + 1}/Root 1 0 R${lock ? `/Encrypt ${total} 0 R/ID[${hex(lock.id)}${hex(lock.id)}]` : ''}${extra}>>\nstartxref\n${xref}\n%%EOF\n`);
  return Buffer.concat(chunks);
}

function pagesOf(count, content, { resources = '/Font<</F1 3 0 R>>', mediaBox = '0 0 595 842', extraObjects = [], catalogue = '' } = {}) {
  const first = 4 + extraObjects.length, kids = Array.from({ length: count }, (_, i) => `${first + i * 2} 0 R`).join(' ');
  const objects = [`<</Type/Catalog/Pages 2 0 R${catalogue}>>`, `<</Type/Pages/Kids[${kids}]/Count ${count}>>`, '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>', ...extraObjects];
  for (let i = 0; i < count; i++) {
    objects.push(`<</Type/Page/Parent 2 0 R/MediaBox[${mediaBox}]/Resources<<${resources}>>/Contents ${first + i * 2 + 1} 0 R>>`);
    objects.push({ dict: '', data: Buffer.from(content(i + 1), 'latin1') });
  }
  return objects;
}

const words = page => `BT /F1 26 Tf 72 760 Td (Exhibition essay) Tj ET BT /F1 13 Tf 72 720 Td (Words on page ${page} of the made-up catalogue.) Tj ET`;
const textPdf = (count = 24, options) => assemble(pagesOf(count, words), options);

function grey(width, height) {
  const rows = [];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) rows.push(((x ^ y) & 16) ? 225 : 150);
  return zlib.deflateSync(Buffer.from(rows));
}
const imageXObject = () => ({ dict: '/Type/XObject/Subtype/Image/Width 120/Height 160/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/FlateDecode', data: grey(120, 160) });
// Two different pictures in reading order on page 1, a text-only page, and a rotated reuse on page 3.
function figuresPdf() {
  const rgb = colour => ({ dict: '/Type/XObject/Subtype/Image/Width 24/Height 24/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/FlateDecode',
    data: zlib.deflateSync(Buffer.from(Array.from({ length: 24 * 24 }, () => colour).flat())) });
  const line = (x, y, text) => `BT /F1 15 Tf ${x} ${y} Td (${text}) Tj ET`;
  return assemble(pagesOf(3, page => {
    if (page === 2) return words(page);
    if (page === 3) return 'q 0 110 -170 0 340 210 cm /Red Do Q ' + line(171, 192, 'The red boat seen from the south.');
    return 'q 160 0 0 100 78 565 cm /Red Do Q ' + line(78, 545, 'The red boat at the harbour.') +
      ' q 180 0 0 120 80 140 cm /Blue Do Q ' + line(80, 120, 'The blue shed beside the pier.');
  }, { resources: '/Font<</F1 3 0 R>>/XObject<</Red 4 0 R/Blue 5 0 R>>', extraObjects: [rgb([200, 35, 20]), rgb([15, 45, 200])] }));
}
const scanPdf = (count = 3) => assemble(pagesOf(count, () => 'q 595 0 0 842 0 0 cm /Im0 Do Q', { resources: '/XObject<</Im0 4 0 R>>', extraObjects: [imageXObject()] }));
// A made-up 32 by 32 grey JPEG 2000 picture, the filter that needs PDF.js's image decoder.
const JPX = Buffer.from('AAAADGpQICANCocKAAAAFGZ0eXBqcDIgAAAAAGpwMiAAAAAtanAyaAAAABZpaGRyAAAAIAAAACAAAQcHAAAAAAAPY29scgEAAAAAABEAAAF/anAyY/9P/1EAKQAAAAAAIAAAACAAAAAAAAAAAAAAACAAAAAgAAAAAAAAAAAAAQcBAf9SAAwAAAABAAUEBAAB/1wAE0BASEhQSEhQSEhQSEhQSEhQ/2QAJQABQ3JlYXRlZCBieSBPcGVuSlBFRyB2ZXJzaW9uIDIuNS40/5AACgAAAAAA/gAB/5PH1AQG78faBQ+oCgHwggCfAb8Ix9oJB84SD6gQDZyLfwt/Wx8QcKSfz8AiH1BMPtCQJMDiD4treh8k1Ayfhtg07j8e0shdPvbina/PwFI+0Vj8BMBc5SWI56i7csQwIRWcKADkOVWLT1068HaEWOYftucm8zCxIwYb8gIYp1w4bg4LyrgVWBUQBLQHSDN9KXrfmSR9pDH4CQCLiIpkQKqbuXDyt4BBx+0WSyNQOxpgrWnsm/TCRg4fmYjRUh+LmcE3Sqk/hKAyzOCUtAzDqBLn/3S7IgqV/KQ9KwoUWkeLqaN4lV4W7wS98AgGX89J/3//2Q==', 'base64');
const jpxScanPdf = (count = 1) => assemble(pagesOf(count, () => 'q 595 0 0 842 0 0 cm /Im0 Do Q', { resources: '/XObject<</Im0 4 0 R>>', extraObjects: [{ dict: '/Type/XObject/Subtype/Image/Width 32/Height 32/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/JPXDecode', data: JPX }] }));
const inlineJpxScanPdf = (count = 1) => assemble(pagesOf(count, () => `q 595 0 0 842 0 0 cm BI /W 32 /H 32 /CS /G /BPC 8 /F /JPXDecode ID ${JPX.toString('latin1')} EI Q`, { resources: '' }));
// More words on one page than the text budget, in a character that takes two bytes in UTF-8.
const densePdf = () => assemble(pagesOf(1, () => `BT /F1 1 Tf 0.9 TL 10 835 Td ${Array.from({ length: 900 }, () => `(${'\xE9'.repeat(800)}) Tj T* `).join('')}ET`));

// Hostile files: a script that would call out on opening, a link, a lying page count, an enormous page, garbage.
const scriptedPdf = () => assemble(pagesOf(1, words, { catalogue: '/OpenAction<</S/JavaScript/JS(app.launchURL("http://127.0.0.1:9/called-out");)>>/AcroForm<</XFA 4 0 R/Fields[]>>', extraObjects: [{ dict: '', data: Buffer.from('<xdp:xdp xmlns:xdp="http://ns.adobe.com/xdp/"/>') }] }));
const hugePagePdf = () => assemble(pagesOf(1, words, { mediaBox: '0 0 14400 14400' }));
function lyingCountPdf() { const objects = pagesOf(1, words); objects[1] = objects[1].replace('/Count 1', '/Count 2147483647'); return assemble(objects); }
const garbagePdf = () => Buffer.concat([Buffer.from('%PDF-1.7\n'), crypto.createHash('sha512').update('made up').digest(), Buffer.alloc(4096, 0x41)]);
const truncatedPdf = () => textPdf(3).subarray(0, 400);

module.exports = { figuresPdf, textPdf, scanPdf, jpxScanPdf, inlineJpxScanPdf, densePdf, scriptedPdf, hugePagePdf, lyingCountPdf, garbagePdf, truncatedPdf };
