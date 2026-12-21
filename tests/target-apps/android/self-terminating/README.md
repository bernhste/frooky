# Self Terminating

The app ends itself on every start, like an app that detected tampering. It detects nothing: both of its checks always fail. The integration tests use it to check that scripts loaded with `-l` run before the app's own code, that frooky reports which call ended the app, and that a hook with `installEarly: true` records its event before the app is gone.

| Stage                                                                                                                    |          Check           | Ends the app with         |
| ------------------------------------------------------------------------------------------------------------------------ | :----------------------: | ------------------------- |
| Constructor of `libselfCheck.so` (`cpp/selfCheck.c`), which `SelfTerminatingComponentFactory` loads before `targetReady` |     `is_tampered()`      | `kill(getpid(), SIGKILL)` |
| `SelfTerminatingApplication.onCreate()` (`MastgTest.kt`)                                                                 | `SelfCheck.isTampered()` | `System.exit(1)`          |

The two calls differ on purpose: `Process.killProcess()` ends in libc's `kill` too, so a script that replaces `kill` would stop both.

Don't add real detection or anti-tampering techniques: bypassing them is the job of a user's script, not of frooky.
