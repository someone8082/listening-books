# -*- coding: utf-8 -*-
# 离线核验 APK：v2/v3 签名证书 SHA-256 指纹 + 二进制 AndroidManifest 的 package/versionCode/versionName
import sys, struct, hashlib, zipfile

def u32(b, o): return struct.unpack_from('<I', b, o)[0]
def u64(b, o): return struct.unpack_from('<Q', b, o)[0]

def find_eocd(b):
    n = len(b)
    start = max(0, n - 22 - 65535)
    for i in range(n - 22, start - 1, -1):
        if b[i:i+4] == b'PK\x05\x06':
            return i
    return -1

def parse_signing_block(b):
    eocd = find_eocd(b)
    if eocd < 0:
        return None, "EOCD not found"
    cd_off = u32(b, eocd + 16)
    magic = b[cd_off-16:cd_off]
    if magic != b'APK Sig Block 42':
        return None, "APK Signing Block magic not found"
    size = u64(b, cd_off-24)
    block_start = cd_off - size - 8
    pairs = {}
    p = block_start + 8
    end = cd_off - 24
    while p + 12 <= end:
        plen = u64(b, p); pid = u32(b, p+8)
        val = b[p+12:p+8+plen]
        pairs[pid] = val
        p += 8 + plen
    return pairs, None

def lpv(buf, o):
    # length-prefixed value: returns (value_bytes, next_offset)
    ln = u32(buf, o)
    return buf[o+4:o+4+ln], o+4+ln

def certs_from_scheme(value):
    signers_seq, _ = lpv(value, 0)          # sequence of signers
    out = []
    o = 0
    while o < len(signers_seq):
        signer, o = lpv(signers_seq, o)
        sd, _ = lpv(signer, 0)              # signed data
        # signed data: digests, certificates, attrs
        _, q = lpv(sd, 0)                   # digests
        certs_seq, q = lpv(sd, q)           # certificates sequence
        c = 0
        while c < len(certs_seq):
            der, c = lpv(certs_seq, c)
            out.append(der)
    return out

def fp(der):
    h = hashlib.sha256(der).hexdigest().upper()
    return ':'.join(h[i:i+2] for i in range(0, len(h), 2))

def axml_strings(d):
    # returns (list_strings, list_resid(offset map), body_offset) minimal
    typ, hsize, size = u32(d,0), struct.unpack_from('<H',d,2)[0], u32(d,4)
    # string pool chunk
    sp_type = struct.unpack_from('<H', d, 8)[0]
    assert sp_type == 0x0001, "first chunk not string pool"
    sp_hsize, sp_size = struct.unpack_from('<H', d, 10)[0], u32(d, 12)
    string_count, style_count, flags, strings_start, styles_start = struct.unpack_from('<IIIII', d, 16)
    utf8 = (flags & (1<<8)) != 0
    offs = [u32(d, 8 + sp_hsize + 4*i) for i in range(string_count)]
    base = 8 + strings_start
    strings = []
    for off in offs:
        p = base + off
        if utf8:
            # utf8: u8 len (or 2 bytes), u8 len2
            n = d[p]; p += 1
            if n & 0x80: n = ((n & 0x7f) << 8) | d[p]; p += 1
            n2 = d[p]; p += 1
            if n2 & 0x80: p += 1
            s = d[p:p+n].decode('utf-8', 'replace')
        else:
            n = struct.unpack_from('<H', d, p)[0]; p += 2
            if n & 0x8000:
                n = ((n & 0x7fff) << 16) | struct.unpack_from('<H', d, p)[0]; p += 2
            s = d[p:p+n*2].decode('utf-16-le', 'replace')
        strings.append(s)
    return strings, 8 + sp_size

def parse_manifest(d):
    strings, body = axml_strings(d)
    info = {}
    p = body
    # iterate chunks
    while p + 8 <= len(d):
        ctype = struct.unpack_from('<H', d, p)[0]
        chsize = struct.unpack_from('<H', d, p+2)[0]
        csize = u32(d, p+4)
        if csize == 0: break
        if ctype == 0x0180:  # resource map
            pass
        elif ctype == 0x0102:  # START_ELEMENT
            # element header: after 8-byte chunk header + 8 (line,comment) then ns, name, attrStart, attrSize, attrCount
            off = p + 8 + 8
            ns_i, name_i, attrStart, attrSize, attrCount = struct.unpack_from('<IIHHH', d, off)
            el_name = strings[name_i] if name_i < len(strings) else ''
            aoff = p + 16 + attrStart
            for k in range(attrCount):
                ao = aoff + k*attrSize
                a_ns, a_name, a_raw = struct.unpack_from('<III', d, ao)
                dsize, res0, dtype, data = struct.unpack_from('<HBBI', d, ao+12)
                aname = strings[a_name] if a_name < len(strings) else ''
                if el_name == 'manifest' and aname in ('package','versionCode','versionName'):
                    if dtype == 0x03 and a_raw < len(strings):
                        info[aname] = strings[a_raw]
                    elif dtype == 0x10:
                        info[aname] = data
                    elif a_raw < len(strings):
                        info[aname] = strings[a_raw]
                    else:
                        info[aname] = data
                if el_name == 'uses-permission' and aname == 'name':
                    val = strings[a_raw] if a_raw < len(strings) else ''
                    info.setdefault('permissions', []).append(val)
            if el_name == 'manifest' and 'package' in info:
                pass
        p += csize
    return info

def main(path):
    with open(path,'rb') as f:
        b = f.read()
    print("FILE:", path)
    print("SIZE:", len(b))
    pairs, err = parse_signing_block(b)
    if pairs is None:
        print("SIGN:", err)
    else:
        for sid, name in [(0x7109871a,'v2'), (0xf05368c0,'v3')]:
            if sid in pairs:
                try:
                    certs = certs_from_scheme(pairs[sid])
                    for i,c in enumerate(certs):
                        print(f"SIGN {name} cert[{i}] SHA-256: {fp(c)}  ({len(c)} bytes DER)")
                except Exception as e:
                    print(f"SIGN {name} parse error: {e}")
        if 0x7109871a not in pairs and 0xf05368c0 not in pairs:
            print("SIGN: v2/v3 block not found in pairs; ids=", [hex(k) for k in pairs])
    # manifest
    with zipfile.ZipFile(path) as z:
        d = z.read('AndroidManifest.xml')
    info = parse_manifest(d)
    print("MANIFEST package:", info.get('package'))
    print("MANIFEST versionCode:", info.get('versionCode'))
    print("MANIFEST versionName:", info.get('versionName'))
    print("MANIFEST permissions:", sorted(set(info.get('permissions', []))))

if __name__ == '__main__':
    main(sys.argv[1])
