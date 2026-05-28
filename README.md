# @tdesilva/pi-chatgpt-import

Pi slash command for importing ChatGPT shared chats into temp files.

The command keeps context small. It writes the transcript to a temp file, writes metadata to a second temp file, then sends the agent only the file paths and summary metadata.

## Usage

```text
/chatgpt-import <chatgpt-share-url> [request]
```

Examples:

```text
/chatgpt-import https://chatgpt.com/share/abc123
/chatgpt-import https://chatgpt.com/share/abc123 summarize this chat
```

The injected agent message includes:

- title
- message count
- source URL
- transcript file path
- metadata file path

The transcript itself is not embedded in context. The agent can choose to use `read`, `bash`, `grep`, or a subagent against the temp file.

## Install

From git after the repository has been pushed:

```bash
pi install git:github.com/tqhdesilva/pi-chatgpt-import
```

From npm after publish:

```bash
pi install npm:@tdesilva/pi-chatgpt-import
```

From a local checkout:

```bash
pi install .
```

Temporary install:

```bash
pi -e .
```
