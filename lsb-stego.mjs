import { createHash, randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { readFileSync, writeFileSync, statSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

function readPNG(filePath) {
    const buf = readFileSync(filePath);
    const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    if (Buffer.compare(buf.subarray(0, 8), sig) !== 0) {
        throw new Error('Invalid PNG file');
    }

    const width  = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    const bitDepth = buf[24];
    const colorType = buf[25];

    if (colorType !== 2 || bitDepth !== 8) {
        throw new Error(`Unsupported PNG format: colorType=${colorType}, bitDepth=${bitDepth}`);
    }

    let pos = 8;
    const idatChunks = [];

    while (pos < buf.length) {
        const len = buf.readUInt32BE(pos);
        const type = buf.toString('utf8', pos + 4, pos + 8);

        if (type === 'IHDR' || type === 'PLTE') {
            pos += 12 + len;
        } else if (type === 'IDAT') {
            idatChunks.push(buf.subarray(pos + 8, pos + 8 + len));
            pos += 12 + len;
        } else if (type === 'IEND') {
            break;
        } else {
            pos += 12 + len;
        }
    }

    const compressed = Buffer.concat(idatChunks);
    const filtered = inflateSync(compressed);

    const bpp = 3;
    const rowSize = width * bpp + 1;
    const pixels = Buffer.alloc(width * height * bpp);

    for (let y = 0; y < height; y++) {
        const filter = filtered[y * rowSize];
        const src = y * rowSize + 1;
        const dst = y * width * bpp;

        for (let x = 0; x < width * bpp; x++) {
            const a = x >= bpp ? pixels[dst + x - bpp] : 0;
            const b = y > 0 ? pixels[dst + x - width * bpp] : 0;
            const c = (x >= bpp && y > 0) ? pixels[dst + x - bpp - width * bpp] : 0;

            pixels[dst + x] = (filtered[src + x] + unfilterVal(filter, a, b, c)) & 0xFF;
        }
    }

    return { pixels, width, height };
}

function unfilterVal(filter, a, b, c) {
    if (filter === 0) return 0;
    if (filter === 1) return a;
    if (filter === 2) return b;
    if (filter === 3) return Math.floor((a + b) / 2);
    if (filter === 4) return paethPredictor(a, b, c);
    return 0;
}

function writePNG(outputPath, pixels, width, height, originalPNGBuf) {
    const bpp = 3;
    const rowSize = width * bpp + 1;
    const rawData = Buffer.alloc(height * rowSize);
    const stride = width * bpp;

    for (let y = 0; y < height; y++) {
        const rowStart = y * rowSize;
        const srcStart = y * stride;
        const filter = selectFilter(pixels, width, y, bpp);
        rawData[rowStart] = filter;
        for (let x = 0; x < stride; x++) {
            const a = x >= bpp ? pixels[srcStart + x - bpp] : 0;
            const b = y > 0 ? pixels[srcStart + x - stride] : 0;
            const c = (x >= bpp && y > 0) ? pixels[srcStart + x - bpp - stride] : 0;
            rawData[rowStart + 1 + x] = (pixels[srcStart + x] - filterRef(filter, a, b, c)) & 0xFF;
        }
    }

    const compressed = deflateSync(rawData);

    const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const ihdr = createChunk('IHDR', buildIHDR(width, height));

    const chunks = [signature, ihdr];
    let added = false;
    let pos = 8;

    while (pos < originalPNGBuf.length) {
        const len = originalPNGBuf.readUInt32BE(pos);
        const type = originalPNGBuf.toString('utf8', pos + 4, pos + 8);
        const end = pos + 12 + len;

        if (type === 'IDAT') {
            if (!added) {
                addIDATs(chunks, compressed);
                added = true;
            }
        } else if (type === 'IEND') {
            if (!added) {
                addIDATs(chunks, compressed);
                added = true;
            }
            chunks.push(originalPNGBuf.subarray(pos, end));
            break;
        } else {
            chunks.push(originalPNGBuf.subarray(pos, end));
        }
        pos = end;
    }

    writeFileSync(outputPath, Buffer.concat(chunks));
}

function addIDATs(chunks, data) {
    let off = 0;
    while (off < data.length) {
        const sz = Math.min(65535, data.length - off);
        chunks.push(createChunk('IDAT', data.subarray(off, off + sz)));
        off += sz;
    }
}

function filterRef(filter, a, b, c) {
    if (filter === 0) return 0;
    if (filter === 1) return a;
    if (filter === 2) return b;
    if (filter === 3) return Math.floor((a + b) / 2);
    if (filter === 4) return paethPredictor(a, b, c);
    return 0;
}

function paethPredictor(a, b, c) {
    const p = a + b - c;
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
}

function selectFilter(pixels, width, y, bpp) {
    let bestF = 0, bestS = Infinity;
    const srcRow = y * width * bpp;
    const prevRow = (y - 1) * width * bpp;

    for (let f = 0; f <= 4; f++) {
        let s = 0;
        for (let x = 0; x < width * bpp; x++) {
            const a = x >= bpp ? pixels[srcRow + x - bpp] : 0;
            const b = y > 0 ? pixels[prevRow + x] : 0;
            const c = (x >= bpp && y > 0) ? pixels[prevRow + x - bpp] : 0;
            const ref = filterRef(f, a, b, c);
            s += Math.abs(pixels[srcRow + x] - ref);
        }
        if (s < bestS) { bestS = s; bestF = f; }
    }
    return bestF;
}

function buildIHDR(width, height) {
    const buf = Buffer.alloc(13);
    buf.writeUInt32BE(width, 0);
    buf.writeUInt32BE(height, 4);
    buf[8] = 8;
    buf[9] = 2;
    buf[10] = 0;
    buf[11] = 0;
    buf[12] = 0;
    return buf;
}

function createChunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const typeB = Buffer.from(type, 'utf8');
    const crcInput = Buffer.concat([typeB, data]);
    const crc = crc32(crcInput);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc);
    return Buffer.concat([len, typeB, data, crcBuf]);
}

