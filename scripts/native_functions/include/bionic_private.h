// The variants of libc functions that apps compiled with _FORTIFY_SOURCE call. The NDK's headers hide most of them.
// https://android.googlesource.com/platform/bionic/+/refs/heads/main/libc/include/bits/fortify/
#include <sys/socket.h>
#include <sys/types.h>

int __open_2(const char *path, int flags);
int __openat_2(int dirfd, const char *path, int flags);
ssize_t __read_chk(int fd, void *buf, size_t count, size_t bufSize);
ssize_t __write_chk(int fd, const void *buf, size_t count, size_t bufSize);
ssize_t __readlink_chk(const char *path, char *buf, size_t size, size_t bufSize);
ssize_t __sendto_chk(int fd, const void *buf, size_t len, size_t bufSize, int flags, const struct sockaddr *addr, socklen_t addrlen);
ssize_t __recvfrom_chk(int fd, void *buf, size_t len, size_t bufSize, int flags, struct sockaddr *addr, socklen_t *addrlen);

// The 64-bit names that libc.so exports and the NDK only has as macros, or not at all.
// https://android.googlesource.com/platform/bionic/+/refs/heads/main/libc/libc.map.txt
#include <stdio.h>
#undef stat64
#undef lstat64
#undef fstat64
#undef fopen64
#undef freopen64
#undef mkstemp64
int stat64(const char *path, struct stat *buf);
int lstat64(const char *path, struct stat *buf);
int fstat64(int fd, struct stat *buf);
FILE *fopen64(const char *path, const char *mode);
FILE *freopen64(const char *path, const char *mode, FILE *stream);
int mkstemp64(char *path);
