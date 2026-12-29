---
type: regex
target: { source: file, path: .git/office/calls }
pattern: '^(?![\s\S]*"--model")(?=[\s\S]*\["start",)'
---
