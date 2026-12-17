import {createReadStream, readFileSync} from 'node:fs';

const module = new WebAssembly.Module(readFileSync(new URL('./checksums.wasm', import.meta.url)));
const {memory, initTable, crc32, adler32} = new WebAssembly.Instance(module).exports;
const start = initTable();
const data = new Uint8Array(memory.buffer, start);
const hex = value => (value >>> 0).toString(16).padStart(8, '0');
for (const file of process.argv.slice(2)) {
    let crc = 0, adler = 1;
    for await (const chunk of createReadStream(file, {highWaterMark:data.length})) {
        data.set(chunk);
        crc = crc32(start, chunk.length, crc);
        adler = adler32(start, chunk.length, adler);
    }
    console.log(`${hex(crc)}  ${hex(adler)}  ${file}`);
}
