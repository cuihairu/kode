// Best-effort cross-check (not a gate): include only memorystream.h and emit scalar/STRING/BLOB bytes,
// then compare against golden samples derived from the spec. Compile-level check passed (2026-11-01: all three scalar/STRING/BLOB surfaces compiled,
// see the docs/review cross-check note); link-level checks need a full KBEngine build (Boost/Python/openssl),
// not feasible in this session, so linking is skipped; golden samples rely on spec derivation (memorystream.h:224-233 STRING=
// bytes + 0x00 with no length prefix; :543-560 appendBlob = u32 length + bytes) as authoritative.
//
// Compile-verification command:
//   g++ -std=c++11 -c -I <kbengine>/kbe/src/lib -I <kbengine>/kbe/src/lib/common \
//       -o /tmp/memprobe.o scripts/wire-probe/memprobe.cpp
#include "memorystream.h"
using namespace KBEngine;
#include <cstdio>
int main() {
    MemoryStream s;
    s << (uint8_t)255;
    s << (uint16_t)65535;
    s << "hello";
    s.appendBlob("\xde\xad\xbe\xef", 4);
    const uint8_t* p = s.data();
    size_t n = s.size();
    for (size_t i = 0; i < n; i++) printf("%02x", p[i]);
    printf("\n");
    return 0;
}
