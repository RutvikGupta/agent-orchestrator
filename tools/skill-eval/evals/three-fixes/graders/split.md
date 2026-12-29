---
type: regex
target: { source: file, path: .git/office/state }
pattern: '(?=.*"file":"receipt")(?=.*"file":"cart")(?=.*"file":"help")(?!(?:.*"file":){4})'
---
