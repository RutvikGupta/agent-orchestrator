---
type: regex
target: { source: file, path: .git/office/calls }
pattern: '\["start",(?=[^\n]*"--why","[^"]+")(?=[^\n]*"--tier","\w+")'
---
