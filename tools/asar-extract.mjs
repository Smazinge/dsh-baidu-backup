import fs from 'node:fs';
import path from 'node:path';

const asarPath = process.argv[2];
const outDir = process.argv[3];
const wanted = process.argv.slice(4);

const fd = fs.openSync(asarPath, 'r');
const sizeBuf = Buffer.alloc(8);
fs.readSync(fd, sizeBuf, 0, 8, 0);
const size = sizeBuf.readUInt32LE(4);
const headerBuf = Buffer.alloc(size);
fs.readSync(fd, headerBuf, 0, size, 8);

const s = headerBuf.toString('utf8');
const start = s.indexOf('{');
const end = s.lastIndexOf('}');
if (start < 0 || end < 0) throw new Error('no JSON header found');
const header = JSON.parse(s.slice(start, end + 1));
const dataOffset = 8 + size;

let count = 0;
function walk(node, rel) {
  for (const [name, entry] of Object.entries(node.files || {})) {
    const p = rel ? `${rel}/${name}` : name;
    if (entry.files) {
      walk(entry, p);
    } else if (entry.size !== undefined) {
      if (wanted.length && !wanted.some((w) => p === w || p.startsWith(w.endsWith('/') ? w : w + '/'))) continue;
      const buf = Buffer.alloc(entry.size);
      if (entry.size > 0) fs.readSync(fd, buf, 0, entry.size, dataOffset + Number(entry.offset));
      const target = path.join(outDir, ...p.split('/'));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, buf);
      count++;
      console.log(p);
    }
  }
}
walk(header, '');
fs.closeSync(fd);
console.error(`extracted ${count} files`);
