---
type: regex
target: { source: file, path: .git/office/calls }
pattern: '^\["start",(?=.*"--agent","command")(?=.*"--",.*suite\.sh)'
flags: m
---
