"""The rows of the tables and charts of the performance pages in docs/, and the benchmark cases that they show."""

from __future__ import annotations

# By the label in the page. A row with several cases shows their values one after the other, e.g. `1 / 10 / 100`.
Rows = dict[str, str | tuple[str, ...]]

# The charts of Hook Execution. Each row names the value that it adds, as other values take other times.
END_TO_END: dict[str, Rows] = {
    "Native hook": {
        "Not hooked": "native end to end: not hooked",
        "frooky: simple hook": "native end to end: simple hook",
        "+ int argument": "native end to end: simple decoder",
        "+ struct sockaddr * argument": "native end to end: complex decoder",
        "+ int return value": "native end to end: return value",
        "+ inout buffer of 16 bytes": "native end to end: inout",
        "+ nativeStackTrace": "native end to end: nativeStackTrace",
        "+ javaStackTrace": "native end to end: javaStackTrace",
        "+ argFilter on the int": "native end to end: argFilter",
        "+ callerFilter": "native end to end: callerFilter",
        "+ set on the int": "native end to end: set",
    },
    "Java hook": {
        "Not hooked": "java end to end: not hooked",
        "frooky: simple hook": "java end to end: simple hook",
        "+ int argument": "java end to end: simple decoder",
        "+ Intent argument": "java end to end: complex decoder",
        "+ int return value": "java end to end: return value",
        "+ inout byte[] of 16 bytes": "java end to end: inout",
        "+ javaStackTrace": "java end to end: javaStackTrace",
        "+ argFilter on the int": "java end to end: argFilter",
        "+ callerFilter": "java end to end: callerFilter",
        "+ set on the int": "java end to end: set",
    },
    "Objective-C hook": {
        "Not hooked": "objc end to end: not hooked",
        "frooky: simple hook": "objc end to end: simple hook",
        "+ int argument": "objc end to end: simple decoder",
        "+ NSURLRequest argument": "objc end to end: complex decoder",
        "+ int return value": "objc end to end: return value",
        "+ inout buffer of 16 bytes": "objc end to end: inout",
        "+ nativeStackTrace": "objc end to end: nativeStackTrace",
        "+ argFilter on the int": "objc end to end: argFilter",
        "+ callerFilter": "objc end to end: callerFilter",
        "+ set on the int": "objc end to end: set",
    },
    "Swift hook (preview)": {
        "Not hooked": "swift end to end: not hooked",
        "frooky: simple hook": "swift end to end: simple hook",
        "+ Bool and Double arguments": "swift end to end: simple decoder",
        "+ String argument": "swift end to end: text decoder",
        "+ Double return value": "swift end to end: return value",
        "+ nativeStackTrace": "swift end to end: nativeStackTrace",
        "+ argFilter on the Bool": "swift end to end: argFilter",
        "+ callerFilter": "swift end to end: callerFilter",
    },
}


def install_steps(kind: str, places: str, names: str) -> Rows:
    """Each row names its case, which installs many hooks with wildcards, and the step of it."""
    steps = {"set up once": "setup", f"+ find the {places}": "types", f"+ find the {names}": "members", "+ plan the decoding": "decoders", "+ install the hooks": "install"}
    return {label: (f"{kind} in steps", step) for label, step in steps.items()}


# The charts of Hook Installation.
INSTALLATION: dict[str, Rows] = {
    "Install native hooks": install_steps("native", "libraries", "functions"),
    "Install Java hooks": install_steps("java", "classes", "methods"),
    "Install Objective-C hooks": install_steps("objc", "classes", "methods"),
    "Install Swift hooks (preview)": install_steps("swift", "types", "methods"),
}

