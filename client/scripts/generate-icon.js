/**
 * generate-icon.js
 * Reads scripts/appicon.(png|jpg|jpeg) or any .png/.jpg/.jpeg in scripts/ (or CLI path)
 * and generates all Android launcher icons + PWA icons.
 * Zero external dependencies uses only Node.js built-ins (fs, path, zlib).
 *
 * Usage:
 *   node scripts/generate-icon.js [optional-image-path]
 *   npm run generate-icons
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

// ─── PNG Decoder ─────────────────────────────────────────────────────────────

function readPng(filePath) {
  const buf = fs.readFileSync(filePath);

  // Verify PNG signature
  const SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i++) {
    if (buf[i] !== SIG[i]) throw new Error(`Not a valid PNG: ${filePath}`);
  }

  let offset = 8;
  let width, height, bitDepth, colorType;
  const idatBuffers = [];

  while (offset < buf.length) {
    const chunkLen = buf.readUInt32BE(offset); offset += 4;
    const chunkType = buf.slice(offset, offset + 4).toString('ascii'); offset += 4;
    const chunkData = buf.slice(offset, offset + chunkLen); offset += chunkLen;
    offset += 4; // skip CRC

    if (chunkType === 'IHDR') {
      width = chunkData.readUInt32BE(0);
      height = chunkData.readUInt32BE(4);
      bitDepth = chunkData[8];
      colorType = chunkData[9];
      if (bitDepth !== 8) throw new Error(`Only 8-bit PNG supported (got ${bitDepth}-bit)`);
    } else if (chunkType === 'IDAT') {
      idatBuffers.push(chunkData);
    } else if (chunkType === 'IEND') {
      break;
    }
  }

  if (!width || !height) throw new Error('PNG IHDR chunk missing or corrupt');

  // channels per colorType: 0=Gray,2=RGB,3=Indexed,4=Gray+A,6=RGBA
  const channelMap = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const channels = channelMap[colorType];
  if (!channels) throw new Error(`Unsupported PNG colorType: ${colorType}`);

  // Decompress IDAT
  const raw = zlib.inflateSync(Buffer.concat(idatBuffers));

  // Paeth predictor (PNG filter type 4)
  function paeth(a, b, c) {
    const p = a + b - c;
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return (pa <= pb && pa <= pc) ? a : pb <= pc ? b : c;
  }

  const rowBytes = width * channels;
  const pixelBuf = Buffer.alloc(height * rowBytes);
  let rawOffset = 0;

  for (let y = 0; y < height; y++) {
    const filter = raw[rawOffset++];
    const rowStart = y * rowBytes;

    for (let i = 0; i < rowBytes; i++) {
      const x = raw[rawOffset++];
      const ch = i % channels;
      const left = i >= channels ? pixelBuf[rowStart + i - channels] : 0;
      const up = y > 0 ? pixelBuf[rowStart - rowBytes + i] : 0;
      const upLeft = (y > 0 && i >= channels) ? pixelBuf[rowStart - rowBytes + i - channels] : 0;

      let v;
      switch (filter) {
        case 0: v = x; break;
        case 1: v = (x + left) & 0xff; break;
        case 2: v = (x + up) & 0xff; break;
        case 3: v = (x + Math.floor((left + up) / 2)) & 0xff; break;
        case 4: v = (x + paeth(left, up, upLeft)) & 0xff; break;
        default: throw new Error(`Unknown PNG filter type: ${filter}`);
      }
      pixelBuf[rowStart + i] = v;
    }
  }

  // Convert to RGBA
  const rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const src = (y * rowBytes) + x * channels;
      const dst = (y * width + x) * 4;
      if (colorType === 6) {                                    // RGBA
        rgba[dst] = pixelBuf[src]; rgba[dst + 1] = pixelBuf[src + 1];
        rgba[dst + 2] = pixelBuf[src + 2]; rgba[dst + 3] = pixelBuf[src + 3];
      } else if (colorType === 2) {                             // RGB
        rgba[dst] = pixelBuf[src]; rgba[dst + 1] = pixelBuf[src + 1];
        rgba[dst + 2] = pixelBuf[src + 2]; rgba[dst + 3] = 255;
      } else if (colorType === 0 || colorType === 3) {         // Gray / Indexed
        const v = pixelBuf[src];
        rgba[dst] = rgba[dst + 1] = rgba[dst + 2] = v; rgba[dst + 3] = 255;
      } else if (colorType === 4) {                             // Gray + Alpha
        const v = pixelBuf[src];
        rgba[dst] = rgba[dst + 1] = rgba[dst + 2] = v; rgba[dst + 3] = pixelBuf[src + 1];
      }
    }
  }

  return { width, height, rgba };
}

// ─── JPEG Decoder (Baseline & Progressive) ───────────────────────────────────

function readJpeg(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    throw new Error(`Not a valid JPEG: ${filePath}`);
  }

  const ZIGZAG = [
     0,  1,  8, 16,  9,  2,  3, 10,
    17, 24, 32, 25, 18, 11,  4,  5,
    12, 19, 26, 33, 40, 48, 41, 34,
    27, 20, 13,  6,  7, 14, 21, 28,
    35, 42, 49, 56, 57, 50, 43, 36,
    29, 22, 15, 23, 30, 37, 44, 51,
    58, 59, 52, 45, 38, 31, 39, 46,
    53, 60, 61, 54, 47, 55, 62, 63
  ];

  // Precompute cosine table for exact 1D IDCT
  const COS = new Float64Array(64);
  for (let u = 0; u < 8; u++) {
    const cu = u === 0 ? 1 / Math.SQRT2 : 1;
    for (let x = 0; x < 8; x++) {
      COS[u * 8 + x] = 0.5 * cu * Math.cos(((2 * x + 1) * u * Math.PI) / 16);
    }
  }

  function idct8x8(coeffs, qtable) {
    const tmp = new Float64Array(64);
    // Dequantize + horizontal 1D IDCT
    for (let y = 0; y < 8; y++) {
      const row = y * 8;
      for (let x = 0; x < 8; x++) {
        let sum = 0;
        for (let u = 0; u < 8; u++) {
          sum += (coeffs[row + u] * qtable[row + u]) * COS[u * 8 + x];
        }
        tmp[row + x] = sum;
      }
    }
    // Vertical 1D IDCT + level shift (+128) and clamp
    const out = new Uint8Array(64);
    for (let x = 0; x < 8; x++) {
      for (let y = 0; y < 8; y++) {
        let sum = 0;
        for (let v = 0; v < 8; v++) {
          sum += tmp[v * 8 + x] * COS[v * 8 + y];
        }
        const val = Math.round(sum + 128);
        out[y * 8 + x] = val < 0 ? 0 : val > 255 ? 255 : val;
      }
    }
    return out;
  }

  function buildHuffmanTable(lengths, vals) {
    const minCode = new Int32Array(17);
    const maxCode = new Int32Array(17).fill(-1);
    const valPtr = new Int32Array(17);
    let code = 0;
    let p = 0;
    for (let bits = 1; bits <= 16; bits++) {
      const count = lengths[bits];
      if (count > 0) {
        valPtr[bits] = p;
        minCode[bits] = code;
        p += count;
        code += count;
        maxCode[bits] = code - 1;
      }
      code <<= 1;
    }
    return { minCode, maxCode, valPtr, vals };
  }

  const qtables = [];
  const huffDC = [];
  const huffAC = [];
  let resetInterval = 0;
  let width = 0;
  let height = 0;
  let progressive = false;
  let components = [];
  let maxH = 1;
  let maxV = 1;
  let mcusX = 0;
  let mcusY = 0;

  let offset = 2;
  while (offset < buf.length) {
    if (buf[offset] !== 0xff) {
      offset++;
      continue;
    }
    while (offset < buf.length && buf[offset] === 0xff) offset++;
    if (offset >= buf.length) break;
    const marker = buf[offset++];

    if (marker === 0xd9) break; // EOI
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;

    if (offset + 2 > buf.length) break;
    const segLen = buf.readUInt16BE(offset);
    const payload = buf.slice(offset + 2, offset + segLen);
    offset += segLen;

    if (marker === 0xdb) {
      // DQT
      let p = 0;
      while (p < payload.length) {
        const info = payload[p++];
        const prec = info >> 4;
        const id = info & 0x0f;
        const table = new Int32Array(64);
        for (let i = 0; i < 64; i++) {
          if (prec === 0) {
            table[ZIGZAG[i]] = payload[p++];
          } else {
            table[ZIGZAG[i]] = payload.readUInt16BE(p);
            p += 2;
          }
        }
        qtables[id] = table;
      }
    } else if (marker === 0xc4) {
      // DHT
      let p = 0;
      while (p < payload.length) {
        const info = payload[p++];
        const tc = info >> 4;
        const th = info & 0x0f;
        const lengths = new Uint8Array(17);
        let total = 0;
        for (let i = 1; i <= 16; i++) {
          lengths[i] = payload[p++];
          total += lengths[i];
        }
        const vals = payload.slice(p, p + total);
        p += total;
        const table = buildHuffmanTable(lengths, vals);
        if (tc === 0) huffDC[th] = table;
        else huffAC[th] = table;
      }
    } else if (marker === 0xdd) {
      // DRI
      resetInterval = payload.readUInt16BE(0);
    } else if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      // SOF0 / SOF1 / SOF2
      if (components.length > 0) throw new Error('Multiple SOF frames in JPEG are not supported');
      progressive = (marker === 0xc2);
      const precision = payload[0];
      if (precision !== 8) throw new Error(`Only 8-bit JPEG supported (got ${precision}-bit)`);
      height = payload.readUInt16BE(1);
      width = payload.readUInt16BE(3);
      const numComp = payload[5];
      let p = 6;
      maxH = 1;
      maxV = 1;
      for (let c = 0; c < numComp; c++) {
        const id = payload[p++];
        const samp = payload[p++];
        const h = samp >> 4;
        const v = samp & 0x0f;
        const qtId = payload[p++];
        if (h > maxH) maxH = h;
        if (v > maxV) maxV = v;
        components.push({ id, h, v, qtId, pred: 0, blocks: null, blocksX: 0, blocksY: 0 });
      }
      mcusX = Math.ceil(width / (8 * maxH));
      mcusY = Math.ceil(height / (8 * maxV));
      for (const comp of components) {
        comp.blocksX = mcusX * comp.h;
        comp.blocksY = mcusY * comp.v;
        const totalBlocks = comp.blocksX * comp.blocksY;
        comp.blocks = new Array(totalBlocks);
        for (let i = 0; i < totalBlocks; i++) comp.blocks[i] = new Int32Array(64);
      }
    } else if (marker === 0xda) {
      // SOS
      const ns = payload[0];
      const scanComps = [];
      let p = 1;
      for (let i = 0; i < ns; i++) {
        const cid = payload[p++];
        const tbl = payload[p++];
        const comp = components.find(c => c.id === cid);
        if (!comp) throw new Error(`Unknown component ID in SOS: ${cid}`);
        comp.dcTbl = tbl >> 4;
        comp.acTbl = tbl & 0x0f;
        scanComps.push(comp);
      }
      const ss = payload[p++];
      const se = payload[p++];
      const ahal = payload[p++];
      const ah = ahal >> 4;
      const al = ahal & 0x0f;

      // Bitstream reader starting at `offset`
      let bitsData = 0;
      let bitsCount = 0;
      let eobrun = 0;

      function nextByte() {
        while (offset < buf.length) {
          const b = buf[offset++];
          if (b !== 0xff) return b;
          const next = buf[offset];
          if (next === 0x00) {
            offset++;
            return 0xff;
          }
          if (next >= 0xd0 && next <= 0xd7) {
            // Restart marker encountered unexpectedly in bit buffer: rewind so marker stays aligned
            offset--;
            return 0;
          }
          // Non-stuffing marker means end of entropy-coded segment
          offset--;
          return 0;
        }
        return 0;
      }

      function readBit() {
        if (bitsCount === 0) {
          bitsData = nextByte();
          bitsCount = 8;
        }
        bitsCount--;
        return (bitsData >> bitsCount) & 1;
      }

      function readBits(n) {
        let val = 0;
        for (let i = 0; i < n; i++) {
          val = (val << 1) | readBit();
        }
        return val;
      }

      function decodeHuffman(tbl) {
        let code = 0;
        for (let len = 1; len <= 16; len++) {
          code = (code << 1) | readBit();
          if (tbl.maxCode[len] >= 0 && code <= tbl.maxCode[len]) {
            const idx = tbl.valPtr[len] + (code - tbl.minCode[len]);
            return tbl.vals[idx];
          }
        }
        throw new Error('Corrupt JPEG Huffman code');
      }

      function receiveAndExtend(n) {
        if (n === 0) return 0;
        let v = readBits(n);
        if (v < (1 << (n - 1))) {
          v += (-1 << n) + 1;
        }
        return v;
      }

      function resetDecoder() {
        bitsData = 0;
        bitsCount = 0;
        eobrun = 0;
        for (const c of scanComps) c.pred = 0;
        // Skip FF D0..D7 restart marker if positioned right before it
        if (offset + 1 < buf.length && buf[offset] === 0xff && buf[offset + 1] >= 0xd0 && buf[offset + 1] <= 0xd7) {
          offset += 2;
        }
      }

      function decodeBlockBaseline(comp, block) {
        const dcLen = decodeHuffman(huffDC[comp.dcTbl]);
        const dcDiff = receiveAndExtend(dcLen);
        comp.pred += dcDiff;
        block[0] = comp.pred;

        const acTbl = huffAC[comp.acTbl];
        let k = 1;
        while (k < 64) {
          const rs = decodeHuffman(acTbl);
          const r = rs >> 4;
          const s = rs & 0x0f;
          if (s === 0) {
            if (r === 15) k += 16;
            else break;
          } else {
            k += r;
            if (k >= 64) break;
            block[ZIGZAG[k]] = receiveAndExtend(s);
            k++;
          }
        }
      }

      function decodeBlockProgressive(comp, block) {
        if (ss === 0) {
          if (ah === 0) {
            const dcLen = decodeHuffman(huffDC[comp.dcTbl]);
            const dcDiff = receiveAndExtend(dcLen);
            comp.pred += dcDiff;
            block[0] = comp.pred << al;
          } else {
            block[0] |= readBit() << al;
          }
          return;
        }

        const acTbl = huffAC[comp.acTbl];
        if (ah === 0) {
          if (eobrun > 0) {
            eobrun--;
            return;
          }
          let k = ss;
          while (k <= se) {
            const rs = decodeHuffman(acTbl);
            const r = rs >> 4;
            const s = rs & 0x0f;
            if (s === 0) {
              if (r === 15) {
                k += 16;
              } else {
                eobrun = (1 << r) + readBits(r) - 1;
                break;
              }
            } else {
              k += r;
              if (k > se) break;
              block[ZIGZAG[k]] = receiveAndExtend(s) << al;
              k++;
            }
          }
        } else {
          // AC successive approximation refinement
          const bit = 1 << al;
          let k = ss;
          if (eobrun === 0) {
            while (k <= se) {
              const rs = decodeHuffman(acTbl);
              let r = rs >> 4;
              const s = rs & 0x0f;
              let newCoeff = 0;
              if (s === 0) {
                if (r < 15) {
                  eobrun = (1 << r) + readBits(r);
                  break;
                }
              } else {
                if (s !== 1) throw new Error('Invalid AC refinement symbol');
                newCoeff = readBit() ? bit : -bit;
              }
              // Advance over r zero-valued coefficients, refining non-zeros along the way
              while (k <= se) {
                const zz = ZIGZAG[k];
                if (block[zz] !== 0) {
                  if (readBit()) {
                    block[zz] += block[zz] >= 0 ? bit : -bit;
                  }
                } else {
                  if (r === 0) {
                    if (newCoeff !== 0) block[zz] = newCoeff;
                    k++;
                    break;
                  }
                  r--;
                }
                k++;
              }
            }
          }
          if (eobrun > 0) {
            while (k <= se) {
              const zz = ZIGZAG[k];
              if (block[zz] !== 0 && readBit()) {
                block[zz] += block[zz] >= 0 ? bit : -bit;
              }
              k++;
            }
            eobrun--;
          }
        }
      }

      for (const c of scanComps) c.pred = 0;

      if (ns === 1) {
        // Non-interleaved scan
        const comp = scanComps[0];
        const scanCols = Math.ceil((width * comp.h) / (8 * maxH));
        const scanRows = Math.ceil((height * comp.v) / (8 * maxV));
        let mcuIndex = 0;
        for (let by = 0; by < scanRows; by++) {
          for (let bx = 0; bx < scanCols; bx++) {
            if (resetInterval > 0 && mcuIndex > 0 && mcuIndex % resetInterval === 0) {
              resetDecoder();
            }
            const block = comp.blocks[by * comp.blocksX + bx];
            if (progressive) decodeBlockProgressive(comp, block);
            else decodeBlockBaseline(comp, block);
            mcuIndex++;
          }
        }
      } else {
        // Interleaved scan
        let mcuIndex = 0;
        for (let my = 0; my < mcusY; my++) {
          for (let mx = 0; mx < mcusX; mx++) {
            if (resetInterval > 0 && mcuIndex > 0 && mcuIndex % resetInterval === 0) {
              resetDecoder();
            }
            for (const comp of scanComps) {
              for (let v = 0; v < comp.v; v++) {
                for (let h = 0; h < comp.h; h++) {
                  const by = my * comp.v + v;
                  const bx = mx * comp.h + h;
                  const block = comp.blocks[by * comp.blocksX + bx];
                  if (progressive) decodeBlockProgressive(comp, block);
                  else decodeBlockBaseline(comp, block);
                }
              }
            }
            mcuIndex++;
          }
        }
      }

      // Skip any remaining bits to byte-align and advance past trailing marker prefix if needed
      while (offset < buf.length) {
        if (buf[offset] === 0xff && buf[offset + 1] !== 0x00) break;
        offset++;
      }
    }
  }

  if (!width || !height || components.length === 0) {
    throw new Error(`Invalid or unsupported JPEG structure: ${filePath}`);
  }
  if (components.length !== 1 && components.length !== 3) {
    throw new Error(`Unsupported JPEG component count (${components.length}); expected Grayscale or YCbCr`);
  }

  // Dequantize and IDCT all component blocks
  const planes = components.map(comp => {
    const qtable = qtables[comp.qtId];
    if (!qtable) throw new Error(`Missing JPEG quantization table ${comp.qtId}`);
    const out = new Uint8Array(comp.blocksX * 8 * comp.blocksY * 8);
    const stride = comp.blocksX * 8;
    for (let by = 0; by < comp.blocksY; by++) {
      for (let bx = 0; bx < comp.blocksX; bx++) {
        const pixels = idct8x8(comp.blocks[by * comp.blocksX + bx], qtable);
        for (let py = 0; py < 8; py++) {
          const dstOff = (by * 8 + py) * stride + bx * 8;
          out.set(pixels.subarray(py * 8, py * 8 + 8), dstOff);
        }
      }
    }
    return { data: out, stride, h: comp.h, v: comp.v };
  });

  // Convert to RGBA
  const rgba = Buffer.alloc(width * height * 4);
  if (planes.length === 1) {
    const p0 = planes[0];
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const v = p0.data[y * p0.stride + x];
        const dst = (y * width + x) * 4;
        rgba[dst] = v;
        rgba[dst + 1] = v;
        rgba[dst + 2] = v;
        rgba[dst + 3] = 255;
      }
    }
  } else {
    const [pY, pCb, pCr] = planes;
    for (let y = 0; y < height; y++) {
      const yy = Math.floor((y * pY.v) / maxV);
      const cby = Math.floor((y * pCb.v) / maxV);
      const cry = Math.floor((y * pCr.v) / maxV);
      for (let x = 0; x < width; x++) {
        const Y = pY.data[yy * pY.stride + Math.floor((x * pY.h) / maxH)];
        const Cb = pCb.data[cby * pCb.stride + Math.floor((x * pCb.h) / maxH)] - 128;
        const Cr = pCr.data[cry * pCr.stride + Math.floor((x * pCr.h) / maxH)] - 128;

        const r = Math.round(Y + 1.402 * Cr);
        const g = Math.round(Y - 0.344136 * Cb - 0.714136 * Cr);
        const b = Math.round(Y + 1.772 * Cb);

        const dst = (y * width + x) * 4;
        rgba[dst] = r < 0 ? 0 : r > 255 ? 255 : r;
        rgba[dst + 1] = g < 0 ? 0 : g > 255 ? 255 : g;
        rgba[dst + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
        rgba[dst + 3] = 255;
      }
    }
  }

  return { width, height, rgba };
}

function readImage(filePath) {
  const header = fs.readFileSync(filePath).slice(0, 8);
  if (
    header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47 &&
    header[4] === 0x0d && header[5] === 0x0a && header[6] === 0x1a && header[7] === 0x0a
  ) {
    return readPng(filePath);
  }
  if (header[0] === 0xff && header[1] === 0xd8) {
    return readJpeg(filePath);
  }
  throw new Error(`Unsupported image format (expected PNG or JPEG): ${filePath}`);
}

// ─── Lanczos-3 Resampler (High-Quality Downscaling) ──────────────────────────

function lanczosKernel(x, a = 3) {
  if (x === 0) return 1;
  if (x <= -a || x >= a) return 0;
  const px = Math.PI * x;
  return (a * Math.sin(px) * Math.sin(px / a)) / (px * px);
}

function resizeRgba(src, srcW, srcH, dstW, dstH) {
  if (srcW === dstW && srcH === dstH) return Buffer.from(src);

  const a = 3;
  const clamp255 = (v) => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v));

  // Pass 1: Horizontal resampling into premultiplied RGBA float buffer (dstW x srcH)
  const scaleX = srcW / dstW;
  const filterScaleX = scaleX > 1 ? scaleX : 1;
  const supportX = a * filterScaleX;

  const hWeights = new Array(dstW);
  for (let dx = 0; dx < dstW; dx++) {
    const center = (dx + 0.5) * scaleX - 0.5;
    const start = Math.max(0, Math.ceil(center - supportX));
    const end = Math.min(srcW - 1, Math.floor(center + supportX));
    const w = [];
    let sum = 0;
    for (let sx = start; sx <= end; sx++) {
      const weight = lanczosKernel((center - sx) / filterScaleX, a);
      if (weight !== 0) {
        w.push([sx, weight]);
        sum += weight;
      }
    }
    if (sum === 0) {
      const nearest = Math.max(0, Math.min(srcW - 1, Math.round(center)));
      w.push([nearest, 1]);
      sum = 1;
    }
    for (let i = 0; i < w.length; i++) w[i][1] /= sum;
    hWeights[dx] = w;
  }

  const tmp = new Float64Array(dstW * srcH * 4);
  for (let y = 0; y < srcH; y++) {
    const srcRow = y * srcW * 4;
    const tmpRow = y * dstW * 4;
    for (let dx = 0; dx < dstW; dx++) {
      const taps = hWeights[dx];
      let r = 0, g = 0, b = 0, al = 0;
      for (let i = 0; i < taps.length; i++) {
        const [sx, w] = taps[i];
        const off = srcRow + sx * 4;
        const alpha = src[off + 3] / 255;
        r += src[off] * alpha * w;
        g += src[off + 1] * alpha * w;
        b += src[off + 2] * alpha * w;
        al += src[off + 3] * w;
      }
      const out = tmpRow + dx * 4;
      tmp[out] = r;
      tmp[out + 1] = g;
      tmp[out + 2] = b;
      tmp[out + 3] = al;
    }
  }

  // Pass 2: Vertical resampling into final RGBA buffer (dstW x dstH)
  const scaleY = srcH / dstH;
  const filterScaleY = scaleY > 1 ? scaleY : 1;
  const supportY = a * filterScaleY;

  const vWeights = new Array(dstH);
  for (let dy = 0; dy < dstH; dy++) {
    const center = (dy + 0.5) * scaleY - 0.5;
    const start = Math.max(0, Math.ceil(center - supportY));
    const end = Math.min(srcH - 1, Math.floor(center + supportY));
    const w = [];
    let sum = 0;
    for (let sy = start; sy <= end; sy++) {
      const weight = lanczosKernel((center - sy) / filterScaleY, a);
      if (weight !== 0) {
        w.push([sy, weight]);
        sum += weight;
      }
    }
    if (sum === 0) {
      const nearest = Math.max(0, Math.min(srcH - 1, Math.round(center)));
      w.push([nearest, 1]);
      sum = 1;
    }
    for (let i = 0; i < w.length; i++) w[i][1] /= sum;
    vWeights[dy] = w;
  }

  const dst = Buffer.alloc(dstW * dstH * 4);
  for (let dy = 0; dy < dstH; dy++) {
    const taps = vWeights[dy];
    const dstRow = dy * dstW * 4;
    for (let dx = 0; dx < dstW; dx++) {
      let r = 0, g = 0, b = 0, al = 0;
      for (let i = 0; i < taps.length; i++) {
        const [sy, w] = taps[i];
        const off = (sy * dstW + dx) * 4;
        r += tmp[off] * w;
        g += tmp[off + 1] * w;
        b += tmp[off + 2] * w;
        al += tmp[off + 3] * w;
      }
      const out = dstRow + dx * 4;
      const clampedAlpha = clamp255(al);
      if (clampedAlpha === 0) {
        dst[out] = 0;
        dst[out + 1] = 0;
        dst[out + 2] = 0;
        dst[out + 3] = 0;
      } else {
        const invA = 255 / Math.max(1e-6, al > 0 ? al : clampedAlpha);
        dst[out] = clamp255(r * invA);
        dst[out + 1] = clamp255(g * invA);
        dst[out + 2] = clamp255(b * invA);
        dst[out + 3] = clampedAlpha;
      }
    }
  }

  return dst;
}

// ─── Post-Downscale Crispness (Unsharp Mask) ─────────────────────────────────

function applyUnsharpMask(rgba, width, height, amount = 0.7, threshold = 2) {
  if (amount <= 0) return rgba;

  // Separable 3-tap Gaussian approximation [0.22, 0.56, 0.22] (~sigma 0.66)
  const k0 = 0.56, k1 = 0.22;
  const tmp = new Float64Array(width * height * 3);

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const xl = x > 0 ? x - 1 : 0;
      const xr = x < width - 1 ? x + 1 : width - 1;
      const i0 = (row + xl) * 4;
      const i1 = (row + x) * 4;
      const i2 = (row + xr) * 4;
      const out = (row + x) * 3;
      tmp[out] = rgba[i0] * k1 + rgba[i1] * k0 + rgba[i2] * k1;
      tmp[out + 1] = rgba[i0 + 1] * k1 + rgba[i1 + 1] * k0 + rgba[i2 + 1] * k1;
      tmp[out + 2] = rgba[i0 + 2] * k1 + rgba[i1 + 2] * k0 + rgba[i2 + 2] * k1;
    }
  }

  const outBuf = Buffer.from(rgba);
  for (let y = 0; y < height; y++) {
    const yu = y > 0 ? y - 1 : 0;
    const yd = y < height - 1 ? y + 1 : height - 1;
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 4;
      if (rgba[p + 3] === 0) continue;

      const u = (yu * width + x) * 3;
      const m = (y * width + x) * 3;
      const d = (yd * width + x) * 3;

      for (let c = 0; c < 3; c++) {
        const blurred = tmp[u + c] * k1 + tmp[m + c] * k0 + tmp[d + c] * k1;
        const orig = rgba[p + c];
        const diff = orig - blurred;
        if (Math.abs(diff) >= threshold) {
          const val = Math.round(orig + amount * diff);
          outBuf[p + c] = val < 0 ? 0 : val > 255 ? 255 : val;
        }
      }
    }
  }

  return outBuf;
}

// ─── Uniform Border Detection & Balanced Framing ─────────────────────────────

function detectContentBounds(rgba, width, height) {
  const corners = [
    0,
    (width - 1) * 4,
    ((height - 1) * width) * 4,
    ((height - 1) * width + (width - 1)) * 4
  ];

  // Use top-left corner as reference background; verify corners roughly agree
  const bgR = rgba[corners[0]];
  const bgG = rgba[corners[0] + 1];
  const bgB = rgba[corners[0] + 2];
  const bgA = rgba[corners[0] + 3];

  for (let i = 1; i < corners.length; i++) {
    const off = corners[i];
    if (bgA < 16 && rgba[off + 3] < 16) continue;
    if (
      Math.abs(rgba[off] - bgR) > 20 ||
      Math.abs(rgba[off + 1] - bgG) > 20 ||
      Math.abs(rgba[off + 2] - bgB) > 20 ||
      Math.abs(rgba[off + 3] - bgA) > 20
    ) {
      return { x: 0, y: 0, w: width, h: height, bg: null };
    }
  }

  const tol = 18;
  let minX = width, minY = height, maxX = -1, maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const off = (y * width + x) * 4;
      const isBg = bgA < 16
        ? rgba[off + 3] < 16
        : (
          Math.abs(rgba[off] - bgR) <= tol &&
          Math.abs(rgba[off + 1] - bgG) <= tol &&
          Math.abs(rgba[off + 2] - bgB) <= tol &&
          Math.abs(rgba[off + 3] - bgA) <= tol
        );
      if (!isBg) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX < minX || maxY < minY) {
    return { x: 0, y: 0, w: width, h: height, bg: [bgR, bgG, bgB, bgA] };
  }

  const pad = 2;
  minX = Math.max(0, minX - pad);
  minY = Math.max(0, minY - pad);
  maxX = Math.min(width - 1, maxX + pad);
  maxY = Math.min(height - 1, maxY + pad);

  const cleanWhite = bgA >= 245 && bgR >= 248 && bgG >= 248 && bgB >= 248;
  const bg = bgA < 16
    ? [0, 0, 0, 0]
    : cleanWhite
      ? [255, 255, 255, 255]
      : [bgR, bgG, bgB, bgA];

  return {
    x: minX,
    y: minY,
    w: maxX - minX + 1,
    h: maxY - minY + 1,
    bg
  };
}

function cropRgba(src, srcW, bounds) {
  const { x, y, w, h, bg } = bounds;
  const out = Buffer.alloc(w * h * 4);
  for (let row = 0; row < h; row++) {
    const srcStart = ((y + row) * srcW + x) * 4;
    src.copy(out, row * w * 4, srcStart, srcStart + w * 4);
  }
  if (bg && bg[0] === 255 && bg[1] === 255 && bg[2] === 255 && bg[3] === 255) {
    for (let i = 0; i < out.length; i += 4) {
      if (out[i] >= 252 && out[i + 1] >= 252 && out[i + 2] >= 252 && out[i + 3] >= 250) {
        out[i] = 255;
        out[i + 1] = 255;
        out[i + 2] = 255;
        out[i + 3] = 255;
      }
    }
  }
  return out;
}

function renderCrispIcon(croppedRgba, cropW, cropH, bgColor, targetSize, fillRatio) {
  const maxInner = Math.max(1, Math.round(targetSize * fillRatio));
  const scale = Math.min(maxInner / cropW, maxInner / cropH);
  const innerW = Math.max(1, Math.round(cropW * scale));
  const innerH = Math.max(1, Math.round(cropH * scale));

  let resized = resizeRgba(croppedRgba, cropW, cropH, innerW, innerH);

  // Restore edge crispness lost during high-ratio downscaling
  const downRatio = Math.max(cropW / innerW, cropH / innerH);
  if (downRatio >= 1.5) {
    const sharpAmount = targetSize <= 96 ? 0.75 : targetSize <= 216 ? 0.55 : 0.35;
    resized = applyUnsharpMask(resized, innerW, innerH, sharpAmount, 2);
  }

  // If no uniform background or fillRatio >= 1 and exact square, return directly
  if (!bgColor && innerW === targetSize && innerH === targetSize) {
    return resized;
  }

  const canvas = Buffer.alloc(targetSize * targetSize * 4);
  const [br, bg, bb, ba] = bgColor || [255, 255, 255, 0];
  for (let i = 0; i < canvas.length; i += 4) {
    canvas[i] = br;
    canvas[i + 1] = bg;
    canvas[i + 2] = bb;
    canvas[i + 3] = ba;
  }

  const offX = Math.floor((targetSize - innerW) / 2);
  const offY = Math.floor((targetSize - innerH) / 2);
  for (let y = 0; y < innerH; y++) {
    const srcStart = y * innerW * 4;
    const dstStart = ((offY + y) * targetSize + offX) * 4;
    resized.copy(canvas, dstStart, srcStart, srcStart + innerW * 4);
  }

  return canvas;
}

// ─── Circle Mask (for ic_launcher_round) ─────────────────────────────────────

function applyCircleMask(rgba, size) {
  const result = Buffer.from(rgba);
  const cx = size / 2;
  const cy = size / 2;
  const r = size / 2 - 0.5;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dist = Math.sqrt((x - cx) ** 2 + (y - cy) ** 2);
      if (dist > r) {
        const off = (y * size + x) * 4;
        result[off + 3] = dist > r + 1 ? 0 : Math.round((r + 1 - dist) * 255); // anti-alias
      }
    }
  }
  return result;
}

// ─── PNG Encoder ─────────────────────────────────────────────────────────────

function writePng(rgba, width, height) {
  // Build raw scanline data (filter type 0 = None for each row)
  const rowSize = width * 4 + 1;
  const raw = Buffer.alloc(height * rowSize);

  for (let y = 0; y < height; y++) {
    raw[y * rowSize] = 0; // filter = None
    for (let x = 0; x < width; x++) {
      const src = (y * width + x) * 4;
      const dst = y * rowSize + 1 + x * 4;
      raw[dst] = rgba[src]; raw[dst + 1] = rgba[src + 1];
      raw[dst + 2] = rgba[src + 2]; raw[dst + 3] = rgba[src + 3];
    }
  }

  // CRC32
  function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c ^= buf[i];
      for (let j = 0; j < 8; j++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  function mkChunk(type, data) {
    const lenBuf = Buffer.alloc(4); lenBuf.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const body = Buffer.concat([typeBuf, data]);
    const crcBuf = Buffer.alloc(4); crcBuf.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([lenBuf, body, crcBuf]);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    mkChunk('IHDR', ihdr),
    mkChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    mkChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ─── Main ─────────────────────────────────────────────────────────────────────

function resolveSourceImage() {
  const cliArg = process.argv[2];
  if (cliArg) {
    const resolved = path.isAbsolute(cliArg) ? cliArg : path.resolve(process.cwd(), cliArg);
    if (!fs.existsSync(resolved)) {
      console.error(`❌  Source image not found: ${resolved}`);
      process.exit(1);
    }
    return resolved;
  }

  const preferredNames = ['appicon.png', 'appicon.jpeg', 'appicon.jpg'];
  for (const name of preferredNames) {
    const candidate = path.join(__dirname, name);
    if (fs.existsSync(candidate)) return candidate;
  }

  const detected = fs.readdirSync(__dirname).find(f => /\.(png|jpe?g)$/i.test(f));
  if (detected) {
    return path.join(__dirname, detected);
  }

  return null;
}

const SOURCE = resolveSourceImage();

const candidateResDirs = [
  path.join(__dirname, '../android [EFA_School]/app/src/main/res'),
  path.join(__dirname, '../android/app/src/main/res')
];

const resDirs = candidateResDirs.filter(d => fs.existsSync(path.dirname(d)));

if (!SOURCE) {
  console.error('❌  No PNG or JPEG source image found in scripts/ folder.');
  console.error('   Place a square PNG/JPEG (ideally 1024x1024) at: scripts/appicon.png or scripts/appicon.jpeg');
  process.exit(1);
}

const sourceLabel = path.relative(path.join(__dirname, '..'), SOURCE).replace(/\\/g, '/');

const mipmaps = [
  { dir: 'mipmap-mdpi', size: 48, fgSize: 108 },
  { dir: 'mipmap-hdpi', size: 72, fgSize: 162 },
  { dir: 'mipmap-xhdpi', size: 96, fgSize: 216 },
  { dir: 'mipmap-xxhdpi', size: 144, fgSize: 324 },
  { dir: 'mipmap-xxxhdpi', size: 192, fgSize: 432 },
];

console.log(`📷  Reading source: ${sourceLabel}`);
const { width: srcW, height: srcH, rgba: srcRgba } = readImage(SOURCE);
console.log(`   Dimensions: ${srcW} × ${srcH} px`);
if (srcW !== srcH) {
  console.warn(`⚠️   Warning: ${path.basename(SOURCE)} is not square icons may appear stretched.`);
}

const bounds = detectContentBounds(srcRgba, srcW, srcH);
const croppedRgba = cropRgba(srcRgba, srcW, bounds);
const hasUniformBg = bounds.bg !== null;
console.log(`   Content box: ${bounds.w} × ${bounds.h} px (${hasUniformBg ? 'uniform border trimmed cleanly' : 'full canvas'})`);
console.log('');
console.log('🤖  Generating Android launcher icons for target res directories...');

const legacyFill = hasUniformBg ? 0.88 : 1.0;
const roundFill = hasUniformBg ? 0.78 : 1.0;
const adaptiveFill = hasUniformBg ? 0.64 : 0.72;

for (const targetResDir of resDirs) {
  console.log(`   ➔ Output target: ${targetResDir}`);
  for (const { dir, size, fgSize } of mipmaps) {
    const folder = path.join(targetResDir, dir);
    fs.mkdirSync(folder, { recursive: true });

    const legacyIcon = renderCrispIcon(croppedRgba, bounds.w, bounds.h, bounds.bg, size, legacyFill);
    const roundSource = roundFill === legacyFill
      ? legacyIcon
      : renderCrispIcon(croppedRgba, bounds.w, bounds.h, bounds.bg, size, roundFill);
    const rounded = applyCircleMask(roundSource, size);
    const foreground = renderCrispIcon(croppedRgba, bounds.w, bounds.h, bounds.bg, fgSize, adaptiveFill);

    fs.writeFileSync(path.join(folder, 'ic_launcher.png'), writePng(legacyIcon, size, size));
    fs.writeFileSync(path.join(folder, 'ic_launcher_round.png'), writePng(rounded, size, size));
    fs.writeFileSync(path.join(folder, 'ic_launcher_foreground.png'), writePng(foreground, fgSize, fgSize));

    console.log(`      ✓  ${dir} ${size}×${size}px (foreground ${fgSize}×${fgSize}px)`);
  }
}

// ─── PWA / Web icons ──────────────────────────────────────────────────────────

const PUBLIC_DIR = path.join(__dirname, '../public');
fs.mkdirSync(PUBLIC_DIR, { recursive: true });

const pwa512 = renderCrispIcon(croppedRgba, bounds.w, bounds.h, bounds.bg, 512, legacyFill);
const fav64 = renderCrispIcon(croppedRgba, bounds.w, bounds.h, bounds.bg, 64, legacyFill);

fs.writeFileSync(path.join(PUBLIC_DIR, 'icon.png'), writePng(pwa512, 512, 512));
fs.writeFileSync(path.join(PUBLIC_DIR, 'favicon.ico'), writePng(fav64, 64, 64));

console.log('');
console.log('🌐  Web PWA icons:');
console.log('   ✓  public/icon.png    512×512px');
console.log('   ✓  public/favicon.ico 64×64px');
console.log('');
console.log(`✅  All icons generated from ${sourceLabel}!`);
console.log('   Run "npx cap sync android" to apply icons to the Android build.');