function crc32(buf) {
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < buf.length; i++) {
        crc ^= buf[i];
        for (let j = 0; j < 8; j++) {
            crc = (crc >>> 1) ^ (crc & 1 ? 0xEDB88320 : 0);
        }
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
}

function generateRandomIndices(totalPixels, password) {
    const hash = createHash('sha256').update(password).digest();
    let seed = hash.readUInt32BE(0);

    const s = [seed, seed ^ 0x9E3779B9, seed ^ 0x85EBCA6B, seed ^ 0xC2B2AE35];

    function rotl(x, k) {
        return ((x << k) | (x >>> (32 - k))) >>> 0;
    }

    function next() {
        const result = (rotl((s[1] * 5) >>> 0, 7) * 9) >>> 0;
        const t = (s[1] << 9) >>> 0;
        s[2] ^= s[0];
        s[3] ^= s[1];
        s[1] ^= s[2];
        s[0] ^= s[3];
        s[2] ^= t;
        s[3] = rotl(s[3], 11);
        return result;
    }

    const indices = [];
    for (let i = 0; i < totalPixels; i++) {
        const j = next() % (i + 1);
        if (j !== i) {
            indices[i] = indices[j];
        }
        indices[j] = i;
    }
    const reverse = new Uint32Array(totalPixels);
    for (let i = 0; i < totalPixels; i++) {
        reverse[indices[i]] = i;
    }
    return reverse;
}

function encrypt(plaintext, password) {
    const salt = randomBytes(16);
    const key = createHash('sha256').update(password + ':' + salt.toString('hex')).digest();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return Buffer.concat([salt, iv, authTag, encrypted]);
}

function decrypt(ciphertext, password) {
    const salt = ciphertext.subarray(0, 16);
    const iv = ciphertext.subarray(16, 28);
    const authTag = ciphertext.subarray(28, 44);
    const encrypted = ciphertext.subarray(44);

    const key = createHash('sha256').update(password + ':' + salt.toString('hex')).digest();
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]);
}

