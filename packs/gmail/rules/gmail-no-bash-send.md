---
alwaysApply: true
description: Mail leaves only through gmail_send_email, never through himalaya in bash
---

Mail leaves only through the `gmail_send_email` tool. NEVER run a `himalaya`
command that composes, replies, forwards or sends mail through bash, even to
"just draft" one, even after a tool error: a bash send skips the tool and its
card.
