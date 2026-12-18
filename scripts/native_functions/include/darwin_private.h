// ptrace() as in macOS's sys/ptrace.h. The iOS SDK lacks the header, but libsystem_kernel.dylib exports the function.
// https://github.com/apple-oss-distributions/xnu/blob/main/bsd/sys/ptrace.h
#include <sys/types.h>

#define PT_TRACE_ME 0
#define PT_CONTINUE 7
#define PT_KILL 8
#define PT_STEP 9
#define PT_ATTACH 10
#define PT_DETACH 11
#define PT_SIGEXC 12
#define PT_ATTACHEXC 14
#define PT_DENY_ATTACH 31

int ptrace(int request, pid_t pid, caddr_t addr, int data);