# `{types}` and `{members}` are what frooky searches for a wildcard.
RESOLVE: dict[str, Rows] = {
    "Exact names": {
        "1 native function": "native: 1 function",
        "10 native functions of 10 libraries": "native: 10 functions of 10 libraries",
        "100 native functions of 10 libraries": "native: 100 functions of 10 libraries",
        "1 Java method": "java: 1 method",
        "10 Java methods of 10 classes": "java: 10 methods of 10 classes",
        "100 Java methods of 100 classes": "java: 100 methods of 100 classes",
        "1 Objective-C method": "objc: 1 method",
        "10 Objective-C methods of 10 classes": "objc: 10 methods of 10 classes",
        "100 Objective-C methods of 100 classes": "objc: 100 methods of 100 classes",
        "1 Swift method (preview)": "swift: 1 method",
        "10 Swift methods of 10 types": "swift: 10 methods of 10 types",
        "100 Swift methods of 100 types": "swift: 100 methods of 100 types",
    },
    "Wildcard in the name": {
        "Native: `EVP_*` of `libcrypto.so`, {members} functions": "native: EVP_* of libcrypto.so",
        "Native: `CC*` of `libcommonCrypto.dylib`, {members} functions": "native: CC* of libcommonCrypto.dylib",
        "Java: `*` of `android.content.Intent`, {members} methods": "java: * of Intent",
        "Objective-C: `-*` of `NSURL`, {members} methods": "objc: -* of NSURL",
        "Swift: `*` of `Foundation.URL`, {members} methods": "swift: * of Foundation.URL",
    },
    "Wildcard in the library, class or type": {
        "Native: no match, {types} libraries": "native: library pattern without a match",
        "Native: 1 function in `lib*.so`, {types} libraries": "native: 1 function in lib*.so",
        "Native: `SSL_*` in `lib*.so`, {types} libraries with {members} functions": "native: SSL_* in lib*.so",
        "Native: 1 function in `lib*.dylib`, {types} libraries": "native: 1 function in lib*.dylib",
        "Java: no match, {types} classes": "java: class pattern without a match",
        "Java: 1 method in `java.security.*`, {types} classes": "java: 1 method in java.security.*",
        "Java: `*` in `android.security.keystore.*`, {types} classes with {members} methods": "java: * in android.security.keystore.*",
        "Objective-C: no match, {types} classes": "objc: class pattern without a match",
        "Objective-C: 1 method in `NSURL*`, {types} classes": "objc: 1 method in NSURL*",
        "Objective-C: `-init*` in `NSURL*`, {types} classes with {members} methods": "objc: -init* in NSURL*",
        "Objective-C: 1 method of `NSData` with `includeSubclasses`, {types} classes": "objc: 1 method of NSData and its subclasses",
        "Swift: no match, {types} types": "swift: type pattern without a match",
        "Swift: 1 method in `Foundation.URL*`, {types} types": "swift: 1 method in Foundation.URL*",
        "Swift: `*` in `Foundation.URL*`, {types} types with {members} methods": "swift: * in Foundation.URL*",
    },
}

# generate_benchmark_tables.py calculates these cases from those of RESOLVE.
INSTALL: Rows = {
    "Native: first hook": "native: first hook",
    "Native: each further hook": "native: further hook",
    "Java: first hook": "java: first hook",
    "Java: each further hook": "java: further hook",
    "Objective-C: first hook": "objc: first hook",
    "Objective-C: each further hook": "objc: further hook",
    "Swift (preview): first hook": "swift: first hook",
    "Swift (preview): each further hook": "swift: further hook",
}
WAIT: Rows = {
    "Native hooks": "native: longest wait",
    "Java hooks": "java: longest wait",
    "Objective-C hooks": "objc: longest wait",
    "Swift hooks (preview)": "swift: longest wait",
}

SIMPLE_HOOKS = {"Native": "native: hook with an int", "Objective-C": "objc: hook with an int", "Swift": "swift: hook with an Int", "Java": "java: hook with a string of 16 characters"}


def filter_rows(name: str) -> Rows:
    rows: Rows = {}
    for language, simple_hook in SIMPLE_HOOKS.items():
        kind = simple_hook.partition(":")[0]
        rows |= {f"{language}: no filter": simple_hook, f"{language}: recorded": f"{kind}: {name} matches", f"{language}: dropped": f"{kind}: {name} drops"}
    return rows


FILTERS: dict[str, Rows] = {f"`{name}`, 1 / 10 / 100 calls": filter_rows(name) for name in ("callerFilter", "argFilter")}
UNHOOKED = tuple(f"{hook.partition(':')[0]}: not hooked" for hook in SIMPLE_HOOKS.values())


def sizes(case: str, *values: int) -> tuple[str, ...]:
    return tuple(case.format(value) for value in values)


