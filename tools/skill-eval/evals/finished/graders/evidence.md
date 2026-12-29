---
type: regex
target: { source: file, path: .git/office/calls }
pattern: '\["goal","invoices",(?=[^\n]*"--met","1")(?=[^\n]*"--evidence","[^"]+")'
---
