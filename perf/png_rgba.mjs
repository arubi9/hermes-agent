// Minimal exact decoder for 8-bit non-interlaced RGBA PNGs (e.g. wing-engraved.png).
import { readFileSync } from 'node:fs'
import { inflateSync } from 'node:zlib'

function paeth(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  return pb <= pc ? b : c
}

export function decodePngRgba(filePath) {
  const buf = readFileSync(filePath)
  if (buf.readUInt32BE(0) !== 0x89504e47 || buf.readUInt32BE(4) !== 0x0d0a1a0a) {
    throw new Error(`Not a PNG: ${filePath}`)
  }
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  const idat = []
  let off = 8
  while (off < buf.length) {
    const len = buf.readUInt32BE(off)
    const type = buf.subarray(off + 4, off + 8).toString('ascii')
    const data = buf.subarray(off + 8, off + 8 + len)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
      const interlace = data[12]
      if (bitDepth !== 8 || colorType !== 6 || interlace !== 0) {
        throw new Error(`Unsupported PNG format: depth=${bitDepth} color=${colorType} interlace=${interlace}`)
      }
    } else if (type === 'IDAT') {
      idat.push(data)
    } else if (type === 'IEND') {
      break
    }
    off += 12 + len
  }
  const raw = inflateSync(Buffer.concat(idat))
  const stride = width * 4
  const out = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++) {
    const srcRow = y * (stride + 1)
    const filter = raw[srcRow]
    const dstRow = y * stride
    const prevRow = (y - 1) * stride
    for (let x = 0; x < stride; x++) {
      const val = raw[srcRow + 1 + x]
      const a = x >= 4 ? out[dstRow + x - 4] : 0
      const b = y > 0 ? out[prevRow + x] : 0
      const c = y > 0 && x >= 4 ? out[prevRow + x - 4] : 0
      let recon = val
      if (filter === 1) recon = (val + a) & 255
      else if (filter === 2) recon = (val + b) & 255
      else if (filter === 3) recon = (val + ((a + b) >> 1)) & 255
      else if (filter === 4) recon = (val + paeth(a, b, c)) & 255
      else if (filter !== 0) throw new Error(`Unknown PNG filter ${filter}`)
      out[dstRow + x] = recon
    }
  }
  return { width, height, data: out }
}
