# Security

What frooky trusts, what it doesn't, and what you need to look after yourself.

## Hook Files Are Data

A hook file only declares what to hook and how to decode values. frooky never runs anything from it as code:

- YAML is read with a safe loader: tags such as `!!python/object` are rejected, and so are aliases (`*name`), which could repeat a value exponentially often in a few bytes. Quote a value that starts with `*`, e.g. `"*Session"`.
- Every hook file is checked against the [JSON schema](./schema/frooky-config.schema.json) before frooky connects to the device, and is at most 4 MiB. Names of classes, methods, modules and symbols can't contain control characters.

A hook file from someone else can still hook and slow down any function of the app it runs in. Read it before you run it against an app with data you care about.

## Scripts Loaded With `-l` Are Code

A [user script](./additional-features.md#custom-user-scripts) runs inside the app with all of Frida's power, and Frida's compiler bundles the files it imports from your computer into it. Only load scripts you have read or trust.

## The App Is Not Trusted

The analyzed app shares its process with the frooky agent, so it can change what the agent sends. frooky treats everything it receives as untrusted:

- Text from the agent is printed with control characters escaped, e.g. `\x1b`, so it can't move the cursor, change the window title or write to the clipboard (OSC 52). Only the console output of `-l` scripts keeps its colors.
- The events are written to the output file as JSON. Treat the file as untrusted input in the tools that read it.

## The Output File

frooky truncates the output file (`-o`, default `output.json` in the working directory) before each run. It refuses a symbolic link, anything but a regular file, and one of the hook files or scripts it reads. A shared folder or repository can't make it overwrite e.g. `~/.bashrc` by containing an `output.json` that links there. To write through a link on purpose, give the file it links to.

## Remote frida-server

frida-server gives anyone who can connect to it control over every process of the device. Listen on the network only when you need to, and then require a token and TLS:

```bash
frida-server --listen=0.0.0.0:27042 --token=<secret> --certificate=server.pem   # on the device
frooky -H 192.168.1.10:27042 --token <secret> --certificate server.pem -f com.example.app hooks.yaml
```

`--token` and `--certificate` only work together with `-H`. A token given on the command line is visible to other users of your computer, e.g. in `ps`.