async function processImage(inputImage, dataFile, outputImage, password) {
    const { pixels, width, height } = readPNG(inputImage);
    const totalPixels = pixels.length;
    const maxBits = totalPixels - 32;
    const maxBytes = Math.floor(maxBits / 8);

    const fileName = basename(dataFile);
    const fileNameBuf = Buffer.from(fileName, 'utf-8');
    const fileData = readFileSync(dataFile);

    const header = Buffer.alloc(2);
    header.writeUInt16BE(fileNameBuf.length, 0);
    let payload = Buffer.concat([header, fileNameBuf, fileData]);

    const compressed = deflateSync(payload);
    const encrypted = encrypt(compressed, password);

    if (encrypted.length > maxBytes) {
        throw new Error(`Capacity exceeded: need ${encrypted.length}, max ${maxBytes}`);
    }

    const allBits = new Uint8Array(encrypted.length * 8 + 32);
    const lenBytes = Buffer.alloc(4);
    lenBytes.writeUInt32BE(encrypted.length, 0);
    for (let i = 0; i < 32; i++) {
        allBits[i] = (lenBytes[i >> 3] >> (7 - (i & 7))) & 1;
    }
    for (let i = 0; i < encrypted.length; i++) {
        const byte = encrypted[i];
        const base = 32 + i * 8;
        for (let b = 0; b < 8; b++) {
            allBits[base + b] = (byte >> (7 - b)) & 1;
        }
    }

    const totalBitSlots = totalPixels;
    const reverseMap = generateRandomIndices(totalBitSlots, password);
    const forwardMap = new Uint32Array(totalBitSlots);
    for (let i = 0; i < totalBitSlots; i++) {
        forwardMap[reverseMap[i]] = i;
    }

    const stegoPixels = new Uint8Array(pixels);
    const numBits = allBits.length;

    for (let i = 0; i < numBits; i++) {
        const shuffledPos = forwardMap[i];
        stegoPixels[shuffledPos] &= 0xFE;
    }

    for (let i = 0; i < numBits; i++) {
        const shuffledPos = forwardMap[i];
        stegoPixels[shuffledPos] |= allBits[i];
    }

    const originalBuf = readFileSync(inputImage);
    writePNG(outputImage, stegoPixels, width, height, originalBuf);
}

async function reverseProcess(inputImage, outputDir, password) {
    const { pixels } = readPNG(inputImage);
    const totalPixels = pixels.length;

    const reverseMap = generateRandomIndices(totalPixels, password);
    const forwardMap = new Uint32Array(totalPixels);
    for (let i = 0; i < totalPixels; i++) {
        forwardMap[reverseMap[i]] = i;
    }

    const lenBits = new Uint8Array(32);
    for (let i = 0; i < 32; i++) {
        const shuffledPos = forwardMap[i];
        lenBits[i] = pixels[shuffledPos] & 1;
    }
    const lenBytes = Buffer.alloc(4);
    for (let i = 0; i < 32; i++) {
        lenBytes[i >> 3] |= lenBits[i] << (7 - (i & 7));
    }
    const payloadLen = lenBytes.readUInt32BE(0);

    if (payloadLen === 0 || payloadLen > totalPixels / 8) {
        throw new Error('No embedded data found');
    }

    const numBits = payloadLen * 8;
    const dataBits = new Uint8Array(numBits);
    for (let i = 0; i < numBits; i++) {
        const shuffledPos = forwardMap[32 + i];
        dataBits[i] = pixels[shuffledPos] & 1;
    }

    const encrypted = Buffer.alloc(payloadLen);
    for (let i = 0; i < payloadLen; i++) {
        let byte = 0;
        const base = i * 8;
        for (let b = 0; b < 8; b++) {
            byte |= dataBits[base + b] << (7 - b);
        }
        encrypted[i] = byte;
    }

    const decrypted = decrypt(encrypted, password);
    const payload = inflateSync(decrypted);

    if (payload.length < 2) throw new Error('Corrupted data');
    const fileNameLen = payload.readUInt16BE(0);
    const fileName = payload.subarray(2, 2 + fileNameLen).toString('utf-8');
    const fileData = payload.subarray(2 + fileNameLen);

    mkdirSync(outputDir, { recursive: true });
    const outputPath = join(outputDir, fileName);
    writeFileSync(outputPath, fileData);
}

