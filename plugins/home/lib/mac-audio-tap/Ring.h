// Swift's Synchronization.Atomic requires macOS 15. Keep the 14.2 IOProc in C11.
// One producer per device, one consumer on the main queue. Never allocate,
// overwrite unread samples, wait for the consumer, or touch the socket here.
#include <CoreAudio/CoreAudio.h>
#include <stdatomic.h>
#include <stdlib.h>

_Static_assert(ATOMIC_INT_LOCK_FREE == 2, "IOProc needs lock-free counters");
enum { ringCapacity = 131072 };
typedef struct {
    atomic_uint head, tail, overrun;
    float samples[ringCapacity];
} SampleRing;

static inline SampleRing *ringCreate(void) {
    SampleRing *r = calloc(1, sizeof(SampleRing));
    if (r) {
        atomic_init(&r->head, 0);
        atomic_init(&r->tail, 0);
        atomic_init(&r->overrun, 0);
    }
    return r;
}

static inline OSStatus ringInput(AudioDeviceID device, const AudioTimeStamp *now,
    const AudioBufferList *input, const AudioTimeStamp *inputTime,
    AudioBufferList *output, const AudioTimeStamp *outputTime, void *context) {
    SampleRing *r = context;
    if (!input || !input->mNumberBuffers) return noErr;
    const AudioBuffer *b = input->mBuffers;
    unsigned channels = b->mNumberChannels;
    if (!channels) return noErr;
    unsigned frames = b->mDataByteSize / sizeof(float) / channels;
    unsigned head = atomic_load_explicit(&r->head, memory_order_relaxed);
    unsigned tail = atomic_load_explicit(&r->tail, memory_order_acquire);
    if (frames > ringCapacity - (head - tail)) {
        atomic_store_explicit(&r->overrun, 1, memory_order_release);
        return noErr;
    }
    const float *a = b->mData, *other = NULL;
    if (channels == 1 && input->mNumberBuffers > 1 && b[1].mNumberChannels == 1 &&
        b[1].mDataByteSize >= frames * sizeof(float)) other = b[1].mData;
    for (unsigned i = 0; i < frames; i++) {
        float x = a ? a[i * channels] : 0;
        if (a && channels > 1) x = (x + a[i * channels + 1]) * 0.5f;
        else if (other) x = (x + other[i]) * 0.5f;
        r->samples[(head + i) & (ringCapacity - 1)] = x;
    }
    atomic_store_explicit(&r->head, head + frames, memory_order_release);
    return noErr;
}

static inline int ringRead(SampleRing *r, float *dst, unsigned limit) {
    if (atomic_exchange_explicit(&r->overrun, 0, memory_order_acq_rel)) return -1;
    unsigned tail = atomic_load_explicit(&r->tail, memory_order_relaxed);
    unsigned n = atomic_load_explicit(&r->head, memory_order_acquire) - tail;
    if (n > limit) n = limit;
    for (unsigned i = 0; i < n; i++) dst[i] = r->samples[(tail + i) & (ringCapacity - 1)];
    atomic_store_explicit(&r->tail, tail + n, memory_order_release);
    return (int)n;
}

static inline OSStatus ringAttach(AudioDeviceID device, SampleRing *r, AudioDeviceIOProcID *proc) {
    return AudioDeviceCreateIOProcID(device, ringInput, r, proc);
}
