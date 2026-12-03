'use strict';
/**
 * 纯 Node PNG 编解码（零依赖，仅用 zlib）。
 * 只支持 8-bit、非隔行；覆盖 iPhone 截图常见的 RGB/RGBA/灰度/调色板。
 * 供 bench 离线评测使用，不进入浏览器产物。
 */
const zlib = require('zlib');
const fs = require('fs');

function decode(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not png');
  let off = 8, w = 0, h = 0, depth = 0, ctype = 0, interlace = 0;
  const idat = [];
  let palette = null, trns = null;
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    off += 12 + len;
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      depth = data[8]; ctype = data[9]; interlace = data[12];
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (interlace) throw new Error('interlaced png unsupported');
  if (depth !== 8 && depth !== 16) throw new Error('bit depth ' + depth + ' unsupported');
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ctype];
  if (!ch) throw new Error('color type ' + ctype + ' unsupported');
  const bytesPer = depth / 8;          // 每样本字节数
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * ch * bytesPer;
  const out = Buffer.alloc(w * h * 4);
  const cur = Buffer.alloc(stride);
  const prev = Buffer.alloc(stride);
  let p = 0;
  const bpp = ch * bytesPer;
  for (let y = 0; y < h; y++) {
    const f = raw[p++];
    const line = raw.subarray(p, p + stride); p += stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let v = line[x];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const pp = a + b - c;
        const pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c);
        v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
      }
      cur[x] = v & 255;
    }
    const row = y * w * 4;
    for (let x = 0; x < w; x++) {
      // 16-bit 时取高字节（大端第 0 字节），等价于 8-bit 精度
      const i = x * ch * bytesPer, o = row + x * 4;
      if (ctype === 6) { out[o] = cur[i]; out[o + 1] = cur[i + bytesPer]; out[o + 2] = cur[i + 2 * bytesPer]; out[o + 3] = cur[i + 3 * bytesPer]; }
      else if (ctype === 2) { out[o] = cur[i]; out[o + 1] = cur[i + bytesPer]; out[o + 2] = cur[i + 2 * bytesPer]; out[o + 3] = 255; }
      else if (ctype === 0) { out[o] = out[o + 1] = out[o + 2] = cur[i]; out[o + 3] = 255; }
      else if (ctype === 4) { out[o] = out[o + 1] = out[o + 2] = cur[i]; out[o + 3] = cur[i + bytesPer]; }
      else if (ctype === 3) {
        const pi = cur[i] * 3;
        out[o] = palette[pi]; out[o + 1] = palette[pi + 1]; out[o + 2] = palette[pi + 2];
        out[o + 3] = trns && cur[i] < trns.length ? trns[cur[i]] : 255;
      }
    }
    prev.set(cur);
  }
  return { width: w, height: h, data: out };
}

function read(path) { return decode(fs.readFileSync(path)); }

function encode(img) {
  const { width: w, height: h, data } = img;
  const stride = w * 4;
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0; // filter None
    data.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  }
  const comp = zlib.deflateSync(raw, { level: 6 });
  const chunks = [];
  function chunk(type, body) {
    const b = Buffer.alloc(12 + body.length);
    b.writeUInt32BE(body.length, 0);
    b.write(type, 4, 'ascii');
    body.copy(b, 8);
    b.writeUInt32BE(crc32(b.subarray(4, 8 + body.length)) >>> 0, 8 + body.length);
    chunks.push(b);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  chunk('IHDR', ihdr);
  chunk('IDAT', comp);
  chunk('IEND', Buffer.alloc(0));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ...chunks]);
}

let TBL = null;
function crc32(buf) {
  if (!TBL) {
    TBL = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      TBL[n] = c;
    }
  }
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = TBL[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return c ^ -1;
}

function write(path, img) { fs.writeFileSync(path, encode(img)); }

/** 区域平均缩放（RGBA 输入，w/h 输出），比最近邻稳，足够检测/预览用 */
function resize(img, w, h) {
  const { width: sw, height: sh, data: sd } = img;
  const out = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y * sh / h), y1 = Math.max(y0 + 1, Math.floor((y + 1) * sh / h));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x * sw / w), x1 = Math.max(x0 + 1, Math.floor((x + 1) * sw / w));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let yy = y0; yy < y1; yy++) {
        let idx = (yy * sw + x0) * 4;
        for (let xx = x0; xx < x1; xx++, idx += 4) {
          r += sd[idx]; g += sd[idx + 1]; b += sd[idx + 2]; a += sd[idx + 3]; n++;
        }
      }
      const o = (y * w + x) * 4;
      out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n; out[o + 3] = a / n;
    }
  }
  return { width: w, height: h, data: out };
}

/** 裁剪：返回新图 */
function crop(img, x, y, w, h) {
  const out = Buffer.alloc(w * h * 4);
  for (let yy = 0; yy < h; yy++) {
    img.data.copy(out, yy * w * 4, ((y + yy) * img.width + x) * 4, ((y + yy) * img.width + x + w) * 4);
  }
  return { width: w, height: h, data: out };
}

module.exports = { decode, encode, read, write, resize, crop };