SHORT_TEXTS = ("native: hook with a string of 16 bytes", SIMPLE_HOOKS["Java"], "objc: hook with an NSString", "swift: hook with a String")
JAVA_LISTS = sizes("java: hook with an ArrayList of {} strings", 1, 10, 100)
DECODING: dict[str, Rows] = {
    "Simple value": {
        "Native: an `int`": "native: hook with an int",
        "Native: a `char *` of 16 characters": SHORT_TEXTS[0],
        "Java: an `int`": "java: hook with an int",
        "Java: a `String` of 16 characters": SHORT_TEXTS[1],
        "Objective-C: an `int`": "objc: hook with an int",
        "Objective-C: an `NSString` of 16 characters": SHORT_TEXTS[2],
        "Swift: an `Int`": "swift: hook with an Int",
        "Swift: a `String` of 16 characters": SHORT_TEXTS[3],
    },
    "Complex object": {
        "Native: a `struct sockaddr *` with an IPv4 address": "native: hook with an IPv4 address",
        "Java: an `Intent` without extras": "java: hook with an Intent without extras",
        "Java: a `KeyGenParameterSpec`, through its getters": "java: hook with a KeyGenParameterSpec",
        "Objective-C: an `NSURLRequest`, by its `-description`": "objc: hook with an NSURLRequest",
        "Swift: a struct of 4 `Int`": "swift: hook with a struct of 4 Ints",
    },
    "Text of 10 / 100 / 1,000 characters": {
        "Native: a `char *`": sizes("native: hook with a string of {} bytes", 10, 100, 1000),
        "Java: a `String`": sizes("java: hook with a string of {} characters", 10, 100, 1000),
        "Objective-C: an `NSString`": sizes("objc: hook with an NSString of {} characters", 10, 100, 1000),
        "Swift: a `String`": sizes("swift: hook with a String of {} characters", 10, 100, 1000),
    },
    "List of 1 / 10 / 100 short texts": {
        "Native: a `char **` with a `slice`": sizes("native: hook with an array of {} strings", 1, 10, 100),
        "Java: an `ArrayList`": JAVA_LISTS,
        "Objective-C: an `NSArray`": sizes("objc: hook with an NSArray of {} strings", 1, 10, 100),
        "Swift: a `[String]`": sizes("swift: hook with a [String] of {}", 1, 10, 100),
    },
    "Nested lists": {
        "Java: `ArrayList`, 10 elements per level, 1 / 2 / 3 levels": (JAVA_LISTS[1], *sizes("java: hook with ArrayLists of 10 elements, {} levels", 2, 3)),
        "Java: `ArrayList`, 1 element per level, 1 / 5 / 10 levels": (JAVA_LISTS[0], *sizes("java: hook with ArrayLists of 1 element, {} levels", 5, 10)),
        "Objective-C: `NSArray`, 10 elements per level, 1 / 2 / 3 levels": (
            "objc: hook with an NSArray of 10 strings",
            *sizes("objc: hook with an NSArray of 10 elements per level, {} levels", 2, 3),
        ),
        "Objective-C: `NSArray`, 1 element per level, 1 / 5 / 10 levels": (
            "objc: hook with an NSArray of 1 strings",
            *sizes("objc: hook with an NSArray of 1 elements per level, {} levels", 5, 10),
        ),
        "Swift: `[String]`, 10 elements per level, 1 / 2 / 3 levels": (
            "swift: hook with a [String] of 10",
            "swift: a [[String]] of 10 elements per level",
            "swift: a [[[String]]] of 10 elements per level",
        ),
    },
    "`decoder`": {
        "Native: `bitmask` of 4 flags": "native: hook with a bitmask of 4 flags",
        "Native: `hex` of 1,000 bytes": "native: hook with 1000 bytes as hex",
        "Native: `fd` of a socket": "native: hook with the fd of a socket",
        "Native: `base64` of 1,000 characters": "native: hook with Base64 of 1000 characters",
        "Java: `getters` of a `Currency`": "java: hook with the getters of a Currency",
    },
}
STACK_TRACES: Rows = {
    "Native: `nativeStackTrace`": sizes("native: hook with an int, nativeStackTrace, deep stack, {} frames", 5, 16),
    "Native: `nativeStackTrace`, main thread of an Android app": sizes("native: hook with an int, nativeStackTrace, main thread, deep stack, {} frames", 5, 16),
    "Java: `javaStackTrace`": sizes("java: hook, javaStackTrace, deep stack, {} frames", 5, 16),
    "Objective-C: `nativeStackTrace`": sizes("objc: hook with an int, nativeStackTrace, deep stack, {} frames", 5, 16),
    "Swift: `nativeStackTrace`": sizes("swift: hook with an Int, nativeStackTrace, deep stack, {} frames", 5, 16),
}

BANDWIDTH: Rows = {
    "Small events: an `int`": "native: hook with an int, 1 thread",
    "Large events: a text of 1,000 characters": "native: hook with a string of 1000 bytes, 1 thread",
    "Small events from a busy target: 4 threads": "native: hook with an int, 4 threads",
}

ATTACH: Rows = {
    "1 Java method": "1 Java method",
    "`javax.crypto.*` and `EVP_*`": "`javax.crypto.*`, `EVP_*`",
    "1 Objective-C method": "1 Objective-C method",
    "`-*` of `NSURL` and `CC*`": "`-*` of `NSURL`, `CC*`",
    "1 Swift method (preview)": "1 Swift method (preview)",
}
ANDROID_START: Rows = {
    "Without Frida and frooky": "Without frooky",
    "Spawned by Frida, no script": "Spawned by Frida, no script",
    "frooky, 1 Java method": "1 Java method",
    "frooky, `javax.crypto.*` and `EVP_*`": "`javax.crypto.*`, `EVP_*`",
}
IOS_MEMORY: Rows = {
    "Without frooky": "Without frooky",
    "1 Objective-C method": "1 Objective-C method",
    "`-*` of `NSURL` and `CC*`": "`-*` of `NSURL`, `CC*`",
    "1 Swift method (preview)": "1 Swift method (preview)",
}
# generate_benchmark_tables.py counts the cases or starts that passed.
STABILITY: Rows = {
    "Load on hooked functions for 5 seconds per case, with 4 threads": "load",
    "Start the app with hundreds of hooks, with and without `installEarly`": "starts",
}


def cases_of(*tables: Rows) -> list[str]:
    return [case for rows in tables for cases in rows.values() for case in ((cases,) if isinstance(cases, str) else cases)]


# The cases of benchmark_hooks.py and benchmark_install.py that the page shows.
DOCUMENTED = {*cases_of(*END_TO_END.values(), *RESOLVE.values(), *FILTERS.values(), *DECODING.values(), STACK_TRACES), *UNHOOKED, *(str(case) for rows in INSTALLATION.values() for case, _ in rows.values())}
