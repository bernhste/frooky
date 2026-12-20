# Self Terminating (iOS)

The app ends itself when you press "Start", like an app that detected tampering. It detects nothing: it always calls `kill()`, and its one check always fails. The integration tests use it to check that scripts loaded with `-l` can keep an app alive while frooky records its hooks, and that frooky reports which call ended the app.

| Check                          | Ends the app with                                  |
| ------------------------------ | -------------------------------------------------- |
| None, it always ends the app   | `kill(getpid(), SIGKILL)` in `endWithKill()`       |
| `-[MastgSelfCheck isTampered]` | `exit(1)` in `endWithExit()`, if it returns `true` |

The app id is `self_terminating.frooky.target.app`.

Unlike the [Android app](../../android/self-terminating/README.md), it doesn't end itself while it starts: Frida can't start an app suspended in the iOS Simulator or with Frida Gadget, so the app would be gone before frooky attaches.

Don't add real detection or anti-tampering techniques: bypassing them is the job of a user's script, not of frooky.
