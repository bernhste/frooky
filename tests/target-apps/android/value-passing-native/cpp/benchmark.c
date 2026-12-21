#include <stdint.h>
#include <sys/socket.h>
#include <time.h>

#define NOINLINE __attribute__((noinline))
#define EXPORT __attribute__((visibility("default")))

static int64_t now_ns(void)
{
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return now.tv_sec * 1000000000LL + now.tv_nsec;
}

// The benchmarks (frooky/agent/benchmarks/) hook this function with more and more features. It works for 1 us, so that the
// time of a hook can be compared with that of a function. The system wakes up a sleeping thread much later than that.
NOINLINE EXPORT int receive_request(int number, const struct sockaddr *address, void *buffer)
{
    // The compiler would pass anything for arguments that the function doesn't use.
    __asm__ volatile("" : : "r"(address), "r"(buffer) : "memory");
    int64_t end = now_ns() + 1000;
    while (now_ns() < end) {
    }
    return number;
}

// `depth` more frames of this library are on the stack of the hooked calls.
NOINLINE EXPORT int call_receive_request(int depth, int number, const struct sockaddr *address, void *buffer, int count)
{
    int sum = 0;
    if (depth > 0) {
        sum = call_receive_request(depth - 1, number, address, buffer, count);
        // Keeps the compiler from turning the recursion into a loop.
        __asm__ volatile("" : "+r"(sum));
        return sum;
    }
    for (int i = 0; i < count; i++)
        sum += receive_request(number, address, buffer);
    return sum;
}
