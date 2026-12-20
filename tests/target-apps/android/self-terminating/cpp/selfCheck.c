#include <signal.h>
#include <unistd.h>

#define NOINLINE __attribute__((noinline))
#define EXPORT __attribute__((visibility("default")))

// volatile, so that the compiler doesn't replace the call of is_tampered() by its result.
static volatile int tampered = 1;

NOINLINE EXPORT int is_tampered(void) { return tampered; }

// Runs inside dlopen(), before any other code of the library. Exported, so stack traces name it.
__attribute__((constructor)) EXPORT void check_on_load(void)
{
    if (is_tampered())
    {
        kill(getpid(), SIGKILL);
    }
}
