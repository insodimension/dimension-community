---
alwaysApply: true
description: Read mail with the gmail tools, not himalaya in bash; --account only when organizing
---

- **Read with the tools, not with bash.** `gmail_list_messages` and
  `gmail_read_message` only read: they never mark a message as seen, and they
  need no approval. A bare `himalaya message read` in bash marks the message
  seen, so do not use it to read.
- In bash, use `--account` only when organizing mail in a named account.
