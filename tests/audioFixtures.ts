/** 测试用最小合法 PCM WAV（44 字节头 + dataSize 字节 0 采样）。 */
export function validWav(dataSize = 16): Uint8Array {
  const bytes = new Uint8Array(44 + dataSize);
  const view = new DataView(bytes.buffer);
  bytes.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  view.setUint32(4, 36 + dataSize, true);
  bytes.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
  bytes.set([0x66, 0x6d, 0x74, 0x20], 12); // fmt
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 8000, true);
  view.setUint32(28, 16000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  bytes.set([0x64, 0x61, 0x74, 0x61], 36); // data
  view.setUint32(40, dataSize, true);
  return bytes;
}

/** 测试用最小合法 MP3 帧头（FF FB）。 */
export function validMp3(): Uint8Array {
  return new Uint8Array([0xff, 0xfb, 0x90, 0x64, 0x01]);
}