function parseArgs(args) {
    const result = { command: null, positional: [], password: null, dryRun: false };

    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--password' || args[i] === '-p') {
            result.password = args[++i];
        } else if (args[i] === '--dry-run') {
            result.dryRun = true;
        } else if (args[i] === '--help' || args[i] === '-h') {
            result.command = 'help';
        } else if (!result.command) {
            result.command = args[i];
        } else {
            result.positional.push(args[i]);
        }
    }
    return result;
}

function usage() {
    console.log(`
Usage:
  node scripts/lsb-stego.mjs <command> [args] --password <pwd>

Commands:
  embed   <input.png> <data.file> <output.png>   Encode
  decode  <input.png> <output_dir>               Decode
  test    <input.png> <data.file>                 Encode, decode, verify
`);
}

async function testRun(inputImage, dataFile, password) {
    const tmpPng = inputImage.replace(/(\.\w+)$/, '.tmp$1');
    const tmpDir = inputImage.replace(/(\.\w+)$/, '.extracted');

    const original = readFileSync(dataFile);

    await processImage(inputImage, dataFile, tmpPng, password);
    await reverseProcess(tmpPng, tmpDir, password);

    const extractedFiles = readFileSync(join(tmpDir, basename(dataFile)));

    const match = Buffer.compare(original, extractedFiles) === 0;
    const origSize = original.length;
    const extrSize = extractedFiles.length;
    const hashOrig = createHash('sha256').update(original).digest('hex');
    const hashExtr = createHash('sha256').update(extractedFiles).digest('hex');

    console.log(`ORIG:  ${origSize} B  SHA256: ${hashOrig}`);
    console.log(`EXTR:  ${extrSize} B  SHA256: ${hashExtr}`);
    console.log(`MATCH: ${match ? 'YES' : 'NO'}`);

    if (existsSync(tmpPng)) rmSync(tmpPng);
    if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true });

    return match;
}

async function main() {
    const args = process.argv.slice(2);
    const { command, positional, password, dryRun } = parseArgs(args);

    if (!command || !password || command === 'help') {
        usage();
        process.exit(0);
    }

    if (command === 'embed') {
        const [imagePath, filePath, outputPath] = positional;
        if (!imagePath || !filePath || !outputPath) {
            usage();
            process.exit(1);
        }
        if (dryRun) {
            const ok = await testRun(imagePath, filePath, password);
            process.exit(ok ? 0 : 1);
        }
        await processImage(imagePath, filePath, outputPath, password);
        const origSize = statSync(imagePath).size;
        const stegoSize = statSync(outputPath).size;
        console.log(`OK: ${outputPath} (${(origSize/1024).toFixed(0)}KB -> ${(stegoSize/1024).toFixed(0)}KB)`);
    } else if (command === 'decode') {
        const [imagePath, outputDir] = positional;
        if (!imagePath || !outputDir) {
            usage();
            process.exit(1);
        }
        await reverseProcess(imagePath, outputDir, password);
        console.log(`OK: extracted to ${outputDir}`);
    } else if (command === 'test') {
        const [imagePath, filePath] = positional;
        if (!imagePath || !filePath) {
            usage();
            process.exit(1);
        }
        const ok = await testRun(imagePath, filePath, password);
        process.exit(ok ? 0 : 1);
    } else {
        usage();
        process.exit(1);
    }
}

main().catch(err => {
    console.error(`ERR: ${err.message}`);
    process.exit(1);
});
