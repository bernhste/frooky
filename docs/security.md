# Security

What frooky trusts, what it doesn't, and what you need to look after yourself.

<!-- TOC -->

- [Hook Files Are Data](#hook-files-are-data)
- [Scripts Loaded With `-l` Are Code](#scripts-loaded-with--l-are-code)
- [The App Is Not Trusted](#the-app-is-not-trusted)
- [The Output File](#the-output-file)
- [Remote frida-server](#remote-frida-server)

<!-- /TOC -->

## Hook Files Are Data

A hook file only declares what to hook and how to decode values. frooky never runs anything from it as code:

- YAML is read with a safe loader: tags such as `!!python/object` are rejected, and so are aliases (`*name`), which could repeat a value exponentially often in a few bytes. Quote a value that starts with `*`, e.g. `"*Session"`.
- Every hook file is checked against the [JSON schema](./schema/frooky-config.schema.json) before frooky connects to the device, and is at most 4 MiB. Names of classes, methods, modules and symbols can't contain control characters.
- The agent doesn't run anything from a hook file as code either: names and wildcard patterns are matched as text, and its native code for `callerFilter` is the same for every hook file.

A hook file from someone else can still hook and slow down any function of the app it runs in. Read it before you run it against an app with data you care about.

## Scripts Loaded With `-l` Are Code

A [user script](./cli.md#custom-scripts) runs inside the app with all of Frida's power, and Frida's compiler bundles the files it imports from your computer into it. Only load scripts you have read or trust.

## The App Is Not Trusted

The analyzed app shares its process with the frooky agent, so it can detect frooky, change what the agent records or sends, and run code that frooky doesn't record: methods and functions that frooky's decoders call, e.g. a `toString()` of the app, run without their hooks. frooky can show you what an app does, not prove what it doesn't do.

The agent limits what values of the app can make it do:

- A decoded value expands at most 20,000 elements in all (see [limits](./decoders.md#maxitems-maxlength-and-maxdepth-limit-large-and-nested-values)), so a collection that contains itself can't hang or crash the app.
- Keys of maps and dictionaries are kept as they are, also `__proto__`. Keys whose text is equal get a number, e.g. `null #2`, instead of replacing each other.
- Names are matched against wildcard patterns in time proportional to the pattern's length times the name's.

The regular expressions you write in the `matches` of a `callerFilter` or an `argFilter` run on the app's data. Avoid nested quantifiers such as `(a+)+`: a value of the app can make them backtrack for a very long time.

The host treats everything it receives as untrusted:

- Text from the agent is printed with control characters escaped, e.g. `\x1b`, so it can't move the cursor, change the window title or write to the clipboard (OSC 52). Only the console output of `-l` scripts keeps its colors.
- The events are written to the output file as JSON. Treat the file as untrusted input in the tools that read it.

## The Output File

frooky truncates the output file (`-o`, default `output.ndjson` or `output.json` in the working directory) before each run. It refuses a symbolic link, anything but a regular file, and one of the hook files or scripts it reads. A shared folder or repository can't make it overwrite e.g. `~/.bashrc` by containing an `output.json` that links there. To write through a link on purpose, give the file it links to.

The file names the device, the app with its version, and each hook file with its path as given and its `metadata`, see [`session-start`](./output.md#session-start). Look at it before you pass the file on. `--minimal` leaves these records out.

## Remote frida-server

frida-server gives anyone who can connect to it control over every process of the device. Listen on the network only when you need to, and then require a token and TLS:

```bash
frida-server --listen=0.0.0.0:27042 --token=<secret> --certificate=server.pem   # on the device
frooky -H 192.168.1.10:27042 --token <secret> --certificate server.pem -f com.example.app hooks.yaml
```

`--token` and `--certificate` only work together with `-H`. A token given on the command line is visible to other users of your computer, e.g. in `ps`.
